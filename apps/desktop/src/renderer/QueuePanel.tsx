import { useRef, useState } from "react";
import { ArrowUp, ArrowDown, ListOrdered, Pause, Play, Pencil, Trash2, ChevronDown, GripVertical, CornerDownRight } from "lucide-react";
import type { ConversationInput, ConversationSnapshot, ConversationQueueItem, QueueMutation } from "@nexus/client/types";
import { queueControls, canEditQueueItem, canRemoveQueueItem, movedQueueIds, queueItemSteerState } from "@nexus/client/queueUi";
import { unwrap, type HostStatus } from "../shared/bridge";
import { Modal } from "./Modal";
import { InputReferences, hasInput } from "./ComposerInput";
import { orderHandlers } from "./manualOrder";

const reasons:Record<string,string>={
  user:"Paused manually",turn_failed:"Previous turn failed",turn_interrupted:"Previous turn interrupted",
  conversation_recovery_required:"Session recovery required",conversation_execution_closed:"Execution closed",
  queue_dispatch_unconfirmed:"Delivery unconfirmed",file_ref_revision_mismatch:"Referenced file changed",
  queue_actor_revoked:"Enqueueing device was revoked",backend_state_unavailable:"Backend state unavailable"
};
const reason=(code:string)=>reasons[code]??code.replaceAll("_"," ");
const blocked:Record<string,string>={busy:"Dispatching",interaction:"Waiting on a request",attachments:"Attachments cannot steer",backend_mismatch:"Different backend",unsupported:"Steer unsupported",recovery_required:"Recovery required"};

