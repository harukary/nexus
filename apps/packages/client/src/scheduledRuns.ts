import type {ScheduledRun,ScheduledRunSummary,TaskExecution} from "@nexus/client/types";
import {automationRunPresentation,automationRunStatusLabel,scheduledRunStatus} from "@nexus/client/automations";
export {scheduledRunStatus};
import {taskActive,taskExecutionStatus,taskExecutionTitle} from "./taskExecution";
export type Execution=TaskExecution|ScheduledRunSummary;
/** False for a `view=compact` entry, whose detail must be read by id. */
export const isScheduledRunDetail=(run:ScheduledRunSummary):run is ScheduledRun=>"definitionAvailable" in run;
export const isScheduledRun=(run:Execution):run is ScheduledRunSummary=>run.kind==="scheduled";
export function scheduledRunActive(run:ScheduledRunSummary){
  return run.state==="queued"||run.state==="preparing"||run.state==="dispatching"||(run.state==="accepted"&&(run.turnStatus==="running"||run.taskStatus==="queued"||run.taskStatus==="running"));
}
export const executionActive=(run:Execution)=>isScheduledRun(run)?scheduledRunActive(run):taskActive(run);
export const executionStatus=(run:Execution)=>isScheduledRun(run)?automationRunStatusLabel(run):taskExecutionStatus(run);
export function executionTitle(run:Execution):string{
  if(!isScheduledRun(run))return taskExecutionTitle(run);
  const {trigger,warning}=automationRunPresentation(run);
  return (warning??(trigger==="event"?"Event":"Scheduled"))+" · "+run.jobName;
}
export function executionTime(run:Execution):string|number{
  return isScheduledRun(run)?run.turnUpdatedAt??run.finishedAtMs??run.startedAtMs:run.finishedAt??run.updatedAt;
}
export function executionDate(value:string|number|null|undefined):Date|null{
  if(value==null||value==="")return null;
  const normalized=typeof value==="string"&&/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)?value.replace(" ","T")+"Z":value;
  const time=new Date(normalized);
  return Number.isFinite(time.getTime())?time:null;
}
export function mergeExecutions(tasks:TaskExecution[],runs:ScheduledRunSummary[]):Execution[]{
  return [...tasks,...runs].sort((a,b)=>(executionDate(executionTime(b))?.getTime()??0)-(executionDate(executionTime(a))?.getTime()??0));
}
