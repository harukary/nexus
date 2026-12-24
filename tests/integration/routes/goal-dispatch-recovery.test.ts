import { expect, it, vi } from "vitest";
import type { AccountRateLimitsResponse } from "../../../src/backends/contract.js";
import { createTestApp } from "../../helpers/createTestApp.js";

const headers = { authorization: "Bearer test-token" };

it.each(["pause", "cancel", "replace", "resume"])("discards an old quota result after %s", async (action) => {
  let release!: (value: AccountRateLimitsResponse) => void;
  const pending = new Promise<AccountRateLimitsResponse>((resolve) => { release = resolve; });
  const quota = (usedPercent: number) => ({ rateLimits: { limitId: "codex", primary: {
    usedPercent, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 18000
  }, secondary: null }, rateLimitsByLimitId: null });
  const readUsage = vi.fn().mockImplementationOnce(() => pending).mockResolvedValue(quota(20));
  const ctx = createTestApp({ env: { AGENT_BACKEND: "codex" }, backend: { readAccountRateLimits: readUsage } });
  const apply = (nextAction: string, objective?: string) => ctx.app.inject({ method: "POST", url: "/api/goals/current", headers,
    payload: { action: nextAction, conversationId: "quota-race", ...(objective ? { objective } : {}) } });
  try {
    const starting = apply("start", "original work").then((response) => response);
    await vi.waitFor(() => expect(readUsage).toHaveBeenCalledTimes(1));
    const original = ctx.store.getCurrentNexusGoal({ workspaceId: "default", conversationId: "quota-race" })!;
    if (action === "replace") {
      expect((await apply("cancel")).statusCode).toBe(200);
      expect((await apply("start", "replacement work")).statusCode).toBe(200);
    } else {
      expect((await apply(action)).statusCode).toBe(200);
    }
    const expected = ctx.store.getCurrentNexusGoal({ workspaceId: "default", conversationId: "quota-race" });
    release(quota(99));
    await starting;
    const current = ctx.store.getCurrentNexusGoal({ workspaceId: "default", conversationId: "quota-race" });
    expect(current?.id).toBe(expected?.id);
    expect(current?.status).toBe(expected?.status);
    expect(current?.continuationRequestId).toBe(expected?.continuationRequestId);
    if (action === "cancel" || action === "replace") expect(ctx.store.getNexusGoalById(original.id)?.status).toBe("cancelled");
  } finally { release(quota(99)); await ctx.close(); }
});

it.each(["probe", "native_prepare"])("does not dispatch after pause during %s", async (stage) => {
  let unblock!: () => void;
  let entered = false;
  const pending = new Promise<void>((resolve) => { unblock = resolve; });
  let sends = 0;
  const ctx = createTestApp({ env: { AGENT_BACKEND: "claude" }, backend: {
    resumeConversation: async () => ({ threadId: "session" }),
    getThreadRunState: async () => {
      if (stage === "probe") { entered = true; await pending; }
      return { running: false };
    },
    sendUserMessage: async (input) => {
      if (stage === "native_prepare") { entered = true; await pending; }
      input.beforeDispatch?.();
      sends++;
      return { threadId: "session", turnId: "turn" };
    }
  } });
  ctx.store.upsertBackendSession({ workspaceId: "default", conversationId: "race", backendKind: "claude",
    backendSessionId: "session", backendSessionDirectory: ctx.env.NEXUS_HOME });
  try {
    const starting = ctx.app.inject({ method: "POST", url: "/api/goals/current", headers,
      payload: { action: "start", conversationId: "race", objective: "work" } });
    const completed = starting.then((result) => result);
    await vi.waitFor(() => expect(entered).toBe(true));
    expect((await ctx.app.inject({ method: "POST", url: "/api/goals/current", headers,
      payload: { action: "pause", conversationId: "race" } })).statusCode).toBe(200);
    unblock();
    await completed;
    expect(sends).toBe(0);
    expect(ctx.store.getCurrentNexusGoal({ workspaceId: "default", conversationId: "race" })?.status).toBe("paused");
  } finally { unblock(); await ctx.close(); }
});

it("replays accepted continuation after acknowledgement failure without starting a second native turn", async () => {
  let sends = 0;
  const ctx = createTestApp({ env: { AGENT_BACKEND: "claude" }, backend: {
    sendUserMessage: async () => ({ threadId: "session", turnId: "turn-" + ++sends }),
    getThreadRunState: async () => ({ running: sends > 0 })
  } });
  const complete = ctx.store.completeNexusGoalContinuation.bind(ctx.store);
  const acknowledge = vi.spyOn(ctx.store, "completeNexusGoalContinuation")
    .mockImplementationOnce(() => { throw new Error("post-send acknowledgement failed"); })
    .mockImplementation(complete);
  try {
    await ctx.app.inject({ method: "POST", url: "/api/goals/current", headers,
      payload: { action: "start", conversationId: "ack", objective: "work" } });
    expect(sends).toBe(1);
    await vi.waitFor(() => expect(acknowledge).toHaveBeenCalledTimes(2), { timeout: 4000 });
    expect(sends).toBe(1);
    expect(ctx.store.listNexusGoalsWithPendingContinuation()).toHaveLength(0);
  } finally { await ctx.close(); }
});

it("replays a task continuation acknowledgement with the same durable input identity", async () => {
  let sends = 0;
  const ctx = createTestApp({ env: { AGENT_BACKEND: "claude" }, backend: {
    sendUserMessage: async () => ({ threadId: "session", turnId: "turn-" + ++sends }),
    resumeConversation: async () => ({ threadId: "session" }),
    getThreadRunState: async () => ({ running: false })
  } });
  try {
    await ctx.app.inject({ method: "POST", url: "/api/goals/current", headers,
      payload: { action: "start", conversationId: "task-ack", objective: "work" } });
    const complete = ctx.store.completeNexusGoalTaskResume.bind(ctx.store);
    const acknowledge = vi.spyOn(ctx.store, "completeNexusGoalTaskResume")
      .mockImplementationOnce(() => { throw new Error("post-send task acknowledgement failed"); })
      .mockImplementation(complete);
    ctx.store.createTask({ id: "task-ack", workspaceId: "default", conversationId: "task-ack", command: ["true"],
      commandDisplay: "true", cwd: ctx.env.CODEX_WORKSPACE_PATH, logPath: "unused", resultPath: "unused" });
    ctx.store.attachTaskToCurrentNexusGoal({ workspaceId: "default", conversationId: "task-ack", taskId: "task-ack" });
    ctx.store.markTaskFinished({ id: "task-ack", status: "succeeded", exitCode: 0 });
    await vi.waitFor(() => expect(acknowledge).toHaveBeenCalledTimes(2), { timeout: 4000 });
    expect(sends).toBe(2);
    expect(ctx.store.listNexusGoalTaskContinuationsReady()).toHaveLength(0);
  } finally { await ctx.close(); }
});
