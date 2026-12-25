import type {InvocationRef} from "../context/invocation-catalog.js";
import type { BackendKind, AgentBackendPort } from "../backends/port.js";
import type { SessionTurnOverrides } from "../backends/contract.js";
import {
  computeForkRequestHash,
  type ConversationRecord,
  type ConversationInput,
  type ForkBoundary,
  type ForkIntent,
  type ForkMode,
  type ForkResult,
  type FileRef,
  type SourceWorkTarget
} from "../storage/conversation-repository.js";
import type { SqliteStore } from "../storage/sqlite.js";
import type {AgentCaller} from "../storage/automation-provenance.js";
import type { ConversationService, SendResult } from "./service.js";
import { buildContextHandoff } from "./handoff.js";
import path from "node:path";
import {assertThreadNativeIdle,observeThreadNativeIdle} from "./native-idle.js";
import { resolveWorkTarget, WorkTargetError, type WorkTargetSelection } from "../projects/worktrees.js";

export interface CreateForkInput {
  sourceConversationId: string;
  boundary: ForkBoundary;
  intent: ForkIntent;
  actorId: string;
  clientRequestId: string;
  aiSettings?: {
    backend?: BackendKind | null;
    model?: string | null;
    reasoningEffort?: string | null;
  };
  fileRefs?: FileRef[];
  artifactIds?: string[];
  invocations?:InvocationRef[];
  target?: WorkTargetSelection;
  cwd?:string;
  caller?:AgentCaller;
  operatorCreated?:boolean;
  /** Internal event-triggered callers bind a fork to its observed execution. */
  expectedSource?:{
    workTarget:SourceWorkTarget|null;backend:BackendKind|null;sessionId:string|null;
    assertCurrent:()=>void;
  };
}

export interface CreateForkResponse {
  fork: ForkResult;
  sendStatus: "not_requested" | "accepted" | "reserved" | "uncertain" | "rejected" | "failed";
  sendResult?: SendResult;
  sendInput?: ConversationInput;
  sendError?: string;
}

/**
 * Native fork copies the whole native thread, so it is only exact for the latest boundary on the
 * backend that owns the current execution head.
 */
export function selectForkMode(input: {
  prefixCount: number;
  sourceExecutionBackend: BackendKind | null;
  targetBackend: BackendKind;
  nativeSessionForkSupported: boolean;
  boundary: ForkBoundary;
}): ForkMode {
  if (input.prefixCount === 0) {
    return "fresh";
  }
  if (
    input.sourceExecutionBackend !== null &&
    input.sourceExecutionBackend === input.targetBackend &&
    input.nativeSessionForkSupported &&
    input.boundary.kind === "latest"
  ) {
    return "native_fork";
  }
  return "context_handoff";
}

export class ConversationForkService {
  constructor(
    private readonly deps: {
      store: SqliteStore;
      service: ConversationService;
      workspaceId: string;
      agent: AgentBackendPort;
      resolveBackend: (conversationId: string) => BackendKind;
      resolveOverrides: (conversationId: string) => SessionTurnOverrides | undefined;
    }
  ) {}

  /**
   * The native thread mirrors the latest stable prefix only when nothing newer exists and no turn is
   * running; otherwise the native history would contain post-boundary or unfinished output.
   */
  private nativeForkBlocker(source: ConversationRecord, boundary: ForkBoundary): string | null {
    if (!this.deps.agent.forkThread) return "adapter_fork_unavailable";
    if (!source.executionHeadSessionId || source.executionHeadGeneration !== source.generation) {
      return "no_current_native_session";
    }
    if (boundary.kind !== "latest") return "boundary_not_latest";
    const repo = this.deps.store.conversations;
    if (boundary.expectedSeq !== repo.latestSeq(this.deps.workspaceId, source.conversationId)) {
      return "boundary_not_current";
    }
    if (repo.listRunningTurnsForConversation(this.deps.workspaceId, source.conversationId)
      .some((turn) => turn.generation === source.generation)) {
      return "source_turn_running";
    }
    return null;
  }

  async createFork(input: CreateForkInput): Promise<CreateForkResponse> {
    return this.deps.service.withThreadLock(input.sourceConversationId, () => this.createForkInternal(input));
  }

