import {execFile} from "node:child_process";
import {randomUUID} from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {promisify} from "node:util";
import {afterEach,describe,expect,it,vi} from "vitest";
import {createTestApp,type TestAppContext} from "../../helpers/createTestApp.js";
import {CronRuntime} from "../../../src/runtime/cron-runtime.js";
import type {RuntimeConversationSender} from "../../../src/conversations/service.js";

const workspaceId="default";
const endpoint="/api/automation/definitions";
const admin={authorization:"Bearer test-token"};
const contexts:TestAppContext[]=[];
afterEach(async()=>{while(contexts.length)await contexts.pop()!.close();});

async function setup(){
  let sender!:RuntimeConversationSender;
  let cron!:CronRuntime;
  let turn=0;
  const ctx=createTestApp({
    registerConversationSender:value=>{sender=value;},
    createCronRuntime:deps=>cron=new CronRuntime({...deps,enabled:false,workspaceId,sendConversationMessage:input=>sender(input)}),
    backend:{
      listModels:async()=>({data:[{id:"test",model:"test",displayName:"Test",description:"",isDefault:true,supportedReasoningEfforts:[]}],nextCursor:null}),
      sendUserMessage:async input=>({threadId:"native-"+input.conversationId,turnId:"turn-"+ ++turn}),
      resumeConversation:async input=>({threadId:"native-"+input.conversationId}),
      getThreadRunState:async()=>({running:false})
    }
  });
  contexts.push(ctx);
  const {app,store,env}=ctx;
  const origin=await app.listen({host:"127.0.0.1",port:0});
  const post=(url:string,payload:object,headers=admin)=>app.inject({method:"POST",url,payload,headers});
  store.createProject({workspaceId,id:"p",name:"Test",primaryRoot:env.CODEX_WORKSPACE_PATH});
  const bot=(await app.inject({url:"/api/bots",headers:admin})).json().bots[0];
  const result=await post("/api/bots/agent/dispatch",{conversationId:bot.homeConversationId,
    requestId:"dispatch",projectId:"p",title:"Work",backend:"codex",model:"test",prompt:"begin"});
  expect(result.statusCode,result.body).toBe(200);
  const {threadId:conversationId,turnId}=result.json();
  const complete=(id:string)=>store.conversations.markTurn({workspaceId,backendKind:"codex",
    backendSessionId:"native-"+conversationId,turnId:id,status:"completed"});
  const atMs=Date.now()+60_000;
  const definition={name:"Resume",enabled:true,trigger:{kind:"schedule",schedule:{kind:"at",atMs},deleteAfterRun:true},
    action:{kind:"agent",target:{kind:"conversation",conversationId},prompt:"resume"}};
  async function create(payload:object=definition,taskId?:string){
    const file=path.join(env.NEXUS_HOME,"definition.json");
    fs.writeFileSync(file,JSON.stringify(payload));
    const {stdout}=await promisify(execFile)(path.resolve("bin/nexusctl"),["automation","create","--json-file",file],{
      cwd:env.NEXUS_HOME,env:{HOME:env.NEXUS_HOME,NEXUS_HOME:env.NEXUS_HOME,PATH:process.env.PATH,
        ...(taskId?{NEXUS_CONVERSATION_ID:conversationId,NEXUS_EXECUTION_ID:taskId}:{CODEX_THREAD_ID:"native-"+conversationId}),
        GATEWAY_PORT:new URL(origin).port,GATEWAY_AUTH_TOKEN:"test-token"}
    });
    return JSON.parse(stdout).id;
  }
  async function resume(id:string){
    // Advance only the scheduler clock. Exercise claim, dispatch and settlement through CronRuntime.
    vi.useFakeTimers({toFake:["Date","setInterval","clearInterval"]});
    try{
      vi.setSystemTime(store.getCronJob(id)!.nextRunAtMs!);
      cron.updateConfig({enabled:true,tickSec:1});
      await vi.advanceTimersByTimeAsync(1000);
      const [run]=store.listCronRuns({workspaceId,jobId:id,limit:1});
      expect(run).toMatchObject({state:"accepted",mode:"scheduled",conversationId});
      return run!.turnId!;
    }finally{
      cron.stop();
      vi.useRealTimers();
    }
  }
  const wakes=(id:string)=>store.bots.listWakes(bot.id).filter(w=>w.sourceKey==="turn:"+conversationId+":"+id);
  function accept(origin:"human"|"task"|"goal",requestId:string,id=requestId,mode:"start"|"steer"="start"){
    const identity={workspaceId,conversationId,requestId,actorId:origin==="human"?"device:fixture":"legacy:"+origin};
    store.conversations.reserveSend({...identity,requestHash:requestId});
    store.conversations.acceptedSend({...identity,origin,inputKey:requestId,text:"input",mode,
      backendKind:"codex",backendSessionId:"native-"+conversationId,turnId:id});
  }
  function task(){
    const id=randomUUID();
    store.createTask({workspaceId,conversationId,id,command:["true"],commandDisplay:"true",cwd:env.NEXUS_HOME,
      logPath:path.join(env.NEXUS_HOME,id+".log"),resultPath:path.join(env.NEXUS_HOME,id+".json")});
    return id;
  }
  const caller={conversationId,turnId,backendKind:"codex",backendSessionId:"native-"+conversationId};
  return {store,create,complete,resume,wakes,turnId,conversationId,definition,post,accept,task,caller,bot,cron};
}

