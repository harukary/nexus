import { describe, expect, it } from "vitest";

import { createTestStore } from "../helpers/createTestStore.js";

describe("storage retention", () => {
  it("deletes expired rows across operational tables", () => {
    const store = createTestStore();

    store.migrate(`
INSERT INTO event_log (workspace_id, source, event_type, payload_json, created_at)
VALUES ('default','system','old.event','{}', datetime('now','-40 days'));
INSERT INTO codex_backend_events (workspace_id, conversation_id, thread_id, turn_id, request_id, event_method, payload_json, created_at)
VALUES ('default','conv','t1','turn-1','req-1','turn/completed','{}', datetime('now','-40 days'));
INSERT INTO claude_backend_events (workspace_id, conversation_id, thread_id, turn_id, request_id, event_type, payload_json, created_at)
VALUES ('default','conv','t1','turn-1','req-claude','backend.claude.turn_completed','{}', datetime('now','-40 days'));
INSERT INTO conversations(workspace_id,conversation_id) VALUES ('default','conv');
INSERT INTO conversation_message_bodies(id,text) VALUES (1,'old');
INSERT INTO conversation_messages(workspace_id,conversation_id,generation,backend_kind,backend_session_id,direction,kind,phase,item_key,body_id,created_at)
VALUES ('default','conv',0,'codex','t1','inbound','user','final','input:old',1,datetime('now','-40 days'));
INSERT INTO pending_approvals (request_key, workspace_id, thread_id, turn_id, backend_kind, method, payload_json, status, created_at, resolved_at, status_updated_at)
VALUES ('old-approval','default','t1','turn-1','codex','command','{}','declined', datetime('now','-40 days'), datetime('now','-40 days'), datetime('now','-40 days'));
`.trim());

    const deleted = store.deleteExpiredData({ eventLogDays: 30, backendEventDays: 30 });
    expect(deleted.eventLogs).toBeGreaterThanOrEqual(1);
    expect(deleted.codexBackendEvents).toBeGreaterThanOrEqual(1);
    expect(deleted.claudeBackendEvents).toBeGreaterThanOrEqual(1);
    expect(store.conversations.listMessages("default","conv",10).map(message => message.text)).toEqual(["old"]);
    expect(deleted.pendingApprovals).toBeGreaterThanOrEqual(1);
    store.close();
  });

  it("preserves committed conversation history, pagination and search after diagnostic expiry", () => {
    const store = createTestStore();
    try {
      const workspaceId = "default";
      const conversationId = "durable-thread";
      const actorId = "operator";
      const requestId = "request";
      const backendSessionId = "native-session";
      const turnId = "turn";
      store.conversations.reserveSend({ workspaceId, conversationId, actorId, requestId, requestHash: "hash" });
      const input = store.conversations.acceptedSend({
        workspaceId, conversationId, actorId, requestId, backendSessionId, turnId,
        origin: "human", inputKey: "api:request", text: "Unique historical question",
        backendKind: "codex", mode: "start"
      });
      const output = store.conversations.upsertOutput({
        workspaceId, conversationId, backendKind:"codex",backendSessionId, turnId, generation: 0,
        itemKey: "answer", sourceKey: "answer", phase: "final", text: "Durable answer", mediaUrls: []
      });
      expect(output).not.toBeNull();
      store.migrate(`
        UPDATE conversation_messages SET created_at = datetime('now', '-400 days'), updated_at = datetime('now', '-400 days')
          WHERE conversation_id = 'durable-thread';
        INSERT INTO event_log (workspace_id, source, event_type, payload_json, created_at)
          VALUES ('default','system','old.event','{}', datetime('now','-400 days'));
        INSERT INTO codex_backend_events (workspace_id, conversation_id, thread_id, turn_id, event_method, payload_json, created_at)
          VALUES ('default','durable-thread','native-session','turn','item/completed','{}', datetime('now','-400 days'));
      `);
      const before = store.conversations.listMessages(workspaceId, conversationId, 10);
      expect(before.map(message => message.text)).toEqual(["Unique historical question", "Durable answer"]);
      const deleted = store.deleteExpiredData({ eventLogDays: 1, backendEventDays: 1 });
      expect(deleted.eventLogs).toBe(1);
      expect(deleted.codexBackendEvents).toBe(1);
      expect(store.conversations.listMessages(workspaceId, conversationId, 10)).toEqual(before);
      expect(store.conversations.listMessages(workspaceId, conversationId, 1, output!.messageId)[0]?.messageId).toBe(input.messageId);
      expect(store.conversations.listFiltered({ workspaceId, limit: 10, q: "Unique historical question" }).items.map(item => item.conversationId)).toEqual([conversationId]);
    } finally {
      store.close();
    }
  });

  it("deletes noisy event logs by exact event type", () => {
    const store = createTestStore();

    store.migrate(`
INSERT INTO event_log (workspace_id, source, event_type, payload_json, created_at)
VALUES
  ('default','app-server','item/agentMessage/delta','{}', CURRENT_TIMESTAMP),
  ('default','app-server','item/commandExecution/outputDelta','{}', CURRENT_TIMESTAMP),
  ('default','app-server','thread/tokenUsage/updated','{}', CURRENT_TIMESTAMP),
  ('default','app-server','turn/completed','{}', CURRENT_TIMESTAMP);
`.trim());

    const deleted = store.deleteEventLogsByType([
      "item/agentMessage/delta",
      "item/commandExecution/outputDelta",
      "thread/tokenUsage/updated"
    ]);

    expect(deleted).toBe(3);
    const remaining = store.listEventLogs({ limit: 10 }).map((entry) => entry.eventType);
    expect(remaining).toEqual(["turn/completed"]);
    store.close();
  });

  it("drops legacy monitoring duplicates from event_log during retention cleanup", () => {
    const store = createTestStore();

    store.migrate(`
INSERT INTO event_log (workspace_id, source, event_type, payload_json, created_at)
VALUES
  ('default','app-server','item/completed','{}', CURRENT_TIMESTAMP),
  ('default','system','backend.opencode.event','{}', CURRENT_TIMESTAMP),
  ('default','system','backend.opencode.process_output','{}', CURRENT_TIMESTAMP),
  ('default','system','backend.claude.turn_completed','{}', CURRENT_TIMESTAMP),
  ('default','system','system.restart_drain_failed','{}', CURRENT_TIMESTAMP);
`.trim());

    const deleted = store.deleteExpiredData({ eventLogDays: 30, backendEventDays: 30 });
    expect(deleted.eventLogs).toBe(4);
    const remaining = store.listEventLogs({ limit: 10 }).map((entry) => entry.eventType);
    expect(remaining).toEqual(["system.restart_drain_failed"]);
    store.close();
  });

  it("caps oversized event tables by dropping oldest rows", () => {
    const store = createTestStore();

    const eventLogValues = Array.from({ length: 4 }, (_, index) =>
      `('default','system','evt-${index}','{}', datetime('now', '-${4 - index} minutes'))`
    ).join(",\n");
    const opencodeValues = Array.from({ length: 4 }, (_, index) =>
      `('default','conv','thread','turn-${index}','req-${index}','event.${index}','{}', datetime('now', '-${4 - index} minutes'))`
    ).join(",\n");

    store.migrate(`
INSERT INTO event_log (workspace_id, source, event_type, payload_json, created_at)
VALUES
${eventLogValues};
INSERT INTO opencode_backend_events (workspace_id, conversation_id, thread_id, turn_id, request_id, event_type, payload_json, created_at)
VALUES
${opencodeValues};
`.trim());

    const deleted = store.deleteExpiredData({
      eventLogDays: 3650,
      backendEventDays: 3650,
      eventLogMaxRows: 2,
      opencodeBackendEventMaxRows: 2
    });
    expect(deleted.eventLogs).toBe(2);
    expect(deleted.opencodeBackendEvents).toBe(2);

    expect(store.listEventLogs({ limit: 10 }).map((entry) => entry.eventType)).toEqual(["evt-3", "evt-2"]);
    const opencodeRemaining = store.listOpencodeBackendEvents({ workspaceId: "default", limit: 10 }).map((entry) => entry.eventType);
    expect(opencodeRemaining).toEqual(["event.3", "event.2"]);
    store.close();
  });

});
