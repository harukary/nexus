import {randomUUID} from "node:crypto";
import {AntigravityPolicyError} from "../backends/antigravity/policy.js";
import {BackendMessageNotSentError} from "../backends/send-error.js";
import type {AgentBackendPort,BackendKind} from "../backends/port.js";
import type {SessionTurnOverrides} from "../backends/contract.js";
import {readAntigravityUsage} from "../backends/usage-readers.js";
import {checkAntigravityGoalUsage,checkGoalUsage,DEFAULT_GOAL_MIN_USAGE_REMAINING_PERCENT} from "./usage-guard.js";
import {isSqliteDatabaseLockedError,type SqliteStore,type NexusGoalEntry,type TaskEntry} from "../storage/sqlite.js";
import {APP_WORKSPACE_ID as WORKSPACE_ID} from "../config/workspace.js";
import type {GoalContinuationKickResult} from "./service.js";
import type {ConversationService} from "../conversations/service.js";
import {taskDelegationMode} from "../runtime/task-delegation.js";

// Continuation turns do not reliably pick up the goal procedure from the Skill description alone.
const GOAL_GUIDE_LINE = "Before acting, read references/goals.md of the nexus-ops Skill if it is available.";

export const RESTRICTED_GOAL_IDLE_LIMIT=3;

/** Goal-owned durable continuation claims, idle/quota admission and retry
 * sweep. Native execution always passes through the canonical send owner. */
