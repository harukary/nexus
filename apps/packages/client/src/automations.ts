import type {AutomationDefinition,AutomationRunReceipt,AutomationTrigger,ScheduledRun,ScheduledRunSummary} from "./types";
import {scheduleLabel} from "./scheduledTasks";

/** Keep an unconfirmed Run Now request across a visit to Run history.
 * Session cache only, never a background retry. Changing the host, actor,
 * definition or revision must not inherit another request's UUID. */
export function manualRunSlot(serverId:string,deviceId:string,id?:string,revision?:string){
  return {queryKey:["host",serverId,deviceId,"manual-run",id,revision] as const,gcTime:15*60_000};
}

type RunCache={
  getQueryData(key:readonly unknown[]):unknown;
  setQueryData(key:readonly unknown[],value:string|null):unknown;
};
export async function submitManualRun(cache:RunCache,slot:ReturnType<typeof manualRunSlot>,
  newId:()=>string,submit:(requestId:string)=>Promise<AutomationRunReceipt>){
  const pending=cache.getQueryData(slot.queryKey);
  const requestId=typeof pending==="string"?pending:newId();
  cache.setQueryData(slot.queryKey,requestId);
  const receipt=await submit(requestId);
  // A delayed duplicate response must not clear a newer intent.
  if(cache.getQueryData(slot.queryKey)===requestId)cache.setQueryData(slot.queryKey,null);
  return receipt;
}

const eventLabels:Record<Extract<AutomationTrigger,{kind:"event"}>["event"],string>={
  "thread.created":"Thread created","input.accepted":"Input accepted","turn.started":"Turn started",
  "turn.completed":"Turn completed","turn.failed":"Turn failed","turn.interrupted":"Turn interrupted",
  "thread.idle":"Thread idle","task.completed":"Task completed"
};
type AutomationTriggerState="schedule"|"event"|"legacy"|"unknown";
type AutomationExecutionMode="scheduled"|"event"|"manual"|"legacy"|"unknown";

function triggerState(kind:unknown):AutomationTriggerState{
  return kind==="schedule"||kind==="event"?kind:kind==="hook"?"legacy":"unknown";
}
const updateRequired="Host update required";
const unknownTrigger="Unknown trigger type";

export function automationDefinitionIssue(def:AutomationDefinition):string|null{
  const state=triggerState(def.trigger?.kind);
  return state==="legacy"?updateRequired:state==="unknown"?unknownTrigger:null;
}

export function matchesAutomationFilter(def:AutomationDefinition,filter:"all"|"schedule"|"event"):boolean{
  const state=triggerState(def.trigger?.kind);
  // An unclassifiable row is shown with a reason, not presented as a filter miss.
  return filter==="all"||state===filter||state==="legacy"||state==="unknown";
}

export function automationTriggerLabel(trigger:AutomationTrigger):string{
  const kind:unknown=trigger?.kind;
  if(trigger?.kind==="schedule")return scheduleLabel(trigger.schedule);
  if(trigger?.kind==="event"){
    return (Object.hasOwn(eventLabels,trigger.event)?eventLabels[trigger.event]:"Unknown event")+
      (trigger.event==="thread.idle"&&trigger.idleSeconds!==undefined?" · "+trigger.idleSeconds+"s":"");
  }
  return triggerState(kind)==="legacy"?updateRequired:unknownTrigger;
}

export function automationDefinitionLabel(def:AutomationDefinition):string{
  return automationDefinitionIssue(def)??[
    def.trigger.kind==="event"?"Event":"Schedule",automationTriggerLabel(def.trigger),automationActionLabel(def)
  ].join(" · ");
}

/** The wire fields are independent. In particular, manual execution does not prove a Schedule. */
export function automationRunPresentation(run:{triggerKind?:unknown;mode:unknown}):{
  trigger:AutomationTriggerState;mode:AutomationExecutionMode;warning:string|null;
}{
  const mode=run.mode==="scheduled"||run.mode==="event"||run.mode==="manual"
    ?run.mode:run.mode==="hook"?"legacy":"unknown";
  let trigger=run.triggerKind===undefined
    ?mode==="scheduled"?"schedule":mode==="event"?"event":mode==="legacy"?"legacy":"unknown"
    :triggerState(run.triggerKind);
  if(mode==="legacy"||trigger==="legacy")return {trigger:"legacy",mode,warning:updateRequired};
  if((trigger==="event"&&mode==="scheduled")||(trigger==="schedule"&&mode==="event"))trigger="unknown";
  return {trigger,mode,warning:trigger==="unknown"?unknownTrigger:mode==="unknown"?"Unknown execution mode":null};
}

export function automationRunStatusLabel(run:ScheduledRunSummary):string{
  const warning=automationRunPresentation(run).warning;
  return warning?scheduledRunStatus(run)+" · "+warning:scheduledRunStatus(run);
}
export function automationStatus(def:AutomationDefinition,schedulingEnabled:boolean):string{
  if(def.running)return "Dispatching";
  if(!def.enabled)return "Disabled";
  if(!schedulingEnabled)return "Scheduler off";
  return def.trigger.kind==="event"?"Listening":"Enabled";
}
/** Dispatch acceptance is not execution completion. */
export function scheduledRunStatus(run:ScheduledRunSummary):string{
  if(run.state==="accepted"){
    if(run.actionKind==="command")return run.taskStatus?({queued:"Queued",running:"Running",succeeded:"Completed",failed:"Command failed",interrupted:"Interrupted"})[run.taskStatus]:"Accepted · task unconfirmed";
    switch(run.turnStatus){
      case "running":return "Running";
      case "completed":return run.noticeCount===undefined?"Completed":run.noticeCount?"Completed · reported":"Completed · nothing to report";
      case "failed":return "Turn failed";
      case "interrupted":return "Turn interrupted";
      default:return "Accepted · turn unconfirmed";
    }
  }
  if(run.reasonCode==="decision_filtered")return "Skipped by Decision filter";
  if(run.reasonCode==="decision_error")return "Decision error";
  return {queued:"Queued",preparing:"Preparing",dispatching:"Dispatching",skipped:"Skipped",failed:"Dispatch failed",
    uncertain:"Acceptance unconfirmed",interrupted:"Interrupted"}[run.state];
}
/** The list never contains a body; the server owns operation permissions. */
export function automationActionLabel(def:AutomationDefinition):string{
  return def.action.kind==="command"?"Command":"Agent";
}
export function automationTargetLabel(def:AutomationDefinition):string{
  const action=def.action;
  if(action.kind==="command")return action.workTarget==="source"?"Source project":"Registered work target";
  return {conversation:"Existing Thread",dedicated:"Dedicated Thread",new_each_run:"New Thread per run",fork:"Fork source Thread",bot:"Bot"}[action.target.kind];
}