  private async createForkInternal(input: CreateForkInput): Promise<CreateForkResponse> {
    const ws = this.deps.workspaceId;
    const repo = this.deps.store.conversations;
    const source = this.deps.service.get(input.sourceConversationId);
    input.expectedSource?.assertCurrent();
    // Rejected before any native fork is attempted.
    if(source?.botRole==="home")throw new Error("bot_home_fork_unsupported");
    if(input.intent.kind!=="fork"&&input.boundary.kind!=="beforeInput")throw new Error("fork_boundary_not_input");
    if (!source) {
      throw new Error("conversation_not_found");
    }
    if(input.intent.kind==="edit"&&!input.intent.text.trim()&&
      !(input.invocations??(input.boundary.kind==="beforeInput"?repo.getMessage(ws,input.sourceConversationId,input.boundary.messageId)?.invocations:undefined))?.length)
      throw new Error("invalid_conversation_send");

    const aiSettings = input.aiSettings
      ? {
          backendKind: input.aiSettings.backend ?? null,
          model: input.aiSettings.model ?? null,
          reasoningEffort: input.aiSettings.reasoningEffort ?? null
        }
      : undefined;
    const requestFields = {
      ...(aiSettings ? { aiSettings } : {}),
      ...(input.fileRefs ? { fileRefs: input.fileRefs } : {}),
      ...(input.artifactIds ? { artifactIds: input.artifactIds } : {}),
      ...(input.invocations!==undefined?{invocations:input.invocations}:{}),
      ...(input.target?{target:input.target}:{}),
      ...(input.cwd!==undefined?{cwd:input.cwd}:{})
    };

    // A completed request replays its child even after the parent moved past the original boundary.
    const identity = {
      workspaceId: ws,
      sourceConversationId: input.sourceConversationId,
      actorId: input.actorId,
      clientRequestId: input.clientRequestId,
      requestHash: computeForkRequestHash({
        sourceGeneration: source.generation,
        boundary: input.boundary,
        intent: input.intent,
        ...requestFields,
        ...(input.caller?{caller:input.caller}:{})
      })
    };
    const replayed = repo.replayFork({ ...identity, intent: input.intent, boundary: input.boundary });
    if (replayed) {
      return this.sendAfterFork(input, replayed, this.deps.resolveBackend(replayed.conversation.conversationId));
    }

    repo.assertNoNativeForkAttempt(identity);

    const agentSource=input.caller?repo.captureAgentSource(ws,input.caller):undefined;
    const targetBackend = input.aiSettings?.backend ?? this.deps.resolveBackend(input.sourceConversationId);
    const sourceSettings = repo.getAiOverride(ws, input.sourceConversationId);
    const initialAiSettings = {
      backendKind: targetBackend,
      model: aiSettings ? aiSettings.model : sourceSettings.model,
      reasoningEffort: aiSettings ? aiSettings.reasoningEffort : sourceSettings.reasoningEffort
    };
    const capabilities = this.deps.agent.getCapabilities?.({ backend: targetBackend });
    const nativeForkSupported = Boolean(capabilities?.sessionFork);

    const sourceBinding = this.deps.store.getConversationProjectBinding({
      workspaceId: ws,
      conversationId: input.sourceConversationId
    });
    if((input.target&&!sourceBinding)||(input.cwd!==undefined&&sourceBinding))throw new WorkTargetError("work_target_invalid",400);
    const sourceCwd=sourceBinding?.workingDir??repo.getUnassignedCwd(ws,input.sourceConversationId);
    const workTarget:SourceWorkTarget|undefined=sourceBinding?resolveWorkTarget(this.deps.store,{workspaceId:ws,projectId:sourceBinding.projectId,
      ...(input.target?{selection:input.target}:{workingDir:sourceBinding.workingDir,expectedCheckoutRoot:sourceBinding.checkoutRoot??null})}):
      input.cwd!==undefined?{projectId:null,workingDir:this.deps.service.resolveUnassignedCwd(input.cwd)}:
      this.deps.service.resolveConversationWorkTarget(input.sourceConversationId);
    if(input.expectedSource){
      const expected=input.expectedSource.workTarget;
      if((expected===null)!==(workTarget===undefined)||expected&&workTarget&&
        (expected.projectId!==workTarget.projectId||expected.workingDir!==workTarget.workingDir||
          expected.checkoutRoot!==workTarget.checkoutRoot))throw new Error("automation_source_work_target_changed");
    }
    const recovery=repo.requiresRecovery(ws,source.conversationId);
    if(recovery){
      if(input.intent.kind!=="fork"||input.intent.text)throw new Error("fork_recovery_history_only");
      // A changed subdirectory of the same checkout is not isolated. Recovery
      // cannot assume that an unbound uncertain native start is stopped.
      const sourceTarget=this.deps.service.resolveConversationWorkTarget(source.conversationId);
      const sourceRoot=sourceTarget?.checkoutRoot??sourceTarget?.workingDir;
      const targetRoot=workTarget?.checkoutRoot??workTarget?.workingDir;
      const contains=(a:string,b:string)=>{const relative=path.relative(a,b);return relative===""||(!relative.startsWith(".."+path.sep)&&relative!==".."&&!path.isAbsolute(relative));};
      const isolated=Boolean(sourceRoot&&targetRoot&&!contains(sourceRoot,targetRoot)&&!contains(targetRoot,sourceRoot));
      if(!isolated){
        try{
          repo.assertNoInFlightExecution(ws,source.conversationId);
          if(repo.hasUnboundUncertainSend(ws,source.conversationId))throw new Error("unbound_native_send");
          await assertThreadNativeIdle(this.deps.store,this.deps.agent,ws,source.conversationId);
          repo.assertNoInFlightExecution(ws,source.conversationId);
        }catch{throw new Error("fork_recovery_requires_isolated_target");}
      }
    }
    const changedTarget=Boolean(workTarget&&workTarget.workingDir!==sourceCwd);
    const previewPrefix = repo.resolveForkPrefix({
      workspaceId: ws,
      conversationId: input.sourceConversationId,
      sourceGeneration: source.generation,
      boundary: input.boundary
    });

    let forkMode = selectForkMode({
      prefixCount: previewPrefix.prefixMessages.length,
      sourceExecutionBackend: source.executionHeadBackend,
      targetBackend,
      nativeSessionForkSupported: nativeForkSupported&&!recovery,
      boundary: input.boundary
    });

    let nativeBinding: { backendKind: BackendKind; backendSessionId: string; backendSessionDirectory: string | null } | undefined;
    let nativeFallbackReason: string | null = null;
    if (forkMode === "native_fork") {
      nativeFallbackReason = changedTarget?"work_target_changed":this.nativeForkBlocker(source, input.boundary);
      if(input.expectedSource&&!nativeFallbackReason){
        if(source.executionHeadBackend!==input.expectedSource.backend||source.executionHeadSessionId!==input.expectedSource.sessionId)
          nativeFallbackReason="source_execution_changed";
        else{
          let idle=false;
          try{idle=await observeThreadNativeIdle(this.deps.store,this.deps.agent,source);}catch{}
          input.expectedSource.assertCurrent();
          const current=repo.get(ws,input.sourceConversationId);
          nativeFallbackReason=!idle?"source_native_state_unconfirmed":!current||current.generation!==source.generation||
            current.executionHeadBackend!==source.executionHeadBackend||current.executionHeadSessionId!==source.executionHeadSessionId?
            "source_execution_changed":this.nativeForkBlocker(current,input.boundary);
        }
      }
      if (nativeFallbackReason) {
        // Recorded explicitly so the user can see the method changed; nothing native was attempted.
        forkMode = "context_handoff";
      } else {
        const sourceSessionId = source.executionHeadSessionId;
        if (!this.deps.agent.forkThread || !sourceSessionId) throw new Error("native_fork_unavailable");
        // Errors propagate: an unconfirmed native fork is never silently replaced by a handoff.
        repo.beginNativeForkAttempt(identity);
        let forked;
        try{
          forked=await this.deps.agent.forkThread({
            workspaceId:ws,backend:targetBackend,sourceThreadId:sourceSessionId,persistExtendedHistory:true
          });
          if(input.expectedSource){
            input.expectedSource.assertCurrent();
            if(input.boundary.kind!=="latest"||repo.latestSeq(ws,input.sourceConversationId)!==input.boundary.expectedSeq)
              throw new Error("fork_boundary_changed");
          }
        }catch(error){
          throw new Error(input.expectedSource?"automation_native_fork_unconfirmed":"native_fork_unconfirmed",{cause:error});
        }
        nativeBinding = {
          backendKind: targetBackend,
          backendSessionId: forked.threadId,
          backendSessionDirectory: forked.directory ?? null
        };
      }
    }

    const handoffMeta: Record<string, unknown> | null =
      forkMode === "context_handoff" && previewPrefix.prefixMessages.length > 0
        ? {
            ...buildContextHandoff({
              messages: previewPrefix.prefixMessages,
              sourceConversationId: input.sourceConversationId,
              boundary: input.boundary
            }).meta,
            ...(nativeFallbackReason ? { requestedForkMode: "native_fork", nativeFallbackReason } : {})
          }
        : nativeBinding
          ? { nativeSourceSessionId: source.executionHeadSessionId, backend: targetBackend }
          : null;

    const persistFork = () => {
      input.expectedSource?.assertCurrent();
      return repo.createFork({
        workspaceId: ws,
        sourceConversationId: input.sourceConversationId,
        sourceGeneration: source.generation,
        boundary: input.boundary,
        intent: input.intent,
        forkMode,
        handoffMeta,
        actorId: input.actorId,
        clientRequestId: input.clientRequestId,
        ...requestFields,
        ...(agentSource?{agentSource}:{}),
        operatorCreated:input.operatorCreated===true,
        initialAiSettings,
        ...(workTarget?{workTarget}:{}),
        ...(nativeBinding ? { nativeBinding } : {})
      });
    };
    let forkResult: ForkResult;
    try {
      forkResult = persistFork();
    } catch (error) {
      if (nativeBinding) throw new Error(input.expectedSource?"automation_native_fork_unconfirmed":"native_fork_unconfirmed",{cause:error});
      throw error;
    }
    return this.sendAfterFork(input, forkResult, targetBackend);
  }

