import {execFile} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {promisify} from "node:util";
import {describe,expect,it,vi} from "vitest";
import {createTestApp} from "../../helpers/createTestApp.js";
import {CronRuntime} from "../../../src/runtime/cron-runtime.js";
import type {RuntimeConversationSender} from "../../../src/conversations/service.js";
import {publishGatewayRuntime,withdrawGatewayRuntime} from "../../../src/server/gateway-runtime-file.js";

const exec=promisify(execFile);
describe("Schedule administration through the canonical Automation CLI",()=>{
  it("manages paused definitions, explicit probe/run requests and concurrent client edits while automatic scheduling is disabled",async()=>{
    let sender!:RuntimeConversationSender;
    const send=vi.fn(async()=>({threadId:"fixture-native",turnId:"fixture-turn"}));
    const repoRoot=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"nexus-automation-disabled-")));
    fs.writeFileSync(path.join(repoRoot,"config.jsonc"),JSON.stringify({version:1,features:{cron:false}}));
    const ctx=createTestApp({repoRoot,backend:{sendUserMessage:send},registerConversationSender:value=>{sender=value;},
      createCronRuntime:deps=>new CronRuntime({...deps,enabled:false,workspaceId:"default",sendConversationMessage:input=>sender(input)})});
    try{
      const origin=await ctx.app.listen({host:"127.0.0.1",port:0});
      // A listening Host publishes its current loopback port and bearer. Use the
      // same path as the real CLI, rather than starting config discovery on each command.
      publishGatewayRuntime({nexusHome:ctx.env.NEXUS_HOME,port:Number(new URL(origin).port),token:"test-token"});
      const env={...process.env,NEXUS_HOME:ctx.env.NEXUS_HOME,NEXUS_BASE_URL:origin,GATEWAY_PORT:"",
        GATEWAY_AUTH_TOKEN:"invalid-fixture-fallback"};
      const cli=async(...args:string[])=>JSON.parse((await exec(path.resolve("bin/nexusctl"),["automation",...args],{env,timeout:75_000})).stdout);
      const deny=async(...args:string[])=>{
        try{await cli(...args);throw Error("CLI unexpectedly succeeded");}
        catch(error){const detail=(error as {stderr?:string}).stderr;if(!detail)throw error;return detail;}
      };
      const admin={authorization:"Bearer test-token"};
      const root="/api/automation/definitions";
      const file=path.join(repoRoot,"definition.json");
      const write=(value:object)=>fs.writeFileSync(file,JSON.stringify(value),{mode:0o600});
      const live=await ctx.app.inject({method:"GET",url:"/api/system/activity?mode=live",headers:admin});
      expect(live.json().cronEnabled).toBe(false);
      for (const [args,enabled] of [
        [["features","enable","cron"],true],
        [["config","set","features.cron","false"],false],
      ] as const) {
        const {stdout}=await exec(path.resolve("bin/nexusctl"),[...args],{env,timeout:15_000});
        if(enabled)expect(stdout).toContain("feature=cron\tstatus=enabled");
        else expect(JSON.parse(stdout)).toMatchObject({key:"features.cron",value:false,restartRequired:false});
        const activity=await ctx.app.inject({method:"GET",url:"/api/system/activity?mode=live",headers:admin});
        expect(activity.json().cronEnabled).toBe(enabled);
        expect(ctx.store.getAutomationSettings().cronEnabled).toBe(enabled);
        expect(JSON.parse(fs.readFileSync(path.join(repoRoot,"config.jsonc"),"utf8")).features.cron).toBe(enabled);
      }
      const conversation=await ctx.app.inject({method:"POST",url:"/api/conversations",headers:admin,payload:{title:"Fixture"}});
      expect(conversation.statusCode).toBe(201);
      const id=conversation.json().conversationId;
      const definition={
        name:"Conditional fixture",enabled:false,trigger:{kind:"schedule",schedule:{kind:"every",everySec:60},deleteAfterRun:false},
        action:{kind:"agent",target:{kind:"conversation",conversationId:id},prompt:"private fixture instruction"},
        filter:{probe:{kind:"command",command:"printf WAIT",cwd:ctx.env.NEXUS_HOME,timeoutSec:10},
          condition:{kind:"stdout_contains",value:"READY"}}
      };
      write(definition);
      expect(await cli("preview","--json-file",file)).toMatchObject({valid:true,execution:false});
      const job=await cli("create","--json-file",file);
      const show=()=>cli("get",job.id);
      const detail=await show();
      expect(detail).toMatchObject({id:job.id,enabled:false,running:false,conditional:true,revision:expect.stringMatching(/^[a-f0-9]{64}$/)});
      const listed=await cli("list");
      expect(listed).toMatchObject([{id:job.id,conditional:true}]);
      expect(listed[0].action.prompt).toBeUndefined();
      expect(listed[0].filter?.probe).toBeUndefined();
      expect(await cli("get",job.id,"--definition-only")).toEqual(definition);
      const test=(version:string)=>cli("test",job.id,"--expected-revision",version);
      expect(await deny("test",job.id)).toContain("--expected-revision");
      expect(await deny("test",job.id,"--expected-revision","0".repeat(64))).toContain("scheduled_task_changed");
      expect(await deny("test",job.id,"--expected-revision",detail.revision,"--probe-command","echo wrong")).toContain("Usage:");
      expect(await test(detail.revision)).toEqual({status:"tested",matched:false,exitCode:0});
      expect(await show()).toEqual(detail);
      expect(ctx.store.listCronRuns({workspaceId:"default",limit:100})).toEqual([]);
      expect(send).not.toHaveBeenCalled();
      const run=await cli("run",job.id,"--expected-revision",detail.revision);
      expect(run.status).toBe("queued");
      await vi.waitFor(async()=>expect(await cli("run-detail",run.runId)).toMatchObject({
        state:"skipped",reasonCode:"condition_not_matched:stdout_contains",conversationId:null
      }),{timeout:10000,interval:100});
      expect(send).not.toHaveBeenCalled();
      const editable=await cli("get",job.id,"--definition-only");
      editable.filter.condition.value="WAIT";write(editable);
      await cli("update",job.id,"--json-file",file,"--expected-revision",detail.revision);
      const changed=await show();
      expect(changed.revision).not.toBe(detail.revision);
      expect(await deny("test",job.id,"--expected-revision",detail.revision)).toContain("scheduled_task_changed");
      expect(await test(changed.revision)).toEqual({status:"tested",matched:true,exitCode:0});
      expect(ctx.store.listCronRuns({workspaceId:"default",limit:100})).toHaveLength(1);
      expect(send).not.toHaveBeenCalled();
      const enabled=await cli("enable",job.id,"--expected-revision",changed.revision);
      expect(await deny("test",job.id,"--expected-revision",enabled.revision)).toContain("pause_required");
      const paused=await cli("disable",job.id,"--expected-revision",enabled.revision);
      const pairing=await ctx.app.inject({method:"POST",url:"/api/devices/pairing",headers:admin,payload:{origin:"https://automation-fixture.test"}});
      expect(pairing.statusCode).toBe(201);
      const paired=await ctx.app.inject({method:"POST",url:"/api/devices/pair",payload:{
        serverId:pairing.json().serverId,code:pairing.json().code,deviceName:"Schedule fixture",platform:"android"
      }});
      expect(paired.statusCode).toBe(201);
      const device={authorization:"Bearer "+paired.json().token};
      // The paired operator and CLI share the exact canonical revision.
      const changedByDevice=await ctx.app.inject({method:"PATCH",url:root+"/"+job.id,headers:device,payload:{
        name:paused.name,enabled:false,trigger:paused.trigger,action:{prompt:"Changed in mobile"},
        expectedRevision:paused.revision
      }});
      expect(changedByDevice.statusCode,changedByDevice.body).toBe(200);
      const version=changedByDevice.json().revision;
      const resumedByDevice=await ctx.app.inject({method:"PATCH",url:root+"/"+job.id,headers:device,payload:{expectedRevision:version,enabled:true}});
      expect(resumedByDevice.statusCode,resumedByDevice.body).toBe(200);
      expect(resumedByDevice.json()).toMatchObject({enabled:true,action:{prompt:"Changed in mobile"},filter:paused.filter});
      const stalePatch=await ctx.app.inject({method:"PATCH",url:root+"/"+job.id,headers:device,payload:{expectedRevision:version,enabled:false}});
      expect(stalePatch.statusCode).toBe(409);
      const pausedByDevice=await ctx.app.inject({method:"PATCH",url:root+"/"+job.id,headers:device,payload:{expectedRevision:resumedByDevice.json().revision,enabled:false}});
      expect(pausedByDevice.statusCode,pausedByDevice.body).toBe(200);
      expect(pausedByDevice.json()).toMatchObject({enabled:false,revision:version,action:{prompt:"Changed in mobile"},filter:paused.filter});
      expect(await deny("update",job.id,"--json-file",file)).toContain("--expected-revision");
      expect(await deny("update",job.id,"--json-file",file,"--expected-revision",paused.revision)).toContain("scheduled_task_changed");
      expect(await deny("delete",job.id,"--expected-revision",paused.revision)).toContain("scheduled_task_changed");
      expect((await show()).action.prompt).toBe("Changed in mobile");
      expect((await ctx.app.inject({method:"PUT",url:root+"/"+job.id,headers:admin,payload:editable})).statusCode).toBe(400);
      expect((await ctx.app.inject({method:"DELETE",url:root+"/"+job.id,headers:device,payload:{expectedRevision:paused.revision}})).statusCode).toBe(409);
      // Exact lookup does not depend on the default administrative list cap.
      for(let i=0;i<205;i++)ctx.store.addCronJob({id:"000-fixture-"+String(i).padStart(3,"0"),
        workspaceId:"default",name:"Other paused fixture "+i,enabled:false,schedule:{kind:"every",everySec:60},
        target:{kind:"conversation",conversationId:id},message:"Fixture",deleteAfterRun:false});
      expect(ctx.store.listCronJobs({includeDisabled:true}).some(j=>j.id===job.id)).toBe(false);
      const updated=await cli("get",job.id,"--definition-only");updated.filter.condition.value="READY";write(updated);
      await cli("update",job.id,"--json-file",file,"--expected-revision",version);
      const current=await show();
      expect(current).toMatchObject({action:{prompt:"Changed in mobile"},filter:{probe:{command:"printf WAIT"},condition:{kind:"stdout_contains",value:"READY"}}});
      expect(await cli("delete",job.id,"--expected-revision",current.revision)).toEqual({status:"removed"});
      expect(await deny("get",job.id)).toContain("automation_not_found");
      expect(send).not.toHaveBeenCalled();
      expect(ctx.store.listCronRuns({workspaceId:"default",limit:100})).toHaveLength(1);
      expect((await cli("run-detail",run.runId)).definitionAvailable).toBe(false);
      // The removed administrative namespace is not a compatibility alias.
      expect((await ctx.app.inject({method:"GET",url:"/api/cron/jobs",headers:admin})).statusCode).toBe(404);
      await expect(exec(path.resolve("bin/nexusctl"),["cron","list"],{env})).rejects.toBeDefined();
    }finally{await ctx.close();withdrawGatewayRuntime(ctx.env.NEXUS_HOME);fs.rmSync(repoRoot,{recursive:true,force:true});}
  },60_000);
});
