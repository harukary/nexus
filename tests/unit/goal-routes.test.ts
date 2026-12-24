import { afterEach, describe, expect, it, vi } from "vitest";

import { NEXUS_GOAL_OBJECTIVE_MAX_LENGTH } from "../../src/goals/contract.js";
import { createTestApp, type TestAppContext } from "../helpers/createTestApp.js";

describe("goal routes", () => {
  const contexts: TestAppContext[] = [];

  afterEach(async () => {
    while (contexts.length > 0) {
      await contexts.pop()?.close();
    }
  });

  const post = (ctx: TestAppContext, url: string, payload: Record<string, unknown>) =>
    ctx.app.inject({
      method: "POST",
      url,
      headers: { authorization: "Bearer test-token" },
      payload
    });

  it("persists the reset deadline and re-arms a limited goal on explicit resume", async () => {
    let serial = 0;
    const sendUserMessage = vi.fn(async () => ({ threadId: "thread-reset", turnId: "turn-reset-" + ++serial }));
    const ctx = createTestApp({ backend: { sendUserMessage, resumeConversation: async () => ({ threadId: "thread-reset" }), getThreadRunState: async () => ({ running: false }) } });
    contexts.push(ctx);
    const conversationId = "reset-boundary";
    await post(ctx, "/api/goals/current", { action: "start", conversationId, objective: "test" });
    const goal = ctx.store.getCurrentNexusGoal({ workspaceId: "default", conversationId })!;
    expect(goal.minUsageRemainingPercent).toBe(10);
    expect(goal.usageResetAt).toBeGreaterThan(Date.now() / 1000);
    ctx.store.setNexusGoalUsageBoundary({ id: goal.id, resetAt: 1, limitId: "codex" });
    expect(ctx.store.getNexusGoalById(goal.id)?.usageResetAt).toBe(1);
    ctx.store.updateNexusGoalStatus({ id: goal.id, status: "usage_limited", blockedReason: "reset" });
    const resumed = await post(ctx, "/api/goals/current", { action: "resume", conversationId });
    expect(resumed.statusCode).toBe(200);
    expect(ctx.store.getNexusGoalById(goal.id)?.usageResetAt).toBeGreaterThan(Date.now() / 1000);
    expect(sendUserMessage).toHaveBeenCalledTimes(2);
  });

  it("rejects removed token budget input", async () => {
    const ctx = createTestApp();
    contexts.push(ctx);
    const result = await post(ctx, "/api/goals/current", { action: "start", conversationId: "removed-budget", objective: "test", tokenBudget: 100 });
    expect(result.statusCode).toBe(400);
  });

  it("stops a persisted continuation after its reset deadline even when quota has recovered", async () => {
    const sendUserMessage = vi.fn(async () => ({ threadId: "t", turnId: "u" }));
    const ctx = createTestApp({ backend: { sendUserMessage } });
    contexts.push(ctx);
    ctx.store.createNexusGoal({ id: "persisted", workspaceId: "default", conversationId: "persisted-conversation", objective: "continue", createdBy: "user" });
    ctx.store.setNexusGoalUsageBoundary({ id: "persisted", resetAt: 1, limitId: "codex", minimumRemainingPercent: 10 });
    ctx.store.markNexusGoalContinuationRequested({ id: "persisted", reason: "goal_resumed" });
    // The persisted fixture becomes eligible when its host starts, not while
    // the HTTP application is being constructed.
    await ctx.app.ready();
    await vi.waitFor(() => expect(ctx.store.getNexusGoalById("persisted")?.status).toBe("usage_limited"), { timeout: 3500, interval: 50 });
    expect(sendUserMessage).not.toHaveBeenCalled();
    expect(ctx.store.getNexusGoalById("persisted")?.blockedReason).toContain("reset deadline");
  });

  it("fails closed on unavailable usage with the default guard", async () => {
    const sendUserMessage = vi.fn();
    const ctx = createTestApp({ backend: { sendUserMessage, readAccountRateLimits: async () => { throw new Error("offline"); } } });
    contexts.push(ctx);
    await post(ctx, "/api/goals/current", { action: "start", conversationId: "unavailable", objective: "continue" });
    expect(ctx.store.getCurrentNexusGoal({ workspaceId: "default", conversationId: "unavailable" })?.status).toBe("usage_limited");
    expect(sendUserMessage).not.toHaveBeenCalled();
  });

  it.each([
    ["user start", "/api/goals/current", { action: "start", conversationId: "conversation-user" }],
    ["agent create", "/api/goals/agent", { action: "create", conversationId: "conversation-agent" }]
  ])("rejects an oversized objective before persistence for %s", async (_label, url, basePayload) => {
    const sendUserMessage = vi.fn();
    const ctx = createTestApp({ backend: { sendUserMessage } });
    contexts.push(ctx);
    const objective = "x".repeat(NEXUS_GOAL_OBJECTIVE_MAX_LENGTH + 1);

    const response = await post(ctx, url, { ...basePayload, objective });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      status: "rejected",
      error: "goal_objective_too_long",
      actualLength: NEXUS_GOAL_OBJECTIVE_MAX_LENGTH + 1,
      maxLength: NEXUS_GOAL_OBJECTIVE_MAX_LENGTH
    });
    expect(response.json().message).toContain("Markdown file in the current workspace");
    expect(response.json().message).toContain("absolute path");
    expect(sendUserMessage).not.toHaveBeenCalled();
    expect(
      ctx.store.getCurrentNexusGoal({
        workspaceId: "default",
        conversationId: basePayload.conversationId
      })
    ).toBeNull();
  });

  it("accepts an objective at the length boundary", async () => {
    const ctx = createTestApp();
    contexts.push(ctx);

    const response = await post(ctx, "/api/goals/current", {
      action: "start",
      conversationId: "conversation-boundary",
      objective: "x".repeat(NEXUS_GOAL_OBJECTIVE_MAX_LENGTH)
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().status).toBe("applied");
    expect(
      ctx.store.getCurrentNexusGoal({ workspaceId: "default", conversationId: "conversation-boundary" })?.objective
    ).toHaveLength(NEXUS_GOAL_OBJECTIVE_MAX_LENGTH);
  });

  it("keeps an existing oversized goal readable within Discord's content limit", async () => {
    const ctx = createTestApp();
    contexts.push(ctx);
    ctx.store.createNexusGoal({
      id: "legacy-long-goal",
      workspaceId: "default",
      conversationId: "conversation-legacy",
      objective: "legacy".repeat(2_000),
      createdBy: "user"
    });

    const response = await post(ctx, "/api/goals/current", {
      action: "show",
      conversationId: "conversation-legacy"
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().message.length).toBeLessThanOrEqual(2_000);
    expect(response.json().message).toContain("objective truncated");
    expect(response.json().message).toContain("status: active");
  });

  it("stops a Codex goal when a quota window reaches the remaining threshold", async () => {
    const sendUserMessage = vi.fn();
    const readAccountRateLimits = vi.fn(async () => ({
      rateLimits: {
        primary: { usedPercent: 81, windowDurationMins: 300, resetsAt: 1_800_000_000 },
        secondary: { usedPercent: 40, windowDurationMins: 10_080, resetsAt: 1_800_100_000 }
      },
      rateLimitsByLimitId: null
    }));
    const ctx = createTestApp({ backend: { sendUserMessage, readAccountRateLimits } });
    contexts.push(ctx);

    const response = await post(ctx, "/api/goals/current", {
      action: "start",
      conversationId: "conversation-usage-stop",
      objective: "stop before quota is exhausted",
      minUsageRemainingPercent: 20
    });

    expect(response.statusCode).toBe(200);
    expect(readAccountRateLimits).toHaveBeenCalledOnce();
    expect(sendUserMessage).not.toHaveBeenCalled();
    expect(response.json().message).toContain("status: usage_limited");
    expect(response.json().message).toContain("Codex usage remaining 19%");
    expect(ctx.store.getCurrentNexusGoal({
      workspaceId: "default",
      conversationId: "conversation-usage-stop"
    })).toMatchObject({ status: "usage_limited", minUsageRemainingPercent: 20 });
  });

  it("continues a Codex goal while all quota windows remain above the threshold", async () => {
    const sendUserMessage = vi.fn(async () => ({ turnId: "turn-usage", threadId: "thread-usage" }));
    const ctx = createTestApp({
      backend: {
        sendUserMessage,
        readAccountRateLimits: vi.fn(async () => ({
          rateLimits: {
            primary: { usedPercent: 79, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 18000 },
            secondary: { usedPercent: 30, windowDurationMins: 10_080, resetsAt: Math.floor(Date.now() / 1000) + 604800 }
          },
          rateLimitsByLimitId: null
        }))
      }
    });
    contexts.push(ctx);

    const response = await post(ctx, "/api/goals/current", {
      action: "start",
      conversationId: "conversation-usage-continue",
      objective: "continue with sufficient quota",
      minUsageRemainingPercent: 20
    });

    expect(response.statusCode).toBe(200);
    expect(sendUserMessage).toHaveBeenCalledOnce();
    expect(response.json().message).toContain("status: active");
  });
});
