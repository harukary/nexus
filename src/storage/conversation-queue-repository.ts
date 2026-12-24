import {randomUUID} from "node:crypto";
import type {DatabaseSync} from "node:sqlite";
import type {BackendKind,SessionTurnOverrides} from "../backends/contract.js";
import type {ConversationInput,ConversationRepository,SourceWorkTarget} from "./conversation-repository.js";
import type {ArtifactRepository} from "./artifact-repository.js";
import {parseAgentSource,type AgentOperationSource} from "./automation-provenance.js";

export type QueueStatus="queued"|"dispatching"|"accepted"|"failed"|"uncertain"|"removed";
export type QueueSettings={backend:BackendKind;model:string;reasoningEffort:NonNullable<SessionTurnOverrides["reasoningEffort"]>|null};
export type QueueItem={
  id:string;conversationId:string;actorId:string;requestId:string;requestHash:string;
  generation:number;position:number;revision:number;status:QueueStatus;
  input:ConversationInput|null;settings:QueueSettings;target:SourceWorkTarget|null;agentSource:AgentOperationSource|null;
  errorCode:string|null;createdAt:string;updatedAt:string;
};
export type QueueState={revision:number;paused:boolean;pauseReason:string|null;acknowledgedTurn:string|null;items:QueueItem[]};
export const MAX_PENDING_QUEUE_ITEMS=30;
const ACTIVE="('queued','dispatching','failed','uncertain')";
const COLUMNS=`id,conversation_id AS conversationId,actor_id AS actorId,request_id AS requestId,request_hash AS requestHash,
  generation,position,revision,status,input_json AS inputJson,settings_json AS settingsJson,target_json AS targetJson,
  agent_source_json AS agentSourceJson,error_code AS errorCode,created_at AS createdAt,updated_at AS updatedAt`;
type Scope={workspaceId:string;conversationId:string};
export type QueueMutation=
  | {action:"pause"|"resume"|"clear";expectedRevision:number}
  | {action:"remove";expectedRevision:number;itemId:string}
  | {action:"reorder";expectedRevision:number;itemIds:string[]}
  | {action:"edit";expectedRevision:number;itemId:string;input:ConversationInput}
  | {action:"steer";expectedRevision:number;itemId:string};

