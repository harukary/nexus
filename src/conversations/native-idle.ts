import {BackendSessionUnavailableError} from "../backends/send-error.js";
import {BACKEND_KINDS,type BackendKind} from "../backends/contract.js";
import type {AgentBackendPort} from "../backends/port.js";
import type {SqliteStore} from "../storage/sqlite.js";
import type {ConversationRecord} from "../storage/conversation-repository.js";

/** Idle is positive native evidence, not a missing turn or a stale DB event.
 * Queue dispatch and Browser maintenance use the same observation. */
export async function observeThreadNativeIdle(store:SqliteStore,agent:Pick<AgentBackendPort,"getThreadRunState"|"listPendingQuestions"|"getCapabilities">,thread:ConversationRecord):Promise<boolean>{
  const {workspaceId,conversationId}=thread;
  const sessions=new Map<string,{backend:BackendKind;threadId:string;workspaceId:string}>();
  for(const turn of store.conversations.listUnsettledTurnsForConversation(workspaceId,conversationId)){
    sessions.set(turn.backendKind+":"+turn.backendSessionId,{backend:turn.backendKind,threadId:turn.backendSessionId,workspaceId});
  }
  // Legacy Threads may have a binding without a recorded execution head.
  if(!thread.executionHeadBackend||!thread.executionHeadSessionId)for(const backend of BACKEND_KINDS){
    const binding=store.getBackendSession({workspaceId,conversationId,backendKind:backend});
    if(binding)sessions.set(backend+":"+binding.backendSessionId,{backend,threadId:binding.backendSessionId,workspaceId});
  }
  if(thread.executionHeadBackend&&thread.executionHeadSessionId)
    sessions.set(thread.executionHeadBackend+":"+thread.executionHeadSessionId,{backend:thread.executionHeadBackend,threadId:thread.executionHeadSessionId,workspaceId});
  if(sessions.size&&!agent.getThreadRunState)throw new Error("backend_state_unavailable");
  for(const session of sessions.values()){
    const state=await agent.getThreadRunState!(session);
    if(state.running||state.compacting)return false;
    // The composite exposes question operations even for providers without
    // that capability. Unsupported is different from a failed observation.
    const supportsQuestions=agent.getCapabilities?.({backend:session.backend})?.requestUserInput;
    if(supportsQuestions===false)continue;
    if(!agent.listPendingQuestions){
      if(supportsQuestions===true)throw new Error("backend_questions_unavailable");
      continue;
    }
    const pending=await agent.listPendingQuestions({backend:session.backend});
    if(pending.some(question=>question.threadId===session.threadId))return false;
  }
  return true;
}

/** Explicit abandonment and deletion require idle native turns; a definitely missing session can be retired. */
export async function assertThreadNativeIdle(store:SqliteStore,agent:AgentBackendPort,ws:string,id:string):Promise<void>{
    const repo=store.conversations;
    const sessions=new Map(repo.listUnsettledTurnsForConversation(ws,id).map((turn)=>[
      `${turn.backendKind}:${turn.backendSessionId}`,{threadId:turn.backendSessionId,workspaceId:ws,backend:turn.backendKind}
    ]));
    for (const backend of BACKEND_KINDS) {
      const binding=store.getBackendSession({workspaceId:ws,conversationId:id,backendKind:backend});
      if (binding) sessions.set(`${backend}:${binding.backendSessionId}`,{
        threadId:binding.backendSessionId,workspaceId:ws,backend
      });
    }
    const head=repo.get(ws,id);
    if(head?.executionHeadBackend && head.executionHeadSessionId)sessions.set(`${head.executionHeadBackend}:${head.executionHeadSessionId}`,{workspaceId:ws,backend:head.executionHeadBackend,threadId:head.executionHeadSessionId});
    if (sessions.size && !agent.getThreadRunState) throw new Error("backend_state_unavailable");
    for (const reference of sessions.values()) {
      try {
        const state=await agent.getThreadRunState!(reference);
        if (state.running || state.compacting) {
          throw new Error("conversation_running");
        }
      } catch (error) {
        if (error instanceof BackendSessionUnavailableError || (error instanceof Error && /(thread not found|session (?:is )?not found|no conversation found with session id|no rollout found for thread id)/i.test(error.message))) continue;
        throw error;
      }
    }
}
