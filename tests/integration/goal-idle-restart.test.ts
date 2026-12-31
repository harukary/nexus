import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import type { AgentBackendPort } from "../../src/backends/port.js";
import { APP_WORKSPACE_ID as workspaceId } from "../../src/config/workspace.js";
import { ConversationService, type ForwardMessage } from "../../src/conversations/service.js";
import { createGoalContinuation } from "../../src/goals/continuation.js";
import { createNexusGoalService } from "../../src/goals/service.js";
import { SqliteStore } from "../../src/storage/sqlite.js";
import { applyTestMigrations } from "../helpers/migrations.js";

const conversationId = "research";
const threadId = "codex-fixture";

function runtime(store: SqliteStore, agent: AgentBackendPort, forward: ForwardMessage) {
  const conversations = new ConversationService({ store, workspaceId, forward });
  const backend = () => "codex" as const;
  const continuation = createGoalContinuation({
    store, agent, nexusHome: "", antigravityCommand: "unused", resolveBackendForConversation: backend,
    getExistingBackendSessionForConversation: () => {
      const session = store.conversations.get(workspaceId, conversationId)?.executionHeadSessionId;
      return session ? { threadId: session } : null;
    },
    hasCompleteBackendSessionBinding: () => true,
    isRecoverableBackendSessionError: () => false,
    resolveSessionSendOverrides: () => undefined,
    resolveEffectiveTurnExecution: async () => ({ model: null }),
    sendRuntimeInput: conversations.sendRuntimeInput.bind(conversations),
    logSystemEvent: () => {}
  });
  const goals = createNexusGoalService({
    store, resolveBackendForConversation: backend, resolveBackendKind: backend,
    sendPendingGoalContinuation: continuation.sendPendingGoalContinuation,
    maybeSendGoalTaskContinuation: continuation.maybeSendGoalTaskContinuation
  });
  return {
    goal: () => store.getCurrentNexusGoal({ workspaceId, conversationId })!,
    action: goals.performNexusGoalAction,
    sweep: continuation.retryPendingGoalContinuations,
    finish: (turnId: string) => store.conversations.markTurn({
      workspaceId, backendKind: "codex", backendSessionId: threadId, turnId, status: "completed"
    })
  };
}

// #120: a provider acceptance and the Goal worker's acknowledgement are two
// different commits. Cover both orderings of terminal delivery vs claim recovery.
it.each(["before", "after"] as const)(
  "preserves the three accepted idle turns when completion arrives %s claim recovery",
  async (timing) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "goal-idle-restart-"));
    const db = path.join(root, "test.sqlite");
    const readUsage = vi.fn(async () => ({
      rateLimits: {
        limitId: "codex", secondary: null,
        primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 18000 }
      },
      rateLimitsByLimitId: null
    }));
    const agent: AgentBackendPort = {
      getTaskDelegationMode: () => "native_controlled",
      readAccountRateLimits: readUsage, getActiveTurn: async () => null,
      sendUserMessage: async () => { throw Error("unexpected provider send"); },
      resumeConversation: async () => { throw Error("unexpected provider resume"); },
      waitUntilThreadIdle: async () => {}, submitApproval: async () => {},
      listModels: async () => ({ data: [], hasMore: false, nextCursor: null }), close: async () => {}
    };
    let sent = 0;
    const forward: ForwardMessage = async (input) => {
      input.beforeDispatch?.();
      return { threadId, turnId: "turn-" + ++sent, backend: "codex", mode: "start" };
    };
    let store = new SqliteStore(db);
    try {
      applyTestMigrations(store);
      store.conversations.ensure(workspaceId, conversationId);
      let host = runtime(store, agent, forward);
      await host.action({ action: "start", conversationId, objective: "Research fixture" });
      expect(sent).toBe(1);
      expect(host.goal().idleContinuationCount).toBe(0);
      for (const turn of ["turn-1", "turn-2"]) {
        host.finish(turn);
        await host.sweep();
      }
      expect(host.goal().idleContinuationCount).toBe(2);

      host.finish("turn-3");
      const request = host.goal().continuationRequestId;
      // Lose only the worker acknowledgement. The real accepted-send transaction ran.
      const lostAck = vi.spyOn(store, "completeNexusGoalContinuation").mockReturnValueOnce(false);
      await host.sweep();
      expect(lostAck).toHaveBeenCalledOnce();
      lostAck.mockRestore();
      expect(sent).toBe(4);
      expect(host.goal().continuationSentAt).toMatch(/^sending:/);
      store.close();
      store = new SqliteStore(db);
      host = runtime(store, { ...agent, getTaskDelegationMode: () => "unverified" }, forward);
      expect(host.goal()).toMatchObject({ idleContinuationCount: 3, continuationRequestId: request });
      if (timing === "before") {
        host.finish("turn-4");
      } else {
        // Advance just the outstanding lease in this disposable database.
        store.migrate("UPDATE nexus_goals SET continuation_claimed_at = datetime('now', '-301 seconds')");
        expect(store.listNexusGoalsWithPendingContinuation()).toHaveLength(1);
        await host.sweep();
        expect(store.listNexusGoalsWithPendingContinuation()).toHaveLength(0);
        expect(host.goal()).toMatchObject({ status: "active", continuationRequestId: request });
        expect(host.goal().continuationSentAt).not.toMatch(/^sending:/);
        host.finish("turn-4");
      }
      const pending = host.goal().continuationRequestId;
      expect(pending).not.toBe(request);
      host.finish("turn-4");
      expect(host.goal().continuationRequestId).toBe(pending);
      await host.sweep();
      await host.sweep();
      expect(host.goal()).toMatchObject({
        status: "blocked", blockedReason: "restricted_goal_idle_limit_reached", idleContinuationCount: 3
      });
      expect(sent).toBe(4);
      expect(readUsage).toHaveBeenCalledTimes(4);

      store.close();
      store = new SqliteStore(db);
      host = runtime(store, agent, forward);
      await host.sweep();
      expect(host.goal()).toMatchObject({ status: "blocked", idleContinuationCount: 3 });
      expect(sent).toBe(4);
      const resumed = await host.action({ action: "resume", conversationId });
      expect(resumed.body.status).toBe("applied");
      expect(host.goal()).toMatchObject({ status: "active", idleContinuationCount: 0 });
      host.finish("turn-4"); // stale notification from the previous segment
      await host.sweep();
      expect(sent).toBe(5);
      host.finish("turn-5");
      await Promise.all([host.sweep(), host.sweep()]);
      expect(sent).toBe(6);
      expect(host.goal().idleContinuationCount).toBe(1);
    } finally {
      store.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
);
