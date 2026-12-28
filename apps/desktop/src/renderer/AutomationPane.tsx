import type { ScheduledTask } from "@nexus/client/types";
import { useRef, useState } from "react";
import { skipToken, useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Clock, Info, RefreshCw, Zap } from "lucide-react";
import { submitManualRun,manualRunSlot, automationActionLabel, automationDefinitionIssue, automationDefinitionLabel, automationRunPresentation, automationRunStatusLabel, automationStatus, automationTargetLabel, automationTriggerLabel, matchesAutomationFilter, scheduledRunStatus } from "@nexus/client/automations";
import { conditionLabel } from "@nexus/client/scheduledTasks";
import { BACKEND_LABELS, type AutomationDefinition } from "@nexus/client/types";
import { unwrap, type HostStatus } from "../shared/bridge";
import { Modal } from "./Modal";
import { ScheduledTaskDialog } from "./ScheduledTaskDialog";
import { TaskDialog, TaskRows } from "./ExecutionPane";

type Props={host:HostStatus;openThread:(id:string)=>void};
type View={kind:"definition";id:string}|{kind:"edit";id?:string;revision?:string}|{kind:"runs";jobId?:string;runId?:string}|{kind:"task";id:string};
const hostKey=(h:HostStatus)=>["host",h.serverId,h.deviceId];
const time=(value:number|string|null)=>value==null?"—":new Date(value).toLocaleString();
const row=(label:string,value:string)=><div className="home-row"><div className="meta">{label}</div><div className="long-text">{value}</div></div>;