  private async sendAfterFork(input: CreateForkInput, forkResult: ForkResult, targetBackend: BackendKind): Promise<CreateForkResponse> {
    // A fork carrying text asks its first question in the new branch.
    if (input.intent.kind === "fork" && !input.intent.text) {
      return {
        fork: forkResult,
        sendStatus: "not_requested"
      };
    }

    const original=forkResult.sourceInput;
    const messageText=input.intent.kind!=="retry"?input.intent.text??"":forkResult.retryText??"";
    const sendInput:ConversationInput={text:messageText,fileRefs:input.fileRefs??original?.fileRefs??[],
      artifactIds:input.artifactIds??original?.artifactIds??[],
      invocations:input.invocations??original?.invocations??[]};
    if (!messageText.trim()&&!sendInput.invocations?.length) {
      return {
        fork: forkResult,
        sendStatus: "failed",
        sendInput,
        sendError: "retry_target_input_empty"
      };
    }

    // The send keeps its own idempotency: a replayed fork restores the original send result.
    const sendRequestId = `${input.clientRequestId}:send`;
    const childId = forkResult.conversation.conversationId;
    // The fork receipt binds the request fields; replay the child send without resolving mutable files again.
    const receipt=this.deps.service.getSendRequestResult(childId,input.actorId,sendRequestId);
    if(receipt)return {fork:forkResult,sendStatus:receipt.status,sendResult:receipt,sendInput};
    try {
      if(!input.fileRefs&&sendInput.fileRefs.length&&original?.sourceWorkTarget){
        const old=original.sourceWorkTarget,current=this.deps.service.resolveConversationWorkTarget(childId);
        if(!current||old.projectId!==current.projectId||
          (old.projectId===null?old.workingDir!==current.workingDir:old.checkoutRoot!==current.checkoutRoot&&Boolean(old.checkoutRoot)))
          throw new Error("file_ref_work_target_conflict");
      }
      const overrides = this.deps.resolveOverrides(childId);
      const sendResult = await this.deps.service.send({
        conversationId: childId,
        actorId: input.actorId,
        clientRequestId: sendRequestId,
        origin: forkResult.agentSource?"system":"human",
        ...(forkResult.agentSource?{agentSource:forkResult.agentSource}:{}),
        inputKey: `fork:${sendRequestId}`,
        message: messageText,
        backend: targetBackend,
        ...(overrides ? { overrides } : {}),
        fileRefs:sendInput.fileRefs,
        artifactIds:sendInput.artifactIds,
        ...(sendInput.invocations?.length?{invocations:sendInput.invocations}:{}),
      });
      return {
        fork: forkResult,
        sendStatus: sendResult.status,
        sendInput,
        sendResult
      };
    } catch (error) {
      const durable = this.deps.service.getSendRequest(childId, input.actorId, sendRequestId);
      return {
        fork: forkResult,
        sendStatus: durable?.status === "uncertain" ? "uncertain" : "failed",
        sendInput,
        sendError: error instanceof Error ? error.message : String(error)
      };
    }
  }
}

export type { ConversationRecord };
