import { useRef, useState } from "react";
import { Info } from "lucide-react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ScheduledTask, ScheduledTaskCondition, ScheduledTaskSchedule, ScheduledTaskSettings } from "@nexus/client/types";
import { conditionLabel, deviceTimeZone, fromScheduleForm, toCondition, toScheduleForm, WEEKDAYS } from "@nexus/client/scheduledTasks";
import { SCHEDULE_CREATION_SLOT, unwrap, type HostStatus } from "../shared/bridge";
import { Modal } from "./Modal";
import { useDecisionModel } from "./DecisionModel";
import { DECISION_MODEL_AUTH_OFF_MESSAGE, DECISION_PROMPT_TEMPLATES, insertDecisionTemplate } from "@nexus/client/decisionModel";

const schedules:Array<[ScheduledTaskSchedule["kind"],string]>=[["at","Once"],["every","Every N seconds"],["hourly","Hourly"],["interval","Aligned interval"],["daily","Daily"],["weekly","Weekly"]];
const conditions:Array<[ScheduledTaskCondition["kind"],string]>=[["command_success","Exit code 0"],["command_exit_code","Exit code"],["stdout_contains","Output contains"],["stdout_regex","Output matches"],["stdout_changed","Output changed"],["always","Always"]];
type Props={host:HostStatus;job?:ScheduledTask;thread?:{id:string;title:string};bot?:{id:string;name:string};close:()=>void};
export function ScheduledTaskDialog({host,job,thread,bot,close}:Props){
  const qc=useQueryClient(),prefix=["host",host.serverId,host.deviceId];
  const [name,setName]=useState(job?.name??""),[message,setMessage]=useState(job?.message??"");
  const [enabled,setEnabled]=useState(job?.enabled??true),[deleteAfterRun,setDeleteAfterRun]=useState(job?.deleteAfterRun??false);
  const [form,setForm]=useState(()=>toScheduleForm(job?.schedule));
  const originalCondition=job?.condition;
  const [condition,setCondition]=useState<ScheduledTaskCondition["kind"]>(originalCondition?.kind??"command_success");
  const [value,setValue]=useState(originalCondition?.kind==="command_exit_code"?String(originalCondition.exitCode):originalCondition?.kind==="stdout_contains"?originalCondition.value:originalCondition?.kind==="stdout_regex"?originalCondition.pattern:"");
  const [flags,setFlags]=useState(originalCondition?.kind==="stdout_regex"?originalCondition.flags??"":"");
  const [target,setTarget]=useState(thread?.id??job?.conversationId??"");
  const [decisionEnabled,setDecisionEnabled]=useState(job?.decision?.enabled??false),[decisionPrompt,setDecisionPrompt]=useState(job?.decision?.prompt??"");
  const decisionModel=useDecisionModel(host);
  const [query,setQuery]=useState("");
  const [busy,setBusy]=useState(false),[blocked,setBlocked]=useState(false),[error,setError]=useState(""),[notice,setNotice]=useState("");
  const lock=useRef(false);
  const pending=useQuery({queryKey:[...prefix,"schedule-creation-pending"],enabled:!job,queryFn:()=>window.nexus.pendingSend(host.serverId,SCHEDULE_CREATION_SLOT).then(unwrap),staleTime:0,refetchOnMount:"always",retry:false});
  const latest=useQuery({queryKey:[...prefix,"scheduled-task",job?.id],enabled:!!job,queryFn:()=>window.nexus.call(host.serverId,"getScheduledTask",job!.id).then(unwrap),refetchInterval:5000,refetchOnMount:"always",staleTime:0,retry:false});
  const navigation=useInfiniteQuery({queryKey:[...prefix,"schedule-targets",query.trim()],enabled:!job&&!thread&&!bot,
    queryFn:({pageParam})=>window.nexus.call(host.serverId,"listNavigation",{limit:100,cursor:pageParam,q:query.trim(),archived:false}).then(unwrap),
    initialPageParam:undefined as string|undefined,getNextPageParam:p=>p.nextCursor??undefined});
  const candidates=navigation.data?.pages.flatMap(p=>p.conversations).filter(c=>!c.archivedAt&&!c.botId&&!c.conversationId.startsWith("system:"))??[];
  const [selectedLabel,setSelectedLabel]=useState(thread?.title??"");
  const connected=host.state==="connected";
  const draft=JSON.stringify([name,message,enabled,deleteAfterRun,form,condition,value,flags,target,decisionEnabled,decisionPrompt]);
  const initialDraft=useRef(draft);
  const dismiss=()=>{if(!lock.current&&(draft===initialDraft.current||window.confirm("Discard unsaved task changes?")))close();};
  const activity=useQuery({queryKey:[...prefix,"activity"],enabled:connected,queryFn:()=>window.nexus.call(host.serverId,"getSystemActivity").then(unwrap),retry:false});
  const stale=!!job&&(!latest.data||latest.data.configVersion!==job.configVersion||latest.isError);
  const running=!!(latest.data?.running??job?.running);
  const canMutate=connected&&!busy&&!blocked&&!stale&&!running&&(!!job||pending.isFetchedAfterMount&&pending.isSuccess&&!pending.data&&!pending.isError);
  const refresh=async()=>{
    await qc.invalidateQueries({queryKey:[...prefix,"scheduled-tasks"]});
    await qc.invalidateQueries({queryKey:[...prefix,"automations"]});
    await qc.invalidateQueries({queryKey:[...prefix,"automation"]});
    await qc.invalidateQueries({queryKey:[...prefix,"bots"]});
    await qc.invalidateQueries({queryKey:[...prefix,"activity"]});
    await qc.invalidateQueries({queryKey:[...prefix,"navigation"]});
    await qc.invalidateQueries({queryKey:["thread",host.serverId]});
  };
  const run=async(fn:()=>Promise<void>)=>{
    if(lock.current||!canMutate)return;
    lock.current=true;setBusy(true);setError("");setNotice("");
    try{await fn();}catch(e){
      setError((e as Error).message);
      const kind=(e as {kind?:string}).kind;
      if(kind==="uncertain"||kind==="network"||kind==="unavailable"||kind==="conflict"){
        setBlocked(true);setError((e as Error).message+" Check the current task list before trying again.");
      }
      if(!job)await pending.refetch();
      await refresh();
    }finally{setBusy(false);lock.current=false;}
  };
  const save=()=>void run(async()=>{
    if(!name.trim()||!message.trim())throw new Error("Enter a task name and instructions.");
    const schedule=fromScheduleForm(form,job?.schedule);
    const nextEnabled=job?.enabled??enabled;
    if(nextEnabled&&schedule.kind==="at"&&schedule.atMs<=Date.now())throw new Error("Choose a future date and time.");
    const input:ScheduledTaskSettings={name:name.trim(),message:message.trim(),enabled:nextEnabled,schedule,deleteAfterRun:schedule.kind==="at"?deleteAfterRun:job?.schedule.kind===schedule.kind?job.deleteAfterRun:false};
    if(job){
      let nextCondition:ScheduledTaskCondition|null=null;
      if(job.probe)nextCondition=!originalCondition&&condition==="command_success"?null:
        originalCondition?.kind==="stdout_contains"&&condition==="stdout_contains"&&value===originalCondition.value?originalCondition:
        originalCondition?.kind==="stdout_regex"&&condition==="stdout_regex"&&value===originalCondition.pattern&&flags===(originalCondition.flags??"")?originalCondition:toCondition(condition,value,flags);
      const decisionChanged=decisionEnabled!==(job.decision?.enabled??false)||decisionPrompt.trim()!==(job.decision?.prompt??"");
      if(decisionEnabled&&!decisionPrompt.trim())throw new Error("Enter what the Decision filter should look for.");
      unwrap(await window.nexus.call(host.serverId,"updateScheduledTask",job.id,{...input,expectedConfigVersion:job.configVersion,...(job.probe?{condition:nextCondition}:{}),
        ...(job.probe&&decisionChanged?{decision:{enabled:decisionEnabled,prompt:decisionPrompt.trim()}}:{})}));
    }else if(bot){
      unwrap(await window.nexus.call(host.serverId,"createScheduledTask",{...input,botId:bot.id}));
    }else{
      if(!target)throw new Error("Select a thread first.");
      unwrap(await window.nexus.call(host.serverId,"createScheduledTask",{...input,conversationId:target}));
    }
    await refresh();close();
  });
  const remove=()=>{if(job&&window.confirm("Delete scheduled task "+job.name+" on "+host.name+"? Its thread will remain."))void run(async()=>{
    unwrap(await window.nexus.call(host.serverId,"deleteScheduledTask",job.id,job.configVersion));await refresh();close();
  });};
  const test=()=>{if(job?.probe&&!job.enabled&&window.confirm("Run the saved trigger command without starting the agent? The registered script may change its own state."))void run(async()=>{
    const result=unwrap(await window.nexus.call(host.serverId,"testScheduledTask",job.id,job.configVersion));
    setNotice((result.matched?"Condition matched":"Condition did not match")+" · Exit code "+result.exitCode+". No agent started.");
  });};
  const patch=(change:Partial<typeof form>)=>setForm(old=>({...old,...change}));
  const field=(title:string,current:string,change:(s:string)=>void,placeholder?:string)=><label className="field">{title}<input aria-label={title} value={current} disabled={busy||blocked} onChange={e=>change(e.target.value)} placeholder={placeholder}/></label>;
  const unresolved=pending.data;
  return <Modal title={job?"Scheduled task · "+job.name:"New scheduled task"} close={dismiss} busy={busy} wide>
    <p className="meta">{host.name}{job?" · "+(running?"Running":job.enabled?"Enabled":"Paused"):""}</p>
    {unresolved&&<div className="operation-notice"><strong>Unresolved schedule creation</strong><p>A previous create request may have succeeded. Inspect the host's scheduled task list before clearing this record. No automatic retry is performed.</p>
      <button className="secondary" disabled={busy} onClick={async()=>{setBusy(true);try{if(unwrap(await window.nexus.forgetPending(host.serverId,SCHEDULE_CREATION_SLOT,unresolved.requestId))){await pending.refetch();await refresh();close();}}catch(e){setError((e as Error).message);}finally{setBusy(false);}}}>Dismiss warning…</button></div>}
    {connected&&!job&&pending.isError&&<p className="error">Cannot check pending requests. <button onClick={()=>void pending.refetch()}>Retry</button></p>}
    {!connected&&<p className="meta" role="status">{host.name} is not connected. Your input is kept; saving resumes after reconnecting.</p>}
    {activity.data?.cronEnabled===false&&<div className="ui-banner"><Info size={15}/><span>Automatic scheduling is off on this host. A saved task will not run automatically.</span></div>}
    {connected&&stale&&job&&<p className="error">Task settings changed or are unavailable. Close and reopen to load the latest configuration.</p>}
    {field("Task name",name,setName,"Daily project review")}
    {job?<p className="meta">Target: {job.conversationId??(job.target.kind==="bot"?"Bot":job.target.kind==="dedicated"?"Dedicated thread":"New thread each run")}</p>:bot?<p className="meta">Bot: {bot.name}</p>:thread?<p className="meta">Thread: {thread.title}</p>:<>
      <label className="field">Find thread<input value={query} maxLength={200} onChange={e=>setQuery(e.target.value)} disabled={busy||blocked} placeholder="Title or project"/></label>
      {target&&<p className="meta">Selected: {selectedLabel||target}</p>}
      <label className="field">Thread<select aria-label="Target thread" value={target} disabled={busy||blocked} onChange={e=>{const item=candidates.find(c=>c.conversationId===e.target.value);setTarget(e.target.value);setSelectedLabel(item?.title??item?.firstUserMessagePreview??"Untitled");}}>
        <option value="">Choose an existing thread</option>{target&&!candidates.some(c=>c.conversationId===target)&&<option value={target}>{selectedLabel||target}</option>}
        {candidates.map(c=><option key={c.conversationId} value={c.conversationId}>{c.project?.name??"No project"} · {c.title??c.firstUserMessagePreview??"Untitled"}</option>)}
      </select></label>{navigation.hasNextPage&&<button className="secondary" disabled={navigation.isFetchingNextPage||busy} onClick={()=>void navigation.fetchNextPage()}>Load more threads</button>}
      {connected&&navigation.isError&&<p className="error">Thread list unavailable. <button onClick={()=>void navigation.refetch()}>Retry</button></p>}
      <p className="meta">To schedule a new thread, create it from Projects first.</p>
    </>}
    <div className="form-grid">
      <label className="field">Schedule<select aria-label="Schedule" value={form.kind} disabled={busy||blocked} onChange={e=>patch({kind:e.target.value as ScheduledTaskSchedule["kind"]})}>{schedules.map(([kind,label])=><option key={kind} value={kind}>{label}</option>)}</select></label>
      {form.kind==="at"?field("Date and time ("+deviceTimeZone()+")",form.dateTime,dateTime=>patch({dateTime}),"YYYY-MM-DD HH:mm"):form.kind==="every"?field("Interval (seconds, min 60)",form.everySeconds,everySeconds=>patch({everySeconds})):form.kind==="hourly"?field("Minute (0–59)",form.minute,minute=>patch({minute})):field(form.kind==="interval"?"Anchor time (HH:mm)":"Time (HH:mm)",form.time,time=>patch({time}))}
      {form.kind==="interval"&&field("Interval (hours, divides 24)",form.intervalHours,intervalHours=>patch({intervalHours}))}
      {form.kind==="weekly"&&<label className="field">Weekday<select value={form.weekday} disabled={busy||blocked} onChange={e=>patch({weekday:Number(e.target.value)})}>{WEEKDAYS.map((day,i)=><option key={day} value={i}>{day}</option>)}</select></label>}
      {form.kind!=="at"&&form.kind!=="every"&&field("Time zone",form.timeZone,timeZone=>patch({timeZone}))}
    </div>
    {form.kind==="at"&&<label className="option"><input type="checkbox" checked={deleteAfterRun} disabled={busy||blocked} onChange={e=>setDeleteAfterRun(e.target.checked)}/>Delete after successful run</label>}
    <label className="field">Instructions<textarea aria-label="Task instructions" rows={8} maxLength={200000} value={message} disabled={busy||blocked} onChange={e=>setMessage(e.target.value)} placeholder="What should the agent do?"/></label>
    {!job&&<label className="option"><input type="checkbox" checked={enabled} disabled={busy||blocked} onChange={e=>setEnabled(e.target.checked)}/>Enabled</label>}
    {job?.probe&&<div className="inspector-record"><strong>Registered trigger (managed by host CLI)</strong><pre className="file-preview">{job.probe.command}</pre>
      <label className="field">Run when<select value={condition} disabled={busy||blocked} onChange={e=>setCondition(e.target.value as ScheduledTaskCondition["kind"])}>{conditions.map(([kind,label])=><option key={kind} value={kind}>{label}</option>)}</select></label>
      {["command_exit_code","stdout_contains","stdout_regex"].includes(condition)&&field(condition==="command_exit_code"?"Exit code":condition==="stdout_regex"?"Regular expression":"Expected output",value,setValue)}
      {condition==="stdout_regex"&&field("Flags",flags,setFlags)}
      <p className="meta">{job.enabled?"Pause the task before testing.":"Tests use the saved condition: "+conditionLabel(job.condition)}</p>
      <button className="secondary" disabled={!canMutate||job.enabled} onClick={test}>Test saved trigger</button></div>}
    {job?.probe?<div className="inspector-record"><strong>Decision filter</strong>
      <label className="option"><input type="checkbox" checked={decisionEnabled} disabled={busy||blocked} onChange={e=>setDecisionEnabled(e.target.checked)}/>Ask the Decision Model before starting</label>
      {decisionEnabled&&<><label className="field">Template<select aria-label="Decision prompt template" value="" disabled={busy||blocked} onChange={e=>{const template=DECISION_PROMPT_TEMPLATES.find(item=>item.id===e.target.value);if(template)setDecisionPrompt(current=>insertDecisionTemplate(current,template.prompt));}}>
          <option value="">Insert a template…</option>{DECISION_PROMPT_TEMPLATES.map(item=><option key={item.id} value={item.id}>{item.label}</option>)}</select></label>
        <label className="field">Start only when<textarea aria-label="Decision prompt" rows={4} maxLength={4000} value={decisionPrompt} disabled={busy||blocked} onChange={e=>setDecisionPrompt(e.target.value)} placeholder="Which changes are worth waking the agent for?"/></label>
        {decisionModel.data&&!decisionModel.data.apiKeyConfigured&&<p className="ui-banner" role="status">No API key registered: this task runs on the mechanical condition only. Register one under Providers.</p>}
        {decisionModel.data?.apiKeyConfigured&&!decisionModel.data.enabled&&<p className="ui-banner" role="status">{decisionModel.data.disabledReason==="auth_error"?DECISION_MODEL_AUTH_OFF_MESSAGE:"The Decision Model is off: only the mechanical condition applies."}</p>}
        {decisionModel.isError&&<p className="error">Decision Model status unavailable.</p>}</>}
    </div>:<p className="meta">The Decision filter needs a trigger command registered through the host CLI.</p>}
    {notice&&<p role="status">{notice}</p>}{error&&<p className="error" role="alert">{error}</p>}
    <div className="modal-actions">{job&&<button className="danger-button" disabled={!canMutate} onClick={remove}>Delete task</button>}<button className="secondary" disabled={busy} onClick={dismiss}>Close</button><button className="primary" disabled={!canMutate||!name.trim()||!message.trim()||(!job&&!bot&&!target)} onClick={save}>{job?"Save task":"Create task"}</button></div>
  </Modal>;
}
