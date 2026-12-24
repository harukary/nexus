import type { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { MonitoringRepository } from "../../src/storage/monitoring-repository.js";
import { createTestStore } from "../helpers/createTestStore.js";

it("reads only relevant backend timeline payloads while preserving early turns and time boundaries", () => {
  const store = createTestStore();
  const db = (store as unknown as { db: DatabaseSync }).db;
  try {
    store.upsertBackendSession({ workspaceId: "default", conversationId: "dm:channel", backendKind: "codex", backendSessionId: "thread" });
    const insert = db.prepare(`INSERT INTO codex_backend_events
      (workspace_id, conversation_id, thread_id, turn_id, event_method, payload_json, created_at)
      VALUES ('default', 'dm:channel', 'thread', ?, ?, ?, ?)`);
    const payload = JSON.stringify({ threadId: "thread", turnId: "early", conversationId: "dm:channel" });
    insert.run("early", "turn/started", payload, "2024-01-01 00:00:00");
    insert.run("early", "turn/completed", payload, "2024-01-01 00:00:00");
    const nextPayload = JSON.stringify({ threadId: "thread", turnId: "early-next", conversationId: "dm:channel" });
    insert.run("early-next", "turn/started", nextPayload, "2024-01-01 00:00:00");
    insert.run("early-next", "turn/completed", nextPayload, "2024-01-01 00:00:00");
    db.prepare(`INSERT INTO event_log (workspace_id, source, event_type, payload_json, created_at)
      VALUES ('default', 'system', 'outbound.dead', ?, '2024-01-01 00:00:00')`).run(nextPayload);
    const currentPayload = JSON.stringify({ threadId: "thread", turnId: "current", conversationId: "dm:channel" });
    insert.run("current", "turn/started", currentPayload, "2025-01-01 00:00:00");
    insert.run("current", "turn/completed", currentPayload, "2025-01-01 00:00:01");
    const largeDelta = JSON.stringify({ threadId: "thread", turnId: "current", delta: "x".repeat(4096) });
    db.exec("BEGIN");
    for (let index = 0; index < 4000; index++) insert.run("current", "item/agentMessage/delta", largeDelta, "2025-01-01 00:00:00");
    db.exec("COMMIT");
    db.prepare(`INSERT INTO claude_backend_events
      (workspace_id, conversation_id, thread_id, turn_id, event_type, payload_json, created_at)
      VALUES ('default', 'dm:other', 'other', 'other', 'backend.claude.turn_started', ?, '2025-01-01 00:00:00')`)
      .run(JSON.stringify({ threadId: "other", turnId: "other", conversationId: "dm:other", irrelevant: "x".repeat(4096) }));

    db.prepare(`INSERT INTO opencode_backend_events
      (workspace_id, conversation_id, thread_id, turn_id, event_type, payload_json, created_at)
      VALUES ('default', 'dm:open', 'open', 'open', 'backend.opencode.event', ?, '2025-01-01 00:00:00')`)
      .run(JSON.stringify({ type: "message.part.delta", delta: "x".repeat(4096) }));

    let timelineRowsRead = 0;
    let timelineBytesRead = 0;
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, "prepare").mockImplementation((sql) => {
      const statement = prepare(sql);
      if (sql.includes("AS payloadJson") && (sql.includes("codex_backend_events") || sql.includes("opencode_backend_events"))) {
        const all = statement.all.bind(statement);
        vi.spyOn(statement, "all").mockImplementation((...params) => {
          const rows = all(...params);
          timelineRowsRead += rows.length;
          timelineBytesRead += rows.reduce((total, row) => total + String(row.payloadJson ?? "").length, 0);
          return rows;
        });
      }
      return statement;
    });
    const repository = new MonitoringRepository(db, (operation) => operation());
    const all = repository.listMonitoringTurns({ backend: "codex", limit: 100 });
    expect(all.items.map((turn) => turn.turnId)).toEqual(["current", "early-next", "early"]);
    expect(all.items.map((turn) => turn.turnStatus)).toEqual(["succeeded", "succeeded", "succeeded"]);
    expect(timelineRowsRead).toBe(6);
    expect(timelineBytesRead).toBeLessThan(1000);
    expect(repository.listMonitoringTurns({ backend: "codex", from: "2025-01-01 00:00:00", to: "2025-01-01 00:00:01" }).items.map((turn) => turn.turnId))
      .toEqual(["current"]);
    timelineRowsRead = 0;
    timelineBytesRead = 0;
    expect(repository.listMonitoringTurns({ backend: "opencode" }).items).toEqual([]);
    // Neither historical delivery events nor streaming deltas should be loaded.
    expect(timelineRowsRead).toBe(0);
    expect(timelineBytesRead).toBeLessThan(1000);
    const plan = db.prepare("EXPLAIN QUERY PLAN SELECT payload_json FROM codex_backend_events WHERE event_method IN ('turn/started', 'turn/completed') AND created_at >= ?")
      .all("2025-01-01 00:00:00");
    expect(plan.some((row) => String(row.detail).includes("idx_codex_backend_events_method_created_id"))).toBe(true);
  } finally {
    vi.restoreAllMocks();
    store.close();
  }
});
