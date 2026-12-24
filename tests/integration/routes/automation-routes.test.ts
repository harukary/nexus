import fs from "node:fs";
import {randomUUID} from "node:crypto";
import path from "node:path";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {afterEach,describe,expect,it,vi} from "vitest";
import {createTestApp,type TestAppContext} from "../../helpers/createTestApp.js";
import {CronRuntime} from "../../../src/runtime/cron-runtime.js";
import type {RuntimeConversationSender} from "../../../src/conversations/service.js";
import {computeRootId} from "../../../src/projects/workspace-reader.js";

describe("canonical automation definitions and execution",()=>{
  const contexts:TestAppContext[]=[];
  afterEach(async()=>{while(contexts.length)await contexts.pop()!.close();});
  const endpoint="/api/automation/definitions";
  const auth={authorization:"Bearer test-token"};
  const schedule={kind:"schedule",schedule:{kind:"every",everySec:60},deleteAfterRun:false};
  function setup(){
    let sender!:RuntimeConversationSender;
    const send=vi.fn(async({conversationId}:{conversationId:string})=>({threadId:"native-"+conversationId,turnId:"fixture-turn"}));
    const ctx=createTestApp({
      registerConversationSender:value=>{sender=value;},
      createCronRuntime:deps=>new CronRuntime({...deps,enabled:false,workspaceId:"default",
        sendConversationMessage:input=>sender(input)}),
      backend:{sendUserMessage:send,
        resumeConversation:async({conversationId})=>({threadId:"native-"+conversationId}),
        getThreadRunState:async()=>({running:false}),
        listConfiguredBackends:()=>["codex","claude"],
        listModels:async()=>({data:[{id:"fixture-model",model:"fixture-model",displayName:"Fixture",
          description:"Fixture",isDefault:true,supportedReasoningEfforts:[{reasoningEffort:"high",description:"High"}]}],nextCursor:null})}
    });
    contexts.push(ctx);
    const req=(method:"GET"|"POST"|"PUT"|"PATCH"|"DELETE",url:string,payload?:object,headers=auth)=>
      ctx.app.inject({method,url,headers,...(payload?{payload}:{})});
    const projectRoot=fs.realpathSync.native(ctx.env.CODEX_WORKSPACE_PATH);
    ctx.store.createProject({workspaceId:"default",id:"fixture",name:"Fixture",primaryRoot:projectRoot});
    const workTarget={projectId:"fixture",rootId:computeRootId(projectRoot,true)};
    return {ctx,req,send,workTarget,projectRoot};
  }
  const command=(workTarget:object,script:string,timeoutSec=5)=>({name:"Command fixture",enabled:false,trigger:schedule,
    action:{kind:"command",shell:"/bin/sh",script,timeoutSec,workTarget}});
  it("previews without execution, round-trips multiline agent prompts and dispatches the selected backend/model",async()=>{
    const {ctx,req,send,workTarget,projectRoot}=setup();
    const definition={name:"Agent fixture",enabled:false,trigger:schedule,
      action:{kind:"agent",target:{kind:"new_each_run"},backend:"claude",model:"fixture-model",reasoningEffort:"high",
        workTarget,prompt:"line 1\nline 2"}};
    const preview=await req("POST","/api/automation/preview",definition);
    expect(preview.statusCode,preview.body).toBe(200);
    expect(preview.json()).toMatchObject({valid:true,execution:false,authority:"backend_policy"});
    expect(send).not.toHaveBeenCalled();
    expect(ctx.store.listCronJobs({includeDisabled:true})).toEqual([]);
    const created=await req("POST",endpoint,definition);
    expect(created.statusCode,created.body).toBe(201);
    const row=created.json();
    expect(row.action).toEqual(definition.action);
    expect((await req("GET",endpoint)).body).not.toContain("line 1");
    expect((await req("GET",endpoint+"/"+row.id)).json().action).toEqual(definition.action);
    const invalid=await req("POST","/api/automation/preview",{...definition,action:{...definition.action,model:"missing"}});
    expect(invalid.statusCode).toBe(400);
    const changed=await req("PUT",endpoint+"/"+row.id,{...definition,action:{...definition.action,prompt:"updated\nbody"},expectedRevision:row.revision});
    expect(changed.statusCode,changed.body).toBe(200);
    expect((await req("POST",endpoint+"/"+row.id+"/run",{expectedRevision:row.revision})).statusCode).toBe(409);
    const manual={expectedRevision:changed.json().revision,clientRequestId:randomUUID()};
    const launched=await req("POST",endpoint+"/"+row.id+"/run",manual);
    expect(launched.statusCode,launched.body).toBe(202);
    const runId=launched.json().runId;
    await vi.waitFor(()=>expect(ctx.store.getCronRun("default",runId)?.state).toBe("accepted"),{timeout:10000});
    expect(send).toHaveBeenCalledWith(expect.objectContaining({backend:"claude",
      overrides:expect.objectContaining({model:"fixture-model",reasoningEffort:"high",cwd:projectRoot}),
      message:expect.stringContaining("updated\nbody")}));
    const run=ctx.store.getCronRun("default",runId)!;
    ctx.store.conversations.markTurn({workspaceId:"default",backendKind:run.backendKind!,backendSessionId:run.backendSessionId!,turnId:run.turnId!,status:"completed"});
    expect((await req("GET","/api/system/activity/runs/"+runId)).json()).toMatchObject({actionKind:"agent",state:"accepted",actionStatus:"completed"});
    expect(run.projectId).toBe("fixture");
    expect(runId).toBe(manual.clientRequestId);
    expect((await req("POST",endpoint+"/"+row.id+"/run",manual)).json()).toEqual({status:"queued",runId});
    expect(send).toHaveBeenCalledTimes(1);
    expect((await req("POST",endpoint+"/"+row.id+"/run",{...manual,expectedRevision:row.revision})).statusCode).toBe(409);
    const runDetail=await req("GET","/api/automation/runs/"+runId);
    expect(runDetail.json()).toMatchObject({definitionRevision:changed.json().revision,definition:{message:"updated\nbody",actionOptions:{workTarget}}});
    expect((await req("GET","/api/system/activity/runs/"+runId)).body).not.toContain("updated");
    const enabled=await req("PATCH",endpoint+"/"+row.id,{enabled:true,expectedRevision:changed.json().revision});
    expect(enabled.statusCode,enabled.body).toBe(200);
    const disabled=await req("PATCH",endpoint+"/"+row.id,{enabled:false,expectedRevision:enabled.json().revision});
    expect(disabled.statusCode,disabled.body).toBe(200);
    expect((await req("DELETE",endpoint+"/"+row.id,{expectedRevision:disabled.json().revision})).statusCode).toBe(200);
    expect((await req("GET","/api/automation/runs/"+runId)).json()).toMatchObject({definitionAvailable:false,definitionRevision:changed.json().revision});
    expect((await req("POST",endpoint+"/"+row.id+"/run",manual)).json()).toEqual({status:"queued",runId});
    expect(send).toHaveBeenCalledTimes(1);
  },30000);
  it("executes a script through the existing detached Task runner with JSON stdin and no agent notification",async()=>{
    const {ctx,req,send,workTarget,projectRoot}=setup();
    const definition=command(workTarget,"cat > automation-event.json\nprintf 'fixture-output'");
    const created=await req("POST",endpoint,definition);
    expect(created.statusCode,created.body).toBe(201);
    const row=created.json();
    expect((await req("GET",endpoint)).body).not.toContain("fixture-output");
    expect((await req("GET","/api/cron/jobs?includeDisabled=true")).statusCode).toBe(404);
    expect((await req("GET","/api/system/activity/jobs/"+row.id)).statusCode).toBe(404);
    expect((await req("POST","/api/system/activity/jobs/"+row.id+"/run",{})).statusCode).toBe(404);
    const retired="/api/system/activity/jobs";
    for(const [method,url] of [
      ["GET",retired],["POST",retired],["PUT",retired+"/"+row.id],["PATCH",retired+"/"+row.id],
      ["DELETE",retired+"/"+row.id],["POST",retired+"/"+row.id+"/test"]
    ] as const)expect((await req(method,url)).statusCode).toBe(404);
    const launch=await req("POST",endpoint+"/"+row.id+"/run",{expectedRevision:row.revision});
    expect(launch.statusCode,launch.body).toBe(202);
    const runId=launch.json().runId;
    await vi.waitFor(async()=>{
      const task=ctx.store.getTask(runId);
      expect(task).not.toBeNull();
      const result=await req("GET","/api/tasks/"+runId);
      expect(result.json().task.status).toBe("succeeded");
    },{timeout:12000,interval:100});
    const event=JSON.parse(fs.readFileSync(path.join(projectRoot,"automation-event.json"),"utf8"));
    expect(event).toMatchObject({automationId:row.id,runId,trigger:{kind:"schedule",mode:"manual"},workTarget:{projectId:"fixture",workingDir:projectRoot}});
    const task=ctx.store.getTask(runId)!;
    expect(task.automationRunId).toBe(runId);
    expect(task.commandDisplay).toBe("Automation command");
    expect(fs.readFileSync(task.logPath,"utf8")).toBe("fixture-output");
    expect((await req("GET","/api/system/activity/runs/"+runId)).json()).toMatchObject({actionKind:"command",taskId:runId,actionStatus:"succeeded",conversationId:null,turnStatus:null});
    expect(send).not.toHaveBeenCalled();
    expect(ctx.store.conversations.get("default","system:automation:"+runId)).toBeNull();
    const paired=await req("POST","/api/devices/pairing",{origin:"https://fixture.test"});
    const device=await ctx.app.inject({method:"POST",url:"/api/devices/pair",payload:{serverId:paired.json().serverId,code:paired.json().code,deviceName:"Fixture",platform:"android"}});
    expect(device.statusCode,device.body).toBe(201);
    const deviceAuth={authorization:"Bearer "+device.json().token};
    const listed=await req("GET",endpoint,undefined,deviceAuth);
    expect(listed.statusCode,listed.body).toBe(200);
    expect(listed.json()).toMatchObject([{id:row.id,permissions:{readBody:false,manage:false,run:false,test:false}}]);
    expect(listed.body).not.toContain("fixture-output");
    const redacted=await req("GET",endpoint+"/"+row.id,undefined,deviceAuth);
    expect(redacted.statusCode,redacted.body).toBe(200);
    expect(redacted.json().action.script).toBeUndefined();
    expect((await req("POST",endpoint,definition,deviceAuth)).statusCode).toBe(403);
    expect((await req("PATCH",endpoint+"/"+row.id,{enabled:true,expectedRevision:row.revision},deviceAuth)).statusCode).toBe(403);
    expect((await req("POST",endpoint+"/"+row.id+"/run",{expectedRevision:row.revision},deviceAuth)).statusCode).toBe(403);
    expect((await req("DELETE",endpoint+"/"+row.id,{expectedRevision:row.revision},deviceAuth)).statusCode).toBe(403);
    const origin=await ctx.app.listen({host:"127.0.0.1",port:0});
    const cli=async(args:string[])=>JSON.parse((await promisify(execFile)(path.resolve("bin/nexusctl"),["automation",...args],{
      env:{...process.env,NEXUS_HOME:ctx.env.NEXUS_HOME,NEXUS_BASE_URL:origin,GATEWAY_AUTH_TOKEN:"test-token"}
    })).stdout);
    expect(await cli(["get",row.id])).toMatchObject({action:definition.action});
    expect(await cli(["run-detail",runId])).toMatchObject({actionStatus:"succeeded"});
    expect(await cli(["delete",row.id,"--expected-revision",row.revision])).toEqual({status:"removed"});
  },30000);
  it("lets a paired operator inspect and manage stored Agent hooks without authoring actions or expanding host-command authority",async()=>{
    const {ctx,req,send}=setup();
    const def={name:"Agent Hook",enabled:false,trigger:{kind:"event",event:"thread.created"},
      action:{kind:"agent",target:{kind:"new_each_run"},backend:"codex",prompt:"Inspect the Thread"}};
    const created=await req("POST",endpoint,def);
    expect(created.statusCode,created.body).toBe(201);
    const job=created.json();
    const protectedHook=await req("POST",endpoint,{...def,name:"Probe Hook",filter:{probe:{kind:"command",command:"exit 0",cwd:ctx.env.CODEX_WORKSPACE_PATH},condition:{kind:"command_success"}}});
    expect(protectedHook.statusCode,protectedHook.body).toBe(201);
    const paired=await req("POST","/api/devices/pairing",{origin:"https://fixture.test"});
    const device=await ctx.app.inject({method:"POST",url:"/api/devices/pair",payload:{serverId:paired.json().serverId,code:paired.json().code,deviceName:"Fixture",platform:"android"}});
    expect(device.statusCode,device.body).toBe(201);
    const headers={authorization:"Bearer "+device.json().token};
    const list=await req("GET",endpoint,undefined,headers);
    expect(list.statusCode,list.body).toBe(200);
    expect(list.json()).toEqual(expect.arrayContaining([
      expect.objectContaining({id:job.id,permissions:{readBody:true,manage:true,run:true,test:false}}),
      expect.objectContaining({id:protectedHook.json().id,permissions:{readBody:false,manage:false,run:false,test:false}})
    ]));
    expect(list.body).not.toContain("Inspect the Thread");
    const detail=await req("GET",endpoint+"/"+job.id,undefined,headers);
    expect(detail.json().action.prompt).toBe("Inspect the Thread");
    const hidden=await req("GET",endpoint+"/"+protectedHook.json().id,undefined,headers);
    expect(hidden.json().filter?.probe).toBeUndefined();
    expect(hidden.json().action.prompt).toBeUndefined();
    expect((await req("POST",endpoint,def,headers)).statusCode).toBe(403);
    expect((await req("PUT",endpoint+"/"+job.id,{...def,expectedRevision:job.revision},headers)).statusCode).toBe(403);
    const enabled=await req("PATCH",endpoint+"/"+job.id,{enabled:true,expectedRevision:job.revision},headers);
    expect(enabled.statusCode,enabled.body).toBe(200);
    expect(enabled.json().enabled).toBe(true);
    const stale=await req("PATCH",endpoint+"/"+job.id,{enabled:false,expectedRevision:job.revision},headers);
    expect(stale.statusCode,stale.body).toBe(409);
    const disabled=await req("PATCH",endpoint+"/"+job.id,{enabled:false,expectedRevision:enabled.json().revision},headers);
    expect(disabled.statusCode,disabled.body).toBe(200);
    expect(disabled.json().enabled).toBe(false);
    const launch=await req("POST",endpoint+"/"+job.id+"/run",{expectedRevision:disabled.json().revision},headers);
    expect(launch.statusCode,launch.body).toBe(202);
    await vi.waitFor(()=>expect(ctx.store.getCronRun("default",launch.json().runId)?.state).toBe("accepted"),{timeout:10000});
    expect(send).toHaveBeenCalledOnce();
    const completed=ctx.store.getCronRun("default",launch.json().runId)!;
    ctx.store.conversations.markTurn({workspaceId:"default",backendKind:completed.backendKind!,backendSessionId:completed.backendSessionId!,turnId:completed.turnId!,status:"completed"});
    expect((await req("GET","/api/system/activity/runs/"+completed.id,undefined,headers)).json()).toMatchObject({actionStatus:"completed"});
    expect((await req("DELETE",endpoint+"/"+job.id,{expectedRevision:disabled.json().revision},headers)).statusCode).toBe(200);
    expect((await req("GET",endpoint+"/"+job.id,undefined,headers)).statusCode).toBe(404);
    expect((await req("POST",endpoint+"/"+protectedHook.json().id+"/run",{expectedRevision:protectedHook.json().revision},headers)).statusCode).toBe(403);
  },30000);
  it("uses the canonical definition API for restricted device schedule creation, editing and lightweight listing",async()=>{
    const {ctx,req,send}=setup();
    const thread=await req("POST","/api/conversations",{title:"Schedule fixture"});
    expect(thread.statusCode).toBe(201);
    const conversationId=thread.json().conversationId;
    const def={name:"Device schedule",enabled:false,trigger:schedule,
      action:{kind:"agent",target:{kind:"conversation",conversationId},prompt:"Original instructions"}};
    const paired=await req("POST","/api/devices/pairing",{origin:"https://fixture.test"});
    const device=await ctx.app.inject({method:"POST",url:"/api/devices/pair",payload:{serverId:paired.json().serverId,code:paired.json().code,deviceName:"Fixture",platform:"android"}});
    expect(device.statusCode,device.body).toBe(201);
    const headers={authorization:"Bearer "+device.json().token};
    for(const candidate of [
      {...def,action:{...def.action,backend:"codex"}},
      {...def,action:{...def.action,target:{kind:"new_each_run"}}},
      {...def,filter:{probe:{kind:"command",command:"exit 0"}}}
    ])expect((await req("POST",endpoint,candidate,headers)).statusCode).toBe(403);
    for(const conversationId of ["unknown-conversation","system:automation:fixture"]){
      expect((await req("POST",endpoint,{...def,action:{...def.action,target:{kind:"conversation",conversationId}}},headers)).statusCode).toBe(400);
    }
    const created=await req("POST",endpoint,def,headers);
    expect(created.statusCode,created.body).toBe(201);
    const job=created.json(),id=job.id,url=endpoint+"/"+id;
    expect(job).toMatchObject({conversationId,action:def.action,conditional:false});
    const list=await req("GET",endpoint+"?kind=schedule&action=agent&conversationId="+encodeURIComponent(conversationId),undefined,headers);
    expect(list.json()).toMatchObject([{id,conversationId,conditional:false}]);
    expect(list.body).not.toContain("Original instructions");
    expect(ctx.store.countCronJobsForConversation("default",conversationId)).toBe(1);
    expect(ctx.store.countCronJobsForConversation("other",conversationId)).toBe(0);
    expect((await req("GET",endpoint+"?kind=schedule&conversationId=unknown-conversation",undefined,headers)).json()).toEqual([]);
    expect((await req("GET",endpoint+"?kind=event",undefined,headers)).json()).toEqual([]);
    expect((await req("GET",url,undefined,headers)).json().action.prompt).toBe("Original instructions");
    const edit={name:"Edited schedule",enabled:false,trigger:schedule,action:{prompt:"Edited instructions"},expectedRevision:job.revision};
    expect((await req("PATCH",url,{...edit,filter:{condition:{kind:"stdout_contains",value:"yes"}}},headers)).statusCode).toBe(400);
    expect((await req("PATCH",url,{...edit,action:{...edit.action,target:{kind:"new_each_run"}}},headers)).statusCode).toBe(400);
    expect((await req("PATCH",url,{...edit,filter:{condition:null,probe:{kind:"command",command:"exit 1"}}},headers)).statusCode).toBe(400);
    const edited=await req("PATCH",url,edit,headers);
    expect(edited.statusCode,edited.body).toBe(200);
    expect(edited.json()).toMatchObject({name:edit.name,action:{...def.action,prompt:edit.action.prompt}});
    expect((await req("PATCH",url,edit,headers)).statusCode).toBe(409);
    // Administrator-owned execution settings and probe remain unchanged by the device.
    const advanced=await req("POST",endpoint,{...def,action:{...def.action,backend:"claude",model:"fixture-model"},
      filter:{probe:{kind:"command",command:"printf READY",cwd:ctx.env.NEXUS_HOME},condition:{kind:"stdout_contains",value:"WAIT"}}});
    expect(advanced.statusCode,advanced.body).toBe(201);
    const saved=advanced.json(),advancedUrl=endpoint+"/"+saved.id;
    const next=await req("PATCH",advancedUrl,{...edit,expectedRevision:saved.revision,filter:{condition:{kind:"stdout_contains",value:"READY"}}},headers);
    expect(next.statusCode,next.body).toBe(200);
    expect(next.json()).toMatchObject({action:{...saved.action,prompt:edit.action.prompt},filter:{probe:saved.filter.probe,condition:{kind:"stdout_contains",value:"READY"}}});
    expect(ctx.store.getCronJob(saved.id)?.actionOptions).toMatchObject({kind:"agent",backend:"claude",model:"fixture-model"});
    const before=ctx.store.getCronJob(saved.id);
    expect((await req("POST",advancedUrl+"/test",{expectedRevision:next.json().revision},headers)).json()).toEqual({status:"tested",matched:true,exitCode:0});
    const after=ctx.store.getCronJob(saved.id);
    expect(after).toMatchObject({running:false,enabled:false,target:before!.target,probe:before!.probe});
    expect(after?.lastStatus).toBe(before?.lastStatus);
    expect(after?.nextRunAtMs).toBe(before?.nextRunAtMs);
    expect(after?.lastRunAtMs).toBe(before?.lastRunAtMs);
    expect(send).not.toHaveBeenCalled();
    expect((await req("DELETE",url,{expectedRevision:edited.json().revision},headers)).statusCode).toBe(200);
    expect(ctx.store.countCronJobsForConversation("default",conversationId)).toBe(1);
    expect(ctx.store.conversations.get("default",conversationId)).not.toBeNull();
    // A paused definition may reference an archived or removed Thread.
    // Updating its saved instructions never creates a replacement target.
    ctx.store.addCronJob({id:"orphan-fixture",workspaceId:"default",name:"Orphan fixture",enabled:false,
      schedule:{kind:"every",everySec:60},target:{kind:"conversation",conversationId:"conv_removed_fixture"},
      message:"Old instructions",deleteAfterRun:false});
    const orphan=await req("GET",endpoint+"/orphan-fixture",undefined,headers);
    const revised=await req("PATCH",endpoint+"/orphan-fixture",{...edit,expectedRevision:orphan.json().revision},headers);
    expect(revised.statusCode,revised.body).toBe(200);
    expect(revised.json()).toMatchObject({enabled:false,action:{target:{kind:"conversation",conversationId:"conv_removed_fixture"},prompt:edit.action.prompt}});
    expect(ctx.store.conversations.get("default","conv_removed_fixture")).toBeNull();
  },30000);
  it.skipIf(process.platform !== "darwin")("waits for a timed-out group after the leader exits", async () => {
    const {ctx,req,workTarget}=setup();
    const script="sh -c 'trap \"\" TERM; exec sleep 12' & wait";
    const created=await req("POST",endpoint,command(workTarget,script,1));
    expect(created.statusCode,created.body).toBe(201);
    const row=created.json();
    const launch=await req("POST",endpoint+"/"+row.id+"/run",{expectedRevision:row.revision});
    expect(launch.statusCode,launch.body).toBe(202);
    const {runId}=launch.json();
    await vi.waitFor(async()=>{
      const task=(await req("GET","/api/tasks/"+runId)).json().task;
      expect(task?.status).toBe("failed");
    },{timeout:12000,interval:100});
    const task=ctx.store.getTask(runId)!;
    expect(task.lastError).toBe("task_timeout");
    expect(Date.parse(task.finishedAt!) - Date.parse(task.startedAt!)).toBeGreaterThanOrEqual(5000);
  },16000);

  it("keeps a command timeout distinct from accepted dispatch, rejects unregistered targets and skips false conditions",async()=>{
    const {ctx,req,workTarget}=setup();
    expect((await req("POST",endpoint,command({...workTarget,rootId:"missing"},"exit 0"))).statusCode).toBe(400);
    const created=await req("POST",endpoint,command(workTarget,"sleep 30",1));
    expect(created.statusCode,created.body).toBe(201);
    const row=created.json(),launch=await req("POST",endpoint+"/"+row.id+"/run",{expectedRevision:row.revision});
    expect(launch.statusCode,launch.body).toBe(202);
    const runId=launch.json().runId;
    await vi.waitFor(async()=>{
      expect(ctx.store.getTask(runId)).not.toBeNull();
      expect((await req("GET","/api/tasks/"+runId)).json().task.status).toBe("failed");
    },{timeout:12000,interval:100});
    expect(ctx.store.getTask(runId)?.lastError).toBe("task_timeout");
    expect((await req("GET","/api/system/activity/runs/"+runId)).json()).toMatchObject({state:"accepted",actionStatus:"failed"});
    const skipped=await req("POST",endpoint,{...command(workTarget,"exit 99"),filter:{probe:{kind:"command",command:"exit 1",cwd:ctx.env.CODEX_WORKSPACE_PATH},condition:{kind:"command_success"}}});
    expect(skipped.statusCode,skipped.body).toBe(201);
    const skip=await req("POST",endpoint+"/"+skipped.json().id+"/run",{expectedRevision:skipped.json().revision});
    expect(skip.statusCode,skip.body).toBe(202);
    await vi.waitFor(()=>expect(ctx.store.getCronRun("default",skip.json().runId)?.state).toBe("skipped"),{timeout:10000});
    expect(ctx.store.getTask(skip.json().runId)).toBeNull();
  },30000);
});
