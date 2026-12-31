import { AntigravityPolicyError, assertAntigravityInput } from "../backends/antigravity/policy.js";
import { performance } from "node:perf_hooks";
import { BackendMessageNotSentError,BackendSessionUnavailableError,BackendTurnConflictError } from "../backends/send-error.js";
import type { AgentBackendPort, BackendKind } from "../backends/port.js";
import type { SessionTurnOverrides } from "../backends/contract.js";
import { APP_WORKSPACE_ID as WORKSPACE_ID } from "../config/workspace.js";
import type { SqliteStore } from "../storage/sqlite.js";
import { buildContextHandoff, composeBackendPromptWithHandoff, type TurnHandoff } from "./handoff.js";
import type { ForwardMessageInput, ForwardResult } from "./service.js";

const BACKEND_FORWARD_TIMING_WARN_MS = 500;
type SessionBinding = { threadId: string; directory?: string };

/**
 * Owns backend turn start, steering races and stale session recovery.
 * Transport adapters share this forwarding policy without owning backend state.
 */
export function createBackendConversationForwarder(deps: {
  store: SqliteStore;
  appServerClient: AgentBackendPort;
  resolveBackendForConversation: (input: {
    conversationId: string;
    requestedBackend?: BackendKind;
  }) => BackendKind;
  getExistingBackendSessionForConversation: (input: {
    conversationId: string;
    backend: BackendKind;
  }) => SessionBinding | null;
  hasCompleteBackendSessionBinding: (input: {
    backend: BackendKind;
    binding: SessionBinding | null;
  }) => boolean;
  isRecoverableBackendSessionError: (input: { backendKind: BackendKind; error: unknown }) => boolean;
  resolveBotHomeToolOverrides?: (input: {
    botId: string;
    conversationId: string;
    backend: BackendKind;
  }) => Pick<SessionTurnOverrides, "botHome" | "mcp" | "skills" | "opencodePermissions"> | undefined;
  scheduleMonitoringTurnExecution: (input: {
    conversationId: string;
    threadId: string;
    turnId: string;
    backend: BackendKind;
    requestedBackend?: BackendKind;
    overrides?: SessionTurnOverrides;
  }) => void;
  logSystemEvent: (eventType: string, action: string, payload: Record<string, unknown>) => void;
}) {
  const {
    resolveBackendForConversation,
    getExistingBackendSessionForConversation,
    hasCompleteBackendSessionBinding,
    isRecoverableBackendSessionError,
    scheduleMonitoringTurnExecution,
    logSystemEvent
  } = deps;

  const forwardMessageWithSteer = async (input: ForwardMessageInput): Promise<ForwardResult> => {
    let messageDispatchAttempted = false;
    try {
    const startedAt = performance.now();
    const stageTimings: Array<{ stage: string; durationMs: number }> = [];
    const recordStage = (stage: string, stageStartedAt: number): void => {
      stageTimings.push({
        stage,
        durationMs: Number((performance.now() - stageStartedAt).toFixed(1))
      });
    };
    const emitTimingLog = (input: {
      conversationId: string;
      backend: BackendKind;
      outcome: "start" | "steer" | "error";
      threadId?: string;
      errorMessage?: string;
    }): void => {
      const totalMs = Number((performance.now() - startedAt).toFixed(1));
      if (totalMs < BACKEND_FORWARD_TIMING_WARN_MS && !input.errorMessage) {
        return;
      }
      console.warn(
        JSON.stringify({
          tag: "nexus.backend_forward_timing",
          conversationId: input.conversationId,
          backend: input.backend,
          outcome: input.outcome,
          ...(input.threadId ? { threadId: input.threadId } : {}),
          totalMs,
          stages: stageTimings,
          ...(input.errorMessage ? { errorMessage: input.errorMessage } : {})
        })
      );
    };
    const backendSupportsTurnSteer = (backend: BackendKind): boolean =>
      deps.appServerClient.getCapabilities?.({ backend })?.turnSteer ?? (backend === "codex" || backend === "claude");
    const isThreadRecoverable = (error: unknown): boolean =>
      isRecoverableBackendSessionError({
        backendKind: resolvedBackend,
        error
      });
    const isSteerRecoverable = (error: unknown): boolean =>
      error instanceof BackendTurnConflictError && error.reason === "inactive";
    const isActiveTurnExistsError = (error: unknown): boolean =>
      (error instanceof AntigravityPolicyError && error.reason === "busy") ||
      (error instanceof BackendTurnConflictError && error.reason === "busy");
    const requireRecovery=(cause?:unknown):never=>{
      const current=deps.store.conversations.get(WORKSPACE_ID,input.conversationId);
      if(current)deps.store.conversations.markNativeSessionUnavailable(WORKSPACE_ID,input.conversationId,current.generation);
      throw new BackendMessageNotSentError("conversation_recovery_required",{cause});
    };

    const resolvedBackend = resolveBackendForConversation({
      conversationId: input.conversationId,
      ...(input.backend ? { requestedBackend: input.backend } : {}),
    });
    if (resolvedBackend === "antigravity") assertAntigravityInput({ ...input, workspaceId: WORKSPACE_ID });
    if (input.codexSkill && resolvedBackend !== "codex") throw new BackendMessageNotSentError("explicit Codex Skill requires Codex");
    if ((input.overrides?.sandboxMode || input.overrides?.approvalPolicy) &&
        deps.appServerClient.getCapabilities?.({ backend: resolvedBackend })?.perTurnPermissions === false) {
      throw new BackendMessageNotSentError(`${resolvedBackend} backend does not support per-turn permission overrides`);
    }
    let existing = getExistingBackendSessionForConversation({
      conversationId: input.conversationId,
      backend: resolvedBackend
    });
    // Execution head safety (A -> B -> A) & fork handoff:
    // Never silently reuse an older session for backend A if backend B executed more recently.
    let effectiveMessage = input.message;
    let transferredHandoff:TurnHandoff|undefined;
    const currentConversation = deps.store.conversations.get(WORKSPACE_ID, input.conversationId);
    // Home tool profiles apply strictly to Bot Home turns; Work Threads and ordinary Threads never inherit them.
    let botHomeOverrides: ReturnType<NonNullable<typeof deps.resolveBotHomeToolOverrides>>;
    try {
      botHomeOverrides = currentConversation?.botRole === "home" && currentConversation.botId
        ? deps.resolveBotHomeToolOverrides?.({
            botId: currentConversation.botId,
            conversationId: input.conversationId,
            backend: resolvedBackend
          })
        : undefined;
    } catch (error) {
      // Sending without the Bot's restrictions would silently widen its tools.
      throw new BackendMessageNotSentError(error instanceof Error ? error.message : String(error), {cause:error});
    }
    const effectiveOverrides: SessionTurnOverrides | undefined = botHomeOverrides
      ? {
          ...input.overrides,
          ...(botHomeOverrides.botHome ? { botHome: botHomeOverrides.botHome } : {}),
          ...(botHomeOverrides.mcp && !input.overrides?.mcp ? { mcp: botHomeOverrides.mcp } : {}),
          ...(botHomeOverrides.skills && !input.overrides?.skills ? { skills: botHomeOverrides.skills } : {}),
          ...(botHomeOverrides.opencodePermissions && !input.overrides?.opencodePermissions
            ? { opencodePermissions: botHomeOverrides.opencodePermissions }
            : {})
        }
      : input.overrides;
    const headMismatch =
      currentConversation !== null &&
      currentConversation.executionHeadBackend !== null &&
      currentConversation.executionHeadGeneration === currentConversation.generation &&
      currentConversation.executionHeadBackend !== resolvedBackend;

    if(currentConversation?.nativeSessionUnavailable)requireRecovery();
    if(!headMismatch && ((existing && !hasCompleteBackendSessionBinding({backend:resolvedBackend,binding:existing})) ||
      (currentConversation?.executionHeadBackend===resolvedBackend && currentConversation.executionHeadSessionId!==existing?.threadId))) {
      requireRecovery();
    }

    const committedHistory = (generation:number) =>
      deps.store.conversations.listContextMessages(WORKSPACE_ID,input.conversationId,currentConversation?.contextStartGeneration??generation,generation);

    if (headMismatch) {
      // Steer targets the running native turn; it cannot move to another backend.
      if (input.intent === "steer") {
        throw new BackendMessageNotSentError("steer_backend_mismatch");
      }
      // Never run two backends concurrently for one conversation: the old head must be idle first.
      const oldBackend = currentConversation.executionHeadBackend;
      const oldSessionId = currentConversation.executionHeadSessionId;
      const headGeneration = currentConversation.generation;
      const recordedRunning = deps.store.conversations
        .listRunningTurnsForConversation(WORKSPACE_ID, input.conversationId)
        .some((turn) => turn.generation === headGeneration && turn.backendKind !== resolvedBackend);
      let oldHeadRunning = recordedRunning;
      if (oldBackend && oldSessionId && (deps.appServerClient.getThreadRunState || deps.appServerClient.getActiveTurn)) {
        try {
          const reference={threadId:oldSessionId,workspaceId:WORKSPACE_ID,backend:oldBackend};
          if(deps.appServerClient.getThreadRunState){
            const state=await deps.appServerClient.getThreadRunState(reference);
            oldHeadRunning=state.running||Boolean(state.compacting);
          }else oldHeadRunning=(await deps.appServerClient.getActiveTurn!(reference))!==null;
        } catch(error) {
          if(error instanceof BackendSessionUnavailableError || isRecoverableBackendSessionError({backendKind:oldBackend,error}))requireRecovery(error);
          throw new BackendMessageNotSentError("backend_state_unavailable",{cause:error});
        }
      }
      if (oldHeadRunning) {
        throw new BackendMessageNotSentError("conversation_running");
      }
      if (existing) {
        deps.appServerClient.clearConversationBinding?.({
          workspaceId: WORKSPACE_ID,
          conversationId: input.conversationId,
          backend: resolvedBackend
        });
        deps.store.deleteBackendSession({
          workspaceId: WORKSPACE_ID,
          conversationId: input.conversationId,
          backendKind: resolvedBackend
        });
        existing = null;
      }
      const priorMessages = committedHistory(currentConversation.generation);
      const handoff = buildContextHandoff({
        messages: priorMessages,
        sourceConversationId: input.conversationId
      });
      if (handoff.handoffText) {
        effectiveMessage = composeBackendPromptWithHandoff(handoff.handoffText, input.message);
        transferredHandoff={sourceConversationId:input.conversationId,sourceGeneration:currentConversation.generation,
          sourceStartGeneration:currentConversation.contextStartGeneration,boundarySeq:deps.store.conversations.latestSeq(WORKSPACE_ID,input.conversationId),fromBackend:oldBackend,
          meta:handoff.meta,selection:handoff.selection};
      }
      logSystemEvent(
        "conversation.backend_handoff_prepared",
        "conversation_backend_handoff_prepared",
        {
          conversationId: input.conversationId,
          fromBackend: currentConversation.executionHeadBackend,
          toBackend: resolvedBackend,
          fidelity: handoff.meta.fidelity,
          includedMessages: handoff.meta.includedMessages,
          omittedMessages: handoff.meta.omittedMessages
        }
      );
    } else if (
      !existing &&
      currentConversation !== null &&
      currentConversation.executionHeadBackend === null &&
      (currentConversation.parentConversationId!==null || currentConversation.contextStartGeneration<currentConversation.generation)
    ) {
      // First turn on a history fork or a pre-existing retained context: transfer only committed history.
      const inheritedMessages = committedHistory(currentConversation.generation);
      const handoff = buildContextHandoff({
        messages: inheritedMessages,
        sourceConversationId: input.conversationId
      });
      if (handoff.handoffText) {
        effectiveMessage = composeBackendPromptWithHandoff(handoff.handoffText, input.message);
        // Record the actual child membership revision and boundary. Parent lineage is already stored on the child.
        transferredHandoff={sourceConversationId:input.conversationId,sourceGeneration:currentConversation.generation,
          sourceStartGeneration:currentConversation.contextStartGeneration,boundarySeq:deps.store.conversations.latestSeq(WORKSPACE_ID,input.conversationId),fromBackend:null,
          meta:handoff.meta,selection:handoff.selection};
      }
    }

    if (!input.requireStart && backendSupportsTurnSteer(resolvedBackend) && existing && deps.appServerClient.getActiveTurn && deps.appServerClient.steerTurn) {
      try {
        const activeTurnProbeStartedAt = performance.now();
        const active = await deps.appServerClient.getActiveTurn({ threadId: existing.threadId, workspaceId: WORKSPACE_ID, backend: resolvedBackend });
        recordStage("get_active_turn", activeTurnProbeStartedAt);
        if (active) {
          if (input.overrides?.sandboxMode || input.overrides?.approvalPolicy) {
            throw new BackendMessageNotSentError("cannot change permissions while a turn is active");
          }
          const steerStartedAt = performance.now();
          input.beforeDispatch?.();
          messageDispatchAttempted = true;
          const steered = await deps.appServerClient.steerTurn({
            workspaceId: WORKSPACE_ID,
            backend: resolvedBackend,
            threadId: existing.threadId,
            turnId: active.turnId,
            message: input.message,
            ...(input.codexSkill ? { codexSkill: input.codexSkill } : {}),
            ...(input.beforeDispatch ? { beforeDispatch: input.beforeDispatch } : {}),
            ...(resolvedBackend === "antigravity" ? {
              ...(input.origin ? { origin: input.origin } : {}),
              ...(input.localAttachments?.length ? { localAttachments: input.localAttachments } : {}),
              ...(effectiveOverrides ? { overrides: effectiveOverrides } : {})
            } : {})
          });
          recordStage("steer_turn", steerStartedAt);
          scheduleMonitoringTurnExecution({
            conversationId: input.conversationId,
            threadId: existing.threadId,
            turnId: steered.turnId,
            backend: resolvedBackend,
            ...(input.backend ? { requestedBackend: input.backend } : {}),
            ...(effectiveOverrides ? { overrides: effectiveOverrides } : {})
          });
          emitTimingLog({
            conversationId: input.conversationId,
            backend: resolvedBackend,
            outcome: "steer",
            threadId: existing.threadId
          });
          return { threadId: existing.threadId, turnId: steered.turnId, mode: "steer", backend: resolvedBackend };
        }
      } catch (error) {
        if (isSteerRecoverable(error) && input.intent !== "steer") {
          // The adapter proved the first input was not accepted.
          messageDispatchAttempted = false;
          const message = error instanceof Error ? error.message : "no active turn to steer";
          logSystemEvent(
            "backend.steer_race_recovered",
            "backend_steer_race_recovered",
            { backend: resolvedBackend, conversationId: input.conversationId, threadId: existing.threadId, message }
          );
        } else if(error instanceof BackendSessionUnavailableError || (!messageDispatchAttempted && isThreadRecoverable(error))){
          requireRecovery(error);
        } else {
          throw error;
        }
      }
    }

    if(input.intent==="steer"){
      if(!backendSupportsTurnSteer(resolvedBackend))throw new BackendMessageNotSentError("steer_not_supported");
      throw new BackendTurnConflictError("inactive");
    }

    if (existing && resolvedBackend !== "antigravity") {
      try {
        const resumeStartedAt = performance.now();
        await deps.appServerClient.resumeConversation({
          workspaceId: WORKSPACE_ID,
          conversationId: input.conversationId,
          backend: resolvedBackend,
          ...(effectiveOverrides ? { overrides: effectiveOverrides } : {})
        });
        recordStage("resume_conversation", resumeStartedAt);
      } catch(error) {
        if(error instanceof BackendSessionUnavailableError || isThreadRecoverable(error))requireRecovery(error);
        throw new BackendMessageNotSentError("backend_state_unavailable",{cause:error});
      }
    }

    try {
      const sendStartedAt = performance.now();
      input.beforeDispatch?.();
      messageDispatchAttempted = true;
      const started = await deps.appServerClient.sendUserMessage({
        workspaceId: WORKSPACE_ID,
        conversationId: input.conversationId,
        message: effectiveMessage,
        ...(input.localAttachments && input.localAttachments.length > 0 ? { localAttachments: input.localAttachments } : {}),
        ...(input.codexSkill ? { codexSkill: input.codexSkill } : {}),
        ...(input.origin ? { origin: input.origin } : {}),
        ...(effectiveOverrides ? { overrides: effectiveOverrides } : {}),
        backend: resolvedBackend,
        ...(input.requireStart ? { requireStart: true } : {}),
        ...(input.beforeDispatch ? { beforeDispatch: input.beforeDispatch } : {})
      });
      recordStage("send_user_message", sendStartedAt);
      scheduleMonitoringTurnExecution({
        conversationId: input.conversationId,
        threadId: started.threadId,
        turnId: started.turnId,
        backend: resolvedBackend,
        ...(input.backend ? { requestedBackend: input.backend } : {}),
        ...(effectiveOverrides ? { overrides: effectiveOverrides } : {})
      });
      emitTimingLog({
        conversationId: input.conversationId,
        backend: resolvedBackend,
        outcome: "start",
        threadId: started.threadId
      });
      return { threadId: started.threadId, turnId: started.turnId, mode: "start", backend: resolvedBackend,
        ...(transferredHandoff?{handoff:transferredHandoff}:{}) };
    } catch (error) {
      if (
        !input.requireStart &&
        !input.overrides?.sandboxMode && !input.overrides?.approvalPolicy &&
        backendSupportsTurnSteer(resolvedBackend) &&
        existing &&
        isActiveTurnExistsError(error) &&
        deps.appServerClient.getActiveTurn &&
        deps.appServerClient.steerTurn
      ) {
        messageDispatchAttempted = false;
        const activeTurnConflictProbeStartedAt = performance.now();
        const active = await deps.appServerClient.getActiveTurn({ threadId: existing.threadId, workspaceId: WORKSPACE_ID, backend: resolvedBackend });
        recordStage("get_active_turn_after_start_conflict", activeTurnConflictProbeStartedAt);
        if (active) {
          const conflictSteerStartedAt = performance.now();
          input.beforeDispatch?.();
          messageDispatchAttempted = true;
          const steered = await deps.appServerClient.steerTurn({
            workspaceId: WORKSPACE_ID,
            backend: resolvedBackend,
            threadId: existing.threadId,
            turnId: active.turnId,
            message: input.message,
            ...(input.codexSkill ? { codexSkill: input.codexSkill } : {}),
            ...(input.beforeDispatch ? { beforeDispatch: input.beforeDispatch } : {}),
            ...(resolvedBackend === "antigravity" ? {
              ...(input.origin ? { origin: input.origin } : {}),
              ...(input.localAttachments?.length ? { localAttachments: input.localAttachments } : {}),
              ...(effectiveOverrides ? { overrides: effectiveOverrides } : {})
            } : {})
          });
          recordStage("steer_turn_after_start_conflict", conflictSteerStartedAt);
          logSystemEvent(
            "backend.steer_race_recovered",
            "backend_steer_race_recovered",
            { backend: resolvedBackend, conversationId: input.conversationId, threadId: existing.threadId, stage: "start_conflict", message: error instanceof Error ? error.message : "active turn already running" }
          );
          scheduleMonitoringTurnExecution({
            conversationId: input.conversationId,
            threadId: existing.threadId,
            turnId: steered.turnId,
            backend: resolvedBackend,
            ...(input.backend ? { requestedBackend: input.backend } : {}),
            ...(effectiveOverrides ? { overrides: effectiveOverrides } : {})
          });
          emitTimingLog({
            conversationId: input.conversationId,
            backend: resolvedBackend,
            outcome: "steer",
            threadId: existing.threadId
          });
          return { threadId: existing.threadId, turnId: steered.turnId, mode: "steer", backend: resolvedBackend };
        }
      }
      if(error instanceof BackendSessionUnavailableError)requireRecovery(error);
      emitTimingLog({
        conversationId: input.conversationId,
        backend: resolvedBackend,
        outcome: "error",
        ...(existing?.threadId ? { threadId: existing.threadId } : {}),
        errorMessage: error instanceof Error ? error.message : "unknown error"
      });
      throw error;
    }
    } catch (error) {
      if (!messageDispatchAttempted && !(error instanceof BackendMessageNotSentError)) {
        throw new BackendMessageNotSentError(error instanceof Error ? error.message : String(error), { cause: error });
      }
      throw error;
    }
  };

  return forwardMessageWithSteer;
}
