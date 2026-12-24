import { formatMonthDayTime } from "@nexus/client/time";
import { quotaTone } from "./SidebarUsage";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { AiSettingsState, BackendKind, ConversationSnapshot, ReasoningEffort } from "@nexus/client/types";
import { BACKEND_LABELS } from "@nexus/client/types";
import { currentRunningTurn } from "@nexus/client/queueUi";
import { unwrap, type HostStatus } from "../shared/bridge";
import { Modal } from "./Modal";
import {AnchoredPanel} from "./AnchoredPanel";

export function ThreadSettings({host,threadId,settings,close,saved}:{host:HostStatus;threadId:string;settings:AiSettingsState;close:()=>void;saved:()=>void}) {
  const [baseRevision]=useState(settings.revision);
  const revisionChanged=settings.revision!==baseRevision;
  const [backend,setBackend]=useState<BackendKind>(settings.effective.backend);
  const [model,setModel]=useState(settings.override.model??"");
  const [effort,setEffort]=useState<ReasoningEffort|"">(settings.override.reasoningEffort??"");
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const backends=host.info?.backends.configured??[];
  const models=useQuery({queryKey:["host",host.serverId,host.deviceId,"models",backend],queryFn:()=>window.nexus.call(host.serverId,"getModels",backend).then(unwrap),staleTime:30000});
  const usage=useQuery({queryKey:["host",host.serverId,host.deviceId,"usage"],queryFn:()=>window.nexus.call(host.serverId,"getUnifiedUsage").then(unwrap),enabled:host.info?.capabilities.usage===true,staleTime:30000});
  const available=models.data?.data??[];
  const active=available.find(m=>m.model===model)??(model===""?available.find(m=>m.isDefault):undefined);
  const efforts=active?.reasoningEfforts??[];
  const valid=!revisionChanged&&!!models.data&&(!model||available.some(m=>m.model===model))&&(!effort||efforts.some(e=>e.reasoningEffort===effort));
  const selectedUsage=usage.data?.backends.find(b=>b.backend===backend);
  const windows=selectedUsage?.windows.filter(w=>!w.quotaGroupId||!active?.quotaGroupId||w.quotaGroupId===active.quotaGroupId)??[];
  const save=async()=>{
    if(!valid||busy)return;
    setBusy(true);setError("");
    try{unwrap(await window.nexus.call(host.serverId,"patchSettings",threadId,{expectedRevision:baseRevision,backend,model:model||null,reasoningEffort:effort||null}));saved();close();}
    catch(e){saved();setError((e as Error).message);}finally{setBusy(false);}
  };
  return <AnchoredPanel label="AI settings" close={close} busy={busy} className="settings-picker above">
    <label className="field">Provider<select aria-label="Provider" value={backend} disabled={busy} onChange={e=>{setBackend(e.target.value as BackendKind);setModel("");setEffort("");}}>{[...new Set([backend,...backends])].map(b=><option key={b} value={b}>{BACKEND_LABELS[b].full}</option>)}</select></label>
    <label className="field">Model<select aria-label="Model" value={model} disabled={busy||models.isLoading||models.isError} onChange={e=>{setModel(e.target.value);setEffort("");}}><option value="">Default{available.find(m=>m.isDefault)?" · "+available.find(m=>m.isDefault)!.name:""}</option>{available.map(m=><option key={m.model} value={m.model}>{m.name}</option>)}{model&&!available.some(m=>m.model===model)&&<option value={model}>{model} (current)</option>}</select></label>
    <label className="field">Reasoning effort<select aria-label="Reasoning effort" value={effort} disabled={busy||!efforts.length} onChange={e=>setEffort(e.target.value as ReasoningEffort|"")}><option value="">Default</option>{efforts.map(e=><option key={e.reasoningEffort} value={e.reasoningEffort}>{e.reasoningEffort}</option>)}</select></label>
    {usage.isLoading&&<p className="meta">Loading usage…</p>}{selectedUsage&&<div className="usage-windows">{windows.map((w,i)=><div className="usage-window" key={(w.bucketId??w.label)+i}><span>{w.quotaGroupLabel? w.quotaGroupLabel+" · ":""}{w.label}</span><strong>{w.usedPercent===null?"Unknown":Math.max(0,100-w.usedPercent).toFixed(0)+"% left"}</strong>{w.usedPercent!==null&&<span className="ui-gauge" role="meter" aria-label={w.label+" remaining"} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.max(0,100-w.usedPercent)}><span className={"ui-gauge-fill "+quotaTone(100-w.usedPercent)} style={{width:Math.max(0,100-w.usedPercent)+"%"}}/></span>}<small>{w.resetsAt?"Resets "+formatMonthDayTime(w.resetsAt):w.resetsText??"Reset unknown"}</small></div>)}{!windows.length&&<p className="meta">Usage is unavailable.</p>}</div>}
    {revisionChanged&&<p role="alert" className="error">Settings changed. Close and reopen the current settings.</p>}
    {models.isError&&<p className="error">Could not read models. <button onClick={()=>void models.refetch()}>Retry</button></p>}
    {error&&<p role="alert" className="error">{error}</p>}
    <div className="modal-actions"><button className="secondary" disabled={busy} onClick={close}>Cancel</button><button className="primary" disabled={busy||!valid} onClick={()=>void save()}>{busy?"Saving…":"Apply"}</button></div>
  </AnchoredPanel>;
}