function DefinitionDialog({host,id,ready,close,openThread,onRuns,onEdit}:{host:HostStatus;id:string;ready:boolean;close:()=>void;openThread:(id:string)=>void;onRuns:()=>void;onEdit:(revision:string)=>void}){
  const prefix=hostKey(host),qc=useQueryClient();
  const query=useQuery({queryKey:[...prefix,"automation",id],queryFn:()=>window.nexus.call(host.serverId,"getAutomation",id).then(unwrap),refetchInterval:5000,retry:false,refetchOnMount:"always"});
  const def=query.data;
  const triggerIssue=def?automationDefinitionIssue(def):null;
  const [busy,setBusy]=useState(false),[error,setError]=useState(""),[notice,setNotice]=useState("");
  const lock=useRef(false);
  const slot=manualRunSlot(host.serverId,host.deviceId,id,def?.revision);
  const retry=Boolean(useQuery<string|null>({...slot,queryFn:skipToken}).data);
  const blocked=!ready||busy||query.isError||!query.isFetchedAfterMount||!def||def.running||Boolean(triggerIssue);
  // The buttons wait only for what this dialog shows; the rest of the Host refreshes behind it.
  const refreshShown=async()=>{
    await Promise.all([["automation",id],["automations"],["activity"]].map(key=>qc.invalidateQueries({queryKey:[...prefix,...key]})));
    void qc.invalidateQueries({queryKey:prefix,predicate:q=>!["automation","automations","activity"].includes(q.queryKey[prefix.length] as string)});
  };
  const perform=async(action:(d:AutomationDefinition)=>Promise<unknown>,removed=false)=>{
    if(lock.current||blocked||!def||!def.permissions.manage)return;
    lock.current=true;setBusy(true);setError("");setNotice("");
    try{
      await action(def);
      await refreshShown();
      if(removed)close();
    }catch(e){
      setError((e as Error).message+" Check the current state before retrying.");
      await refreshShown();
    }finally{lock.current=false;setBusy(false);}
  };
  const confirmRun=()=>{
    if(!def?.permissions.run)return;
    const question=retry?"Retry the same request on "+host.name+"? Check Run history first. If not received, the action will start now.":"Run "+def.name+" now on "+host.name+"?";
    if(!window.confirm(question))return;
    void perform(async d=>{
      await submitManualRun(qc,slot,()=>crypto.randomUUID(),requestId=>window.nexus.call(host.serverId,"runAutomation",d.id,d.revision,requestId).then(unwrap));
      setNotice("Run requested. Inspect its actual outcome in Run history.");
    });
  };
  const body=def?.action.kind==="agent"?def.action.prompt:def?.action.script;
  return <Modal title={def?.name??"Automation"} close={close} busy={busy} wide>
    <p className="meta">{host.name}</p>
    {query.isLoading&&<p className="meta">Loading…</p>}
    {query.isError&&<p className="error">Definition unavailable. Any displayed data is last known.</p>}
    {def&&<>
      {row("Status",def.running?"Dispatching":def.enabled?"Enabled":"Disabled")}
      {row("Trigger",automationTriggerLabel(def.trigger))}
      {row("Action",automationActionLabel(def))}
      {row("Target",automationTargetLabel(def))}
      {def.action.kind==="agent"&&def.action.backend&&row("Backend",def.action.backend)}
      {def.action.kind==="agent"&&def.action.model&&row("Model",def.action.model)}
      {def.action.kind==="agent"&&def.action.reasoningEffort&&row("Reasoning",def.action.reasoningEffort)}
      {def.action.kind==="command"&&row("Timeout",def.action.timeoutSec+"s")}
      {def.action.workTarget&&row("Work target",def.action.workTarget==="source"?"Source project":[def.action.workTarget.projectId,def.action.workTarget.rootId,def.action.workTarget.workingDirectory].filter(Boolean).join(" / "))}
      {def.filter?.projectIds?.length?row("Projects",def.filter.projectIds.join(", ")):null}
      {def.filter?.conversationIds?.length?row("Threads",def.filter.conversationIds.join(", ")):null}
      {def.filter?.backends?.length?row("Backends",def.filter.backends.join(", ")):null}
      {def.filter?.origins?.length?row("Origins",def.filter.origins.join(", ")):null}
      {def.filter?.condition&&row("Condition",conditionLabel(def.filter.condition))}
      {def.filter?.probe&&row("Probe",def.filter.probe.command)}
      {def.filter?.decision&&row("Decision filter",(def.filter.decision.enabled?"On · ":"Off · ")+def.filter.decision.prompt)}
      {def.nextRunAtMs!=null&&row("Next run",time(def.nextRunAtMs))}
      {def.lastDispatchStatus&&row("Last dispatch",def.lastDispatchStatus)}
      {body!==undefined&&<div className="inspector-record"><strong>{def.action.kind==="agent"?"Prompt":"Script"}</strong><p className="long-text">{body}</p></div>}
      {!def.permissions.readBody&&<p className="meta">Full definition and management require host administrator authority. Use an authorized agent or the host CLI.</p>}
      <div className="inline-actions"><button className="secondary" disabled={busy} onClick={onRuns}>Run history</button>
        {def.action.kind==="agent"&&def.action.target.kind==="conversation"&&<button className="secondary" disabled={busy||query.isError} onClick={()=>{if(def.action.kind==="agent"&&def.action.target.kind==="conversation")openThread(def.action.target.conversationId);}}>Open Thread</button>}
      </div>
      {def.permissions.manage&&!triggerIssue&&<div className="inspector-record"><div className="inline-actions">
        <button className="secondary" disabled={blocked} onClick={()=>void perform(d=>window.nexus.call(host.serverId,"setAutomationEnabled",d.id,!d.enabled,d.revision).then(unwrap))}>{def.enabled?"Disable":"Enable"}</button>
        {def.permissions.run?<button className="secondary" disabled={blocked} onClick={confirmRun}>{retry?"Retry same request":"Run now"}</button>:<span className="meta">Manual execution requires a source event.</span>}
        {def.permissions.test&&<button className="secondary" disabled={blocked||def.enabled} onClick={()=>{if(window.confirm("Execute the registered condition probe on "+host.name+"?"))void perform(async d=>{const result=unwrap(await window.nexus.call(host.serverId,"testAutomation",d.id,d.revision));setNotice((result.matched?"Matched":"Not matched")+" · Exit "+result.exitCode);});}}>Test condition</button>}
        {def.trigger.kind==="schedule"&&def.action.kind==="agent"&&<button className="secondary" disabled={blocked} onClick={()=>onEdit(def.revision)}>Edit schedule</button>}
        <button className="danger-button" disabled={blocked} onClick={()=>{if(window.confirm("Delete "+def.name+" on "+host.name+"? Existing runs and Threads are retained."))void perform(d=>window.nexus.call(host.serverId,"deleteAutomation",d.id,d.revision).then(unwrap),true);}}>Delete automation</button>
      </div></div>}
    </>}
    {error&&<p role="alert" className="error">{error}</p>}{notice&&<p role="status">{notice}</p>}
    <div className="modal-actions"><button className="secondary" disabled={busy||query.isFetching} onClick={()=>void query.refetch()}>Refresh</button><button className="secondary" disabled={busy} onClick={close}>Close</button></div>
  </Modal>;
}