export function QueuePanel({host,threadId,snapshot,refresh,disabled}:{host:HostStatus;threadId:string;snapshot:ConversationSnapshot;refresh:()=>Promise<void>;disabled:boolean}){
  const [expanded,setExpanded]=useState(true);
  const [busy,setBusy]=useState(false);
  const lock=useRef(false);
  const [error,setError]=useState("");
  const [edit,setEdit]=useState<{id:string;revision:number;input:ConversationInput}|null>(null);
  const queue=snapshot.queue;
  if(!queue)return null;
  const archived=!!snapshot.conversation.archivedAt;
  const controls=queueControls(queue,!!snapshot.recoveryRequired,archived);
  const disabledAll=busy||disabled;
  const mutate=async(action:QueueMutation)=>{
    if(lock.current||disabled)return false;
    lock.current=true;setBusy(true);setError("");
    try{
      unwrap(await window.nexus.call(host.serverId,"mutateQueue",threadId,action));
      await refresh();
      return true;
    }catch(e){setError((e as Error).message);await refresh();return false;}
    finally{lock.current=false;setBusy(false);}
  };
  const move=(item:ConversationQueueItem,offset:-1|1)=>{
    const ids=movedQueueIds(queue,item.id,offset);
    if(ids)void mutate({action:"reorder",expectedRevision:queue.revision,itemIds:ids});
  };
  const ids=queue.items.map(item=>item.id);
  const reorder=(itemIds:string[])=>void mutate({action:"reorder",expectedRevision:queue.revision,itemIds});
  const canReorder=!disabledAll&&controls.canReorder&&ids.length>1;
  return <div className="queue-panel">
    <div className="queue-heading"><button aria-expanded={expanded} onClick={()=>setExpanded(v=>!v)}><ListOrdered size={15}/><strong>Queue</strong><span>{queue.items.length}</span><ChevronDown size={14} className={expanded?"":"collapsed"}/></button>{queue.paused&&<span className="meta">Paused{queue.pauseReason?" · "+reason(queue.pauseReason):""}</span>}<div className="inline-actions">
      {queue.paused?<button className="secondary" aria-label="Resume queue" disabled={disabledAll||!controls.canResume} onClick={()=>void mutate({action:"resume",expectedRevision:queue.revision})}><Play size={13}/> Resume</button>:<button className="secondary" aria-label="Pause queue" disabled={disabledAll||!controls.canPause} onClick={()=>void mutate({action:"pause",expectedRevision:queue.revision})}><Pause size={13}/> Pause</button>}
    </div></div>
    {error&&<p role="alert" className="error">{error}</p>}
    {expanded&&<div className="queue-items">
      {!queue.items.length&&<p className="empty-small">No queued inputs</p>}
      {queue.items.map((item,i)=>{const steer=queueItemSteerState(snapshot,item);const steerNote=item.status==="queued"?blocked[steer.reason??""]:undefined;return <div className="queue-item" key={item.id} {...(canReorder?orderHandlers("queue:"+threadId,item.id,ids,reorder):{})}>
        <span className="queue-grip" aria-hidden="true">{canReorder?<GripVertical size={13}/>:null}</span><span className="queue-index">{i+1}</span>
        <div className="queue-item-body"><p title={item.input?.text+"\n"+item.settings.model}>{item.input?.text||"Input references"}</p>{item.input&&<InputReferences host={host} input={item.input}/>}{(item.status!=="queued"||item.errorCode||steerNote)&&<small className={"meta queue-status "+item.status}>{[item.status==="uncertain"?"Uncertain · will not be sent again":item.status==="queued"?"":item.status,item.errorCode?reason(item.errorCode):"",steerNote].filter(Boolean).join(" · ")}</small>}</div>
        <div className="queue-actions">
        {steer.canSteer&&<button className="icon-button" title="Send to the running turn" aria-label={"Steer queued input "+(i+1)} disabled={disabledAll} onClick={()=>{if(!steer.settingsDiffer||window.confirm("This input was queued with "+(item.settings.model??"the default model")+", but it will use the running turn's model and settings."))void mutate({action:"steer",expectedRevision:queue.revision,itemId:item.id});}}><CornerDownRight size={14}/></button>}
        <button className="icon-button" title="Move up" aria-label={"Move queued input "+(i+1)+" up"} disabled={disabledAll||!controls.canReorder||i===0} onClick={()=>move(item,-1)}><ArrowUp size={14}/></button>
        <button className="icon-button" title="Move down" aria-label={"Move queued input "+(i+1)+" down"} disabled={disabledAll||!controls.canReorder||i===queue.items.length-1} onClick={()=>move(item,1)}><ArrowDown size={14}/></button>
        <button className="icon-button" title="Edit" aria-label={"Edit queued input "+(i+1)} disabled={disabledAll||archived||!canEditQueueItem(item)} onClick={()=>{if(item.input)setEdit({id:item.id,revision:queue.revision,input:item.input});}}><Pencil size={14}/></button>
        <button className="icon-button" title="Remove" aria-label={"Remove queued input "+(i+1)} disabled={disabledAll||!canRemoveQueueItem(item)} onClick={()=>{if(window.confirm("Remove this queued input?"))void mutate({action:"remove",expectedRevision:queue.revision,itemId:item.id});}}><Trash2 size={14}/></button>
      </div></div>;})}
      {queue.items.length>1&&<button className="danger-button queue-clear" disabled={disabledAll||!controls.canClear} onClick={()=>{if(window.confirm("Remove all queued inputs? Running work is not stopped."))void mutate({action:"clear",expectedRevision:queue.revision});}}>Clear queue</button>}
    </div>}
    {edit&&<Modal title="Edit queued input" busy={busy} close={()=>setEdit(null)}>
      <textarea aria-label="Queued input" rows={5} maxLength={200000} disabled={busy} value={edit.input.text} onChange={e=>setEdit({...edit,input:{...edit.input,text:e.target.value}})}/>
      <InputReferences host={host} input={edit.input} change={input=>setEdit({...edit,input})} disabled={busy}/>
      {error&&<p role="alert" className="error">{error}</p>}
      <div className="modal-actions"><button className="secondary" disabled={busy} onClick={()=>setEdit(null)}>Cancel</button><button className="primary" disabled={disabledAll||!hasInput(edit.input)||edit.revision!==queue.revision} onClick={async()=>{if(await mutate({action:"edit",expectedRevision:edit.revision,itemId:edit.id,input:edit.input}))setEdit(null);}}>Save queued input</button></div>
      {edit.revision!==queue.revision&&<p className="error">The queue changed. Close and reopen the input to edit its current revision.</p>}
    </Modal>}
  </div>;
}
