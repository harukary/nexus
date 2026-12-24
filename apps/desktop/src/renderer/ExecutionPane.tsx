import type { ScheduledTask } from "@nexus/client/types";
import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Bot, Terminal, RefreshCw } from "lucide-react";
import { BACKEND_LABELS, type ConversationSnapshot, type TaskExecution } from "@nexus/client/types";
import { currentRunningTurn } from "@nexus/client/queueUi";
import { ScheduledTaskDialog } from "./ScheduledTaskDialog";
import { unwrap, type HostStatus } from "../shared/bridge";
import { Modal } from "./Modal";

export function taskLabel(task:TaskExecution){
  return task.subagent?task.subagent.selection.kind==="named"?task.subagent.selection.name:task.subagent.settings.model:task.kind==="subagent"?"Subagent":"Background task";
}
export function TaskDialog({host,id,close}:{host:HostStatus;id:string;close:()=>void}){
  const qc=useQueryClient(),prefix=["host",host.serverId,host.deviceId,"task",id];
  const [busy,setBusy]=useState(false),[error,setError]=useState("");
  const task=useQuery({queryKey:prefix,queryFn:()=>window.nexus.call(host.serverId,"getTaskExecution",id).then(unwrap),
    refetchInterval:q=>["running","queued"].includes(q.state.data?.status??"")?2000:false});
  const item=task.data;
  const logs=useQuery({queryKey:[...prefix,"logs"],enabled:!!item?.logsAvailable,queryFn:()=>window.nexus.call(host.serverId,"getTaskExecutionLogs",id).then(unwrap),refetchInterval:item?.status==="running"?2000:false});
  const cancel=async()=>{
    if(busy||!item?.cancelAvailable||!window.confirm("Request cancellation of this task on "+host.name+"?"))return;
    setBusy(true);setError("");
    try{unwrap(await window.nexus.call(host.serverId,"cancelTaskExecution",id));await task.refetch();await qc.invalidateQueries({queryKey:["host",host.serverId,host.deviceId,"activity"]});}
    catch(e){setError((e as Error).message);}finally{setBusy(false);}
  };
  return <Modal title={item?taskLabel(item):"Task"} close={close} busy={busy} wide>
    {task.isLoading&&<p className="meta">Loading…</p>}{task.isError&&<p className="error">Task unavailable.</p>}
    {item&&<><p className="meta">{host.name} · {item.status}{item.cancelRequestedAt?" · Cancellation requested":""}{item.exitCode!==null?" · Exit "+item.exitCode:""}</p>
      {item.subagent&&<p>{BACKEND_LABELS[item.subagent.settings.backend].full} · {item.subagent.settings.model} · {item.subagent.settings.sandbox}</p>}
      {item.failureCode&&<p className="error">{item.failureCode}</p>}
      {item.logsAvailable?<><div className="inspector-toolbar"><strong>Recent logs</strong><button className="icon-button" aria-label="Refresh logs" onClick={()=>void logs.refetch()}><RefreshCw size={15}/></button></div>{logs.isLoading&&<p className="meta">Loading logs…</p>}{logs.isError&&<p className="error">Logs unavailable.</p>}{logs.data&&<><pre className="file-preview">{logs.data.content}</pre>{logs.data.truncated&&<p className="meta">Only the bounded log tail is shown.</p>}</>}</>:<p className="meta">No logs available.</p>}
    </>}
    {error&&<p className="error" role="alert">{error}</p>}
    <div className="modal-actions">{item?.cancelAvailable&&<button className="danger-button" disabled={busy} onClick={()=>void cancel()}>Cancel task</button>}<button className="secondary" disabled={busy} onClick={close}>Close</button></div>
  </Modal>;
}
export function TaskRows({tasks,open}:{tasks:TaskExecution[];open:(id:string)=>void}){
  return <>{tasks.map(task=><button className="completion-row" key={task.id} onClick={()=>open(task.id)}>{task.kind==="subagent"?<Bot size={16}/>:<Terminal size={16}/>}<span><strong>{taskLabel(task)}</strong><small>{task.status}{task.cancelRequestedAt?" · cancelling":""}{task.durationMs!=null?" · "+Math.round(task.durationMs/1000)+"s":""}</small></span></button>)}{tasks.length===0&&<p className="meta">No recent tasks</p>}</>;
}
export function ExecutionPane({host,threadId,snapshot}:{host:HostStatus;threadId:string;snapshot:ConversationSnapshot}){
  const qc=useQueryClient(),prefix=["host",host.serverId,host.deviceId];
  const activity=useQuery({queryKey:[...prefix,"activity"],queryFn:()=>window.nexus.call(host.serverId,"getSystemActivity").then(unwrap),refetchInterval:5000});
  const jobs=useQuery({queryKey:[...prefix,"scheduled-tasks",threadId],queryFn:()=>window.nexus.call(host.serverId,"listScheduledTasks",threadId).then(unwrap),refetchInterval:10000});
  const [task,setTask]=useState<string|null>(null);
  const [objective,setObjective]=useState("");
  const [editor,setEditor]=useState<{id?:string;revision?:string}|null>(null);
  const selected=useQuery({queryKey:[...prefix,"schedule-edit",editor?.id,editor?.revision],
    enabled:!!editor?.id,queryFn:()=>window.nexus.call(host.serverId,"getScheduledTask",editor!.id!).then(unwrap),
    retry:false,staleTime:0,refetchOnMount:"always"});
  const loaded=useRef<ScheduledTask|null>(null);
  if(editor?.id&&loaded.current?.id!==editor.id&&selected.isFetchedAfterMount&&!selected.isError&&selected.data?.configVersion===editor.revision)loaded.current=selected.data??null;
  const closeEditor=()=>{loaded.current=null;setEditor(null);void jobs.refetch();};
  const [busy,setBusy]=useState(false),[error,setError]=useState("");
  const lock=useRef(false);
  const goal=snapshot.goal;
  const current=goal&&["active","waiting","paused","blocked","usage_limited"].includes(goal.status);
  const run=async(action:"start"|"pause"|"resume"|"cancel")=>{
    if(lock.current)return;
    if(action==="cancel"&&!window.confirm("Cancel this goal?"))return;
    lock.current=true;setBusy(true);setError("");
    try{unwrap(await window.nexus.call(host.serverId,"goalAction",threadId,action,action==="start"?objective.trim():undefined));setObjective("");}
    catch(e){setError((e as Error).message);}finally{await qc.invalidateQueries({queryKey:["thread",host.serverId,threadId]});setBusy(false);lock.current=false;}
  };
  const active=currentRunningTurn(snapshot);
  const context=snapshot.executionContext;
  return <div className="inspector-content">
    <div className="inspector-record"><strong>Execution</strong><p className="meta">{active?active.status:"Idle"}{active?" · "+BACKEND_LABELS[active.backendKind].full:""}</p>
      {context&&<p className="meta">{context.model??BACKEND_LABELS[context.backend].full}{context.reasoningEffort?" · "+context.reasoningEffort:""}</p>}
      {context?.usedTokens!=null&&context.windowTokens!=null&&context.windowTokens>0&&<><progress max={context.windowTokens} value={Math.min(context.usedTokens,context.windowTokens)}/><p className="meta">{context.usedTokens.toLocaleString()} / {context.windowTokens.toLocaleString()} tokens</p></>}
      {snapshot.recoveryRequired&&<p className="error">Recovery required</p>}
    </div>
    {host.info?.capabilities.goals&&<div className="inspector-record"><strong>Goal</strong>{goal&&<><p className="long-text">{goal.objective}</p><small className="meta">{goal.status}{goal.stopReason?" · "+goal.stopReason:""}</small></>}
      {current?<div className="inline-actions"><button className="secondary" disabled={busy} onClick={()=>void run(goal.status==="active"||goal.status==="waiting"?"pause":"resume")}>{goal.status==="active"||goal.status==="waiting"?"Pause":"Resume"}</button><button className="secondary" disabled={busy} onClick={()=>void run("cancel")}>Cancel goal</button></div>:<><textarea rows={3} aria-label="Goal objective" placeholder="Set a goal" value={objective} onChange={e=>setObjective(e.target.value)}/><button className="primary" disabled={busy||!objective.trim()||!!snapshot.conversation.archivedAt||!!snapshot.recoveryRequired} onClick={()=>void run("start")}>Start goal</button></>}
      {error&&<p className="error" role="alert">{error}</p>}</div>}
    <div className="inspector-toolbar"><strong>Tasks & subagents</strong><button className="icon-button" aria-label="Refresh execution" onClick={()=>{void activity.refetch();void jobs.refetch();}}><RefreshCw size={14}/></button></div>
    {activity.isLoading?<p className="meta">Loading…</p>:activity.isError?<p className="error">Activity unavailable.</p>:<TaskRows tasks={activity.data?.tasks.filter(item=>item.conversationId===threadId)??[]} open={setTask}/>}
    <div className="inspector-record"><div className="inspector-toolbar"><strong>Scheduled tasks</strong><button className="secondary" disabled={!jobs.isSuccess||jobs.isError||!!snapshot.conversation.archivedAt||threadId.startsWith("system:")} onClick={()=>setEditor({})}>New task</button></div>{jobs.isLoading&&<p className="meta">Loading…</p>}{jobs.isError&&<p className="error">Schedules unavailable.</p>}{jobs.data?.map(job=><button className="completion-row" disabled={jobs.isError} key={job.id} onClick={()=>setEditor({id:job.id,revision:job.configVersion})}><span><strong>{job.name}</strong><small className="meta">{job.running?"Running":job.enabled?"Enabled":"Paused"}</small></span></button>)}{jobs.data?.length===0&&<p className="meta">No schedules</p>}</div>
    {editor&&(!editor.id||loaded.current?.id===editor.id?
      <ScheduledTaskDialog host={host} job={editor.id?loaded.current!:undefined} thread={{id:threadId,title:snapshot.conversation.title??"Current thread"}} close={closeEditor}/>:
      <Modal title="Edit schedule" close={closeEditor}><p className={selected.isError||selected.isFetchedAfterMount?"error":"meta"}>{selected.isError||selected.isFetchedAfterMount?"Definition changed or is unavailable. Reopen it before editing.":"Loading…"}</p></Modal>)}
    {task&&<TaskDialog host={host} id={task} close={()=>setTask(null)}/>}
  </div>;
}
