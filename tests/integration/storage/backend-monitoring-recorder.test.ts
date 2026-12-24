import { afterEach, describe, expect, it } from "vitest";

import { createBackendMonitoringRecorder } from "../../../src/server/backend-monitoring-recorder.js";
import type { SqliteStore } from "../../../src/storage/sqlite.js";
import { createTestStore } from "../../helpers/createTestStore.js";

const stores: SqliteStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

function createRecorder() {
  const store = createTestStore();
  stores.push(store);
  return {
    store,
    recorder: createBackendMonitoringRecorder({
      store,
      workspaceId: "default",
      resolveConversationInfoForBackendThread: ({ backendKind, threadId }) =>
        backendKind === "codex" && threadId === "thread-1"
          ? { workspaceId: "default", conversationId: "conversation-1" }
          : {}
    })
  };
}

describe("backend monitoring recorder", () => {
  it("resolves Codex event identity and persists only permitted events", () => {
    const { recorder, store } = createRecorder();
    const payloadJson = JSON.stringify({
      threadId: "thread-1", turn: { id: "turn-1" }, requestId: "request-1"
    });

    recorder.persistCodexMonitoringRawEvent({ method: "turn/completed", payloadJson });
    recorder.persistCodexMonitoringRawEvent({ method: "turn/diff/updated", payloadJson });

    expect(store.listCodexBackendEvents({})).toMatchObject([{
      workspaceId: "default", conversationId: "conversation-1",
      threadId: "thread-1", turnId: "turn-1", requestId: "request-1",
      eventMethod: "turn/completed", payloadJson
    }]);
  });

  it("preserves explicit OpenCode workspace and skips unrelated lifecycle events", () => {
    const { recorder, store } = createRecorder();
    const payloadJson = JSON.stringify({
      workspaceId: "other-workspace", conversationId: "explicit-conversation",
      sessionID: "session-1", turnId: "turn-2"
    });

    recorder.persistOpencodeMonitoringRawEvent({ eventType: "backend.opencode.turn_completed", payloadJson });
    recorder.persistOpencodeMonitoringRawEvent({ eventType: "backend.opencode.process_output", payloadJson });

    expect(store.listOpencodeBackendEvents({})).toMatchObject([{
      workspaceId: "other-workspace", conversationId: "explicit-conversation",
      threadId: "session-1", turnId: "turn-2",
      eventType: "backend.opencode.turn_completed", payloadJson
    }]);
    expect(store.listCodexBackendEvents({})).toEqual([]);
    expect(store.listClaudeBackendEvents({})).toEqual([]);
    expect(store.listAntigravityBackendEvents({})).toEqual([]);
  });
});
