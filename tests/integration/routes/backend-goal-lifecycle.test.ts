import { describe, expect, it, vi } from "vitest";

import type { BackendKind } from "../../../src/backends/port.js";
import { createTestApp } from "../../helpers/createTestApp.js";

describe.each(["codex", "opencode", "claude"] as BackendKind[])("%s goal lifecycle", (backend) => {
  it("attaches a detached task, defers completion while paused, resumes once and completes", async () => {
    let serial = 0;
    const sendUserMessage = vi.fn(async () => ({ threadId: "session", turnId: "turn-" + ++serial }));
    const ctx = createTestApp({ env: { AGENT_BACKEND: backend }, backend: {
      sendUserMessage, resumeConversation: async () => ({ threadId: "session" }), getThreadRunState: async () => ({ running: false })
    } });
    const headers = { authorization: "Bearer test-token" };
    const conversationId = "harness-contract";
    ctx.store.upsertBackendSession({ workspaceId: "default", conversationId, backendKind: backend,
      backendSessionId: "session", backendSessionDirectory: ctx.env.NEXUS_HOME });
    const goal = (action: string) => ctx.app.inject({ method: "POST", url: "/api/goals/current", headers,
      payload: { action, conversationId, ...(action === "start" ? { objective: "Read detached work and finish" } : {}) } });
    try {
      expect((await goal("start")).statusCode).toBe(200);
      expect(sendUserMessage).toHaveBeenCalledTimes(1);
      expect(sendUserMessage).toHaveBeenLastCalledWith(expect.objectContaining({ backend, requireStart: true }));
      const task = await ctx.app.inject({ method: "POST", url: "/api/tasks", headers,
        payload: { conversationId, command: [process.execPath, "-e", "process.exit(0)"] } });
      expect(task.statusCode).toBe(202);
      const taskId = task.json().taskId as string;
      expect(ctx.store.getCurrentNexusGoal({ workspaceId: "default", conversationId })?.status).toBe("waiting");
      await goal("pause");
      await vi.waitFor(async () => {
        const state = await ctx.app.inject({ method: "GET", url: `/api/tasks/${taskId}`, headers });
        expect(state.json().task.status).toBe("succeeded");
      }, { timeout: 5000, interval: 50 });
      expect(sendUserMessage).toHaveBeenCalledTimes(1);
      expect(ctx.store.getCurrentNexusGoal({ workspaceId: "default", conversationId })?.status).toBe("paused");
      await goal("resume");
      await vi.waitFor(() => expect(sendUserMessage).toHaveBeenCalledTimes(2));
      await goal("complete");
      expect(ctx.store.getCurrentNexusGoal({ workspaceId: "default", conversationId })).toBeNull();
    } finally { await ctx.close(); }
  }, 10000);

  it("does not continue when state observation fails", async () => {
    const sendUserMessage = vi.fn();
    const ctx = createTestApp({ env: { AGENT_BACKEND: backend }, backend: {
      sendUserMessage, getThreadRunState: async () => { throw new Error("state unavailable"); }
    } });
    ctx.store.upsertBackendSession({ workspaceId: "default", conversationId: "unknown-state", backendKind: backend,
      backendSessionId: "session", backendSessionDirectory: ctx.env.NEXUS_HOME });
    try {
      await ctx.app.inject({ method: "POST", url: "/api/goals/current", headers: { authorization: "Bearer test-token" },
        payload: { action: "start", conversationId: "unknown-state", objective: "Wait for a reliable state" } });
      expect(sendUserMessage).not.toHaveBeenCalled();
    } finally { await ctx.close(); }
  });
});
