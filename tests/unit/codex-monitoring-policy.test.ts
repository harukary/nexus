import { describe, expect, it } from "vitest";

import { shouldPersistCodexMonitoringRawEvent } from "../../src/backends/codex/monitoring-policy.js";

describe("Codex monitoring persistence policy", () => {
  it("drops cumulative turn diff snapshots", () => {
    expect(
      shouldPersistCodexMonitoringRawEvent({
        method: "turn/diff/updated",
        payloadJson: JSON.stringify({ threadId: "thread-1", turnId: "turn-1", diff: "x".repeat(2_000_000) }),
      }),
    ).toBe(false);
  });

  it("keeps lifecycle and token-usage events", () => {
    expect(shouldPersistCodexMonitoringRawEvent({ method: "turn/completed", payloadJson: "{}" })).toBe(true);
    expect(shouldPersistCodexMonitoringRawEvent({ method: "thread/tokenUsage/updated", payloadJson: "{}" })).toBe(true);
  });

  it("drops assistant and reasoning deltas in favor of canonical checkpoints", () => {
    expect(
      shouldPersistCodexMonitoringRawEvent({
        method: "item/agentMessage/delta",
        payloadJson: JSON.stringify({
          threadId: "thread-1",
          item: { type: "agentMessage", id: "item-1", text: "hello" },
        }),
      }),
    ).toBe(false);
    expect(shouldPersistCodexMonitoringRawEvent({method:"item/updated",payloadJson:"{}"})).toBe(false);
    expect(
      shouldPersistCodexMonitoringRawEvent({
        method: "item/reasoning/summaryTextDelta",
        payloadJson: JSON.stringify({ threadId: "thread-1", delta: "internal" }),
      }),
    ).toBe(false);
  });
});
