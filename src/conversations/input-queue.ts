import {createHash} from "node:crypto";
import {type BackendKind,type SessionTurnOverrides} from "../backends/contract.js";
import type {AgentBackendPort} from "../backends/port.js";
import {BackendMessageNotSentError} from "../backends/send-error.js";
import {listAllBackendModels,uniqueCatalogDefault} from "../backends/model-catalog.js";
import type {SqliteStore} from "../storage/sqlite.js";
import {sameExecutionTarget} from "../projects/work-target.js";
import type {ConversationInput,ConversationRecord} from "../storage/conversation-repository.js";
import {queueSendRequestId,type QueueItem,type QueueMutation,type QueueSettings,type QueueState} from "../storage/conversation-queue-repository.js";
import type {ConversationService} from "./service.js";
import type {AgentCaller} from "../storage/automation-provenance.js";
import {observeThreadNativeIdle} from "./native-idle.js";

type QueueDeps={
  store:SqliteStore;service:ConversationService;workspaceId:string;agent:AgentBackendPort;
  effectiveSettings:(id:string)=>{backend:BackendKind;model:string|null;reasoningEffort:QueueSettings["reasoningEffort"]};
  canDispatch:()=>boolean;notifyChanged:()=>void;
};
export class QueueError extends Error{
  constructor(readonly code:string,readonly statusCode=409){super(code);}
}
function fail(code:string,status=409):never{throw new QueueError(code,status);}
const errorCode=(error:unknown)=>{
  if(error instanceof QueueError)return error.code;
  const message=error instanceof Error?error.message:"";
  // Do not expose native stderr, request bodies or host paths in the queue.
  return /^(?:file_ref_|artifact_|invocation_|subagent_|work_target_|project_path_|conversation_|backend_|invalid_ai_|invalid_reasoning_|queue_)[a-z0-9_]+$/.test(message)?message:"queue_dispatch_failed";
};
function publicItem(item:QueueItem){
  const {actorId:_,requestHash:__,target:___,agentSource:____,generation:_____,...rest}=item;
  return rest;
}
function publicState(state:QueueState){
  const {acknowledgedTurn:_,items,...rest}=state;
  return {...rest,items:items.map(publicItem)};
}

/** Future inputs share the existing ConversationService and its execution lock.
 * The queue never owns provider sessions or treats acceptance as completion.
 */