export function createGoalContinuation(deps:{
  store:SqliteStore;
  agent:AgentBackendPort;
  antigravityCommand:string;
  nexusHome:string;
  resolveBackendForConversation:(input:{conversationId:string;requestedBackend?:BackendKind})=>BackendKind;
  getExistingBackendSessionForConversation:(input:{conversationId:string;backend:BackendKind})=>{threadId:string;directory?:string}|null;
  hasCompleteBackendSessionBinding:(input:{backend:BackendKind;binding:{threadId:string;directory?:string}|null})=>boolean;
  isRecoverableBackendSessionError:(input:{backendKind:BackendKind;error:unknown})=>boolean;
  resolveSessionSendOverrides:(id:string)=>SessionTurnOverrides|undefined;
  resolveEffectiveTurnExecution:(input:{conversationId:string;requestedBackend?:BackendKind})=>Promise<{model:string|null}>;
  sendRuntimeInput:ConversationService["sendRuntimeInput"];
  logSystemEvent:(eventType:string,action:string,payload:Record<string,unknown>)=>void;
}){
  const {resolveBackendForConversation,getExistingBackendSessionForConversation,hasCompleteBackendSessionBinding,
    isRecoverableBackendSessionError,resolveSessionSendOverrides,resolveEffectiveTurnExecution,sendRuntimeInput,logSystemEvent}=deps;
  let continuationLockBackoffMs = 0;
  let continuationLockBackoffUntil = 0;
  let lastContinuationLockLogAt = 0;
  const CONTINUATION_LOCK_BACKOFF_BASE_MS = 5_000;
  const CONTINUATION_LOCK_BACKOFF_MAX_MS = 60_000;
  const addSystemEventLogSafely = (eventType: string, payload: Record<string, unknown>): void => {
    try {
      logSystemEvent(eventType, eventType, payload);
    } catch (error) {
      console.warn(
        JSON.stringify({
          tag: "nexus.system_event_log_failed",
          eventType,
          message: error instanceof Error ? error.message : "unknown error"
        })
      );
    }
  };
  const noteContinuationLockBackoff = (scope: string, error: unknown, extra: Record<string, unknown> = {}): void => {
    continuationLockBackoffMs = continuationLockBackoffMs > 0
      ? Math.min(continuationLockBackoffMs * 2, CONTINUATION_LOCK_BACKOFF_MAX_MS)
      : CONTINUATION_LOCK_BACKOFF_BASE_MS;
    continuationLockBackoffUntil = Date.now() + continuationLockBackoffMs;
    const payload = {
      scope,
      backoffMs: continuationLockBackoffMs,
      retryAt: new Date(continuationLockBackoffUntil).toISOString(),
      message: error instanceof Error ? error.message : "database is locked",
      ...extra
    };
    if (Date.now() - lastContinuationLockLogAt >= 5_000) {
      addSystemEventLogSafely("system.goal_continuation_locked", payload);
      lastContinuationLockLogAt = Date.now();
    }
    console.warn(JSON.stringify({ tag: "nexus.goal_continuation_locked", ...payload }));
  };
  const clearContinuationLockBackoff = (): void => {
    continuationLockBackoffMs = 0;
    continuationLockBackoffUntil = 0;
  };
  const handleTaskPollFailure = (scope: string, error: unknown, extra: Record<string, unknown> = {}): void => {
    if (isSqliteDatabaseLockedError(error)) {
      noteContinuationLockBackoff(scope, error, extra);
      return;
    }
    addSystemEventLogSafely("system.task_poll_failed", {
      scope,
      message: error instanceof Error ? error.message : "unknown error",
      ...extra
    });
  };

  const isCurrentGoalRunnable = (goal: NexusGoalEntry, continuationRequestId?: string): boolean => {
    const current = deps.store.getCurrentNexusGoal({ workspaceId: WORKSPACE_ID, conversationId: goal.conversationId });
    return Boolean(current && current.id === goal.id && current.generation === goal.generation &&
      (continuationRequestId === undefined
        ? current.status === "active" || current.status === "waiting"
        : current.status === "active" && current.continuationRequestId === continuationRequestId));
  };
  const canAttempt = (conversationId:string,inputKey:string):boolean =>
    deps.store.conversations.canAttemptRuntimeInput({
      workspaceId:WORKSPACE_ID,conversationId,actorId:"legacy:goal",requestId:inputKey
    });
  const recoveryDeferred = (backend:BackendKind):GoalContinuationKickResult =>
    ({started:false,reason:"recovery_required",backend,message:"conversation_recovery_required"});

  const tryStartGoalContinuationIfIdle = async (input: {
    conversationId: string;
    text: string;
    inputKey: string;
    continuationRequestId?: string;
    minUsageRemainingPercent?: number;
    goal?: NexusGoalEntry;
    expectedParentGeneration?:number;
  }): Promise<GoalContinuationKickResult> => {
    const resolvedBackend = resolveBackendForConversation({
      conversationId: input.conversationId,
    });
    // A completed acceptance must be replayed before idle/quota probes: the native
    // turn can still be running when only our post-send claim acknowledgement failed.
    const prior = deps.store.conversations.getSendRequest({
      workspaceId: WORKSPACE_ID, conversationId: input.conversationId,
      actorId: "legacy:goal", requestId: input.inputKey
    });
    if (prior?.status === "accepted" && prior.backendKind && prior.backendSessionId && prior.turnId && prior.mode) {
      return { started: true, backend: prior.backendKind, threadId: prior.backendSessionId, turnId: prior.turnId };
    }
    if (!canAttempt(input.conversationId,input.inputKey)) return recoveryDeferred(resolvedBackend);
    const admission=():GoalContinuationKickResult|null=>{
      if(!input.goal)return null;
      const current=deps.store.getCurrentNexusGoal({workspaceId:WORKSPACE_ID,conversationId:input.conversationId});
      if(!current||!isCurrentGoalRunnable(input.goal,input.continuationRequestId))
        return {started:false,reason:"error",backend:resolvedBackend,message:"goal continuation is no longer runnable"};
      const automatic=!!input.continuationRequestId&&
        ["assistant_final","turn_completed"].includes(current.continuationReason??"");
      const gate=deps.store.conversations.goalApprovalGate(WORKSPACE_ID,input.conversationId,current.id,current.generation,automatic);
      if(gate==="pending")return {started:false,reason:"busy",backend:resolvedBackend,message:"native_approval_unresolved"};
      if(gate==="denied")return {started:false,reason:"permission_blocked",backend:resolvedBackend,message:"native_approval_denied"};
      const head=deps.store.conversations.get(WORKSPACE_ID,input.conversationId);
      const mode=head?.executionHeadBackend===resolvedBackend
        ?taskDelegationMode(deps.store,deps.agent,input.conversationId):"unverified";
      if(automatic&&mode!=="direct"&&current.idleContinuationCount>=RESTRICTED_GOAL_IDLE_LIMIT)
        return {started:false,reason:"continuation_limit",backend:resolvedBackend,message:"restricted_goal_idle_limit_reached"};
      return null;
    };
    const initialAdmission=admission();
    if(initialAdmission)return initialAdmission;
    let lateAdmission:GoalContinuationKickResult|null=null;
    const assertCurrentGoalRunnable = (): void => {
      if(input.expectedParentGeneration!==undefined){
        const parent=deps.store.conversations.get(WORKSPACE_ID,input.conversationId);
        if(!parent||parent.archivedAt||parent.generation!==input.expectedParentGeneration)
          throw new BackendMessageNotSentError("subagent_parent_changed");
      }
      if (!input.goal) return;
      if (!isCurrentGoalRunnable(input.goal, input.continuationRequestId)) {
        throw new BackendMessageNotSentError("goal continuation is no longer runnable");
      }
      lateAdmission=admission();
      if(lateAdmission)throw new BackendMessageNotSentError("goal_continuation_admission_changed");
    };
    const existing = getExistingBackendSessionForConversation({
      conversationId: input.conversationId,
      backend: resolvedBackend
    });
    const isActiveTurnExistsError = (error: unknown): boolean =>
      (error instanceof AntigravityPolicyError && error.reason === "busy") ||
      (error instanceof Error && /(already has active turn|active turn is already running)/i.test(error.message));
    const quotaGuardSupported = resolvedBackend === "codex" || resolvedBackend === "antigravity";
    let checkedAntigravityModel: string | null = null;
    if (typeof input.minUsageRemainingPercent === "number" || (quotaGuardSupported && input.goal)) {
      if (!quotaGuardSupported) {
        return {
          started: false, reason: "unsupported", backend: resolvedBackend,
          message: "minimum usage remaining is supported for Codex and Antigravity"
        };
      }
      try {
        const minimumRemainingPercent = input.minUsageRemainingPercent ?? DEFAULT_GOAL_MIN_USAGE_REMAINING_PERCENT;
        const guard = {
          minimumRemainingPercent,
          nowSeconds: Date.now() / 1000,
          ...(input.goal?.usageResetAt !== undefined ? {
            boundary: { resetAt: input.goal.usageResetAt, limitId: input.goal.usageLimitId ?? null }
          } : {})
        };
        if (resolvedBackend === "antigravity") {
          checkedAntigravityModel = (await resolveEffectiveTurnExecution({ conversationId: input.conversationId, requestedBackend: resolvedBackend })).model;
        }
        const decision = resolvedBackend === "antigravity"
          ? checkAntigravityGoalUsage({
              ...guard,
              model: checkedAntigravityModel,
              usage: await readAntigravityUsage({ command: deps.antigravityCommand, nexusHome: deps.nexusHome }),
              nowSeconds: Date.now() / 1000
            })
          : checkGoalUsage({
              ...guard,
              usage: await (deps.agent.readAccountRateLimits?.() ?? Promise.reject(new Error("Codex usage could not be read")))
            });
        // Recovery may have been observed while waiting for a provider response.
        if (!canAttempt(input.conversationId,input.inputKey)) return recoveryDeferred(resolvedBackend);
        assertCurrentGoalRunnable();
        if (!decision.allowed) {
          return {
            started: false,
            reason: "usage_limit",
            backend: resolvedBackend,
            message: decision.reason
          };
        }
        if (input.goal && decision.boundary && (input.goal.usageResetAt !== decision.boundary.resetAt || input.goal.usageLimitId !== decision.boundary.limitId)) {
          deps.store.setNexusGoalUsageBoundary({ id: input.goal.id, ...decision.boundary, minimumRemainingPercent });
        }
      } catch (error) {
        if (!canAttempt(input.conversationId,input.inputKey)) return recoveryDeferred(resolvedBackend);
        if(lateAdmission)return lateAdmission;
        if (input.goal && !isCurrentGoalRunnable(input.goal, input.continuationRequestId)) {
          return { started: false, reason: "error", backend: resolvedBackend, message: "goal continuation is no longer runnable" };
        }
        return {
          started: false,
          reason: "usage_limit",
          backend: resolvedBackend,
          message: `${resolvedBackend} usage read failed; continuation stopped`
        };
      }
    }
    if (existing && !hasCompleteBackendSessionBinding({ backend: resolvedBackend, binding: existing })) {
      return {
        started: false,
        reason: "incomplete_session",
        backend: resolvedBackend,
        threadId: existing.threadId,
        message: "backend session binding is incomplete"
      };
    }
    if (existing) {
      if (!deps.agent.getThreadRunState && !deps.agent.getActiveTurn) {
        return {
          started: false,
          reason: "unsupported",
          backend: resolvedBackend,
          threadId: existing.threadId,
          message: "backend cannot confirm idle state"
        };
      }
      try {
        if (deps.agent.getThreadRunState) {
          const state = await deps.agent.getThreadRunState({ threadId: existing.threadId, workspaceId: WORKSPACE_ID, backend: resolvedBackend });
          if (state.running || state.compacting) {
            return {
              started: false,
              reason: "busy",
              backend: resolvedBackend,
              threadId: existing.threadId,
              message: state.turnId ? `active turn ${state.turnId}` : state.compacting ? "thread is compacting" : "thread is running"
            };
          }
        } else if (deps.agent.getActiveTurn) {
          const active = await deps.agent.getActiveTurn({ threadId: existing.threadId, workspaceId: WORKSPACE_ID, backend: resolvedBackend });
          if (active) {
            return {
              started: false,
              reason: "busy",
              backend: resolvedBackend,
              threadId: existing.threadId,
              message: `active turn ${active.turnId}`
            };
          }
        }
      } catch (error) {
        if (!canAttempt(input.conversationId,input.inputKey)) return recoveryDeferred(resolvedBackend);
        if (!isRecoverableBackendSessionError({ backendKind: resolvedBackend, error })) {
          return {
            started: false,
            reason: "error",
            backend: resolvedBackend,
            threadId: existing.threadId,
            message: error instanceof Error ? error.message : "idle probe failed"
          };
        }
      }
    }
    if (!canAttempt(input.conversationId,input.inputKey)) return recoveryDeferred(resolvedBackend);
    try {
      const configuredOverrides = resolveSessionSendOverrides(input.conversationId);
      // The model that passed the quota guard must also be the model sent to ACP.
      const overrides = checkedAntigravityModel ? { ...configuredOverrides, model: checkedAntigravityModel } : configuredOverrides;
      const started = await sendRuntimeInput({
        conversationId: input.conversationId,
        message: input.text,
        origin: "goal",
        inputKey: input.inputKey,
        beforeDispatch: assertCurrentGoalRunnable,
        requireStart: true,
        ...(overrides ? { overrides } : {}),
        backend: resolvedBackend
      });
      addSystemEventLogSafely("nexus_goal.turn_started", { goalId: input.goal?.id ?? null,
        threadId: started.threadId, turnId: started.turnId, backend: resolvedBackend });
      return { started: true, backend: resolvedBackend, threadId: started.threadId, turnId: started.turnId };
    } catch (error) {
      if (!canAttempt(input.conversationId,input.inputKey)) return recoveryDeferred(resolvedBackend);
      if(lateAdmission)return lateAdmission;
      if (isActiveTurnExistsError(error)) {
        return {
          started: false,
          reason: "busy",
          backend: resolvedBackend,
          ...(existing?.threadId ? { threadId: existing.threadId } : {}),
          message: error instanceof Error ? error.message : "active turn already running"
        };
      }
      return {
        started: false,
        reason: "error",
        backend: resolvedBackend,
        ...(existing?.threadId ? { threadId: existing.threadId } : {}),
        message: error instanceof Error ? error.message : "goal continuation start failed"
      };
    }
  };

  const recordGoalContinuationDeferred = (input: {
    goalId: string;
    conversationId: string;
    result: GoalContinuationKickResult;
    source: "goal" | "task";
    taskId?: string;
  }): void => {
    if (input.result.started) {
      return;
    }
    logSystemEvent(
      "nexus_goal.continuation_deferred",
      "nexus_goal_continuation_deferred",
      { goalId: input.goalId, conversationId: input.conversationId, source: input.source, ...(input.taskId ? { taskId: input.taskId } : {}), backend: input.result.backend, reason: input.result.reason, ...(input.result.threadId ? { threadId: input.result.threadId } : {}), ...(input.result.message ? { message: input.result.message } : {}) }
    );
  };

  const buildGoalTaskFinishedMessage = (input: {
    goal: NexusGoalEntry;
    task: TaskEntry;
    remainingUnfinishedTasks: number;
  }): string => {
    const lines = [
      "[nexus goal task finished]",
      `goal_id: ${input.goal.id}`,
      `goal_status: ${input.goal.status}`,
      `goal_objective: ${input.goal.objective}`,
      `task_id: ${input.task.id}`,
      `task_status: ${input.task.status}`,
      `remaining_unfinished_goal_tasks: ${input.remainingUnfinishedTasks}`
    ];
    if (typeof input.task.exitCode === "number") {
      lines.push(`exit_code: ${input.task.exitCode}`);
    }
    lines.push(`cwd: ${input.task.cwd}`);
    lines.push(`command: ${input.task.commandDisplay}`);
    lines.push(`logs: ${input.task.logPath}`);
    if (input.task.lastError) {
      lines.push(`error: ${input.task.lastError}`);
    }
    lines.push("");
    lines.push(GOAL_GUIDE_LINE);
    lines.push(input.task.lastError==="task_cancelled"?
      "The operator cancelled this task. Do not automatically relaunch the cancelled work; ask before retrying it. Continue only other authorized work.":
      "Use this task result to continue the nexus goal. If the goal is now done, mark the nexus goal complete.");
    return lines.join("\n");
  };
  const maybeSendGoalTaskContinuation = async (task: TaskEntry): Promise<boolean> => {
    let attachment: ReturnType<SqliteStore["markNexusGoalTaskTerminal"]>;
    try {
      attachment = deps.store.markNexusGoalTaskTerminal(task.id);
    } catch (error) {
      if (isSqliteDatabaseLockedError(error)) {
        noteContinuationLockBackoff("goal_task_terminal_mark", error, { taskId: task.id, conversationId: task.conversationId });
      }
      // Unknown ownership must not authorize the ordinary Task route.
      throw error;
    }
    if (!attachment) {
      return false;
    }
    if(attachment.detachedAt)return true;
    const goal = deps.store.getNexusGoalById(attachment.goalId);
    if (!goal || goal.generation !== attachment.goalGeneration) {
      return true;
    }
    if (goal.status === "complete" || goal.status === "cancelled" || goal.status === "blocked" || goal.status === "usage_limited") {
      return true;
    }
    const remainingUnfinishedTasks = deps.store.countUnfinishedNexusGoalTasks({
      goalId: goal.id,
      goalGeneration: goal.generation
    });
    if (goal.status === "paused") {
      return true;
    }
    const inputKey = `goal:${goal.id}:${goal.generation}:task:${task.id}`;
    const nextStatus = remainingUnfinishedTasks === 0 ? "active" : "waiting";
    if (!canAttempt(task.conversationId,inputKey)) {
      // Terminal bookkeeping must not depend on provider admission. When the
      // last sibling finishes, leave the Goal eligible once recovery clears.
      if (nextStatus !== goal.status) deps.store.updateNexusGoalStatus({id:goal.id,status:nextStatus});
      return true;
    }
    const token = `sending:${randomUUID()}`;
    try {
      if (!deps.store.claimNexusGoalTaskResume({ taskId: task.id, token })) {
        return true;
      }
    } catch (error) {
      if (isSqliteDatabaseLockedError(error)) {
        noteContinuationLockBackoff("goal_task_resume_claim", error, { taskId: task.id, conversationId: task.conversationId });
      }
      throw error;
    }
    try {
      const updatedGoal = nextStatus === goal.status ? goal : deps.store.updateNexusGoalStatus({ id: goal.id, status: nextStatus }) ?? goal;
      const result = await tryStartGoalContinuationIfIdle({
        conversationId: task.conversationId,
        inputKey,
        goal: updatedGoal,
        ...(task.subagent?{expectedParentGeneration:task.subagent.parentGeneration}:{}),
        ...(typeof updatedGoal.minUsageRemainingPercent === "number"
          ? { minUsageRemainingPercent: updatedGoal.minUsageRemainingPercent }
          : {}),
        text: buildGoalTaskFinishedMessage({
          goal: updatedGoal,
          task,
          remainingUnfinishedTasks
        })
      });
      if (!result.started) {
        if (result.reason === "usage_limit" && canAttempt(task.conversationId,inputKey) && isCurrentGoalRunnable(updatedGoal)) {
          deps.store.updateNexusGoalStatus({ id: goal.id, status: "usage_limited", blockedReason: result.message ?? null });
        }
        deps.store.releaseNexusGoalTaskResume({ taskId: task.id, token });
        recordGoalContinuationDeferred({
          goalId: goal.id,
          conversationId: task.conversationId,
          taskId: task.id,
          result,
          source: "task"
        });
        return true;
      }
      deps.store.completeNexusGoalTaskResume({ taskId: task.id, token });
    } catch (error) {
      try {
        deps.store.releaseNexusGoalTaskResume({ taskId: task.id, token });
      } catch (releaseError) {
        if (isSqliteDatabaseLockedError(releaseError)) {
          noteContinuationLockBackoff("goal_task_resume_release", releaseError, { taskId: task.id, conversationId: task.conversationId });
        } else {
          throw releaseError;
        }
      }
      if (isSqliteDatabaseLockedError(error)) {
        noteContinuationLockBackoff("goal_task_resume_dispatch", error, { taskId: task.id, conversationId: task.conversationId });
      }
      // Retain the Goal route and its stable receipt key on retry.
      throw error;
    }
    return true;
  };
  const buildGoalStartedMessage = (goal: NexusGoalEntry): string =>
    [
      "[nexus goal started]",
      `goal_id: ${goal.id}`,
      `goal_status: ${goal.status}`,
      `goal_objective: ${goal.objective}`,
      "",
      GOAL_GUIDE_LINE,
      "Continue working toward this nexus goal. Use provider-native tools within their granted permissions. Use detached nexus task only when its execution capability is available. If unavailable, do not retry through another route; report the blocker.",
      `When done, run: nexus goal update --goal-id ${goal.id} --status complete`
    ].join("\n");
  const buildGoalResumedMessage = (goal: NexusGoalEntry): string =>
    [
      "[nexus goal resumed]",
      `goal_id: ${goal.id}`,
      `goal_status: ${goal.status}`,
      `goal_objective: ${goal.objective}`,
      "",
      GOAL_GUIDE_LINE,
      "Continue this nexus goal from the current state within the native provider permissions. Do not automatically retry denied work or use an alternative execution route.",
      `When done, run: nexus goal update --goal-id ${goal.id} --status complete`
    ].join("\n");
  const sendPendingGoalContinuation = async (goal: NexusGoalEntry): Promise<GoalContinuationKickResult | null> => {
    const requestId = goal.continuationRequestId;
    if (!requestId) return null;
    const inputKey = `goal:${goal.id}:${goal.generation}:request:${requestId}`;
    if (!canAttempt(goal.conversationId,inputKey))
      return recoveryDeferred(resolveBackendForConversation({conversationId:goal.conversationId}));
    const token = `sending:${randomUUID()}`;
    try {
      // The pending list is a snapshot. An accepted receipt for this request
      // must not settle a later request on the same Goal.
      if (!deps.store.claimNexusGoalContinuation({ id: goal.id, requestId, token })) {
        return null;
      }
    } catch (error) {
      if (isSqliteDatabaseLockedError(error)) {
        noteContinuationLockBackoff("goal_continuation_claim", error, { goalId: goal.id, conversationId: goal.conversationId });
        return null;
      }
      throw error;
    }
    const reason = goal.continuationReason ?? "goal_resumed";
    const text = reason === "goal_started" ? buildGoalStartedMessage(goal) : buildGoalResumedMessage(goal);
    try {
      const result = await tryStartGoalContinuationIfIdle({
        conversationId: goal.conversationId,
        inputKey,
        continuationRequestId: requestId,
        goal,
        ...(typeof goal.minUsageRemainingPercent === "number"
          ? { minUsageRemainingPercent: goal.minUsageRemainingPercent }
          : {}),
        text
      });
      if (result.started) {
        deps.store.completeNexusGoalContinuation({ id: goal.id, token });
      } else {
        if (canAttempt(goal.conversationId,inputKey) && isCurrentGoalRunnable(goal, requestId)) {
          if(result.reason==="usage_limit")deps.store.updateNexusGoalStatus({id:goal.id,status:"usage_limited",blockedReason:result.message??null});
          else if(result.reason==="permission_blocked"||result.reason==="continuation_limit")
            deps.store.updateNexusGoalStatus({id:goal.id,status:"blocked",blockedReason:result.message??result.reason});
        }
        deps.store.releaseNexusGoalContinuation({
          id: goal.id,
          token,
          error: `${result.reason}${result.message ? `: ${result.message}` : ""}`
        });
        recordGoalContinuationDeferred({
          goalId: goal.id,
          conversationId: goal.conversationId,
          result,
          source: "goal"
        });
      }
      return result;
    } catch (error) {
      try {
        deps.store.releaseNexusGoalContinuation({
          id: goal.id,
          token,
          error: error instanceof Error ? error.message : "goal continuation failed"
        });
      } catch (releaseError) {
        if (isSqliteDatabaseLockedError(releaseError)) {
          noteContinuationLockBackoff("goal_continuation_release", releaseError, { goalId: goal.id, conversationId: goal.conversationId });
        } else {
          throw releaseError;
        }
      }
      if (isSqliteDatabaseLockedError(error)) {
        noteContinuationLockBackoff("goal_continuation_dispatch", error, { goalId: goal.id, conversationId: goal.conversationId });
        return null;
      }
      throw error;
    }
  };
  const sweepBatchSize = 25;
  const sweepOffsets = { terminal: 0, task: 0, goal: 0 };
  const retryPendingGoalContinuations = async (): Promise<void> => {
    if (continuationLockBackoffUntil > Date.now()) {
      return;
    }
    let failed = false;
    let failure: unknown;
    const sweep = async <T>(
      lane: keyof typeof sweepOffsets,
      list: (input: { limit: number; offset: number }) => T[],
      handle: (record: T) => Promise<unknown>
    ) => {
      const rows = list({ limit: sweepBatchSize, offset: sweepOffsets[lane] });
      sweepOffsets[lane] = rows.length === sweepBatchSize ? sweepOffsets[lane] + rows.length : 0;
      for (const row of rows) {
        if (continuationLockBackoffUntil > Date.now()) break;
        try {
          await handle(row);
        } catch (error) {
          if (isSqliteDatabaseLockedError(error)) throw error;
          failed = true;
          failure = error;
        }
      }
    };
    const handleTask = async ({ taskId }: { taskId: string }) => {
      const task = deps.store.getTask(taskId);
      if (task) await maybeSendGoalTaskContinuation(task);
    };
    try {
      await sweep("terminal", input => deps.store.listNexusGoalTaskAttachmentsMissingTerminalMark(input), handleTask);
      await sweep("task", input => deps.store.listNexusGoalTaskContinuationsReady(input), handleTask);
      await sweep("goal", input => deps.store.listNexusGoalsWithPendingContinuation(input), sendPendingGoalContinuation);
      if (failed) throw failure;
      if (continuationLockBackoffUntil <= Date.now()) {
        clearContinuationLockBackoff();
      }
    } catch (error) {
      if (isSqliteDatabaseLockedError(error)) {
        noteContinuationLockBackoff("goal_continuation_sweep", error);
        return;
      }
      throw error;
    }
  };

  return {sendPendingGoalContinuation,maybeSendGoalTaskContinuation,retryPendingGoalContinuations,handleTaskPollFailure};
}
