import type {AgentBackendPort,BackendKind} from "../backends/port.js";
import type {ApprovalManager} from "../approval/manager.js";
import type {SqliteStore} from "../storage/sqlite.js";
import type {EventBus} from "../core/event-bus.js";
import {classifyApprovalSubmitError} from "../approval/submit-error.js";
import {decisionOf,readApprovalCapabilities,type ApprovalAction} from "../approval/capabilities.js";

export type InteractionDecision=
  | {kind:"approval";decision:"accept"|"decline";action?:ApprovalAction|undefined;message?:string|undefined}
  | {kind:"question";decision:"answer"|"cancel";expectedRevision:number;answers?:string[][]|undefined};

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Canonical interaction owner. A request is scoped to its recorded Thread
 * and native session before the durable forwarding claim. Network failures
 * preserve uncertainty rather than inventing a successful answer. */
export function createConversationInteractions(deps:{
  store:SqliteStore;workspaceId:string;agent:AgentBackendPort;approvalManager:ApprovalManager;
  eventBus:EventBus;notifyChanged:()=>void;
  logSystemEvent:(eventType:string,action:string,payload:Record<string,unknown>)=>void;
}){
  const ws=deps.workspaceId,repo=deps.store.conversations;
  const {logSystemEvent}=deps;
  const applyApprovalDecision = async (
    requestKey: string,
    decision: "accept" | "decline",
    source: "ui" | "system",
    answer: {action?:ApprovalAction;message?:string} = {}
  ): Promise<{ statusCode: number; body: Record<string, unknown> }> => {
    const claimed = deps.approvalManager.beginForwarding(requestKey, decision);
    if (!claimed) {
      const current = deps.store.getApprovalByRequestKey(requestKey);
      if (!current) {
        return { statusCode: 404, body: { error: "approval_not_found" } };
      }
      if (current.status === "accepted" || current.status === "declined") {
        return { statusCode: 200, body: { status: current.status } };
      }
      if (current.status === "expired" || current.status === "pending") {
        return { statusCode: 410, body: { error: "approval_expired" } };
      }
      if (current.status === "orphaned") {
        return { statusCode: 409, body: { error: "approval_context_lost" } };
      }
      if (current.status === "uncertain") {
        return { statusCode: 409, body: { error: "approval_resolution_uncertain" } };
      }
      if (current.status === "forwarding") {
        return { statusCode: 202, body: { status: "forwarding" } };
      }
      if (current.status === "timing_out") {
        return { statusCode: 202, body: { status: "timing_out" } };
      }
      return { statusCode: 409, body: { error: "approval is not pending" } };
    }

    try {
      await deps.agent.submitApproval({ requestKey, decision, ...answer });
    } catch (error) {
      // The native acknowledgement may have arrived before the HTTP response failed.
      const settled=deps.store.getApprovalByRequestKey(requestKey);
      if(settled?.status===(decision==="accept"?"accepted":"declined"))
        return {statusCode:200,body:{status:settled.status}};
      const {status, errorCode} = classifyApprovalSubmitError(error);
      const updated = deps.approvalManager.failForwarding(requestKey, status);
      if (updated) deps.eventBus.publish({ type: "approvals_changed", payload: { action: status } });
      logSystemEvent(
        status === "orphaned" ? "approval.context_lost" : "approval.resolution_uncertain",
        errorCode,
        { requestKey, decision, updated }
      );
      return { statusCode: status === "orphaned" ? 409 : 503, body: { error: errorCode } };
    }

    const updated = deps.approvalManager.finishForwarding(requestKey, decision);
    if (!updated) {
      const current = deps.store.getApprovalByRequestKey(requestKey);
      if (current && (current.status === "accepted" || current.status === "declined")) {
        return { statusCode: 200, body: { status: current.status } };
      }
      return { statusCode: 409, body: { error: "approval state changed before commit" } };
    }

    deps.store.addEventLog({
      workspaceId: ws,
      source,
      eventType: decision === "accept" ? "approval.accepted" : "approval.declined",
      payloadJson: JSON.stringify({ requestKey })
    });
    deps.eventBus.publish({ type: "approvals_changed", payload: { action: decision === "accept" ? "accepted" : "declined" } });
    deps.eventBus.publish({ type: "logs_changed", payload: { source, action: decision === "accept" ? "approval_accepted" : "approval_declined" } });
    return { statusCode: 200, body: { status: decision === "accept" ? "accepted" : "declined" } };
  };


  const refreshQuestions=async (id:string,interruptedOnly=false):Promise<Partial<Record<BackendKind,Awaited<ReturnType<NonNullable<AgentBackendPort["listPendingQuestions"]>>>>>> => {
    const fetched:Partial<Record<BackendKind,Awaited<ReturnType<NonNullable<AgentBackendPort["listPendingQuestions"]>>>>>={};
    if(repo.get(ws,id)?.executionClosedAt)return fetched;
    // Pending question content and partial answers remain visible if the backend is offline.
    for (const backend of deps.agent.listConfiguredBackends?.() ?? [deps.agent.kind ?? "opencode"] as BackendKind[]) {
      try {
        if(!deps.agent.listPendingQuestions)continue;
        const thread=repo.get(ws,id);
        // Snapshot exact, interrupted session owners before reading the native list.
        // Absence alone (including a lost reply) is never a resolution.
        const candidates=thread?repo.listQuestions(ws,id,thread.generation,0).flatMap(question=>{
          if(question.status!=="open"||question.backendKind!==backend||question.generation!==thread.generation)return [];
          const turn=repo.findTurn(ws,backend,question.backendSessionId);
          return turn?.status==="interrupted"&&turn.conversationId===id&&turn.generation===thread.generation
            ?[{question,turn}]:[];
        }):[];
        if(interruptedOnly&&!candidates.length)continue;
        const questions=await deps.agent.listPendingQuestions({backend});
        fetched[backend]=questions;
        for(const {question,turn} of candidates){
          if(questions.some(native=>native.id===question.requestId&&native.threadId===question.backendSessionId))continue;
          // The provider must actually be idle, not disconnected or running an unobserved turn.
          if(!deps.agent.getThreadRunState)continue;
          const native=await deps.agent.getThreadRunState({threadId:question.backendSessionId,workspaceId:ws,backend});
          if(native.running)continue;
          if(repo.cancelInterruptedQuestion({workspaceId:ws,conversationId:id,requestId:question.requestId,
            backendKind:backend,backendSessionId:question.backendSessionId,turnId:turn.turnId,
            generation:turn.generation,expectedRevision:question.revision}))deps.notifyChanged();
        }
        for (const question of questions) {
          const found=repo.resolveByBackendSession(ws,backend,question.threadId);
          if (found?.conversationId!==id) continue;
          repo.ensureQuestion({workspaceId:ws,conversationId:id,requestId:question.id,
            backendKind:backend,backendSessionId:question.threadId,prompts:question.prompts});
          repo.reopenUncertainQuestion({workspaceId:ws,conversationId:id,requestId:question.id,
            backendKind:backend,backendSessionId:question.threadId,prompts:question.prompts});
        }
      } catch {
        // Reads use durable question state even when the provider is disconnected.
      }
    }
    return fetched;
  };

  const resolve=async(id:string,requestId:string,action:InteractionDecision):Promise<{statusCode:number;body:Record<string,unknown>}>=>{
    const thread=repo.get(ws,id);
    if(!thread)return {statusCode:404,body:{error:"conversation_not_found"}};
    if(thread.executionClosedAt)return {statusCode:409,body:{error:"conversation_execution_closed"}};
    if (action.kind==="approval") {
      const record=repo.getConversationApproval(ws,id,requestId);
      if(!record)return {statusCode:404,body:{error:"interaction_not_found"}};
      if(record.generation!==repo.get(ws,id)!.generation && !["accepted","declined","expired","orphaned"].includes(record.status))
        return {statusCode:409,body:{error:"interaction_generation_conflict"}};
      const capabilities=readApprovalCapabilities(record.payloadJson),chosen=action.action??action.decision;
      if(!capabilities.actions.includes(chosen)||decisionOf(chosen)!==action.decision||
          action.message!==undefined&&(!capabilities.message||chosen!=="decline"))
        return {statusCode:400,body:{error:"approval_action_unsupported"}};
      const result=await applyApprovalDecision(requestId,action.decision,"ui",{
        ...(action.action?{action:action.action}:{}),...(action.message?{message:action.message}:{})});
      if (result.statusCode===200) deps.notifyChanged();
      return result;
    }
    if (!deps.agent.listPendingQuestions || (!deps.agent.replyQuestion && action.decision==="answer") ||
        (!deps.agent.rejectQuestion && action.decision==="cancel")) {
      return {statusCode:501,body:{error:"question_resolution_not_supported"}};
    }
    const refreshed=await refreshQuestions(id);
    const stored=repo.getQuestion(ws,id,requestId);
    if (!stored) return {statusCode:404,body:{error:"interaction_not_found"}};
    if(stored.generation!==repo.get(ws,id)?.generation || stored.status!=="open")return {statusCode:409,body:{error:"question_revision_conflict"}};
    const backend=stored.backendKind;
    const pending=refreshed[backend]??await deps.agent.listPendingQuestions({backend});
    const target=pending.find((question)=>question.id===requestId&&question.threadId===stored.backendSessionId&&
      repo.resolveByBackendSession(ws,backend,question.threadId)?.conversationId===id);
    if (!target) return {statusCode:404,body:{error:"interaction_not_found"}};
    repo.ensureQuestion({workspaceId:ws,conversationId:id,requestId,
      backendKind:backend,backendSessionId:target.threadId,prompts:target.prompts});
    const original=repo.getQuestion(ws,id,requestId);
    if (!original || original.backendSessionId!==target.threadId || original.backendKind!==backend || canonicalJson(original.prompts)!==canonicalJson(target.prompts)) {
      return {statusCode:409,body:{error:"question_changed"}};
    }
    const answers=action.decision==="answer" ? action.answers ?? [] : [];
    if (action.decision==="answer") {
      if (answers.length!==target.prompts.length || answers.some((selected,index)=>{
        const prompt=target.prompts[index]!;
        return selected.length===0 || (!prompt.multiple && selected.length!==1) ||
          selected.some((value)=>!prompt.options.some((opt)=>opt.label===value) && !prompt.custom) ||
          new Set(selected).size!==selected.length;
      })) return {statusCode:400,body:{error:"question_answers_invalid"}};
    }
    try {
      repo.claimQuestionReply({workspaceId:ws,conversationId:id,requestId,
        expectedRevision:action.expectedRevision,answers});
    } catch(error){return {statusCode:409,body:{error:"question_revision_conflict"}};}
    try {
      const ok=action.decision==="answer"
        ? await deps.agent.replyQuestion!({backend,requestId,answers})
        : await deps.agent.rejectQuestion!({backend,requestId});
      if (!ok) throw new Error("backend_question_resolution_unconfirmed");
      repo.finishQuestionReply({workspaceId:ws,conversationId:id,requestId,
        status:action.decision==="answer"?"resolved":"cancelled"});
      deps.notifyChanged();
      return {statusCode:200,body:{status:action.decision==="answer"?"resolved":"cancelled"}};
    } catch {
      const settled=repo.getQuestion(ws,id,requestId);
      if(settled?.generation===original.generation&&settled.status===(action.decision==="answer"?"resolved":"cancelled")&&
        JSON.stringify(settled.answers)===JSON.stringify(answers))
        return {statusCode:200,body:{status:settled.status}};
      repo.finishQuestionReply({workspaceId:ws,conversationId:id,requestId,status:"uncertain"});
      deps.notifyChanged();
      return {statusCode:503,body:{error:"backend_question_resolution_uncertain"}};
    }

  };
  return {refreshQuestions,resolve};
}
