import { describe, expect, it } from "vitest";

import { extractFinalAssistantText } from "../../src/stream/final-output.js";

describe("backend final output", () => {
  it.each(["codex", "opencode"] as const)("reads %s assistant results and ignores reasoning", (backend) => {
    const eventType = backend === "codex" ? "item/completed" : "assistant.output_completed";
    const events = ["reasoning", "agentMessage"].map((type) => ({ eventType,
      payloadJson: JSON.stringify({ threadId: "session", item: { type, text: type === "reasoning" ? "private thought" : "no_action" } }) }));
    expect(extractFinalAssistantText({ backend, threadId: "session", events })).toBe("no_action");
  });

  it("does not treat a failed Codex turn with partial assistant text as successful", () => {
    const events = [{ eventMethod: "turn/completed", payloadJson: JSON.stringify({ turn: { status: "failed", error: { message: "quota exhausted" } } }) },
      { eventMethod: "item/completed", payloadJson: JSON.stringify({ threadId: "session", item: { type: "agentMessage", text: "partial" } }) }];
    expect(() => extractFinalAssistantText({ backend: "codex", threadId: "session", events })).toThrow("quota exhausted");
  });
});
