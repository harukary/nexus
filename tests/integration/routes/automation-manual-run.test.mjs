import {randomUUID} from "node:crypto";
import {execFile} from "node:child_process";
import path from "node:path";
import {promisify} from "node:util";
import {describe,expect,it,vi} from "vitest";
import {createTestApp} from "../../helpers/createTestApp.js";
import {CronRuntime} from "../../../src/runtime/cron-runtime.js";
import {NexusApiClient} from "../../../apps/packages/client/src/client.js";

describe("manual Automation Run receipt",()=>{
  it("recovers a lost response over HTTP and binds the retained UUID to actor, job and revision",async()=>{
    const send=vi.fn(async()=>({threadId:"fixture-native",turnId:"fixture-turn"}));
    let sender;
    const ctx=createTestApp({
      registerConversationSender:value=>{sender=value;},
      createCronRuntime:deps=>new CronRuntime({...deps,enabled:false,workspaceId:"default",sendConversationMessage:input=>sender(input)}),
      backend:{sendUserMessage:send,getThreadRunState:async()=>({running:false})}
    });
    try{
      const origin=await ctx.app.listen({host:"127.0.0.1",port:0});
      const opts={origin,allowLoopbackHttp:true,token:"test-token"};
      const admin=new NexusApiClient(opts);
      const pairing=await ctx.app.inject({method:"POST",url:"/api/devices/pairing",headers:{authorization:"Bearer test-token"},payload:{origin}});
      const {serverId,code}=pairing.json();
      const {token}=await admin.pairDevice({serverId,code,deviceName:"Fixture phone",platform:"android"});
      const device=new NexusApiClient({...opts,token});
      const conversationId="fixture-thread";
      ctx.store.conversations.ensure("default",conversationId);
      const task={enabled:false,schedule:{kind:"every",everySec:60},message:"Fixture only",deleteAfterRun:false,conversationId};
      const a=await device.createScheduledTask({...task,name:"A"});
      const b=await device.createScheduledTask({...task,name:"B"});
      const id=randomUUID(),revision=a.configVersion;
      await expect(device.runAutomation(a.id,revision,"invalid")).rejects.toMatchObject({statusCode:400,code:"invalid_client_request_id"});
      await expect(device.runAutomation(a.id,"0".repeat(64),id)).rejects.toMatchObject({statusCode:409,code:"scheduled_task_changed"});
      const lost=new NexusApiClient({...opts,token,fetchImpl:async(...args)=>{
        const response=await fetch(...args);
        expect(response.status).toBe(202);
        await response.text();
        throw new Error("Lost acceptance");
      }});
      await expect(lost.runAutomation(a.id,revision,id)).rejects.toThrow("Lost acceptance");
      // The response was lost. Recover from history without relying on the client's session cache.
      const recovered=await new NexusApiClient({...opts,token}).listScheduledRuns({jobId:a.id});
      expect(recovered.runs.filter(run=>run.id===id)).toMatchObject([{mode:"manual",jobId:a.id}]);
      const receipt={status:"queued",runId:id};
      expect(await device.runAutomation(a.id,revision,id)).toEqual(receipt);
      const conflict={statusCode:409,code:"client_request_id_conflict"};
      await expect(device.runAutomation(b.id,b.configVersion,id)).rejects.toMatchObject(conflict);
      await expect(device.runAutomation(a.id,"0".repeat(64),id)).rejects.toMatchObject(conflict);
      await expect(admin.runAutomation(a.id,revision,id)).rejects.toMatchObject(conflict);
      await vi.waitFor(()=>expect(ctx.store.getCronRun("default",id)?.state).toBe("accepted"),{timeout:10000});
      const run=ctx.store.getCronRun("default",id);
      ctx.store.conversations.markTurn({workspaceId:"default",backendKind:run.backendKind,backendSessionId:run.backendSessionId,turnId:run.turnId,status:"completed"});
      await device.deleteAutomation(a.id,revision);
      expect(await device.runAutomation(a.id,revision,id)).toEqual(receipt);
      expect(send).toHaveBeenCalledOnce();
      await device.revokeSelf();
      await expect(device.runAutomation(a.id,revision,id)).rejects.toMatchObject({statusCode:401});
    }finally{await ctx.close();}
  },30000);

  it("resets an enabled interval only on explicit CLI request and binds the option to the receipt",async()=>{
    const ctx=createTestApp({
      createCronRuntime:deps=>new CronRuntime({...deps,enabled:false,workspaceId:"default",
        sendConversationMessage:async()=>({threadId:"reset-native",turnId:"reset-turn"})})
    });
    try{
      const origin=await ctx.app.listen({host:"127.0.0.1",port:0});
      const admin=new NexusApiClient({origin,allowLoopbackHttp:true,token:"test-token"});
      ctx.store.conversations.ensure("default","reset-thread");
      const job=await admin.createScheduledTask({name:"Reset",enabled:true,schedule:{kind:"every",everySec:600},
        message:"Fixture",deleteAfterRun:false,conversationId:"reset-thread"});
      const id=randomUUID();
      const args=["automation","run",job.id,"--expected-revision",job.configVersion,"--request-id",id,"--reset-interval"];
      const env={...process.env,NEXUS_HOME:ctx.env.NEXUS_HOME,NEXUS_BASE_URL:origin,GATEWAY_AUTH_TOKEN:"test-token"};
      const result=await promisify(execFile)(path.resolve("bin/nexusctl"),args,{env});
      expect(JSON.parse(result.stdout)).toEqual({status:"queued",runId:id});
      await vi.waitFor(()=>expect(ctx.store.getCronRun("default",id)?.state).toBe("accepted"));
      const run=ctx.store.getCronRun("default",id);
      expect(ctx.store.getCronJob(job.id).nextRunAtMs).toBe(run.finishedAtMs+600000);
      await expect(admin.runAutomation(job.id,job.configVersion,id)).rejects.toMatchObject({statusCode:409,code:"client_request_id_conflict"});
    }finally{await ctx.close();}
  },15000);

  it("rejects malformed or mismatched successes, including on the CLI",async()=>{
    const revision="a".repeat(64),id=randomUUID();
    for(const body of [{status:"queued"},{status:"accepted",runId:id},{status:"queued",runId:randomUUID()}]){
      const sdk=new NexusApiClient({origin:"https://fixture.test",fetchImpl:async()=>Response.json(body,{status:202})});
      await expect(sdk.runAutomation("fixture",revision,id)).rejects.toMatchObject({kind:"uncertain"});
    }
    const ctx=createTestApp();
    try{
      ctx.app.post("/api/automation/definitions/fixture/run",async()=>({status:"queued",runId:"other"}));
      const origin=await ctx.app.listen({host:"127.0.0.1",port:0});
      const result=promisify(execFile)(path.resolve("bin/nexusctl"),["automation","run","fixture","--expected-revision",revision,"--request-id",id],{
        env:{...process.env,NEXUS_HOME:ctx.env.NEXUS_HOME,NEXUS_BASE_URL:origin,GATEWAY_AUTH_TOKEN:"test-token"}
      });
      await expect(result).rejects.toMatchObject({code:3,stdout:"",stderr:expect.stringContaining("request_delivery_unconfirmed")});
    }finally{await ctx.close();}
  },15000);
});
