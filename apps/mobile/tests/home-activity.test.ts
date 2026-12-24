import {describe,expect,it} from "vitest";
import type {SystemActivityResponse,TaskExecution,ScheduledRun} from "@nexus/client/types";
import {activityDay,activityHistoryObservation,activityObservation,buildActivityTimeline,hostActivityStatus,mergeActivityHistory,partitionScheduledJobs,type ActivityHost} from "@nexus/client/homeActivity";
import {conversationRouteParams} from "../src/utils/conversationNavigation";

type Job=SystemActivityResponse["jobs"][number];
type Event=SystemActivityResponse["history"][number];
const job=(id:string,patch:Partial<Job>={}):Job=>({
  id,name:id,enabled:true,running:false,nextRunAtMs:null,lastRunAtMs:null,lastStatus:null,conversationId:null,...patch
});
const event=(id:number,patch:Partial<Event>={}):Event=>({
  id,title:String(id),status:"Recorded",category:"system",createdAt:"2026-12-04T00:00:00Z",conversationId:null,sourceConversationId:null,detail:null,...patch
});

const data=(patch:Partial<SystemActivityResponse>={}):SystemActivityResponse=>({
  startedAt:"2026-12-06T00:00:00Z",restartState:"idle",cronEnabled:true,jobs:[],tasks:[],scheduledRuns:[],history:[],...patch
});
const host=(id:string,patch:Partial<ActivityHost>={}):ActivityHost=>({
  serverId:id,deviceId:"device",name:id,online:true,paired:true,connecting:false,data:data(),history:[],...patch
});
const task=(id:string,patch:Partial<TaskExecution>={}):TaskExecution=>({
  id,status:"succeeded",createdAt:"2026-12-04 00:00:00",updatedAt:"2026-12-04 00:00:00",startedAt:null,finishedAt:"2026-12-04 00:00:00",
  exitCode:0,conversationId:"thread",projectId:null,goalId:null,logsAvailable:false,...patch
});
const scheduled=(id:string,patch:Partial<ScheduledRun>={}):ScheduledRun=>({
  id,seq:1,kind:"scheduled",jobId:"job",jobName:"Backup",mode:"scheduled",targetKind:"conversation",scheduledForMs:null,
  startedAtMs:Date.parse("2026-12-05T00:00:00Z"),finishedAtMs:null,dispatchDurationMs:null,state:"accepted",reasonCode:null,
  conversationId:"thread",anchorMessageId:42,projectId:null,backendKind:"codex",turnId:"turn",turnStatus:"completed",turnUpdatedAt:"2026-12-05T00:00:00Z",definitionAvailable:true,...patch
});

describe("Home activity observation",()=>{
  const confirmed={isSuccess:true,isError:false,isLoading:false,fetchStatus:"idle",data:[]};
  it("uses confirmed empty data without treating a polling refresh as unknown",()=>{
    expect(activityObservation(true,confirmed)).toBe("confirmed");
    expect(activityObservation(true,{...confirmed,fetchStatus:"fetching"})).toBe("confirmed");
  });
  it("does not treat a paused, failed, or unpaired read as a current zero",()=>{
    expect(activityObservation(true,{...confirmed,fetchStatus:"paused"})).toBe("unconfirmed");
    expect(activityObservation(true,{...confirmed,isSuccess:false,isError:true})).toBe("unconfirmed");
    expect(activityObservation(false,confirmed)).toBe("unconfirmed");
  });
  it("distinguishes initial loading from unconfirmed activity",()=>{
    const initial={...confirmed,isSuccess:false,data:undefined};
    expect(activityObservation(true,{...initial,isLoading:true,fetchStatus:"fetching"})).toBe("checking");
    expect(activityObservation(true,initial)).toBe("unconfirmed");
  });
  it("only claims empty History when both sources have been confirmed",()=>{
    expect(activityHistoryObservation("confirmed","confirmed")).toBe("confirmed");
    expect(activityHistoryObservation("confirmed","checking")).toBe("checking");
    expect(activityHistoryObservation("confirmed","unconfirmed")).toBe("unconfirmed");
    expect(activityHistoryObservation("unconfirmed","checking")).toBe("unconfirmed");
  });
});

