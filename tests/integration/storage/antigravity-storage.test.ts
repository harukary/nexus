import { describe, expect, it } from "vitest";
import { SqliteStore } from "../../../src/storage/sqlite.js";
import { applyTestMigrations } from "../../helpers/migrations.js";

describe("Antigravity storage", () => {
  it("supports Antigravity alongside existing backend records", () => {
    const store = new SqliteStore(":memory:");
    try {
      applyTestMigrations(store);
      const workspaceId = "default";
      const conversationId = "legacy";
      store.conversations.ensure(workspaceId, conversationId);
      store.conversations.setAiOverride({ workspaceId, conversationId, expectedRevision: 0, backendKind: "codex", model: "old-model", reasoningEffort: "low" });
      store.addPendingApproval({ workspaceId, requestKey: "old-approval", threadId: "old-session", turnId: "old-turn",
        backendKind: "opencode", method: "permission", payloadJson: "{}" });
      store.resolveApproval("old-approval", "declined");
      store.migrate(`INSERT INTO conversation_turns (workspace_id, conversation_id, generation, backend_kind, backend_session_id, turn_id, status)
        VALUES ('default', 'legacy', 1, 'codex', 'old-session', 'old-turn', 'completed');`);
      const oldApproval = store.getApprovalByRequestKey("old-approval");
      const oldSettings = store.conversations.getAiOverride(workspaceId, conversationId);
      const oldTurns = store.conversations.listTurns(workspaceId, conversationId, 10);
      expect(oldTurns).toHaveLength(1);

      expect(store.getApprovalByRequestKey("old-approval")).toEqual(oldApproval);
      expect(store.conversations.getAiOverride(workspaceId, conversationId)).toEqual(oldSettings);
      expect(store.conversations.listTurns(workspaceId, conversationId, 10)).toEqual(oldTurns);

      store.conversations.setAiOverride({ workspaceId, conversationId, expectedRevision: oldSettings.revision,
        backendKind: "antigravity", model: "gemini-4-neon", reasoningEffort: "high" });
      store.upsertBackendSession({ workspaceId, conversationId, backendKind: "antigravity",
        backendSessionId: "new-session", backendSessionDirectory: "/work" });
      expect(store.addPendingApproval({ workspaceId, requestKey: "new-approval", threadId: "new-session", turnId: "new-turn",
        backendKind: "antigravity", method: "permission", payloadJson: "{}" })).toBe(true);
      store.addAntigravityBackendEvent({ workspaceId, conversationId, threadId: "new-session", turnId: "new-turn",
        eventType: "turn/started", payloadJson: "{}" });
      expect(store.conversations.getAiOverride(workspaceId, conversationId)).toMatchObject({ backendKind: "antigravity" });
      expect(store.getBackendSession({ workspaceId, conversationId, backendKind: "antigravity" })?.backendSessionDirectory).toBe("/work");
      expect(store.listAntigravityBackendEvents({ workspaceId, limit: 5 })).toHaveLength(1);
      expect(store.getApprovalByRequestKey("old-approval")).toEqual(oldApproval);
      expect(store.conversations.listTurns(workspaceId, conversationId, 10)).toEqual(oldTurns);
    } finally {
      store.close();
    }
  });
});