describe("Bot work resumed by a scheduled Automation",()=>{
  it("wakes Home after the one-shot definition is gone",async()=>{
    const h=await setup();
    const id=await h.create();
    h.complete(h.turnId);
    const resumed=await h.resume(id);
    expect(h.store.getCronJob(id)).toBeNull();
    h.complete(resumed);
    expect(h.wakes(resumed)).toMatchObject([{reason:"turn_completed"}]);
    await h.post("/api/bots/"+h.bot.id+"/resume",{});
    await vi.waitFor(()=>expect(h.wakes(resumed)).toMatchObject([{state:"accepted"}]));
  });

  it("keeps ownership on pause and resume, but drops it for an operator rewrite",async()=>{
    const h=await setup();
    const id=await h.create();
    h.complete(h.turnId);
    const job=h.store.getCronJob(id)!;
    expect(h.cron.updateJob(id,{...job,enabled:false}).status).toBe("updated");
    expect(h.cron.updateJob(id,job).status).toBe("updated");
    const resumed=await h.resume(id);
    const next=await h.create();
    h.complete(resumed);
    expect(h.wakes(resumed)).toHaveLength(1);
    expect(h.cron.updateJob(next,{...h.store.getCronJob(next)!,message:"Operator replacement"}).status).toBe("updated");
    const last=await h.resume(next);
    h.complete(last);
    expect(h.wakes(last)).toHaveLength(0);
  });

  it("does not attribute an explicit manual run to the Bot",async()=>{
    const h=await setup();
    const id=await h.create();
    h.complete(h.turnId);
    expect(await h.cron.runJobNow(id)).toMatchObject({status:"queued"});
    const run=()=>h.store.listCronRuns({workspaceId,jobId:id,limit:1})[0];
    await vi.waitFor(()=>expect(run()).toMatchObject({mode:"manual",state:"accepted"}));
    const turnId=run()!.turnId!;
    h.complete(turnId);
    expect(h.wakes(turnId)).toHaveLength(0);
  });

  it("retains the original owner across a steer, another operator turn and chained one-shots",async()=>{
    const h=await setup();
    h.accept("human","steer",h.turnId,"steer");
    const first=await h.create();
    h.complete(h.turnId);
    h.accept("human","operator");
    h.complete("operator");
    const resumed=await h.resume(first);
    const taskId=h.task();
    h.store.markTaskFinished({id:taskId,status:"succeeded",exitCode:0});
    h.accept("task","task:"+taskId+":finished",resumed,"steer");
    const second=await h.create({...h.definition,trigger:{...h.definition.trigger,deleteAfterRun:false}});
    h.complete(resumed);
    expect(h.wakes(resumed)).toHaveLength(1);
    const next=await h.resume(second);
    h.complete(next);
    h.complete(next);
    expect(h.store.getCronJob(second)?.enabled).toBe(false);
    expect(h.wakes(next)).toHaveLength(1);
  });

  it("follows the captured run through Task and Goal notifications after a human turn",async()=>{
    const h=await setup();
    const first=await h.create();
    h.complete(h.turnId);
    const resumed=await h.resume(first);
    const id=h.task();
    const goal=h.store.createNexusGoal({workspaceId,conversationId:h.conversationId,id:randomUUID(),objective:"Check",createdBy:"agent"});
    h.complete(resumed);
    h.accept("human","operator");
    h.complete("operator");
    h.store.markTaskFinished({id,status:"succeeded",exitCode:0});
    h.accept("task","task:"+id+":finished","task");
    h.complete("task");
    h.accept("goal","goal:"+goal.id+":"+goal.generation+":request:next","goal");
    h.complete("goal");
    expect(h.wakes("task")).toHaveLength(1);
    expect(h.wakes("goal")).toHaveLength(1);
    expect(h.wakes("operator")).toHaveLength(0);
  });

  it("uses an active managed Task's own execution instead of the latest operator input",async()=>{
    const h=await setup();
    const taskId=h.task();
    h.complete(h.turnId);
    h.accept("human","operator");
    const id=await h.create(h.definition,taskId);
    h.complete("operator");
    h.store.markTaskFinished({id:taskId,status:"succeeded",exitCode:0});
    const resumed=await h.resume(id);
    h.complete(resumed);
    expect(h.wakes(resumed)).toHaveLength(1);
  });

  it("does not wake for a human turn's one-shot or its descendants",async()=>{
    const h=await setup();
    h.complete(h.turnId);
    h.accept("human","operator");
    const id=await h.create();
    h.complete("operator");
    const resumed=await h.resume(id);
    const next=await h.create();
    h.complete(resumed);
    const last=await h.resume(next);
    h.complete(last);
    expect(h.wakes(resumed)).toHaveLength(0);
    expect(h.wakes(last)).toHaveLength(0);
  });

  it("rejects invented actors and device claims, leaving device schedules unattributed",async()=>{
    const h=await setup();
    const pairing=(await h.post("/api/devices/pairing",{origin:"https://fixture.test"})).json();
    const paired=await h.post("/api/devices/pair",{serverId:pairing.serverId,code:pairing.code,deviceName:"Fixture",platform:"android"});
    expect(paired.statusCode).toBe(201);
    const device={authorization:"Bearer "+paired.json().token};
    expect((await h.post(endpoint,{...h.definition,caller:{...h.caller,actorId:"bot:fake"}})).statusCode).toBe(400);
    expect((await h.post(endpoint,{...h.definition,caller:h.caller},device)).statusCode).toBe(403);
    const created=await h.post(endpoint,h.definition,device);
    expect(created.statusCode).toBe(201);
    h.complete(h.turnId);
    const resumed=await h.resume(created.json().id);
    h.complete(resumed);
    expect(h.wakes(resumed)).toHaveLength(0);
  });

  it.each(["unknown","stale","other thread","recurring"])("does not infer Bot ownership for %s",async kind=>{
    const h=await setup();
    const payload=kind==="unknown"?h.definition:kind==="recurring"?
      {...h.definition,caller:h.caller,trigger:{kind:"schedule",schedule:{kind:"every",everySec:60}}}:
      {...h.definition,caller:{...h.caller,...(kind==="stale"?{turnId:"old"}:{conversationId:"other"})}};
    const created=await h.post(endpoint,payload);
    expect(created.statusCode,created.body).toBe(201);
    h.complete(h.turnId);
    const resumed=await h.resume(created.json().id);
    h.complete(resumed);
    expect(h.wakes(resumed)).toHaveLength(0);
  });
});
