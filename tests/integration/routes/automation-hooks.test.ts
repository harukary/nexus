import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {randomUUID} from "node:crypto";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {afterEach,describe,expect,it,vi} from "vitest";
import {BACKEND_KINDS,type BackendKind,type BackendMessageInput} from "../../../src/backends/contract.js";
import type {SourceWorkTarget} from "../../../src/storage/conversation-repository.js";
import {ConversationEventProjector} from "../../../src/conversations/events.js";
import type {RuntimeConversationSender} from "../../../src/conversations/service.js";
import {CronRuntime} from "../../../src/runtime/cron-runtime.js";
import {SqliteStore} from "../../../src/storage/sqlite.js";
import type {AutomationEventType,AutomationEventTrigger} from "../../../src/storage/types.js";
import {computeRootId} from "../../../src/projects/workspace-reader.js";
import {applyTestMigrations} from "../../helpers/migrations.js";
import {createTestApp,type TestAppContext} from "../../helpers/createTestApp.js";

const ws="default";
function accept(store:SqliteStore,options:{
  conversationId:string;backend?:BackendKind;turnId?:string;requestId?:string;origin?:string;
  mode?:"start"|"steer";inputKey?:string;projectId?:string;workTarget?:SourceWorkTarget;text?:string;requestedModel?:string;requestedEffort?:string;
}){
  const {conversationId,backend="codex",turnId="turn",requestId="request",origin="human",mode="start"}=options;
  const identity={workspaceId:ws,conversationId,actorId:"fixture",requestId};
  store.conversations.reserveSend({...identity,requestHash:requestId});
  return store.conversations.acceptedSend({...identity,origin,inputKey:options.inputKey??requestId,text:options.text??"Fixture input",
    backendKind:backend,backendSessionId:"native-"+conversationId,turnId,mode,
    ...(options.requestedModel?{requestedModel:options.requestedModel}:{}),
    ...(options.requestedEffort?{requestedEffort:options.requestedEffort}:{}),
    ...(options.workTarget?{workTarget:options.workTarget}:options.projectId?{workTarget:{projectId:options.projectId,checkoutRoot:"/tmp",workingDir:"/tmp"}}:{})});
}
function event(projector:ConversationEventProjector,backend:BackendKind,conversationId:string,status:"started"|"completed"|"failed"|"interrupted"|"unknown",turnId="turn"){
  const slash=backend==="codex"||backend==="antigravity";
  const method=slash?(status==="started"?"turn/started":"turn/completed"):`backend.${backend}.turn_${status}`;
  projector.onBackendEvent({backend,method,payloadJson:JSON.stringify({workspaceId:ws,conversationId,threadId:"native-"+conversationId,turnId,turn:{id:turnId,status}})});
}
function definition(store:SqliteStore,id:string,event:AutomationEventType,filter?:AutomationEventTrigger["filter"]){
  store.addCronJob({id,workspaceId:ws,name:id,enabled:true,eventTrigger:{kind:"event",event,...(filter?{filter}:{})},
    target:{kind:"new_each_run"},message:"Inspect event",deleteAfterRun:false});
}
function runs(store:SqliteStore,jobId:string){
  return store.listCronRuns({workspaceId:ws,jobId,limit:200});
}