export class InputQueue {
  private cursor="";
  private readonly running=new Map<string,Promise<void>>();
  private timer:ReturnType<typeof setInterval>|null=null;
  private stopped=true;
  constructor(private readonly deps:QueueDeps){}
  private scope(conversationId:string){return {workspaceId:this.deps.workspaceId,conversationId};}
  private get repo(){return this.deps.store.conversationQueue;}
  private thread(id:string):ConversationRecord{
    return this.deps.service.get(id)??fail("conversation_not_found",404);
  }
  private actorActive(actorId:string){
    if(!actorId.startsWith("device:"))return;
    const actor=this.deps.store.devices.getDevice(actorId.slice(7));
    if(!actor||actor.revokedAt)fail("queue_actor_revoked",403);
  }
  private async settings(value:{backend:BackendKind;model:string|null;reasoningEffort:QueueSettings["reasoningEffort"]}):Promise<QueueSettings>{
    const active=this.deps.agent.listConfiguredBackends?.();
    if(active&&!active.includes(value.backend))fail("backend_unavailable");
    const catalog=await listAllBackendModels(this.deps.agent,value.backend).catch(()=>fail("backend_models_unavailable",503));
    const selected=value.model?catalog.data.find(model=>model.model===value.model):uniqueCatalogDefault(catalog.data);
    if(!selected)fail(value.model?"invalid_ai_model":"queue_default_model_unverified");
    if(value.reasoningEffort&&!(selected.supportedReasoningEfforts??[]).some(effort=>effort.reasoningEffort===value.reasoningEffort))
      fail("invalid_reasoning_effort");
    return {backend:value.backend,model:selected.model,reasoningEffort:value.reasoningEffort};
  }
  view(id:string){this.thread(id);return publicState(this.repo.state(this.scope(id)));}
  receipt(id:string,itemId:string){
    this.thread(id);
    const item=this.repo.get(this.scope(id),itemId)??fail("queue_item_not_found",404);
    const receipt=this.deps.service.getSendRequestResult(id,item.actorId,queueSendRequestId(item.id));
    return {...publicItem(item),receipt};
  }
  receiptByRequest(id:string,actorId:string,requestId:string){
    this.thread(id);
    const item=this.repo.byRequest(this.scope(id),actorId,requestId)??fail("queue_request_not_found",404);
    return {item:publicItem(item),queue:this.view(id)};
  }
  async enqueue(id:string,actorId:string,request:{clientRequestId:string;input:ConversationInput;caller?:AgentCaller;
    expectedSettings?:{revision:number;backend:BackendKind;model:string|null;reasoningEffort:QueueSettings["reasoningEffort"]}}){
    const scope=this.scope(id);
    const requestHash=createHash("sha256").update(JSON.stringify([this.thread(id).generation,request.input,
      ...(request.expectedSettings?[request.expectedSettings]:[]),...(request.caller?[{caller:request.caller}]:[])])).digest("hex");
    return this.deps.service.withThreadLock(id,async()=>{
      this.thread(id);
      const prior=this.repo.byRequest(scope,actorId,request.clientRequestId);
      if(prior){
        if(prior.requestHash!==requestHash)fail("client_request_id_conflict");
        return {item:publicItem(prior),queue:this.view(id)};
      }
      const thread=this.thread(id);
      if(thread.archivedAt)fail("conversation_archived");
      if(thread.executionClosedAt||this.deps.store.conversations.requiresRecovery(scope.workspaceId,id))fail("conversation_recovery_required");
      this.actorActive(actorId);
      const agentSource=request.caller?this.deps.store.conversations.captureAgentSource(scope.workspaceId,request.caller):undefined;
      const selection=this.deps.effectiveSettings(id);
      const verifySettings=()=>{
        const expected=request.expectedSettings;
        if(!expected)return;
        const current=this.deps.effectiveSettings(id);
        if(this.deps.store.conversations.getAiOverride(scope.workspaceId,id).revision!==expected.revision||
          current.backend!==expected.backend||current.model!==expected.model||current.reasoningEffort!==expected.reasoningEffort)
          fail("queue_settings_revision_conflict");
      };
      verifySettings();
      const settings=await this.settings(selection);
      verifySettings();
      const prepared=this.deps.service.prepareQueueInput(id,request.input);
      // The target and identity are captured before the item is committed.
      this.actorActive(actorId);
      const item=this.repo.enqueue(scope,{actorId,requestId:request.clientRequestId,requestHash,generation:thread.generation,settings,...prepared,
        ...(agentSource?{agentSource}:{})});
      this.deps.notifyChanged();
      return {item:publicItem(item),queue:this.view(id)};
    });
  }
  async mutate(id:string,mutation:QueueMutation,caller?:AgentCaller){
    if(mutation.action==="steer")return this.steer(id,mutation.expectedRevision,mutation.itemId);
    const scope=this.scope(id);
    return this.deps.service.withThreadLock(id,()=>{
      const thread=this.thread(id);
      if(mutation.action==="edit"){
        const current=this.repo.state(scope);
        if(current.revision!==mutation.expectedRevision)fail("queue_revision_conflict");
        const {itemId}=mutation;
        const item=current.items.find(item=>item.id===itemId)??fail("queue_item_not_found",404);
        const prepared=this.deps.service.prepareQueueInput(id,mutation.input);
        if(!sameExecutionTarget(item.target,prepared.target))fail("work_target_mismatch");
        mutation={...mutation,input:prepared.input};
      }
      const last=this.repo.latestTurn(scope,thread.generation);
      const acknowledged=last&&["failed","interrupted"].includes(last.status)?last.key:null;
      const agentSource=caller&&mutation.action==="edit"?this.deps.store.conversations.captureAgentSource(scope.workspaceId,caller):undefined;
      const state=this.repo.mutate(scope,mutation,acknowledged,agentSource);
      this.deps.notifyChanged();return publicState(state);
    });
  }
  private async steer(id:string,expectedRevision:number,itemId:string){
    const scope=this.scope(id);
    return this.deps.service.withQueueSteer(id,async send=>{
      const thread=this.thread(id);
      if(thread.archivedAt)fail("conversation_archived");
      if(thread.executionClosedAt||this.deps.store.conversations.requiresRecovery(scope.workspaceId,id))fail("conversation_recovery_required");
      const current=this.repo.state(scope);
      if(current.revision!==expectedRevision)fail("queue_revision_conflict");
      if(current.items.some(item=>item.status==="dispatching"))fail("queue_dispatching");
      const item=current.items.find(entry=>entry.id===itemId)??fail("queue_item_not_found",404);
      if(item.status!=="queued"||!item.input)fail("queue_item_not_steerable");
      if(item.generation!==thread.generation)fail("queue_recovery_required");
      if(item.input.artifactIds.length>0)fail("steer_attachments_not_supported");
      this.checkTarget(item);
      const runningTurns=this.deps.store.conversations.listRunningTurnsForConversation(scope.workspaceId,id)
        .filter(turn=>turn.generation===thread.generation);
      const activeTurn=runningTurns[0];
      if(!activeTurn)fail("turn_not_active");
      if(activeTurn.backendKind!==item.settings.backend)fail("steer_backend_mismatch");
      const supportsSteer=this.deps.agent.getCapabilities?.({workspaceId:scope.workspaceId,conversationId:id,backend:activeTurn.backendKind})?.turnSteer
        ??(activeTurn.backendKind==="codex"||activeTurn.backendKind==="claude");
      if(!supportsSteer)fail("steer_not_supported");
      if(this.repo.hasActiveInteraction(scope,thread.generation))fail("steer_blocked_by_interaction");
      const claimed=this.repo.claimForSteer(scope,item.id,expectedRevision);
      if(!claimed||!claimed.input)fail("queue_revision_conflict");
      const requestId=queueSendRequestId(claimed.id);
      try{
        const assertStillSteerable=()=>{
          this.checkTarget(claimed);
          if(this.deps.store.conversations.requiresRecovery(scope.workspaceId,id))fail("conversation_recovery_required");
          if(this.repo.hasActiveInteraction(scope,claimed.generation))fail("steer_blocked_by_interaction");
        };
        const sent=await send({
          conversationId:id,actorId:claimed.actorId,clientRequestId:requestId,inputKey:requestId,
          origin:claimed.agentSource?"system":"human",
          ...(claimed.agentSource?{agentSource:claimed.agentSource}:{}),
          message:claimed.input.text,fileRefs:claimed.input.fileRefs,artifactIds:[],
          ...(claimed.input.invocations?{invocations:claimed.input.invocations}:{}),
          backend:activeTurn.backendKind,intent:"steer",
          beforeDispatch:()=>{
            try{assertStillSteerable();}
            catch(error){throw new BackendMessageNotSentError(errorCode(error),{cause:error});}
          }
        });
        if(sent.status==="accepted"){
          this.repo.finish(scope,claimed.id,"accepted",null);
          return publicState(this.repo.state(scope));
        }
        if(sent.status==="rejected"){
          this.repo.revertClaim(scope,claimed.id);
          fail("queue_steer_rejected");
        }
        this.repo.finish(scope,claimed.id,"uncertain","queue_dispatch_unconfirmed");
        return publicState(this.repo.state(scope));
      }catch(error){
        const receipt=this.deps.service.getSendRequest(id,claimed.actorId,requestId);
        if(receipt?.status==="accepted"){
          this.repo.finish(scope,claimed.id,"accepted",null);
          return publicState(this.repo.state(scope));
        }
        if(receipt?.status==="uncertain"||receipt?.status==="reserved"){
          this.repo.finish(scope,claimed.id,"uncertain","queue_dispatch_unconfirmed");
          return publicState(this.repo.state(scope));
        }
        this.repo.revertClaim(scope,claimed.id);
        throw error;
      }finally{this.deps.notifyChanged();}
    });
  }
  /** This method is synchronous and is called inside the abort operation lock. */
  pauseForAbort(id:string){this.repo.pause(this.scope(id),"turn_interrupted");}
  private checkTarget(item:QueueItem){
    const current=this.thread(item.conversationId);
    if(current.generation!==item.generation||current.archivedAt)fail("conversation_generation_conflict");
    this.actorActive(item.actorId);
    if(!sameExecutionTarget(this.deps.service.resolveConversationWorkTarget(item.conversationId),item.target))
      fail("work_target_mismatch");
  }
  private async dispatch(id:string){
    const scope=this.scope(id);
    await this.deps.service.withQueueDispatch(id,async send=>{
      if(this.stopped||!this.deps.canDispatch())return;
      const thread=this.deps.service.get(id),state=this.repo.state(scope),head=state.items[0];
      if(!thread||thread.archivedAt||state.paused||!head)return;
      if(this.deps.store.conversations.requiresRecovery(scope.workspaceId,id)){
        this.repo.pause(scope,"conversation_recovery_required");return;
      }
      if(head.status!=="queued"){this.repo.pause(scope,head.errorCode??head.status);return;}
      const latest=this.repo.latestTurn(scope,thread.generation);
      if(latest&&["failed","interrupted"].includes(latest.status)&&latest.key!==state.acknowledgedTurn){
        this.repo.pause(scope,"turn_"+latest.status);return;
      }
      if(this.repo.busy(scope,thread.generation))return;
      // Poll only a logical idle candidate; native observation is required before claiming.
      try{if(!await observeThreadNativeIdle(this.deps.store,this.deps.agent,thread))return;}
      catch{this.repo.pause(scope,"backend_state_unavailable");return;}
      if(this.stopped||!this.deps.canDispatch()||this.repo.busy(scope,thread.generation))return;
      const claimed=this.repo.claim(scope,head.id,head.revision);
      if(!claimed||!claimed.input)return;
      const requestId=queueSendRequestId(claimed.id);
      let beforeSend=true;
      try{
        this.checkTarget(claimed);
        await this.settings(claimed.settings);
        const assertStillEligible=()=>{
          this.checkTarget(claimed);
          if(this.stopped||!this.deps.canDispatch()||this.repo.busy(scope,claimed.generation,false))
            fail("queue_dispatch_blocked");
          if(this.deps.store.conversations.requiresRecovery(scope.workspaceId,id))fail("conversation_recovery_required");
        };
        assertStillEligible();
        const overrides:SessionTurnOverrides={model:claimed.settings.model,
          ...(claimed.settings.reasoningEffort?{reasoningEffort:claimed.settings.reasoningEffort}:{})};
        beforeSend=false;
        const sent=await send({
          conversationId:id,actorId:claimed.actorId,clientRequestId:requestId,inputKey:requestId,origin:claimed.agentSource?"system":"human",
          ...(claimed.agentSource?{agentSource:claimed.agentSource}:{}),
          message:claimed.input.text,fileRefs:claimed.input.fileRefs,artifactIds:claimed.input.artifactIds,
          ...(claimed.input.invocations?{invocations:claimed.input.invocations}:{}),
          backend:claimed.settings.backend,overrides,requireStart:true,intent:"send",
          beforeDispatch:()=>{
            try{assertStillEligible();}
            catch(error){throw new BackendMessageNotSentError(errorCode(error),{cause:error});}
          }
        });
        this.repo.finish(scope,claimed.id,sent.status==="accepted"?"accepted":sent.status==="rejected"?"failed":"uncertain",
          sent.status==="accepted"?null:sent.status==="rejected"?"queue_dispatch_rejected":"queue_dispatch_unconfirmed");
      }catch(error){
        // The existing send receipt is the sole native acceptance authority.
        // A missing receipt means the service proved that it never submitted.
        const receipt=this.deps.service.getSendRequest(id,claimed.actorId,requestId);
        if(!receipt&&beforeSend&&error instanceof QueueError&&error.code==="backend_models_unavailable"){
          this.repo.revertClaim(scope,claimed.id);
          return;
        }
        const status=receipt?.status==="accepted"?"accepted":receipt?.status==="uncertain"||receipt?.status==="reserved"?"uncertain":"failed";
        this.repo.finish(scope,claimed.id,status,status==="accepted"?null:status==="uncertain"?"queue_dispatch_unconfirmed":errorCode(error));
      }finally{this.deps.notifyChanged();}
    });
  }
  start(){
    if(!this.stopped)return;
    this.repo.recover(this.deps.workspaceId);
    this.stopped=false;
    this.timer=setInterval(()=>this.tick(),750);
    this.timer.unref?.();
    this.tick();
  }
  private tick(){
    if(this.stopped||!this.deps.canDispatch())return;
    const capacity=4-this.running.size;
    if(capacity<=0)return;
    const ids=this.repo.candidates(this.deps.workspaceId,this.cursor,32);
    if(!ids.length){this.cursor="";return;}
    let launched=0;
    for(const id of ids){
      this.cursor=id;
      if(this.running.has(id))continue;
      const job=this.dispatch(id).catch(async()=>{
        // If a claim was persisted but normal settlement failed, reconcile it
        // under the same lock. Never leave it eligible for another dispatch.
        await this.deps.service.withThreadLock(id,()=>{
          const scope=this.scope(id),head=this.repo.state(scope).items[0];
          if(head?.status==="dispatching")this.repo.recoverClaim(scope,head);
          else this.repo.pause(scope,"queue_dispatch_failed");
        }).catch(()=>{/* Durable state remains fail-closed if storage is unavailable. */});
      }).finally(()=>this.running.delete(id));
      this.running.set(id,job);
      if(++launched>=capacity)break;
    }
  }
  async stop(){
    this.stopped=true;
    if(this.timer){clearInterval(this.timer);this.timer=null;}
    await Promise.allSettled([...this.running.values()]);
  }
}