export class ConversationQueueRepository {
  constructor(private readonly db:DatabaseSync,private readonly conversations:ConversationRepository,private readonly artifacts:ArtifactRepository){}
  private tx<T>(fn:()=>T):T{
    this.db.exec("BEGIN IMMEDIATE");
    try{const result=fn();this.db.exec("COMMIT");return result;}
    catch(error){this.db.exec("ROLLBACK");throw error;}
  }
  private item(row:Record<string,unknown>|undefined):QueueItem|null{
    if(!row)return null;
    const {inputJson,settingsJson,targetJson,agentSourceJson,...rest}=row;
    return {...rest,input:inputJson===null?null:JSON.parse(String(inputJson)),settings:JSON.parse(String(settingsJson)),
      target:targetJson===null?null:JSON.parse(String(targetJson)),agentSource:parseAgentSource(agentSourceJson)} as QueueItem;
  }
  get(scope:Scope,id:string):QueueItem|null{
    return this.item(this.db.prepare("SELECT "+COLUMNS+" FROM conversation_queue_items WHERE workspace_id=? AND conversation_id=? AND id=?")
      .get(scope.workspaceId,scope.conversationId,id));
  }
  byRequest(scope:Scope,actorId:string,requestId:string):QueueItem|null{
    return this.item(this.db.prepare("SELECT "+COLUMNS+" FROM conversation_queue_items WHERE workspace_id=? AND conversation_id=? AND actor_id=? AND request_id=?")
      .get(scope.workspaceId,scope.conversationId,actorId,requestId));
  }
  state(scope:Scope):QueueState{
    const row=this.db.prepare(`SELECT revision,paused,pause_reason AS pauseReason,acknowledged_turn AS acknowledgedTurn FROM conversation_queues
      WHERE workspace_id=? AND conversation_id=?`).get(scope.workspaceId,scope.conversationId);
    const items=this.db.prepare("SELECT "+COLUMNS+" FROM conversation_queue_items WHERE workspace_id=? AND conversation_id=? AND status IN "+ACTIVE+" ORDER BY position,id")
      .all(scope.workspaceId,scope.conversationId).map(row=>this.item(row)!);
    return {revision:Number(row?.revision??0),paused:Boolean(row?.paused),pauseReason:row?.pauseReason as string|null??null,
      acknowledgedTurn:row?.acknowledgedTurn as string|null??null,items};
  }
  private ensure(scope:Scope){
    if(!this.conversations.get(scope.workspaceId,scope.conversationId))throw new Error("conversation_not_found");
    this.db.prepare("INSERT OR IGNORE INTO conversation_queues(workspace_id,conversation_id) VALUES(?,?)")
      .run(scope.workspaceId,scope.conversationId);
  }
  private changed(scope:Scope){
    this.db.prepare("UPDATE conversation_queues SET revision=revision+1 WHERE workspace_id=? AND conversation_id=?")
      .run(scope.workspaceId,scope.conversationId);
    const revision=this.state(scope).revision;
    this.conversations.appendEvent({...scope,type:"queue.changed",payload:{revision}});
  }
  private pins(scope:Scope,id:string,input:ConversationInput){
    this.db.prepare("DELETE FROM conversation_queue_artifacts WHERE item_id=?").run(id);
    const insert=this.db.prepare("INSERT INTO conversation_queue_artifacts(item_id,artifact_id) VALUES(?,?)");
    for(const artifactId of new Set(input.artifactIds)){
      if(!this.artifacts.canUseArtifact(scope.workspaceId,scope.conversationId,artifactId))throw new Error("artifact_not_found");
      insert.run(id,artifactId);
    }
  }
  enqueue(scope:Scope,value:{actorId:string;requestId:string;requestHash:string;generation:number;input:ConversationInput;settings:QueueSettings;target:SourceWorkTarget|null;agentSource?:AgentOperationSource}):QueueItem{
    return this.tx(()=>{
      const existing=this.byRequest(scope,value.actorId,value.requestId);
      if(existing){
        if(existing.requestHash!==value.requestHash)throw new Error("client_request_id_conflict");
        return existing;
      }
      this.ensure(scope);
      const thread=this.conversations.get(scope.workspaceId,scope.conversationId)!;
      if(thread.archivedAt)throw new Error("conversation_archived");
      if(thread.executionClosedAt||this.conversations.requiresRecovery(scope.workspaceId,scope.conversationId))throw new Error("conversation_recovery_required");
      if(thread.generation!==value.generation)throw new Error("conversation_generation_conflict");
      const current=this.state(scope);
      if(current.items.length>=MAX_PENDING_QUEUE_ITEMS)throw new Error("queue_limit_exceeded");
      const id=randomUUID();
      const position=(current.items.at(-1)?.position??0)+1;
      this.db.prepare(`INSERT INTO conversation_queue_items(id,workspace_id,conversation_id,actor_id,request_id,request_hash,generation,position,status,input_json,settings_json,target_json,agent_source_json)
        VALUES(?,?,?,?,?,?,?,?,'queued',?,?,?,?)`).run(id,scope.workspaceId,scope.conversationId,value.actorId,value.requestId,value.requestHash,value.generation,position,
        JSON.stringify(value.input),JSON.stringify(value.settings),value.target?JSON.stringify(value.target):null,value.agentSource?JSON.stringify(value.agentSource):null);
      this.pins(scope,id,value.input);
      this.changed(scope);
      return this.get(scope,id)!;
    });
  }
  private pauseInside(scope:Scope,reason:string){
    this.db.prepare("UPDATE conversation_queues SET paused=1,pause_reason=? WHERE workspace_id=? AND conversation_id=?")
      .run(reason,scope.workspaceId,scope.conversationId);
  }
  pause(scope:Scope,reason:string):void{
    this.tx(()=>{
      const current=this.state(scope);
      if(!current.items.length||current.paused)return;
      this.ensure(scope);this.pauseInside(scope,reason);this.changed(scope);
    });
  }
  mutate(scope:Scope,mutation:QueueMutation,acknowledgedTurn:string|null,agentSource?:AgentOperationSource):QueueState{
    return this.tx(()=>{
      this.ensure(scope);
      const thread=this.conversations.get(scope.workspaceId,scope.conversationId)!;
      const current=this.state(scope);
      if(current.revision!==mutation.expectedRevision)throw new Error("queue_revision_conflict");
      const items=current.items;
      if(items.some(item=>item.status==="dispatching"))throw new Error("queue_dispatching");
      const removable=(item:QueueItem)=>item.status!=="uncertain"||item.generation!==thread.generation;
      const remove=(item:QueueItem)=>{
        if(!removable(item))throw new Error("queue_recovery_required");
        this.db.prepare("DELETE FROM conversation_queue_artifacts WHERE item_id=?").run(item.id);
        this.db.prepare("UPDATE conversation_queue_items SET status='removed',input_json=NULL,revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=?").run(item.id);
      };
      switch(mutation.action){
        case "pause":this.pauseInside(scope,"user");break;
        case "resume":
          if(thread.archivedAt)throw new Error("conversation_archived");
          if(this.conversations.requiresRecovery(scope.workspaceId,scope.conversationId)||items.some(item=>item.status==="uncertain"||item.generation!==thread.generation))
            throw new Error("queue_recovery_required");
          if(items[0]?.status==="failed")throw new Error("queue_head_failed");
          this.db.prepare("UPDATE conversation_queues SET paused=0,pause_reason=NULL,acknowledged_turn=? WHERE workspace_id=? AND conversation_id=?")
            .run(acknowledgedTurn,scope.workspaceId,scope.conversationId);break;
        case "clear":
          for(const item of items)remove(item);
          this.pauseInside(scope,"user");break;
        case "remove":{
          const item=items.find(item=>item.id===mutation.itemId);
          if(!item)throw new Error("queue_item_not_found");
          remove(item);break;
        }
        case "reorder":{
          if(mutation.itemIds.length!==items.length||new Set(mutation.itemIds).size!==items.length||
            items.some(item=>!mutation.itemIds.includes(item.id))||items.some(item=>item.status==="uncertain"))
            throw new Error("queue_order_conflict");
          const update=this.db.prepare("UPDATE conversation_queue_items SET position=?,revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=?");
          mutation.itemIds.forEach((id,index)=>update.run(index+1,id));break;
        }
        case "edit":{
          const item=items.find(item=>item.id===mutation.itemId);
          if(!item)throw new Error("queue_item_not_found");
          if(item.generation!==thread.generation||item.status==="uncertain")throw new Error("queue_recovery_required");
          this.pins(scope,item.id,mutation.input);
          // Editing cannot erase the original automation ancestry.
          const source=item.agentSource?.automationRunId?item.agentSource:agentSource??item.agentSource;
          this.db.prepare("UPDATE conversation_queue_items SET input_json=?,agent_source_json=?,status='queued',error_code=NULL,revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=?")
            .run(JSON.stringify(mutation.input),source?JSON.stringify(source):null,item.id);break;
        }
        case "steer":
          throw new Error("queue_item_not_steerable");
      }
      this.changed(scope);
      return this.state(scope);
    });
  }
  /** Only the current head can be claimed, under the Thread execution lock. */
  claim(scope:Scope,id:string,revision:number):QueueItem|null{
    return this.tx(()=>{
      const state=this.state(scope),head=state.items[0];
      if(state.paused||!head||head.id!==id||head.revision!==revision||head.status!=="queued")return null;
      this.db.prepare("UPDATE conversation_queue_items SET status='dispatching',revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=?").run(id);
      this.changed(scope);return this.get(scope,id);
    });
  }
  /** Claims a specific queued item for explicit steer, under the Thread execution lock. */
  claimForSteer(scope:Scope,id:string,expectedQueueRevision:number):QueueItem|null{
    return this.tx(()=>{
      const state=this.state(scope);
      if(state.revision!==expectedQueueRevision)return null;
      if(state.items.some(item=>item.status==="dispatching"))return null;
      const item=state.items.find(item=>item.id===id);
      if(!item||item.status!=="queued")return null;
      this.db.prepare("UPDATE conversation_queue_items SET status='dispatching',revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=?").run(id);
      this.changed(scope);return this.get(scope,id);
    });
  }
  /** Reverts a dispatching claim only when the send service proved no native submission occurred. */
  revertClaim(scope:Scope,id:string):void{
    this.tx(()=>{
      const item=this.get(scope,id);
      if(item?.status!=="dispatching")return;
      this.db.prepare("UPDATE conversation_queue_items SET status='queued',revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=?").run(id);
      this.changed(scope);
    });
  }
  finish(scope:Scope,id:string,status:"accepted"|"failed"|"uncertain",errorCode:string|null=null){
    this.tx(()=>{
      const item=this.get(scope,id);
      if(item?.status!=="dispatching")return;
      this.db.prepare(`UPDATE conversation_queue_items SET status=?,error_code=?,input_json=CASE WHEN ?='accepted' THEN NULL ELSE input_json END,
        revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(status,errorCode,status,id);
      if(status==="accepted")this.db.prepare("DELETE FROM conversation_queue_artifacts WHERE item_id=?").run(id);
      else this.pauseInside(scope,errorCode??status);
      this.changed(scope);
    });
  }
  /** A crash or unexpected exception after claim is never permission to replay. */
  recoverClaim(scope:Scope,item:QueueItem){
    const receipt=this.conversations.getSendRequest({...scope,actorId:item.actorId,requestId:queueSendRequestId(item.id)});
    this.finish(scope,item.id,receipt?.status==="accepted"?"accepted":"uncertain",receipt?.status==="accepted"?null:"queue_dispatch_unconfirmed");
  }
  recover(workspaceId:string){
    const rows=this.db.prepare("SELECT "+COLUMNS+" FROM conversation_queue_items WHERE workspace_id=? AND status='dispatching'").all(workspaceId);
    for(const row of rows){
      const item=this.item(row)!;
      this.recoverClaim({workspaceId,conversationId:item.conversationId},item);
    }
  }
  candidates(workspaceId:string,after:string,limit:number):string[]{
    return this.db.prepare(`SELECT q.conversation_id AS id FROM conversation_queues q JOIN conversations c USING(workspace_id,conversation_id)
      WHERE q.workspace_id=? AND q.paused=0 AND c.archived_at IS NULL AND c.execution_closed_at IS NULL AND q.conversation_id>?
        AND EXISTS(SELECT 1 FROM conversation_queue_items i WHERE i.workspace_id=q.workspace_id AND i.conversation_id=q.conversation_id AND i.status IN ${ACTIVE})
      ORDER BY q.conversation_id LIMIT ?`).all(workspaceId,after,limit).map(row=>String(row.id));
  }
  /** Active or unresolved approvals/questions block both queue dispatch and steer. */
  hasActiveInteraction(scope:Scope,generation:number):boolean{
    return Boolean(this.db.prepare(`
      SELECT 1 FROM conversation_question_progress WHERE workspace_id=?1 AND conversation_id=?2 AND generation=?3 AND status IN ('open','forwarding','uncertain')
      UNION ALL SELECT 1 FROM pending_approvals a JOIN conversation_turns t ON t.workspace_id=a.workspace_id AND t.backend_kind=a.backend_kind AND t.backend_session_id=a.thread_id AND t.turn_id=a.turn_id
        WHERE t.workspace_id=?1 AND t.conversation_id=?2 AND t.generation=?3 AND a.status IN ('pending','forwarding','timing_out','uncertain') AND NOT (a.status='uncertain' AND t.status IN ('completed','failed','interrupted'))
      LIMIT 1`).get(scope.workspaceId,scope.conversationId,generation));
  }
  /** Full interaction states, including in-flight replies, are not an idle boundary. */
  busy(scope:Scope,generation:number,includeReservations=true):boolean{
    return Boolean(this.db.prepare(`
      SELECT 1 FROM conversation_send_requests WHERE workspace_id=?1 AND conversation_id=?2 AND status='reserved' AND ?4=1
      UNION ALL SELECT 1 FROM conversation_turns WHERE workspace_id=?1 AND conversation_id=?2 AND status='running'
      UNION ALL SELECT 1 FROM nexus_goals WHERE workspace_id=?1 AND conversation_id=?2 AND status IN ('active','waiting')
      UNION ALL SELECT 1 FROM conversation_question_progress WHERE workspace_id=?1 AND conversation_id=?2 AND generation=?3 AND status IN ('open','forwarding','uncertain')
      UNION ALL SELECT 1 FROM pending_approvals a JOIN conversation_turns t ON t.workspace_id=a.workspace_id AND t.backend_kind=a.backend_kind AND t.backend_session_id=a.thread_id AND t.turn_id=a.turn_id
        WHERE t.workspace_id=?1 AND t.conversation_id=?2 AND t.generation=?3 AND a.status IN ('pending','forwarding','timing_out','uncertain') AND NOT (a.status='uncertain' AND t.status IN ('completed','failed','interrupted'))
      LIMIT 1`).get(scope.workspaceId,scope.conversationId,generation,includeReservations?1:0));
  }
  latestTurn(scope:Scope,generation:number):{key:string;status:string}|null{
    const row=this.db.prepare("SELECT backend_kind AS backend,backend_session_id AS session,turn_id AS turn,status FROM conversation_turns WHERE workspace_id=? AND conversation_id=? AND generation=? ORDER BY rowid DESC LIMIT 1")
      .get(scope.workspaceId,scope.conversationId,generation);
    return row?{key:JSON.stringify([row.backend,row.session,row.turn]),status:String(row.status)}:null;
  }
}
export const queueSendRequestId=(id:string)=>"queue:"+id;
