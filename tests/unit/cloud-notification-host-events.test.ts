import {describe,expect,it} from "vitest";
import {SqliteStore} from "../../src/storage/sqlite.js";
import {UsageAlertMonitor} from "../../src/runtime/usage-alerts.js";
import {applyTestMigrations} from "../helpers/migrations.js";

const fixture=()=>{
  const store=new SqliteStore(":memory:");
  applyTestMigrations(store);
  store.cloudOutbox.configure("scope");
  return store;
};
function drain(store:SqliteStore){
  const rows=[];
  for(;;){
    const row=store.cloudOutbox.next("scope",Date.now()+1000);
    if(!row)return rows;
    rows.push(row);store.cloudOutbox.remove("scope",row.seq);
  }
}
function turn(store:SqliteStore,name:string){
  const identity={workspaceId:"default",conversationId:name,actorId:"qa",requestId:"request-"+name};
  const native={workspaceId:"default",backendKind:"opencode" as const,backendSessionId:name+"-native",turnId:"turn"};
  store.upsertBackendSession({workspaceId:"default",backendKind:"opencode",backendSessionId:native.backendSessionId,conversationId:name});
  store.conversations.reserveSend({...identity,requestHash:"fixture"});
  store.conversations.acceptedSend({...identity,...native,origin:"human",inputKey:"input",text:"private",mode:"start"});
  return native;
}
const log=(store:SqliteStore,eventType:string,payload:object)=>
  store.addEventLog({workspaceId:"default",source:"system",eventType,payloadJson:JSON.stringify(payload)});

describe("host and state notifications",()=>{
  it("reports one event per startup and one per failed operation",()=>{
    const store=fixture();
    try{
      log(store,"system.started",{});
      log(store,"system.started",{requestId:"a",operationKind:"restart",outcome:"completed"});
      log(store,"system.started",{requestId:"b",operationKind:"update",outcome:"completed"});
      log(store,"system.update_failed",{requestId:"c",operationKind:"update"});
      log(store,"system.started",{requestId:"c",operationKind:"update",outcome:"interrupted"});
      log(store,"system.restart_mobile_failed",{requestId:"d",operationKind:"restart"});
      log(store,"app_server.start_failed",{message:"private"});
      expect(drain(store).map(row=>[row.eventType,row.targetId])).toEqual([
        ["host.started","host"],["host.restart_completed","host"],["host.update_completed","host"],
        ["host.update_failed","host"],["host.restart_failed","host"],["backend.unavailable","codex"]]);
    }finally{store.close();}
  });
  it("reports unexpected interruptions but not turns the user stopped",()=>{
    const store=fixture();
    try{
      store.conversations.markTurn({...turn(store,"lost"),status:"interrupted"});
      const stopped=turn(store,"stopped");
      store.cloudOutbox.recordUserAbort(stopped);
      store.conversations.markTurn({...stopped,status:"interrupted"});
      expect(drain(store)).toMatchObject([{eventType:"turn.interrupted",targetId:"lost"}]);
    }finally{store.close();}
  });
  it("reports turns a restart could not confirm",()=>{
    const store=fixture();
    try{
      const lost=turn(store,"lost"),done=turn(store,"done");
      const keys=store.cloudOutbox.runningTurnKeys();
      store.conversations.markTurn({...lost,status:"unknown"});
      store.conversations.markTurn({...done,status:"completed"});
      store.cloudOutbox.recordLostTurns(keys,Date.now());
      expect(drain(store).map(row=>[row.eventType,row.targetId])).toEqual([["turn.completed","done"],["turn.interrupted","lost"]]);
    }finally{store.close();}
  });
  it("reports goals that end or stall and Automation runs that disable themselves",()=>{
    const store=fixture();
    try{
      turn(store,"goal-thread");
      store.migrate("INSERT INTO cron_runs(id,workspace_id,job_id,job_name,mode,target_kind,started_at_ms,state,request_key,action_kind) VALUES ('run','default','job','private job','scheduled','conversation',1,'dispatching','key','agent')");
      store.migrate("UPDATE cron_runs SET state='uncertain',finished_at_ms=2 WHERE id='run'");
      expect(drain(store)).toMatchObject([{eventType:"automation.stopped",targetId:"run",automationName:null}]);
      const goal=store.createNexusGoal({id:"goal",createdBy:"user",workspaceId:"default",conversationId:"goal-thread",objective:"private"});
      store.updateNexusGoalStatus({id:goal.id,status:"paused"});
      store.updateNexusGoalStatus({id:goal.id,status:"usage_limited"});
      store.updateNexusGoalStatus({id:goal.id,status:"complete"});
      expect(drain(store).map(row=>row.eventType)).toEqual(["goal.stopped","goal.completed"]);
    }finally{store.close();}
  });
  it("attaches the Thread to Automation and Task events only",()=>{
    const store=fixture();
    try{
      store.createTask({id:"task",workspaceId:"default",conversationId:"thread",command:["echo"],commandDisplay:"private",
        cwd:"/tmp",logPath:"/tmp/log",resultPath:"/tmp/result"});
      store.markTaskFinished({id:"task",status:"succeeded",exitCode:0});
      log(store,"system.started",{});
      expect(drain(store).map(row=>[row.eventType,row.threadId])).toEqual([["task.completed","thread"],["host.started",null]]);
    }finally{store.close();}
  });
  it("alerts once per usage level and reports recovery",async()=>{
    const store=fixture();
    try{
      turn(store,"used");
      let used=95,now=Date.now()-3_600_000;
      const monitor=new UsageAlertMonitor(store.cloudOutbox,{opencode:async()=>[{usedPercent:used}]},()=>now);
      const step=async(next:number)=>{used=next;now+=11*60_000;await monitor.tick();return drain(store).map(row=>row.eventType);};
      expect(await step(95)).toEqual(["usage.low"]);
      expect(await step(96)).toEqual([]);
      expect(await step(100)).toEqual(["usage.exhausted"]);
      expect(await step(95)).toEqual([]);
      expect(await step(5)).toEqual(["usage.recovered"]);
      expect(await step(5)).toEqual([]);
    }finally{store.close();}
  });
});