function ScheduleEditor({host,id,revision,close}:{host:HostStatus;id?:string;revision?:string;close:()=>void}){
  const loaded=useRef<ScheduledTask|null>(null);
  const query=useQuery({queryKey:[...hostKey(host),"schedule-edit",id,revision],queryFn:()=>window.nexus.call(host.serverId,"getScheduledTask",id!).then(unwrap),enabled:!!id,retry:false,staleTime:0,refetchOnMount:"always"});
  if(!id)return <ScheduledTaskDialog host={host} close={close}/>;
  // Once loaded, the editor stays up so that a later read failure cannot discard its draft.
  if(!loaded.current&&query.isFetchedAfterMount&&!query.isError&&query.data&&query.data.configVersion===revision)loaded.current=query.data;
  if(loaded.current)return <ScheduledTaskDialog host={host} job={loaded.current} close={close}/>;
  return <Modal title="Edit schedule" close={close}><p className={query.isError||query.isFetchedAfterMount?"error":"meta"}>{query.isError||query.isFetchedAfterMount?"Definition changed or is unavailable. Reopen it before editing.":"Loading…"}</p></Modal>;
}

export function RunsDialog({host,jobId,runId,close,openThread,openTask,select}:Props&{jobId?:string;runId?:string;close:()=>void;openTask:(id:string)=>void;select:(id?:string)=>void}){
  const prefix=hostKey(host);
  const list=useInfiniteQuery({queryKey:[...prefix,"scheduled-runs",jobId??null],queryFn:({pageParam})=>window.nexus.call(host.serverId,"listScheduledRuns",pageParam,jobId).then(unwrap),initialPageParam:undefined as number|undefined,getNextPageParam:p=>p.nextBeforeSeq??undefined,enabled:!runId,refetchInterval:!runId?10000:false,retry:false});
  const detail=useQuery({queryKey:[...prefix,"scheduled-run",runId],queryFn:()=>window.nexus.call(host.serverId,"getScheduledRun",runId!).then(unwrap),enabled:!!runId,refetchInterval:5000,retry:false});
  const run=detail.data;
  const presentation=run?automationRunPresentation(run):null;
  const runs=list.data?.pages.flatMap(p=>p.runs)??[];
  return <Modal title={runId?"Automation run":"Run history"} close={close} wide>
    <p className="meta">{host.name}</p>
    {runId?<><button className="secondary" onClick={()=>select()}>Back to run history</button>
      {detail.isLoading&&<p className="meta">Loading…</p>}{detail.isError&&<p className="error">Current run status unavailable.</p>}
      {run&&presentation&&<>
        {row("Definition",run.jobName+(run.definitionAvailable?"":" (removed)"))}{row("Run ID",run.id)}
        {row("Status",scheduledRunStatus(run)+(detail.isError?" · last known":""))}
        {row("Trigger",({event:"Event",schedule:"Schedule",legacy:"Host update required",unknown:"Unknown trigger type"})[presentation.trigger])}
        {row("Execution",({event:"Event",manual:"Manual",scheduled:"Scheduled",legacy:"Host update required",unknown:"Unknown execution mode"})[presentation.mode])}
        {run.eventType&&row("Event",run.eventType)}{row("Target",run.actionKind==="command"?"Command":run.targetKind.replaceAll("_"," "))}
        {run.forkMode&&row("Fork mode",run.forkMode.replaceAll("_"," "))}
        {run.scheduledForMs!==null&&row("Scheduled for",time(run.scheduledForMs))}
        {row("Started",time(run.startedAtMs))}{row("Dispatch settled",time(run.finishedAtMs))}
        {run.backendKind&&row("Backend",BACKEND_LABELS[run.backendKind].full)}
        {run.turnId&&row("Turn ID",run.turnId)}{run.projectId&&row("Project",run.projectId)}
        {run.reasonCode&&row("Outcome",run.reasonCode)}
        {run.decisionStatus&&row("Decision",run.decisionStatus+(run.decisionReason?" · "+run.decisionReason:""))}
        {run.state==="accepted"&&<p className="meta">Dispatch acceptance and execution completion are separate states.</p>}
        <div className="inline-actions">
          {run.conversationId&&<button className="secondary" disabled={detail.isError} onClick={()=>openThread(run.conversationId!)}>Open execution Thread</button>}
          {run.sourceConversationId&&run.sourceConversationId!==run.conversationId&&<button className="secondary" disabled={detail.isError} onClick={()=>openThread(run.sourceConversationId!)}>Open source Thread</button>}
          {run.taskId&&<button className="secondary" disabled={detail.isError} onClick={()=>openTask(run.taskId!)}>Open execution Task</button>}
          {run.sourceTaskId&&run.sourceTaskId!==run.taskId&&<button className="secondary" disabled={detail.isError} onClick={()=>openTask(run.sourceTaskId!)}>Open source Task</button>}
        </div>
      </>}
      <button className="secondary" disabled={detail.isFetching} onClick={()=>void detail.refetch()}>Refresh</button>
    </>:<>
      {list.isLoading&&<p className="meta">Loading…</p>}{list.isError&&<p className="error">Run history unavailable.</p>}
      {runs.map(r=><div className="home-row" key={r.id}><div><strong>{r.jobName}</strong><p className="meta">{automationRunStatusLabel(r)} · {time(r.startedAtMs)}</p></div><button className="secondary" onClick={()=>select(r.id)}>Inspect run</button></div>)}
      {list.isSuccess&&!runs.length&&<p className="meta">No recorded runs.</p>}
      {list.hasNextPage&&<button className="secondary" disabled={list.isFetching} onClick={()=>void list.fetchNextPage()}>Load older runs</button>}
      <button className="secondary" disabled={list.isFetching} onClick={()=>void list.refetch()}>Refresh</button>
    </>}
  </Modal>;
}