describe("Home activity",()=>{
  it("merges all host execution kinds and event history by observed time, with scoped identities",()=>{
    const a=host("a",{data:data({tasks:[task("same")],scheduledRuns:[scheduled("same")]}),history:[event(1,{createdAt:"2026-12-06 05:04:52",status:"Completed",title:"Nexus restarted",operationId:"op"})]});
    const b=host("b",{data:data({tasks:[task("same",{finishedAt:"2026-12-06T04:00:00Z"})]}),history:[event(1,{createdAt:"2026-12-04 00:00:00"})]});
    const result=buildActivityTimeline([a,b]);
    expect(result.running).toEqual([]);
    expect(result.history.map(i=>[i.serverId,i.category])).toEqual([["a","system"],["b","task"],["a","scheduled"],["a","task"],["b","system"]]);
    expect(new Set(result.history.map(i=>i.key)).size).toBe(5);
    expect(result.history[2]).toMatchObject({kind:"execution",execution:{anchorMessageId:42}});
  });
  it("keeps a legacy execution visible with a warning without changing other Activity items",()=>{
    const legacy={...scheduled("legacy"),mode:"hook"} as unknown as ScheduledRun;
    const ordinary=data({tasks:[task("task")],scheduledRuns:[scheduled("schedule")],history:[event(1)]});
    const expected=buildActivityTimeline([host("a",{data:ordinary,history:ordinary.history})]);
    const actual=buildActivityTimeline([host("a",{data:{...ordinary,scheduledRuns:[...ordinary.scheduledRuns!,legacy]},history:ordinary.history})]);
    expect(actual.running).toEqual(expected.running);
    const item=actual.history.find(i=>i.kind==="execution"&&i.execution.id==="legacy");
    expect(item).toMatchObject({title:"Backup",status:"Completed · Host update required"});
    expect(actual.history.filter(i=>i!==item)).toEqual(expected.history);
  });
  it("moves a correlated maintenance operation from running to history and never treats a disconnect as success",()=>{
    const request=event(1,{title:"Nexus restart",status:"Requested",operationId:"op"});
    const scheduled=event(2,{title:"Nexus restart",status:"Restarting",operationId:"op"});
    const complete=event(3,{title:"Nexus restarted",status:"Completed",operationId:"op"});
    const live=host("a",{data:data({restartState:"draining",restartRequestId:"op"}),history:[scheduled,request]});
    expect(buildActivityTimeline([live])).toMatchObject({running:[{kind:"maintenance",status:"Waiting for running work"}],history:[]});
    const offline={...live,online:false};
    expect(hostActivityStatus(offline)).toBe("Awaiting reconnection");
    expect(buildActivityTimeline([offline])).toMatchObject({running:[{status:"Awaiting reconnection",stale:true}],history:[]});
    const terminal=buildActivityTimeline([{...live,history:[complete,scheduled,request]}]);
    expect(terminal.running).toEqual([]);
    expect(terminal.history).toMatchObject([{title:"Nexus restarted",status:"Completed"}]);
    const unknown=buildActivityTimeline([{...live,data:data()}]);
    expect(unknown.history).toMatchObject([{status:"Outcome unconfirmed"}]);
    const b=host("b",{history:[request]});
    expect(buildActivityTimeline([{...live,history:[complete,scheduled,request]},b]).history).toHaveLength(2);
  });
  it("uses live state over overlapping older executions without resurrecting old running tasks",()=>{
    const current=task("same",{status:"running"});
    const result=buildActivityTimeline([host("a",{data:data({tasks:[current]}),olderExecutions:[task("same"),task("old",{status:"running"}),task("finished")]})]);
    expect(result.running).toMatchObject([{kind:"execution",execution:{id:"same",status:"running"}}]);
    expect(result.history).toMatchObject([{kind:"execution",execution:{id:"finished"}}]);
    expect(activityDay(new Date(2026,11,6,1).getTime(),new Date(2026,11,6,12))).toBe("Today");
    expect(activityDay(new Date(2026,11,5,1).getTime(),new Date(2026,11,6,12))).toBe("Yesterday");
  });
  it("keeps exact execution-result anchors and host identity in Thread routes",()=>{
    expect(conversationRouteParams({serverId:"host-a",conversationId:"thread",anchorMessageId:42})).toEqual({id:"thread",serverId:"host-a",anchor:"42"});
    expect(conversationRouteParams({serverId:"host-b",conversationId:"thread"})).toEqual({id:"thread",serverId:"host-b"});
  });
  it("separates paused schedules while retaining disabled but running jobs in the active list",()=>{
    const enabled=job("enabled"),running=job("running",{enabled:false,running:true}),paused=job("paused",{enabled:false});
    expect(partitionScheduledJobs([enabled,paused,running])).toEqual({active:[enabled,running],paused:[paused]});
    expect(partitionScheduledJobs([])).toEqual({active:[],paused:[]});
  });
  it("deduplicates pages, prioritizes the latest projection and preserves descending order",()=>{
    const recent=[event(4),event(3,{category:"task",status:"Completed"})];
    const older=[event(3,{category:"task",status:"Running"}),event(1),event(2)];
    expect(mergeActivityHistory(recent,older)).toEqual([...recent,event(2),event(1)]);
  });
});