describe("durable hook event admission",()=>{
  it.each(BACKEND_KINDS)("deduplicates early and repeated %s lifecycle events after canonical acceptance",backend=>{
    const store=new SqliteStore(":memory:");applyTestMigrations(store);
    try{
      definition(store,"accepted","input.accepted");
      definition(store,"started","turn.started");
      definition(store,"completed","turn.completed");
      definition(store,"failed","turn.failed");
      const projector=new ConversationEventProjector(store,ws,"/tmp");
      const id="conv_fixture";
      event(projector,backend,id,"started");
      event(projector,backend,id,"started");
      expect(runs(store,"started")).toHaveLength(0);
      const message=accept(store,{conversationId:id,backend,projectId:"historical-project"});
      expect(runs(store,"accepted")).toHaveLength(1);
      expect(runs(store,"started")).toHaveLength(0);
      projector.onAccepted({backend,threadId:"native-"+id,turnId:"turn"});
      event(projector,backend,id,"started");
      event(projector,backend,id,"completed");
      event(projector,backend,id,"completed");
      event(projector,backend,id,"failed");
      expect(runs(store,"started")).toHaveLength(1);
      expect(runs(store,"completed")).toHaveLength(1);
      expect(runs(store,"failed")).toHaveLength(0);
      const run=runs(store,"completed")[0]!;
      expect(run).toMatchObject({state:"queued",mode:"event",definitionRevision:expect.any(String),triggerIdentity:expect.any(String)});
      expect(JSON.parse(run.eventJson!)).toMatchObject({type:"turn.completed",workspaceId:ws,conversationId:id,backend,
        turnId:"turn",origin:"human",inputMessageId:message.messageId,workTarget:{projectId:"historical-project"}});
      definition(store,"late","turn.completed");
      event(projector,backend,id,"completed");
      expect(runs(store,"late")).toHaveLength(0);
    }finally{store.close();}
  });
  it("distinguishes terminal outcomes from unknown, filters historical scope, and excludes nonhuman starts and steering",()=>{
    const store=new SqliteStore(":memory:");applyTestMigrations(store);
    try{
      definition(store,"accepted","input.accepted",{projectIds:["p"],backends:["codex"]});
      definition(store,"failed","turn.failed");
      definition(store,"interrupted","turn.interrupted");
      definition(store,"completed","turn.completed");
      definition(store,"bots","input.accepted",{origins:["bot"]});
      const projector=new ConversationEventProjector(store,ws,"/tmp");
      accept(store,{conversationId:"human",projectId:"p"});
      accept(store,{conversationId:"human",projectId:"p",requestId:"steer",mode:"steer"});
      accept(store,{conversationId:"wrong-project",projectId:"other"});
      accept(store,{conversationId:"wrong-backend",backend:"claude",projectId:"p"});
      accept(store,{conversationId:"bot",origin:"bot",projectId:"p"});
      accept(store,{conversationId:"automated",origin:"cron",projectId:"p"});
      accept(store,{conversationId:"automated",requestId:"steer",mode:"steer",projectId:"p"});
      expect(runs(store,"accepted")).toHaveLength(2);
      expect(runs(store,"bots")).toHaveLength(1);
      event(projector,"codex","human","unknown");
      expect(runs(store,"completed")).toHaveLength(0);
      event(projector,"codex","human","failed");
      event(projector,"codex","wrong-project","interrupted");
      event(projector,"codex","automated","completed");
      expect(runs(store,"failed")).toHaveLength(1);
      expect(runs(store,"interrupted")).toHaveLength(1);
      expect(runs(store,"completed")).toHaveLength(0);
      accept(store,{conversationId:"automated",requestId:"fresh",turnId:"fresh",projectId:"p"});
      event(projector,"codex","automated","completed","fresh");
      expect(runs(store,"accepted")).toHaveLength(3);
      expect(runs(store,"completed")).toHaveLength(1);
    }finally{store.close();}
  });
  it("preserves launch provenance for successful Tasks, nested Tasks and Goal continuations",()=>{
    const store=new SqliteStore(":memory:");applyTestMigrations(store);
    const root=fs.realpathSync.native(os.tmpdir());
    const source="source",workTarget={projectId:"historical",checkoutRoot:root,workingDir:root};
    const launch=(extra:{parentTaskId?:string;attachToGoal?:boolean}={})=>{
      const id=randomUUID();
      store.createTask({id,workspaceId:ws,conversationId:source,command:["true"],commandDisplay:"true",
        cwd:root,logPath:root+"/"+id+".log",resultPath:root+"/"+id+".json",...extra});
      return id;
    };
    const finish=(id:string,status:"succeeded"|"failed"="succeeded")=>store.markTaskFinished({id,status,exitCode:status==="succeeded"?0:1});
    try{
      definition(store,"tasks","task.completed",{projectIds:["historical"]});
      const first=accept(store,{conversationId:source,workTarget});
      const humanTask=launch();
      const failed=launch();
      expect(finish(failed,"failed")).toBe(true);
      expect(runs(store,"tasks")).toHaveLength(0);
      definition(store,"start","input.accepted");
      const second=accept(store,{conversationId:source,requestId:"second",turnId:"second",workTarget});
      const hook=store.claimQueuedEvents(Date.now(),10,ws)[0]!;
      expect(hook.id).toBe("start");
      const pending={workspaceId:ws,conversationId:source,actorId:"legacy:cron",requestId:hook.requestKey};
      store.conversations.reserveSend({...pending,requestHash:"automation"});
      const earlyTask=launch();
      store.conversations.acceptedSend({...pending,origin:"cron",inputKey:hook.requestKey,text:"Automation input",
        backendKind:"codex",backendSessionId:"native-"+source,turnId:"automated",mode:"start",workTarget});
      const autoTask=launch();
      const goal=store.createNexusGoal({id:randomUUID(),workspaceId:ws,conversationId:source,objective:"Fixture",createdBy:"agent"});
      // Human starts another turn before the original automated task spawns a child.
      accept(store,{conversationId:source,requestId:"later",turnId:"later",workTarget});
      const nested=launch({parentTaskId:autoTask});
      const attached=launch({attachToGoal:true});
      expect(finish(nested)).toBe(true);
      expect(finish(attached)).toBe(true);
      expect(finish(autoTask)).toBe(true);
      expect(finish(earlyTask)).toBe(true);
      expect(runs(store,"tasks")).toHaveLength(0);
      // Notifications/Goal continuations must not derive ancestry from the newest human turn.
      accept(store,{conversationId:source,requestId:"notice",turnId:"notice",origin:"task",inputKey:`task:${autoTask}:finished`,workTarget});
      expect(finish(launch())).toBe(true);
      accept(store,{conversationId:source,requestId:"goal",turnId:"goal",origin:"goal",inputKey:`goal:${goal.id}:${goal.generation}:request:fixture`,workTarget});
      expect(finish(launch())).toBe(true);
      expect(runs(store,"tasks")).toHaveLength(0);
      expect(finish(humanTask)).toBe(true);
      expect(finish(humanTask)).toBe(false);
      expect(runs(store,"tasks")).toHaveLength(1);
      const event=JSON.parse(runs(store,"tasks")[0]!.eventJson!);
      expect(event).toMatchObject({type:"task.completed",taskId:humanTask,inputMessageId:first.messageId,origin:"human",workTarget});
      expect(event.inputMessageId).not.toBe(second.messageId);
      // A genuinely new human input is a fresh root.
      accept(store,{conversationId:source,requestId:"new-human",turnId:"new-human",workTarget});
      expect(finish(launch())).toBe(true);
      expect(runs(store,"tasks")).toHaveLength(2);
    }finally{store.close();}
  });
  it("recovers idle observation across restart, coalesces inputs and rejects stale or busy boundaries",()=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),"nexus-idle-"));
    const db=path.join(dir,"fixture.sqlite");
    let store=new SqliteStore(db);applyTestMigrations(store);
    let now=Date.now()+1000;
    const observe=(nativeIdle=true)=>{
      const candidate=store.listDueIdleEvents(ws,now,10)[0];
      expect(candidate).toBeDefined();
      const state=store.getIdleEventState(candidate!.event);
      store.advanceIdleEvent(candidate!,nativeIdle&&state.status==="ready"?state.boundarySeq:null,now);
      return state.status;
    };
    try{
      store.addCronJob({id:"idle",workspaceId:ws,name:"Idle",enabled:true,eventTrigger:{kind:"event",event:"thread.idle",idleSeconds:5},
        target:{kind:"new_each_run"},message:"Inspect event",deleteAfterRun:false});
      const first=accept(store,{conversationId:"source"});
      expect(observe()).toBe("busy");
      expect(runs(store,"idle")).toHaveLength(0);
      store.conversations.markTurn({workspaceId:ws,backendKind:"codex",backendSessionId:"native-source",turnId:"turn",status:"unknown"});
      now+=5000;
      expect(observe()).toBe("busy");
      event(new ConversationEventProjector(store,ws,"/tmp"),"codex","source","completed");
      // An unresolved input receipt still blocks a terminal source.
      const pending={workspaceId:ws,conversationId:"source",actorId:"fixture",requestId:"pending"};
      store.conversations.reserveSend({...pending,requestHash:"pending"});
      now+=5000;
      expect(observe()).toBe("busy");
      // The next accepted human input replaces the older candidate.
      const latest=store.conversations.acceptedSend({...pending,origin:"human",inputKey:"pending",text:"More work",backendKind:"codex",
        backendSessionId:"native-source",turnId:"next",mode:"start"});
      expect(latest.messageId).not.toBe(first.messageId);
      event(new ConversationEventProjector(store,ws,"/tmp"),"codex","source","completed","next");
      now+=5000;
      expect(observe(false)).toBe("ready"); // Native compaction/busy observation rejects the boundary.
      expect(runs(store,"idle")).toHaveLength(0);
      now+=5000;
      expect(observe()).toBe("ready"); // Start quiet interval.
      store.close();store=new SqliteStore(db);applyTestMigrations(store);
      now+=4999;
      expect(store.listDueIdleEvents(ws,now,10)).toHaveLength(0);
      now+=1;
      expect(observe()).toBe("ready");
      const run=runs(store,"idle")[0]!;
      expect(run).toMatchObject({state:"queued",mode:"event"});
      const fact=JSON.parse(run.eventJson!);
      expect(fact).toMatchObject({type:"thread.idle",inputMessageId:latest.messageId,turnId:"next",boundarySeq:store.conversations.latestSeq(ws,"source")});
      now+=60000;
      expect(store.listDueIdleEvents(ws,now,10)).toEqual([]);
      expect(runs(store,"idle")).toHaveLength(1);
      accept(store,{conversationId:"source",requestId:"cron",turnId:"automated",origin:"cron"});
      expect(store.getIdleEventState(fact).status).toBe("stale");
      expect(store.listDueIdleEvents(ws,now,10)).toEqual([]);
    }finally{store.close();fs.rmSync(dir,{recursive:true,force:true});}
  });
  it("recovers the persistent FIFO queue, skips stale definitions and never claims one definition twice",()=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),"nexus-hooks-"));
    let store=new SqliteStore(path.join(dir,"fixture.sqlite"));applyTestMigrations(store);
    try{
      definition(store,"event","input.accepted");
      accept(store,{conversationId:"first"});
      accept(store,{conversationId:"second"});
      const first=runs(store,"event").at(-1)!;
      store.close();store=new SqliteStore(path.join(dir,"fixture.sqlite"));applyTestMigrations(store);
      const claims=store.claimQueuedEvents(Date.now(),10,ws);
      expect(claims).toHaveLength(1);
      expect(claims[0]).toMatchObject({runId:first.id,sourceEvent:{conversationId:"first"}});
      expect(store.claimQueuedEvents(Date.now(),10,ws)).toEqual([]);
      expect(store.finishCronJob({id:"event",runId:first.id,outcome:"skipped",finishedAtMs:Date.now()}).updated).toBe(true);
      const job=store.getCronJob("event")!;
      expect(store.updateCronJob({...job,enabled:false})).toBe(true);
      expect(runs(store,"event").map(run=>run.state)).toEqual(["skipped","skipped"]);
      expect(runs(store,"event")[0]?.reasonCode).toBe("definition_changed");
      accept(store,{conversationId:"disabled"});
      expect(runs(store,"event")).toHaveLength(2);
      expect(store.updateCronJob({...job,enabled:true})).toBe(true);
      expect(store.claimQueuedEvents(Date.now(),10,ws)).toEqual([]);
      accept(store,{conversationId:"third"});
      expect(store.removeCronJob("event")).toBe("removed");
      expect(runs(store,"event")[0]).toMatchObject({state:"skipped",reasonCode:"definition_removed"});
    }finally{store.close();fs.rmSync(dir,{recursive:true,force:true});}
  });
});

