import { it, expect } from "vitest";
import { createTestApp } from "../helpers/createTestApp.js";

it("exposes latest usage by scope, preserves unknown totals and correlates explicit purpose", async () => {
  const ctx = createTestApp();
  try {
    for (const totalTokens of [100, 130]) ctx.store.addCodexBackendEvent({ workspaceId: "default", threadId: "t", turnId: "u",
      eventMethod: "thread/tokenUsage/updated", payloadJson: JSON.stringify({ tokenUsage: { total: { inputTokens: 100, outputTokens: 30, totalTokens } } }) });
    ctx.store.addEventLog({ workspaceId: "default", source: "system", eventType: "nexus_goal.turn_started", payloadJson: JSON.stringify({ threadId: "t", turnId: "u" }) });
    const response = await ctx.app.inject({ method: "GET", url: "/api/monitoring/usage?backend=codex", headers: { authorization: "Bearer test-token" } });
    expect(response.statusCode).toBe(200);
    expect(response.json().items).toHaveLength(1);
    expect(response.json().items[0]).toMatchObject({ total: 130, scope: "thread_cumulative", triggerPurpose: "goal", purpose: "unknown" });
    expect((await ctx.app.inject({ method: "GET", url: "/api/monitoring/usage?backend=codex" })).statusCode).toBe(401);
  } finally { await ctx.close(); }
});
