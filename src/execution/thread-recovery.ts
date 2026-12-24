import type { EventBus } from "../core/event-bus.js";
import type { SqliteStore } from "../storage/sqlite.js";
import type { AgentBackendPort } from "../backends/port.js";
import { BackendSessionUnavailableError } from "../backends/send-error.js";

export const ROLLOUT_MISSING_HINT_RE = /(no rollout found for thread id)\s+([A-Za-z0-9-]+)/i;

/** A diagnostic hint is not proof of loss. Confirm the exact current native session;
 * never detach a binding, submit input, or delete interaction records from this path. */
export class ThreadRecoveryManager {
  private readonly inFlight=new Set<string>();
  constructor(private readonly deps:{
    workspaceId:string;store:SqliteStore;eventBus:EventBus;
    appServerClient:Pick<AgentBackendPort,"getThreadRunState">;
  }){}

  noteRolloutMissingHint(input:{threadId:string}):void {
    const {threadId}=input;
    if(this.inFlight.has(threadId))return;
    this.inFlight.add(threadId);
    void this.probe(threadId).finally(()=>this.inFlight.delete(threadId));
  }

  private async probe(threadId:string):Promise<void>{
    const {workspaceId,store,appServerClient,eventBus}=this.deps;
    const log=(eventType:string,payload:Record<string,unknown>)=>{
      store.addEventLog({workspaceId,source:"system",eventType,payloadJson:JSON.stringify({threadId,...payload})});
      eventBus.publish({type:"logs_changed",payload:{source:"system",action:eventType}});
    };
    try{
      const owner=store.conversations.resolveByBackendSession(workspaceId,"codex",threadId);
      const current=owner&&store.conversations.get(workspaceId,owner.conversationId);
      if(!current || current.executionHeadBackend!=="codex" || current.executionHeadSessionId!==threadId ||
        current.generation!==current.executionHeadGeneration || !appServerClient.getThreadRunState)return;
      log("codex.rollout_path_missing_detected",{conversationId:current.conversationId});
      try{
        const state=await appServerClient.getThreadRunState({threadId,workspaceId,backend:"codex"});
        log("codex.recovery_probe_succeeded",{running:state.running,turnId:state.turnId??null});
      }catch(error){
        const message=error instanceof Error?error.message:"unknown error";
        if(error instanceof BackendSessionUnavailableError || /(thread not found|no rollout found for thread id\s+[A-Za-z0-9-]+)/i.test(message)){
          // The probe may have overlapped an execution-head switch. Recheck the exact head.
          const after=store.conversations.get(workspaceId,current.conversationId);
          if(after?.generation===current.generation && after.executionHeadBackend==="codex" && after.executionHeadSessionId===threadId){
            store.conversations.markNativeSessionUnavailable(workspaceId,current.conversationId,current.generation);
            eventBus.publish({type:"sessions_changed",payload:{provider:"ui"}});
          }
        }else log("codex.recovery_probe_failed",{reason:"native_state_unconfirmed"});
      }
    }catch{
      // Diagnostic probes must not interfere with backend execution.
    }
  }
}
