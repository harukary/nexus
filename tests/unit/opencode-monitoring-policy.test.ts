import { describe, expect, it } from "vitest";

import {
  normalizePersistedOpencodeStreamEvent,
  shouldPersistOpencodeLifecycleEvent
} from "../../src/backends/opencode/monitoring-policy.js";

describe("opencode monitoring policy", () => {
  it("persists assistant completed stream events only", () => {
    expect(
      normalizePersistedOpencodeStreamEvent({
        method: "item/completed",
        payloadJson: JSON.stringify({
          workspaceId: "default",
          threadId: "thread-1",
          item: {
            type: "agentMessage",
            text: "done"
          }
        })
      })
    ).toEqual({
      eventType: "backend.opencode.assistant_output_completed",
      payloadJson: JSON.stringify({
        workspaceId: "default",
        threadId: "thread-1",
        item: {
          type: "agentMessage",
          text: "done"
        }
      })
    });

    expect(
      normalizePersistedOpencodeStreamEvent({
        method: "item/started",
        payloadJson: JSON.stringify({
          workspaceId: "default",
          threadId: "thread-1",
          item: {
            type: "agentMessage",
            text: "snapshot"
          }
        })
      })
    ).toBeNull();
  });

  it("drops noisy generic lifecycle events and keeps terminal diagnostics", () => {
    expect(shouldPersistOpencodeLifecycleEvent("backend.opencode.event")).toBe(false);
    expect(shouldPersistOpencodeLifecycleEvent("backend.opencode.process_output")).toBe(false);
    expect(shouldPersistOpencodeLifecycleEvent("backend.opencode.turn_completed")).toBe(true);
    expect(shouldPersistOpencodeLifecycleEvent("backend.opencode.event_loop_failed")).toBe(true);
  });
});