export type ThreadRowAction="rename"|"pin"|"archive"|"delete"|"fork";
export type ThreadDetailsAction=Exclude<ThreadRowAction,"fork">;
export function ThreadDetails({host,snapshot,close,saved,removed,action}:{host:HostStatus;snapshot:ConversationSnapshot;close:()=>void;saved:()=>void;removed:()=>void;action?:ThreadDetailsAction}) {
  const thread=snapshot.conversation;
  const [title,setTitle]=useState(thread.title??"");
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const run=async(action:()=>Promise<unknown>,remove=false)=>{
    if(busy)return;
    setBusy(true);setError("");
    try{await action();saved();close();if(remove)removed();}catch(e){setError((e as Error).message);}finally{setBusy(false);}
  };
  const active=!!currentRunningTurn(snapshot);
  // Archiving would hide a request that still waits for an answer.
  const waiting=!thread.archivedAt&&!snapshot.recoveryRequired&&snapshot.interactions.some(i=>i.current&&["pending","open","forwarding","timing_out","uncertain"].includes(i.status));
  const actionTitle=action==="rename"?"Rename thread":action==="pin"?(thread.pinned?"Unpin thread":"Pin thread"):action==="archive"?(thread.archivedAt?"Restore thread":"Archive thread"):action==="delete"?"Delete thread":"Thread details";
  return <Modal title={actionTitle} close={close} busy={busy}>
    <p className="meta">{host.name} · {snapshot.project?.name??"No project"}</p>
    {(!action||action==="rename")?<label className="field">Title<input aria-label="Thread title" value={title} maxLength={512} autoFocus={action==="rename"} disabled={busy} onChange={e=>setTitle(e.target.value)}/></label>:<p>{thread.title||thread.firstUserMessagePreview||"New thread"}</p>}
    {action==="delete"&&<p className="meta">This removes the conversation history. Existing repository files are not deleted.</p>}
    <div className="modal-actions">{(!action||action==="pin")&&<button className="secondary" disabled={busy} onClick={()=>void run(async()=>unwrap(await window.nexus.call(host.serverId,"patchConversation",thread.conversationId,{expectedRevision:thread.attrRevision,pinned:!thread.pinned})))}>{thread.pinned?"Unpin":"Pin"}</button>}{(!action||action==="archive")&&<button className="secondary" disabled={busy||active||waiting} title={waiting?"Answer the pending request first":undefined} onClick={()=>{const abandon=!thread.archivedAt&&!!snapshot.recoveryRequired&&!thread.executionClosedAt;if(abandon&&!window.confirm("Archive and permanently abandon unresolved execution? Earlier effects and uncertain delivery cannot be undone."))return;void run(async()=>unwrap(await window.nexus.call(host.serverId,"patchConversation",thread.conversationId,{expectedRevision:thread.attrRevision,archived:!thread.archivedAt,...(abandon?{abandonExecution:true as const}:{})})));}}>{thread.archivedAt?"Restore":"Archive"}</button>}{(!action||action==="rename")&&<button className="primary" disabled={busy||title.trim()===(thread.title??"")} onClick={()=>void run(async()=>unwrap(await window.nexus.call(host.serverId,"patchConversation",thread.conversationId,{expectedRevision:thread.attrRevision,title:title.trim()||null})))}>Rename</button>}</div>
    {error&&<p role="alert" className="error">{error}</p>}
    {(!action||action==="delete")&&<button className="danger-button" disabled={busy||active} onClick={()=>{if(window.confirm("Delete this Nexus thread? Its conversation history will be removed."))void run(async()=>unwrap(await window.nexus.call(host.serverId,"deleteConversation",thread.conversationId,thread.attrRevision)),true);}}>Delete thread</button>}
  </Modal>;
}
