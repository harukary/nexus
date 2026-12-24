import type { SystemActivityResponse } from "@nexus/client/types";
import {executionActive,executionDate,executionStatus,executionTime,executionTitle,isScheduledRun,type Execution} from "./scheduledRuns";

export function partitionScheduledJobs(jobs: SystemActivityResponse["jobs"]) {
  const scheduled = jobs;
  return {
    active: scheduled.filter(job => job.enabled || job.running),
    paused: scheduled.filter(job => !job.enabled && !job.running)
  };
}

export function mergeActivityHistory(recent: SystemActivityResponse["history"], older: SystemActivityResponse["history"]) {
  return [...new Map([...older, ...recent].map(item => [item.id, item])).values()].sort((a,b) => b.id-a.id);
}

export type ActivityObservation="confirmed"|"checking"|"unconfirmed";

/** A paused query or cached error cannot establish a current empty list. */
export function activityObservation(paired:boolean,query?:{isSuccess:boolean;isError:boolean;isLoading:boolean;fetchStatus:string;data?:unknown}):ActivityObservation{
  if(!paired||!query||query.isError||query.fetchStatus==="paused")return "unconfirmed";
  if(query.isSuccess&&query.data!==undefined)return "confirmed";
  return query.isLoading?"checking":"unconfirmed";
}

/** History combines independently fetched execution and event sources. */
export function activityHistoryObservation(operations:ActivityObservation,events:ActivityObservation):ActivityObservation{
  if(operations==="unconfirmed"||events==="unconfirmed")return "unconfirmed";
  return operations==="checking"||events==="checking"?"checking":"confirmed";
}

export type ActivityCategory="system"|"task"|"subagent"|"scheduled";
type HistoryEvent=SystemActivityResponse["history"][number];
export type ActivityHost={
  serverId:string;deviceId:string;name:string;online:boolean;paired:boolean;connecting:boolean;
  data?:SystemActivityResponse;
  history:HistoryEvent[];
  olderExecutions?:Execution[];
};
type ItemBase={key:string;serverId:string;deviceId:string;hostName:string;category:ActivityCategory;title:string;status:string;at:string|number|null;stale:boolean};
export type ActivityItem=ItemBase&(
  {kind:"event";event:HistoryEvent}|
  {kind:"execution";execution:Execution}|
  {kind:"maintenance"}
);
const pendingRestartStates=["requested","draining","restarting"];
export function hostActivityStatus(host:ActivityHost):string{
  if(!host.paired)return "Pair again";
  if(!host.online){
    return host.data&&pendingRestartStates.includes(host.data.restartState)?"Awaiting reconnection":host.connecting?"Connecting":"Unreachable";
  }
  const update=host.data?.updateOperation;
  if(update?.state==="building")return "Updating";
  if(host.data&&pendingRestartStates.includes(host.data.restartState)){
    return host.data.restartState==="draining"?"Waiting for running work":host.data.restartState==="requested"?"Restart requested":"Restarting";
  }
  return host.data?.restartState==="failed"?"Online · Restart failed":"Online";
}
const isPendingEvent=(status:string)=>["Requested","Restarting","Started","Outcome unconfirmed"].includes(status);
export function buildActivityTimeline(hosts:ActivityHost[]):{running:ActivityItem[];history:ActivityItem[]}{
  const running:ActivityItem[]=[],history:ActivityItem[]=[];
  for(const host of hosts){
    const data=host.data,scope=host.serverId+":"+host.deviceId;
    const base={serverId:host.serverId,deviceId:host.deviceId,hostName:host.name,stale:!host.online};
    const update=data?.updateOperation;
    const updating=Boolean(update&&["draining","building","restarting"].includes(update.state));
    const restartActive=Boolean(data&&pendingRestartStates.includes(data.restartState));
    const candidateId=updating?update?.operationId:restartActive?data?.restartRequestId:null;
    const terminal=candidateId&&host.history.some(event=>event.operationId===candidateId&&["Completed","Failed","Interrupted"].includes(event.status));
    const activeId=terminal?null:candidateId;
    if((updating||restartActive)&&!terminal){
      const status=!host.online?"Awaiting reconnection":updating&&update?.state==="building"?"Building update":
        hostActivityStatus(host);
      running.push({...base,kind:"maintenance",key:scope+":maintenance:"+(activeId??"current"),category:"system",
        title:updating?"Nexus update":"Nexus restart",status,at:updating?update?.startedAt??null:null});
    }
    const executions=new Map<string,Execution>();
    // Only live snapshots own current execution state; older pages contain
    // historical receipts, never resurrect a formerly running execution.
    for(const execution of [...(host.olderExecutions??[]).filter(e=>!executionActive(e)),...(data?.tasks??[]),...(data?.scheduledRuns??[])]){
      executions.set((isScheduledRun(execution)?"run:":"task:")+execution.id,execution);
    }
    for(const [id,execution] of executions){
      const active=executionActive(execution);
      const category:ActivityCategory=isScheduledRun(execution)?"scheduled":execution.kind==="subagent"?"subagent":"task";
      const status=executionStatus(execution);
      const item:ActivityItem={...base,kind:"execution",execution,key:scope+":"+id,category,
        title:isScheduledRun(execution)?execution.jobName:executionTitle(execution),
        status:active&&!host.online?"Last seen "+status.toLowerCase():status,at:executionTime(execution)};
      (active?running:history).push(item);
    }
    const seenOperations=new Set<string>();
    for(const event of [...host.history].sort((a,b)=>b.id-a.id)){
      if(event.operationId){
        if(event.operationId===activeId||seenOperations.has(event.operationId))continue;
        seenOperations.add(event.operationId);
      }
      const status=event.operationId&&isPendingEvent(event.status)?
        data?.restartRequestId===event.operationId&&data.restartState==="failed"?"Failed":"Outcome unconfirmed":event.status;
      history.push({...base,kind:"event",event,key:scope+":event:"+(event.operationId??event.id),
        category:event.category??"system",title:event.title,status,at:event.createdAt});
    }
  }
  const sort=(a:ActivityItem,b:ActivityItem)=>(executionDate(b.at)?.getTime()??0)-(executionDate(a.at)?.getTime()??0)||a.key.localeCompare(b.key);
  return {running:running.sort((a,b)=>Number(b.kind==="maintenance")-Number(a.kind==="maintenance")||sort(a,b)),history:history.sort(sort)};
}
export function activityDay(value:ActivityItem["at"],now=new Date()):string{
  const date=executionDate(value);
  if(!date)return "Unknown date";
  const yesterday=new Date(now);yesterday.setDate(now.getDate()-1);
  return date.toDateString()===now.toDateString()?"Today":date.toDateString()===yesterday.toDateString()?"Yesterday":
    date.toLocaleDateString(undefined,{month:"short",day:"numeric",...(date.getFullYear()===now.getFullYear()?{}:{year:"numeric"})});
}
