import {describe, expect, it, vi} from "vitest";
import {normalizeOpencodeLifecycle, opencodeModelWindow} from "../../src/backends/adapters/opencode-events.js";

function normalize(suffix: string, data: unknown) {
  return normalizeOpencodeLifecycle({eventType: "backend.opencode." + suffix, payloadJson: JSON.stringify(data)}, "default");
}

describe("OpenCode native event boundary", () => {
  it.each(["completed", "failed", "interrupted"])("projects %s without inventing goal completion", status => {
    const result = normalize("turn_" + status, {thread_id: "s", turn_id: "t", workspace_id: "w"});
    expect(result.project).toBe(true);
    expect(result.completed).toEqual(status === "completed" ? {threadId: "s", workspaceIdHint: "w"} : null);
    expect(result.modelStep).toEqual({workspaceId: "w", threadId: "s", turnId: "t", eventType: "backend.opencode.step_started"});
    expect(result.compaction).toBeNull();
  });

  it.each(["started", "completed", "failed"])("preserves compaction %s independently of terminal turns", phase => {
    const result = normalize("compaction_" + phase, {sessionID: "s", conversation_id: "c"});
    expect(result.compaction).toEqual({phase, threadId: "s", conversationId: "c", workspaceId: null});
    expect(result.project).toBe(true);
    expect(result.completed).toBeNull();
    expect(result.modelStep).toBeNull();
  });

  it("maps only question signals to an approval refresh, and ignores malformed envelopes", () => {
    for (const type of ["question.asked", "question.replied", "question.rejected"]) {
      expect(normalize("event", {type})).toMatchObject({questionChanged: true, project: false});
    }
    expect(normalize("event", {type: "question.other"}).questionChanged).toBe(false);
    expect(normalizeOpencodeLifecycle({eventType:"backend.opencode.turn_completed", payloadJson:"{"}, "default"))
      .toMatchObject({project: true, completed: null, modelStep: null, questionChanged: false});
    expect(normalize("turn_completed.extra", {threadId: "s"}).project).toBe(false);
  });

  it("correlates the latest step without emitting a measurement on missing telemetry", async () => {
    const lookup = normalize("turn_completed", {sessionID: "s", turnId: "t"}).modelStep!;
    const readWindow = vi.fn(async (_ref: string): Promise<number | null> => 100);
    expect(await opencodeModelWindow(lookup, {payloadJson: "{}"}, readWindow)).toBeNull();
    expect(readWindow).not.toHaveBeenCalled();
    const step = {payloadJson: JSON.stringify({model: {providerID: "vendor", modelID: "name"}})};
    expect(await opencodeModelWindow(lookup, step, readWindow)).toEqual({
      eventType: "backend.opencode.model_window",
      payloadJson: JSON.stringify({workspaceId: "default", threadId: "s", turnId: "t", model: "vendor/name", window: 100})
    });
    expect(readWindow).toHaveBeenCalledWith("vendor/name");
    readWindow.mockResolvedValueOnce(null);
    expect(await opencodeModelWindow(lookup, step, readWindow)).toBeNull();
  });
});
