import { describe, expect, it } from "vitest";

import { extractBackendActivitySignal } from "../../src/runtime/backend-activity.js";

describe("backend activity normalization", () => {
  it("normalizes Codex turn lifecycle and delta activity", () => {
    expect(
      extractBackendActivitySignal({
        backendKind: "codex",
        eventType: "turn/started",
        payloadJson: JSON.stringify({
          workspaceId: "default",
          threadId: "thread-1",
          turn: { id: "turn-1" }
        })
      })
    ).toMatchObject({
      backendKind: "codex",
      phase: "started",
      threadId: "thread-1",
      turnId: "turn-1"
    });

    expect(
      extractBackendActivitySignal({
        backendKind: "codex",
        eventType: "item/agentMessage/delta",
        payloadJson: JSON.stringify({
          threadId: "thread-1",
          item: { type: "agentMessage", text: "hello" }
        })
      })
    ).toMatchObject({
      backendKind: "codex",
      phase: "progress",
      threadId: "thread-1"
    });
  });

  it("extracts OpenCode session activity from raw SSE lifecycle events", () => {
    expect(
      extractBackendActivitySignal({
        backendKind: "opencode",
        eventType: "backend.opencode.event",
        payloadJson: JSON.stringify({
          type: "session.text.delta",
          properties: {
            sessionID: "session-1",
            assistantMessageID: "message-1",
            ordinal: 0,
            text: "hello"
          }
        })
      })
    ).toMatchObject({
      backendKind: "opencode",
      phase: "progress",
      threadId: "session-1"
    });
  });

  it("uses common lifecycle signals for OpenCode and Claude turns", () => {
    expect(
      extractBackendActivitySignal({
        backendKind: "opencode",
        eventType: "backend.opencode.turn_started",
        payloadJson: JSON.stringify({
          workspaceId: "default",
          conversationId: "g1:c1",
          threadId: "session-1",
          turnId: "turn-1"
        })
      })
    ).toMatchObject({ phase: "started", conversationId: "g1:c1", turnId: "turn-1" });

    expect(
      extractBackendActivitySignal({
        backendKind: "claude",
        eventType: "backend.claude.turn_completed",
        payloadJson: JSON.stringify({
          workspaceId: "default",
          conversationId: "g1:c1",
          threadId: "claude-session-1",
          turnId: "turn-2"
        })
      })
    ).toMatchObject({ phase: "completed", conversationId: "g1:c1", turnId: "turn-2" });
  });

  it.each([
    ["opencode", "completed"],
    ["opencode", "failed"],
    ["opencode", "interrupted"],
    ["claude", "completed"],
    ["claude", "failed"],
    ["claude", "interrupted"]
  ] as const)("treats %s turn %s as terminal activity", (backendKind, terminal) => {
    expect(
      extractBackendActivitySignal({
        backendKind,
        eventType: `backend.${backendKind}.turn_${terminal}`,
        payloadJson: JSON.stringify({
          workspaceId: "default",
          conversationId: "g1:c1",
          threadId: "claude-session-1",
          turnId: "turn-failed"
        })
      })
    ).toMatchObject({
      backendKind,
      phase: "completed",
      conversationId: "g1:c1",
      turnId: "turn-failed"
    });
  });
});