export function AutomationPane({host,openThread,hideTitle=false}:Props&{hideTitle?:boolean}){
  const prefix=hostKey(host),[view,setView]=useState<View|null>(null);
  const [triggerFilter,setTriggerFilter]=useState<"all"|"schedule"|"event">("all");
  const close=()=>setView(null);
  const activity=useQuery({queryKey:[...prefix,"activity"],queryFn:()=>window.nexus.call(host.serverId,"getSystemActivity").then(unwrap),refetchInterval:5000});
  const definitions=useQuery({queryKey:[...prefix,"automations"],queryFn:()=>window.nexus.call(host.serverId,"listAutomations").then(unwrap),refetchInterval:5000,retry:false});
  const tasks=useInfiniteQuery({queryKey:[...prefix,"task-history"],queryFn:({pageParam})=>window.nexus.call(host.serverId,"listTaskExecutions",pageParam).then(unwrap),initialPageParam:undefined as {createdAt:string;id:string}|undefined,getNextPageParam:p=>p.next??undefined,refetchInterval:10000});
  const rows=(definitions.data??[]).filter(d=>matchesAutomationFilter(d,triggerFilter));
  const ready=activity.isSuccess&&!activity.isError&&definitions.isSuccess&&!definitions.isError&&activity.data.restartState==="idle";
  const navigate=(id:string)=>{close();openThread(id);};
  return <>
    <div className="inspector-toolbar">{hideTitle?<span/>:<h2>Automation</h2>}<div className="inline-actions"><button className="icon-button" aria-label="Refresh automation" disabled={definitions.isFetching||activity.isFetching} onClick={()=>{void definitions.refetch();void activity.refetch();}}><RefreshCw size={15}/></button><button className="secondary" onClick={()=>setView({kind:"runs"})}>Run history</button><button className="primary" disabled={!ready} onClick={()=>setView({kind:"edit"})}>New schedule</button></div></div>
    {activity.isError&&<div className="ui-banner is-error"><AlertTriangle size={15}/><span>Host unavailable.</span></div>}
    {activity.data?.cronEnabled===false&&<div className="ui-banner"><Info size={15}/><span>Automatic scheduling is off. Manual execution remains available for eligible definitions.</span></div>}
    {definitions.isLoading&&<p className="meta">Loading…</p>}{definitions.isError&&<div className="ui-banner is-error"><AlertTriangle size={15}/><span>Automation definitions unavailable.</span><button className="secondary" onClick={()=>void definitions.refetch()}>Retry</button></div>}
    <section className="ui-card">
      <div className="ui-card-header">
        <div className="ui-card-header-main"><h2>Definitions</h2><span className="ui-badge">{rows.length}</span></div>
        <select aria-label="Trigger filter" style={{width:"auto",maxWidth:180,minHeight:30,padding:"4px 28px 4px 10px",fontSize:12}} value={triggerFilter} onChange={e=>setTriggerFilter(e.target.value as typeof triggerFilter)}><option value="all">All triggers</option><option value="schedule">Schedule</option><option value="event">Event</option></select>
      </div>
      <div className="ui-card-body is-flush">
        {rows.length>0?<div className="ui-list">
          {[rows.filter(d=>d.enabled||d.running),rows.filter(d=>!d.enabled&&!d.running)].map((group,paused)=>{const items=group.map(def=>{
            const last=activity.data?.scheduledRuns?.find(run=>run.jobId===def.id);
            return <div className="ui-list-row" key={def.id}>
              <div className="ui-list-row-main">
                <div className="ui-list-row-title"><span>{def.name}</span><span className={"ui-badge "+(def.running?"is-running":def.enabled?"is-success":"")}>{def.running?"Running":def.enabled?"Enabled":"Disabled"}</span></div>
                <div className="ui-list-row-meta">{automationDefinitionLabel(def)} · {automationStatus(def,activity.data?.cronEnabled!==false)}{last?" · Last: "+automationRunStatusLabel(last):def.lastDispatchStatus?" · Dispatch: "+def.lastDispatchStatus:""}{def.nextRunAtMs!=null?" · Next "+time(def.nextRunAtMs):""}</div>
              </div>
              <div className="ui-list-row-actions"><button className="secondary" disabled={definitions.isError} aria-label={"Inspect "+def.name} onClick={()=>setView({kind:"definition",id:def.id})}>Inspect</button></div>
            </div>;
          });
          return paused?group.length?<details className="paused-definitions" key="paused"><summary>Paused <span className="ui-badge">{group.length}</span></summary>{items}</details>:null:<div key="active">{items}</div>;})}
        </div>:definitions.isSuccess?<div className="ui-empty"><Clock size={22}/><span>No matching definitions.</span><span className="ui-footnote">Ask an agent to create or edit advanced automations.</span></div>:null}
      </div>
    </section>
    <section className="ui-card">
      <div className="ui-card-header"><h2>Background tasks & subagents</h2></div>
      <div className="ui-card-body">
        {tasks.isLoading?<p className="meta">Loading…</p>:tasks.isError?<div className="ui-banner is-error"><AlertTriangle size={15}/><span>Task history unavailable.</span></div>:(tasks.data?.pages.flatMap(p=>p.tasks).length??0)>0?<TaskRows tasks={tasks.data?.pages.flatMap(p=>p.tasks)??[]} open={id=>setView({kind:"task",id})}/>:<div className="ui-empty"><Zap size={22}/><span>No recent tasks</span></div>}
        {tasks.hasNextPage&&<div><button className="secondary" onClick={()=>void tasks.fetchNextPage()} disabled={tasks.isFetchingNextPage}>Load more tasks</button></div>}
      </div>
    </section>
    {view?.kind==="definition"&&<DefinitionDialog host={host} id={view.id} ready={ready} close={close} openThread={navigate} onRuns={()=>setView({kind:"runs",jobId:view.id})} onEdit={revision=>setView({kind:"edit",id:view.id,revision})}/>}
    {view?.kind==="edit"&&<ScheduleEditor host={host} id={view.id} revision={view.revision} close={close}/>}
    {view?.kind==="runs"&&<RunsDialog host={host} jobId={view.jobId} runId={view.runId} close={close} openThread={navigate} openTask={id=>setView({kind:"task",id})} select={runId=>setView({...view,runId})}/>}
    {view?.kind==="task"&&<TaskDialog host={host} id={view.id} close={close}/>}
  </>;
}