describe("hook execution through the common runtime",()=>{
  const contexts:TestAppContext[]=[];
  afterEach(async()=>{while(contexts.length)await contexts.pop()!.close();});
  function setup(){
    let sender!:RuntimeConversationSender,runtime!:CronRuntime;
    const nativeState={running:false,compacting:false};
    let serial=0;
    const send=vi.fn(async({conversationId}:BackendMessageInput)=>({threadId:"native-"+conversationId,turnId:"automated-turn-"+(++serial)}));
    const nativeFork=vi.fn(async()=>({threadId:"forked-native"}));
    const ctx=createTestApp({registerConversationSender:value=>{sender=value;},
      createCronRuntime:deps=>runtime=new CronRuntime({...deps,enabled:false,workspaceId:ws,sendConversationMessage:input=>sender(input)}),
      backend:{sendUserMessage:send,resumeConversation:async({conversationId})=>({threadId:"native-"+conversationId}),getThreadRunState:async()=>({...nativeState}),
        listConfiguredBackends:()=>["codex","antigravity"],forkThread:nativeFork,
        listModels:async()=>({data:[{id:"fixture-model",model:"fixture-model",displayName:"Fixture",description:"Fixture",
          isDefault:true,supportedReasoningEfforts:[{reasoningEffort:"high",description:"High"}]}],nextCursor:null}),
        getCapabilities:input=>({approvalKinds:[],sessionFork:input?.backend==="codex",sessionRename:false,sessionArchive:false,sessionRollback:false,
          turnSteer:false,reviewStart:false,accountAuth:false,rateLimitRead:false,mcpStatus:false,
          remoteSkills:false,configReadWrite:false,configRequirementsRead:false,dynamicTools:false,requestUserInput:false,threadGoal:false})}});
    contexts.push(ctx);
    const req=(method:"GET"|"POST"|"PATCH"|"PUT"|"DELETE",url:string,payload?:object)=>ctx.app.inject({method,url,headers:{authorization:"Bearer test-token"},...(payload?{payload}:{})});
    const projectRoot=fs.realpathSync.native(ctx.env.CODEX_WORKSPACE_PATH);
    ctx.store.createProject({workspaceId:ws,id:"p",name:"Fixture",primaryRoot:projectRoot});
    return {ctx,req,send,nativeFork,projectRoot,nativeState,workTarget:{projectId:"p",rootId:computeRootId(projectRoot,true)},
      tick:()=> (runtime as unknown as {tick():Promise<void>}).tick()};
  }
  it("lets a scoped agent manage and execute a Hook through the canonical CLI",async()=>{
    const {ctx,req,tick,send,projectRoot,workTarget}=setup(),store=ctx.store;
    const caller="cli-hook-operator";
    store.conversations.ensure(ws,caller);
    const origin=await ctx.app.listen({host:"127.0.0.1",port:0});
    const cli=async(args:string[])=>JSON.parse((await promisify(execFile)(path.resolve("bin/nexusctl"),["automation",...args],{
      env:{...process.env,NEXUS_HOME:ctx.env.NEXUS_HOME,NEXUS_BASE_URL:origin,GATEWAY_AUTH_TOKEN:"test-token",
        NEXUS_WORKSPACE_ID:ws,NEXUS_CONVERSATION_ID:caller}
    })).stdout);
    const file=path.join(projectRoot,"definition.json");
    const def={name:"CLI managed Hook",enabled:false,trigger:{kind:"event",event:"thread.created"},
      filter:{projectIds:["p"],probe:{kind:"command",command:"exit 0",cwd:projectRoot},condition:{kind:"command_success"}},
      action:{kind:"command",shell:"/bin/sh",timeoutSec:5,workTarget,script:"cat > cli-hook-event.json"}};
    const write=()=>fs.writeFileSync(file,JSON.stringify(def));
    const revision=(row:{revision:string})=>["--expected-revision",row.revision];
    write();
    expect(await cli(["preview","--json-file",file])).toMatchObject({valid:true,execution:false});
    expect(store.listCronJobs({includeDisabled:true})).toHaveLength(0);
    const created=await cli(["create","--json-file",file]);
    expect(created).toMatchObject(def);
    expect((await cli(["list"])).map((row:{id:string})=>row.id)).toContain(created.id);
    expect(await cli(["test",created.id,...revision(created)])).toMatchObject({status:"tested",matched:true,exitCode:0});
    expect(runs(store,created.id)).toHaveLength(0);
    const manual=await cli(["run",created.id,...revision(created)]);
    expect(manual.status).toBe("queued");
    const waitForTask=async(runId:string)=>{
      await vi.waitFor(async()=>{
        expect(store.getTask(runId)).not.toBeNull();
        expect((await req("GET","/api/tasks/"+runId)).json().task.status).toBe("succeeded");
      },{timeout:10000,interval:100});
      expect(await cli(["run-detail",runId])).toMatchObject({actionKind:"command",actionStatus:"succeeded"});
    };
    await waitForTask(manual.runId);
    expect(await cli(["run",created.id,...revision(created),"--request-id",manual.runId])).toEqual(manual);
    expect(runs(store,created.id)).toHaveLength(1);
    expect(JSON.parse(fs.readFileSync(path.join(projectRoot,"cli-hook-event.json"),"utf8"))).toMatchObject({runId:manual.runId});
    const enabled=await cli(["enable",created.id,...revision(created)]);
    expect(enabled.enabled).toBe(true);
    const thread=await req("POST","/api/conversations",{projectId:"p"});
    expect(thread.statusCode,thread.body).toBe(201);
    expect(runs(store,created.id)).toHaveLength(2);
    await tick();
    const hook=runs(store,created.id).find(run=>run.id!==manual.runId)!;
    await waitForTask(hook.id);
    const detail=await cli(["run-detail",hook.id]);
    expect(detail.event).toMatchObject({type:"thread.created",conversationId:thread.json().conversationId});
    def.enabled=true;def.action.script="exit 0";write();
    const updated=await cli(["update",created.id,"--json-file",file,...revision(enabled)]);
    expect(updated.action.script).toBe("exit 0");
    const disabled=await cli(["disable",created.id,...revision(updated)]);
    expect(disabled.enabled).toBe(false);
    await req("POST","/api/conversations",{projectId:"p"});
    expect(runs(store,created.id)).toHaveLength(2);
    expect(await cli(["delete",created.id,...revision(disabled)])).toEqual({status:"removed"});
    expect(await cli(["run-detail",hook.id])).toMatchObject({definitionAvailable:false,actionStatus:"succeeded"});
    expect(send).not.toHaveBeenCalled();
  },45000);
  it("admits explicit Thread creation once with initial target and settings, but not internal registration",async()=>{
    const {ctx,req,tick,projectRoot}=setup();
    const def={name:"Initialize Thread",enabled:true,trigger:{kind:"event",event:"thread.created"},
      filter:{projectIds:["p"]},action:{kind:"agent",target:{kind:"new_each_run"},backend:"codex",prompt:"Initialize"}};
    const created=await req("POST","/api/automation/definitions",def);
    expect(created.statusCode,created.body).toBe(201);
    const id=created.json().id;
    const thread=await req("POST","/api/conversations",{projectId:"p",title:"Fixture",aiSettings:{backend:"codex",model:"fixture-model",reasoningEffort:"high"}});
    expect(thread.statusCode,thread.body).toBe(201);
    const source=thread.json().conversationId;
    expect(runs(ctx.store,id)).toHaveLength(1);
    expect(JSON.parse(runs(ctx.store,id)[0]!.eventJson!)).toMatchObject({type:"thread.created",conversationId:source,generation:0,
      backend:"codex",backendSessionId:null,turnId:null,requestedModel:"fixture-model",reasoningEffort:"high",
      workTarget:{projectId:"p",workingDir:projectRoot,checkoutRoot:projectRoot}});
    expect(ctx.store.conversations.get(ws,source)?.title).toBe("Fixture");
    ctx.store.conversations.ensure(ws,source);
    ctx.store.bindConversationProject({workspaceId:ws,conversationId:"internal",projectId:"p",workingDir:projectRoot,checkoutRoot:projectRoot});
    const derived=await req("POST","/api/conversations",{projectId:"p",caller:{conversationId:source}});
    expect(derived.statusCode,derived.body).toBe(201);
    await tick();
    expect(runs(ctx.store,id)).toHaveLength(1);
    expect(runs(ctx.store,id)[0]).toMatchObject({state:"accepted"});
    const fresh=await req("POST","/api/conversations",{clientRequestId:"fresh-hook-free",freshFrom:{conversationId:source,expectedRevision:thread.json().attrRevision}});
    expect(fresh.statusCode,fresh.body).toBe(201);
    expect(runs(ctx.store,id)).toHaveLength(1);
  });
  it("retains an agent caller's automation ancestry across real CLI sends, delayed Queue edits, and Fork retries",async()=>{
    const {ctx,req,send,projectRoot}=setup(),store=ctx.store,repo=store.conversations;
    const source="automation-caller",destination="destination",queued="queued-destination";
    definition(store,"root","input.accepted",{conversationIds:[source]});
    accept(store,{conversationId:source});
    const root=store.claimQueuedEvents(Date.now(),1,ws)[0]!;
    expect(root).toBeDefined();
    accept(store,{conversationId:source,requestId:"automated",turnId:"root-automation",origin:"cron",inputKey:root.requestKey});
    const taskId=randomUUID(),caller={conversationId:source,taskId};
    store.createTask({id:taskId,workspaceId:ws,conversationId:source,command:["fixture"],commandDisplay:"fixture",
      cwd:projectRoot,status:"running",logPath:path.join(projectRoot,"fixture.log"),resultPath:path.join(projectRoot,"fixture.result")});
    // A new human input arrives before the older managed execution makes its CLI calls.
    accept(store,{conversationId:source,requestId:"new-human",turnId:"new-human"});
    expect(repo.captureAgentSource(ws,{conversationId:source}).automationRunId).toBeNull();
    expect(repo.captureAgentSource(ws,caller).automationRunId).toBe(root.runId);
    const scope={workspaceId:ws,conversationId:queued};
    repo.ensure(ws,destination);repo.ensure(ws,queued);
    repo.setAiOverride({workspaceId:ws,conversationId:queued,expectedRevision:0,backendKind:"codex",model:"fixture-model",reasoningEffort:"high"});
    const first=accept(store,{conversationId:queued,text:"Existing human input"});
    repo.markTurn({workspaceId:ws,backendKind:"codex",backendSessionId:"native-"+queued,turnId:"turn",status:"completed"});
    definition(store,"created","thread.created");
    definition(store,"accepted","input.accepted");
    definition(store,"completed","turn.completed");
    definition(store,"tasks","task.completed");
    const origin=await ctx.app.listen({host:"127.0.0.1",port:0});
    const cli=async(action:string,id:string|undefined,body:object)=>JSON.parse((await promisify(execFile)(
      process.execPath,[path.resolve("scripts/cli/ops/thread-tool.mjs"),action,...(id?[id]:[]),"--input-json",JSON.stringify(body)],{
        env:{...process.env,NEXUS_HOME:ctx.env.NEXUS_HOME,NEXUS_BASE_URL:origin,GATEWAY_AUTH_TOKEN:"test-token",
          NEXUS_WORKSPACE_ID:ws,NEXUS_CONVERSATION_ID:source,NEXUS_EXECUTION_ID:taskId}
      })).stdout);
    const derived=await cli("create",undefined,{title:"Agent created"});
    expect(repo.captureAgentSource(ws,{conversationId:derived.conversationId}).automationRunId).toBe(root.runId);
    const payload={clientRequestId:"scoped-send",text:"Agent followup"};
    const sent=await cli("send",destination,payload);
    expect(sent.status).toBe("accepted");
    expect(send.mock.calls.at(-1)?.[0].origin).toBe("system");
    expect(repo.captureAgentSource(ws,{conversationId:destination}).automationRunId).toBe(root.runId);
    repo.markTurn({workspaceId:ws,backendKind:"codex",backendSessionId:sent.threadId,turnId:sent.turnId,status:"completed"});
    expect(await cli("send",destination,payload)).toMatchObject({turnId:sent.turnId});
    expect(send).toHaveBeenCalledTimes(1);
    const queueUrl="/api/conversations/"+queued+"/queue";
    expect((await req("PATCH",queueUrl,{action:"pause",expectedRevision:0})).statusCode).toBe(200);
    const queuedAgent=await cli("enqueue",queued,{clientRequestId:"agent-queue",input:{text:"Deferred"}});
    const humanItem=await req("POST",queueUrl,{clientRequestId:"human-queue",input:{text:"Human pending"}});
    expect(humanItem.statusCode,humanItem.body).toBe(202);
    const edited=await cli("edit-queue",queued,{action:"edit",expectedRevision:humanItem.json().queue.revision,
      itemId:humanItem.json().item.id,input:{text:"Agent edited"}});
    expect(store.conversationQueue.state(scope).items.map(item=>item.agentSource?.automationRunId)).toEqual([root.runId,root.runId]);
    const reedited=await req("PATCH",queueUrl,{action:"edit",expectedRevision:edited.revision,itemId:queuedAgent.item.id,input:{text:"Edited by operator"}});
    expect(reedited.statusCode,reedited.body).toBe(200);
    expect(store.conversationQueue.state(scope).items[0]?.agentSource?.automationRunId).toBe(root.runId);
    const forkPayload={boundary:{kind:"beforeInput",messageId:first.messageId,revision:first.revision},
      intent:{kind:"edit",text:"Agent retry"},clientRequestId:"agent-fork"};
    const fork=await cli("fork",queued,forkPayload);
    expect(fork.sendStatus).toBe("accepted");
    const child=fork.conversation.conversationId;
    expect(repo.captureAgentSource(ws,{conversationId:child}).automationRunId).toBe(root.runId);
    repo.markTurn({workspaceId:ws,backendKind:"codex",backendSessionId:fork.sendResult.threadId,turnId:fork.sendResult.turnId,status:"completed"});
    expect(store.markTaskFinished({id:taskId,status:"succeeded",exitCode:0})).toBe(true);
    store.markTaskFinishNotified(taskId);
    // Receipt replay survives the caller's exit; no new dispatch or ancestry lookup.
    const replay=await req("POST","/api/conversations/"+queued+"/forks",{...forkPayload,caller});
    expect(replay.statusCode,replay.body).toBe(200);
    expect(replay.json()).toMatchObject({replayed:true,conversation:{conversationId:child},sendStatus:"accepted"});
    const replaySend=await req("POST","/api/conversations/"+destination+"/messages",{...payload,intent:"send",caller});
    expect(replaySend.statusCode,replaySend.body).toBe(202);
    expect(replaySend.json().turnId).toBe(sent.turnId);
    expect(send).toHaveBeenCalledTimes(2);
    const invalid=await req("POST","/api/conversations/"+destination+"/messages",{clientRequestId:"invalid",text:"Invalid caller",caller});
    expect(invalid.statusCode,invalid.body).toBe(409);
    expect((await req("PATCH",queueUrl,{action:"resume",expectedRevision:reedited.json().revision})).statusCode).toBe(200);
    for(const id of [queuedAgent.item.id,humanItem.json().item.id]){
      let receipt:any;
      await vi.waitFor(async()=>{
        const response=await req("GET",queueUrl+"/"+id);receipt=response.json();
        expect(receipt.status).toBe("accepted");
      },{timeout:10000,interval:100});
      expect(repo.captureAgentSource(ws,{conversationId:queued}).automationRunId).toBe(root.runId);
      repo.markTurn({workspaceId:ws,backendKind:"codex",backendSessionId:receipt.receipt.threadId,turnId:receipt.receipt.turnId,status:"completed"});
    }
    for(const id of ["created","accepted","completed","tasks"])expect(runs(store,id)).toHaveLength(0);
    const independent=await req("POST","/api/conversations/"+destination+"/messages",{clientRequestId:"human",text:"Independent input",intent:"send"});
    expect(independent.statusCode,independent.body).toBe(202);
    const newTurn=independent.json();
    expect(repo.captureAgentSource(ws,{conversationId:destination}).automationRunId).toBeNull();
    repo.markTurn({workspaceId:ws,backendKind:"codex",backendSessionId:newTurn.threadId,turnId:newTurn.turnId,status:"completed"});
    expect(runs(store,"accepted")).toHaveLength(1);
    expect(runs(store,"completed")).toHaveLength(1);
  },45000);
  it("emits exactly one creation event for a human Fork, with the child target and boundary",async()=>{
    const {ctx,req,projectRoot}=setup(),store=ctx.store,repo=store.conversations;
    const parent="human-fork-parent";
    store.bindConversationProject({workspaceId:ws,conversationId:parent,projectId:"p",workingDir:projectRoot,checkoutRoot:projectRoot});
    accept(store,{conversationId:parent,workTarget:{projectId:"p",workingDir:projectRoot,checkoutRoot:projectRoot}});
    repo.markTurn({workspaceId:ws,backendKind:"codex",backendSessionId:"native-"+parent,turnId:"turn",status:"completed"});
    definition(store,"created","thread.created",{projectIds:["p"]});
    const payload={boundary:{kind:"latest",expectedSeq:repo.latestSeq(ws,parent)},intent:{kind:"fork"},clientRequestId:"human-fork"};
    const response=await req("POST","/api/conversations/"+parent+"/forks",payload);
    expect(response.statusCode,response.body).toBe(201);
    const child=response.json().conversation.conversationId;
    const result=runs(store,"created");
    expect(result).toHaveLength(1);
    expect(JSON.parse(result[0]!.eventJson!)).toMatchObject({type:"thread.created",conversationId:child,generation:0,
      boundarySeq:repo.latestSeq(ws,child),backend:"codex",turnId:null,origin:"human",
      workTarget:{projectId:"p",workingDir:projectRoot,checkoutRoot:projectRoot}});
    const replay=await req("POST","/api/conversations/"+parent+"/forks",payload);
    expect(replay.statusCode,replay.body).toBe(200);
    expect(replay.json()).toMatchObject({replayed:true,conversation:{conversationId:child}});
    expect(runs(store,"created")).toHaveLength(1);
  });
  it("dispatches a successful managed Task completion once through the existing runtime",async()=>{
    const {ctx,req,tick,projectRoot}=setup();
    const created=await req("POST","/api/automation/definitions",{name:"Task completed",enabled:true,trigger:{kind:"event",event:"task.completed"},
      action:{kind:"command",shell:"/bin/sh",timeoutSec:5,workTarget:"source",script:"cat > completed-task-event.json"}});
    expect(created.statusCode,created.body).toBe(201);
    const id=created.json().id;
    const source="task-source",target={projectId:"p",workingDir:projectRoot,checkoutRoot:projectRoot};
    ctx.store.bindConversationProject({workspaceId:ws,conversationId:source,...target});
    const original=accept(ctx.store,{conversationId:source,workTarget:target});
    event(new ConversationEventProjector(ctx.store,ws,projectRoot),"codex",source,"completed");
    const launched=await req("POST","/api/tasks",{conversationId:source,noGoal:true,cwd:projectRoot,command:["/bin/sh","-c","exit 0"]});
    expect(launched.statusCode,launched.body).toBe(202);
    const taskId=launched.json().taskId;
    await vi.waitFor(async()=>expect((await req("GET","/api/tasks/"+taskId)).json().task.status).toBe("succeeded"),{timeout:12000});
    expect(runs(ctx.store,id)).toHaveLength(1);
    const run=runs(ctx.store,id)[0]!;
    expect(JSON.parse(run.eventJson!)).toMatchObject({type:"task.completed",taskId,conversationId:source,inputMessageId:original.messageId,workTarget:target});
    await tick();
    await vi.waitFor(async()=>expect((await req("GET","/api/tasks/"+run.id)).json().task.status).toBe("succeeded"),{timeout:12000});
    expect(JSON.parse(fs.readFileSync(path.join(projectRoot,"completed-task-event.json"),"utf8"))).toMatchObject({trigger:{event:{taskId,type:"task.completed"}}});
    expect((await req("GET","/api/automation/runs/"+run.id)).json()).toMatchObject({sourceTaskId:taskId,eventType:"task.completed",actionStatus:"succeeded"});
    expect(runs(ctx.store,id)).toHaveLength(1);
  },30000);
  it.each([
    {backend:"codex" as const,newer:false,expectedMode:"native_fork"},
    {backend:"codex" as const,newer:true,expectedMode:"context_handoff"},
    {backend:"antigravity" as const,newer:false,expectedMode:"context_handoff"}
  ])("forks an exact event boundary using $backend ($expectedMode)",async({backend,newer,expectedMode})=>{
    const {ctx,req,send,nativeFork,projectRoot,tick}=setup();
    const def={name:"Fork review",enabled:true,trigger:{kind:"event",event:"turn.completed"},
      action:{kind:"agent",target:{kind:"fork"},backend:"inherit",model:"inherit",reasoningEffort:"inherit",prompt:"Inspect the source"}};
    const created=await req("POST","/api/automation/definitions",def);
    expect(created.statusCode,created.body).toBe(201);
    const {id,revision}=created.json();
    expect((await req("GET","/api/automation/definitions/"+id)).json()).toMatchObject(def);
    expect((await req("POST","/api/automation/definitions/"+id+"/run",{expectedRevision:revision})).json()).toMatchObject({status:"automation_source_required"});
    expect((await req("POST","/api/automation/preview",{...def,trigger:{kind:"schedule",schedule:{kind:"every",everySec:60}}})).statusCode).toBe(400);
    const source="source-fork";
    const sourceTarget={projectId:"p",workingDir:projectRoot,checkoutRoot:projectRoot};
    ctx.store.bindConversationProject({workspaceId:ws,conversationId:source,...sourceTarget});
    accept(ctx.store,{conversationId:source,backend,workTarget:sourceTarget,text:"Original input",requestedModel:"fixture-model",requestedEffort:"high"});
    const projector=new ConversationEventProjector(ctx.store,ws,projectRoot);
    event(projector,backend,source,"completed");
    const queued=runs(ctx.store,id)[0]!;
    if(newer)accept(ctx.store,{conversationId:source,backend,requestId:"new",turnId:"new",text:"Private later input",workTarget:sourceTarget});
    await tick();
    const run=runs(ctx.store,id)[0]!;
    expect(run).toMatchObject({id:queued.id,state:"accepted",backendKind:backend,projectId:"p"});
    const child=ctx.store.conversations.get(ws,run.conversationId!)!;
    expect(child).toMatchObject({parentConversationId:source,parentGeneration:0,forkMode:expectedMode});
    expect((await req("GET","/api/automation/runs/"+run.id)).json()).toMatchObject({targetKind:"fork",forkMode:expectedMode,sourceConversationId:source});
    expect(ctx.store.getConversationProjectBinding({workspaceId:ws,conversationId:child.conversationId})).toMatchObject(sourceTarget);
    expect(ctx.store.conversations.getAiOverride(ws,child.conversationId)).toMatchObject({backendKind:backend,model:"fixture-model",reasoningEffort:"high"});
    expect(ctx.store.conversations.listMessages(ws,child.conversationId,50).map(message=>message.text)).toContain("Original input");
    expect(ctx.store.conversations.listMessages(ws,child.conversationId,50).map(message=>message.text)).not.toContain("Private later input");
    expect(send).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({backend,overrides:expect.objectContaining({model:"fixture-model",reasoningEffort:"high",cwd:projectRoot})}));
    expect(send.mock.calls[0]![0].message).not.toContain("Private later input");
    if(expectedMode==="context_handoff"){
      expect(nativeFork).not.toHaveBeenCalled();
      expect(send.mock.calls[0]![0].message).toContain("Original input");
    }else expect(nativeFork).toHaveBeenCalledWith(expect.objectContaining({sourceThreadId:"native-"+source,backend}));
    expect(ctx.store.conversations.listMessages(ws,source,50).every(message=>!message.text.includes("Inspect the source"))).toBe(true);
  },30000);
  it("pauses an ambiguous native fork rather than retrying with a handoff",async()=>{
    const {ctx,req,send,nativeFork,projectRoot,tick}=setup();
    nativeFork.mockRejectedValueOnce(new Error("Native response lost"));
    const created=await req("POST","/api/automation/definitions",{name:"Fork",enabled:true,trigger:{kind:"event",event:"turn.completed"},
      action:{kind:"agent",target:{kind:"fork"},prompt:"Review"}});
    expect(created.statusCode,created.body).toBe(201);
    const id=created.json().id;
    accept(ctx.store,{conversationId:"source"});
    event(new ConversationEventProjector(ctx.store,ws,projectRoot),"codex","source","completed");
    await tick();
    expect(runs(ctx.store,id)[0]).toMatchObject({state:"uncertain",reasonCode:"automation_native_fork_unconfirmed"});
    expect(ctx.store.getCronJob(id)?.enabled).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });
  it("uses the recorded project checkout for source commands and refuses unknown source work targets",async()=>{
    const {ctx,req,projectRoot,tick}=setup();
    const created=await req("POST","/api/automation/definitions",{name:"Source command",enabled:true,trigger:{kind:"event",event:"turn.completed"},
      action:{kind:"command",shell:"/bin/sh",timeoutSec:5,workTarget:"source",script:"pwd > source-cwd.txt"}});
    expect(created.statusCode,created.body).toBe(201);
    const id=created.json().id;
    const projector=new ConversationEventProjector(ctx.store,ws,projectRoot);
    accept(ctx.store,{conversationId:"missing"});
    event(projector,"codex","missing","completed");
    await tick();
    expect(runs(ctx.store,id)[0]).toMatchObject({state:"failed",reasonCode:"automation_source_work_target_unavailable"});
    expect(ctx.store.getTask(runs(ctx.store,id)[0]!.id)).toBeNull();
    accept(ctx.store,{conversationId:"bound",workTarget:{projectId:"p",workingDir:projectRoot,checkoutRoot:projectRoot}});
    event(projector,"codex","bound","completed");
    await tick();
    const run=runs(ctx.store,id)[0]!;
    await vi.waitFor(async()=>expect((await req("GET","/api/tasks/"+run.id)).json().task.status).toBe("succeeded"),{timeout:12000});
    expect(fs.readFileSync(path.join(projectRoot,"source-cwd.txt"),"utf8").trim()).toBe(projectRoot);
  },30000);
  it("validates idle timing, waits for native quiescence and rechecks the boundary before dispatch",async()=>{
    const {ctx,req,send,tick,projectRoot,nativeState}=setup();
    const trigger={kind:"event",event:"thread.idle",idleSeconds:1};
    const def={name:"Idle agent",enabled:true,trigger,
      action:{kind:"agent",target:{kind:"new_each_run"},backend:"codex",prompt:"Inspect quiet source"}};
    expect((await req("POST","/api/automation/preview",{...def,trigger:{kind:"event",event:"thread.idle"}})).statusCode).toBe(400);
    expect((await req("POST","/api/automation/preview",{...def,trigger:{...trigger,event:"turn.completed"}})).statusCode).toBe(400);
    const created=await req("POST","/api/automation/definitions",def);
    expect(created.statusCode,created.body).toBe(201);
    expect(created.json().trigger).toEqual(trigger);
    const id=created.json().id,source="idle-source";
    let now=Date.now()+1000;
    const clock=vi.spyOn(Date,"now").mockImplementation(()=>now);
    try{
      accept(ctx.store,{conversationId:source});
      event(new ConversationEventProjector(ctx.store,ws,projectRoot),"codex",source,"completed");
      nativeState.compacting=true;
      await tick();
      now+=1000;
      await tick();
      expect(runs(ctx.store,id)).toHaveLength(0);
      nativeState.compacting=false;
      now+=1000;
      await tick();
      expect(runs(ctx.store,id)).toHaveLength(0);
      now+=1000;
      // Settle the observation, then race a new accepted input before dispatch.
      const candidate=ctx.store.listDueIdleEvents(ws,now,10)[0]!;
      const state=ctx.store.getIdleEventState(candidate.event);
      expect(state.status).toBe("ready");
      if(state.status!=="ready")throw new Error("fixture_not_idle");
      ctx.store.advanceIdleEvent(candidate,state.boundarySeq,now);
      accept(ctx.store,{conversationId:source,requestId:"new",turnId:"new"});
      await tick();
      expect(runs(ctx.store,id)[0]).toMatchObject({state:"skipped",reasonCode:"source_changed"});
      expect(send).not.toHaveBeenCalled();
      event(new ConversationEventProjector(ctx.store,ws,projectRoot),"codex",source,"completed","new");
      now+=1000;
      await tick();
      now+=1000;
      await tick();
      expect(send).toHaveBeenCalledOnce();
      expect(runs(ctx.store,id)[0]).toMatchObject({state:"accepted",mode:"event"});
      expect(send).toHaveBeenCalledWith(expect.objectContaining({message:expect.stringContaining('"type":"thread.idle"')}));
    }finally{clock.mockRestore();}
  },30000);
  it("dispatches a command with JSON event stdin and skips an abandoned source",async()=>{
    const {ctx,req,send,projectRoot,workTarget,tick}=setup();
    const def={name:"Hook command",enabled:true,trigger:{kind:"event",event:"turn.completed"},filter:{origins:["human"],projectIds:["p"]},
      action:{kind:"command",shell:"/bin/sh",script:"cat > hook-event.json",timeoutSec:5,workTarget}};
    expect((await req("POST","/api/automation/preview",def)).json()).toMatchObject({valid:true,execution:false});
    const created=await req("POST","/api/automation/definitions",def);
    expect(created.statusCode,created.body).toBe(201);
    const id=created.json().id;
    expect((await req("GET","/api/automation/definitions/"+id)).json()).toMatchObject(def);
    const projector=new ConversationEventProjector(ctx.store,ws,projectRoot);
    accept(ctx.store,{conversationId:"source",projectId:"p"});
    event(projector,"codex","source","completed");
    const queued=runs(ctx.store,id)[0]!;
    await tick();
    await vi.waitFor(async()=>expect((await req("GET","/api/tasks/"+queued.id)).json().task.status).toBe("succeeded"),{timeout:12000});
    const payload=JSON.parse(fs.readFileSync(path.join(projectRoot,"hook-event.json"),"utf8"));
    expect(payload).toMatchObject({automationId:id,runId:queued.id,trigger:{kind:"event",mode:"event",event:{type:"turn.completed",conversationId:"source",origin:"human"}}});
    expect((await req("GET","/api/automation/runs/"+queued.id)).json()).toMatchObject({triggerKind:"event",eventType:"turn.completed",actionStatus:"succeeded",event:{conversationId:"source"}});
    accept(ctx.store,{conversationId:"reset-source",projectId:"p"});
    event(projector,"codex","reset-source","completed");
    ctx.store.conversations.markNativeSessionUnavailable(ws,"reset-source",0);
    ctx.store.conversations.patchAttributes({workspaceId:ws,conversationId:"reset-source",expectedRevision:0,archived:true,abandonExecution:true});
    await tick();
    expect(runs(ctx.store,id)[0]).toMatchObject({state:"skipped",reasonCode:"conversation_execution_closed"});
    expect(send).not.toHaveBeenCalled();
  },30000);
  it("dispatches an agent hook once without recursively enqueueing its input or terminal event",async()=>{
    const {ctx,req,send,tick,projectRoot}=setup();
    const def={name:"Agent hook",enabled:true,trigger:{kind:"event",event:"turn.completed"},
      action:{kind:"agent",target:{kind:"new_each_run"},backend:"codex",prompt:"Inspect the event"}};
    const created=await req("POST","/api/automation/definitions",def);
    expect(created.statusCode,created.body).toBe(201);
    const id=created.json().id;
    definition(ctx.store,"input-listener","input.accepted");
    accept(ctx.store,{conversationId:"human-source"});
    // Disable the independent input listener so the tick only dispatches the completion hook.
    expect(ctx.store.updateCronJob({...ctx.store.getCronJob("input-listener")!,enabled:false})).toBe(true);
    const projector=new ConversationEventProjector(ctx.store,ws,projectRoot);
    event(projector,"codex","human-source","completed");
    expect(ctx.store.updateCronJob({...ctx.store.getCronJob("input-listener")!,enabled:true})).toBe(true);
    await tick();
    const run=runs(ctx.store,id)[0]!;
    expect(run.state).toBe("accepted");
    expect(send).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({message:expect.stringContaining('"conversationId":"human-source"')}));
    const inputCount=runs(ctx.store,"input-listener").length;
    // An explicit steer into an automation-started turn is still causally automated.
    accept(ctx.store,{conversationId:run.conversationId!,turnId:run.turnId!,requestId:"steer",mode:"steer"});
    event(projector,"codex",run.conversationId!,"completed",run.turnId!);
    expect(runs(ctx.store,id)).toHaveLength(1);
    expect(runs(ctx.store,"input-listener")).toHaveLength(inputCount);
  },30000);
});
