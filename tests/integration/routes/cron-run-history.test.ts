import {BackendTurnConflictError} from "../../../src/backends/send-error.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {describe,expect,it,vi} from "vitest";
import {createTestApp} from "../../helpers/createTestApp.js";
import {applyTestMigrations} from "../../helpers/migrations.js";
import {SqliteStore,type CronJobTarget,type CronJobClaim} from "../../../src/storage/sqlite.js";
import {CronRuntime} from "../../../src/runtime/cron-runtime.js";
import type {RuntimeConversationSender} from "../../../src/conversations/service.js";
import {projectCronRun} from "../../../src/runtime/cron-run-view.js";

describe("retained scheduled execution history",()=>{
  it("drains overdue sends in Thread order and keeps other Threads moving", async()=>{
    const ws="default";
    let serial=0;
    const send=vi.fn(async({conversationId}:{conversationId:string})=>({threadId:"native-"+conversationId,turnId:"turn-"+(++serial)}));
    let sender!:RuntimeConversationSender;
    const ctx=createTestApp({registerConversationSender:value=>{sender=value;},backend:{sendUserMessage:send,
      resumeConversation:async({conversationId})=>({threadId:"native-"+conversationId}),getThreadRunState:async()=>({running:false})}});
    const runtime=new CronRuntime({enabled:false,workspaceId:ws,store:ctx.store,eventBus:ctx.eventBus,
      appServerClient:ctx.appServerClient,sendConversationMessage:sender});
    const tick=()=>runtime["tick"]();
    const runs=()=>ctx.store.listCronRuns({workspaceId:ws,limit:20}).reverse();
    const add=(id:string,conversationId:string,atMs:number)=>ctx.store.addCronJob({
      id,name:id,workspaceId:ws,enabled:true,schedule:{kind:"at",atMs},nextRunAtMs:atMs,
      target:{kind:"conversation",conversationId},message:id,deleteAfterRun:true});
    try{
      for(const id of ["ads","independent"])ctx.store.conversations.ensure(ws,id);
      add("daily","ads",300);
      add("launch","ads",200);
      add("preflight","ads",100);
      add("parallel","independent",400);
      await tick();
      expect(runs().map(r=>r.jobId)).toEqual(["preflight","parallel"]);
      expect(send).toHaveBeenCalledTimes(2);
      for(const [prior,next] of [["preflight","launch"],["launch","daily"]] as const){
        const run=runs().find(r=>r.jobId===prior)!;
        expect(run.state).toBe("accepted");
        expect(ctx.store.getCronJob(prior)).toBeNull();
        await tick();
        expect(runs().some(r=>r.jobId===next)).toBe(false);
        const turn={workspaceId:ws,backendKind:run.backendKind!,backendSessionId:run.backendSessionId!,turnId:run.turnId!};
        ctx.store.conversations.markTurn({...turn,status:"unknown"});
        await tick();
        expect(runs().some(r=>r.jobId===next)).toBe(false);
        ctx.store.conversations.markTurn({...turn,status:"completed"});
        await tick();
        expect(runs().at(-1)).toMatchObject({jobId:next,state:"accepted",scheduledForMs:next==="launch"?200:300});
      }
      await tick();
      expect(send).toHaveBeenCalledTimes(4);
      expect(runs().map(r=>r.jobId)).toEqual(["preflight","parallel","launch","daily"]);
    }finally{runtime.stop();await ctx.close();}
  });

  it("retains only a proven unsent busy occurrence when a turn races the claim",async()=>{
    const ws="default";
    const send=vi.fn().mockRejectedValueOnce(new BackendTurnConflictError("busy"))
      .mockResolvedValueOnce({threadId:"native-ads",turnId:"retry"});
    let sender!:RuntimeConversationSender;
    const ctx=createTestApp({registerConversationSender:value=>{sender=value;},backend:{sendUserMessage:send}});
    const runtime=new CronRuntime({enabled:false,workspaceId:ws,store:ctx.store,eventBus:ctx.eventBus,
      appServerClient:ctx.appServerClient,sendConversationMessage:sender});
    try{
      ctx.store.conversations.ensure(ws,"ads");
      const job=runtime.createJob({name:"race",enabled:true,schedule:{kind:"at",atMs:100},
        target:{kind:"conversation",conversationId:"ads"},message:"check",deleteAfterRun:false});
      await runtime["tick"]();
      expect(ctx.store.listCronRuns({workspaceId:ws,limit:5})[0]).toMatchObject({state:"skipped",reasonCode:"cron_target_busy"});
      expect(ctx.store.getCronJob(job.id)).toMatchObject({running:false,enabled:true,nextRunAtMs:100});
      await runtime["tick"]();
      expect(ctx.store.getCronJob(job.id)).toMatchObject({enabled:false,lastStatus:"ok"});
      expect(send).toHaveBeenCalledTimes(2);
    }finally{runtime.stop();await ctx.close();}
  });

  it("uses the real ConversationService receipt and exact message anchor, keeps skipped runs threadless and retains deleted definitions",async()=>{
    let sender!:RuntimeConversationSender;
    let serial=0;
    const send=vi.fn(async({conversationId}:{conversationId:string})=>({threadId:"native-"+conversationId,turnId:"turn-"+(++serial)}));
    const ws="default";
    let matched=false;
    let runtime!:CronRuntime;
    const ctx=createTestApp({registerConversationSender:value=>{sender=value;},backend:{sendUserMessage:send,
      resumeConversation:async({conversationId})=>({threadId:"native-"+conversationId}),getThreadRunState:async()=>({running:false})},
      createCronRuntime:deps=>(runtime=new CronRuntime({...deps,enabled:false,workspaceId:ws,
        sendConversationMessage:input=>sender(input),
        probeRunner:{run:async()=>({exitCode:matched?0:1,stdout:"private probe output",stderr:"private stderr"})}}))});
    const request=(url:string,headers:Record<string,string>={authorization:"Bearer test-token"})=>ctx.app.inject({url,headers});
    const endpoint="/api/system/activity/runs";
    const detail=async(id:string)=>{
      const res=await request(endpoint+"/"+id);expect(res.statusCode,res.body).toBe(200);return res.json();
    };
    const launch=async(id:string)=>{
      const result=await runtime.runJobNow(id);
      expect(result.status).toBe("queued");
      if(result.status!=="queued")throw new Error("claim failed");
      await vi.waitFor(()=>expect(ctx.store.getCronRun(ws,result.runId)?.finishedAtMs).not.toBeNull(),{timeout:10000,interval:50});
      return detail(result.runId);
    };
    try{
      const fixed=await ctx.app.inject({method:"POST",url:"/api/conversations",headers:{authorization:"Bearer test-token"},payload:{title:"Fixture"}});
      expect(fixed.statusCode,fixed.body).toBe(201);
      const fixedId=fixed.json().conversationId;
      const create=(target:CronJobTarget,once=false)=>runtime.createJob({name:"Fixture schedule",enabled:true,
        schedule:once?{kind:"at",atMs:Date.now()+60000}:{kind:"every",everySec:60},target,
        message:"private scheduled instruction",probe:{kind:"command",command:"private probe command"},
        condition:{kind:"command_success"},deleteAfterRun:once});
      const dedicated=create({kind:"dedicated"});
      const skipped=await launch(dedicated.id);
      expect(skipped).toMatchObject({state:"skipped",reasonCode:"condition_not_matched:command_success",conversationId:null,
        turnId:null,anchorMessageId:null,turnStatus:null,targetKind:"dedicated"});
      expect(ctx.store.conversations.get(ws,dedicated.conversationId!)).toBeNull();
      expect(send).not.toHaveBeenCalled();

      matched=true;
      const existing=create({kind:"conversation",conversationId:fixedId});
      const a=await launch(existing.id);
      expect(a).toMatchObject({state:"accepted",turnStatus:"running",conversationId:fixedId,backendKind:"codex",anchorMessageId:expect.any(Number)});
      expect(a).not.toHaveProperty("generation");
      expect(send.mock.calls[0]?.[0]).toMatchObject({requireStart:true,origin:"cron",conversationId:fixedId});
      expect(ctx.store.conversations.getMessage(ws,fixedId,a.anchorMessageId)?.text).toContain("private scheduled instruction");
      const first=ctx.store.getCronRun(ws,a.id)!;
      // A different backend/session reusing the same native turn ID must not
      // accidentally complete this run.
      const otherIdentity={workspaceId:ws,conversationId:"unrelated",actorId:"fixture",requestId:"other"};
      ctx.store.conversations.reserveSend({...otherIdentity,requestHash:"other"});
      ctx.store.conversations.acceptedSend({...otherIdentity,origin:"human",inputKey:"other",text:"unrelated",backendKind:"opencode",
        backendSessionId:"other-native",turnId:first.turnId!,mode:"start"});
      ctx.store.conversations.markTurn({workspaceId:ws,backendKind:"opencode",backendSessionId:"other-native",turnId:first.turnId!,status:"completed"});
      expect((await detail(a.id)).turnStatus).toBe("running");
      expect(await runtime.runJobNow(existing.id)).toEqual({status:"already_running"});
      ctx.store.conversations.markTurn({workspaceId:ws,backendKind:first.backendKind!,backendSessionId:first.backendSessionId!,turnId:first.turnId!,status:"completed"});
      expect(await detail(a.id)).toMatchObject({state:"accepted",turnStatus:"completed",anchorMessageId:a.anchorMessageId});

      const b=await launch(dedicated.id);
      expect(b).toMatchObject({state:"accepted",conversationId:dedicated.conversationId,targetKind:"dedicated",turnStatus:"running"});
      const fresh=create({kind:"new_each_run"});
      const c=await launch(fresh.id);
      expect(await runtime.runJobNow(fresh.id)).toEqual({status:"already_running"});
      const active=ctx.store.getCronRun(ws,c.id)!;
      ctx.store.conversations.markTurn({workspaceId:ws,backendKind:active.backendKind!,backendSessionId:active.backendSessionId!,turnId:active.turnId!,status:"unknown"});
      expect(await runtime.runJobNow(fresh.id)).toEqual({status:"already_running"});
      ctx.store.conversations.markTurn({workspaceId:ws,backendKind:active.backendKind!,backendSessionId:active.backendSessionId!,turnId:active.turnId!,status:"completed"});
      const d=await launch(fresh.id);
      expect(c.conversationId).not.toBe(d.conversationId);
      const oneShot=create({kind:"new_each_run"},true);
      const last=await launch(oneShot.id);
      expect(ctx.store.getCronJob(oneShot.id)).toBeNull();
      expect(await detail(last.id)).toMatchObject({definitionAvailable:false,state:"accepted",turnStatus:"running"});
      const live=await request("/api/system/activity?mode=live");
      expect(live.json().scheduledRuns.map((run:{id:string})=>run.id)).toContain(last.id);
      expect(live.body).not.toContain("private scheduled instruction");
      expect(live.body).not.toContain("private probe command");
      expect(live.body).not.toContain("private probe output");
      expect(live.body).not.toContain("requestKey");
      const compact=await request("/api/system/activity?mode=live&view=compact");
      const full=live.json(),slim=compact.json();
      expect(compact.body.length).toBeLessThan(live.body.length*0.75);
      expect(slim.scheduledRuns.map((run:{id:string})=>run.id)).toEqual(full.scheduledRuns.map((run:{id:string})=>run.id));
      expect(Object.keys(slim.scheduledRuns[0]).sort()).toEqual(["actionKind","anchorMessageId","conversationId","finishedAtMs",
        "id","jobId","jobName","kind","mode","reasonCode","seq","startedAtMs","state","targetKind","taskStatus","triggerKind",
        "turnStatus","turnUpdatedAt"]);
      expect(full.scheduledRuns[0]).toMatchObject({definitionAvailable:false,definitionRevision:expect.any(String),turnId:expect.any(String)});
      expect(full.jobs.length).toBeGreaterThan(0);
      expect(slim.jobs).toEqual(full.jobs.filter((job:{running:boolean})=>job.running));
      for(const key of ["tasks","cronEnabled","restartState","updateOperation","providerMaintenanceActive","history"]){
        expect(slim[key],key).toEqual(full[key]);
      }
      const revalidated=await request("/api/system/activity?mode=live&view=compact",
        {authorization:"Bearer test-token","if-none-match":String(compact.headers.etag)});
      expect(revalidated.statusCode).toBe(304);
      expect(compact.headers.etag).not.toBe(live.headers.etag);
      expect(compact.headers["cache-control"]).toBe("private, no-store");
      for(const query of ["mode=live&view=full","mode=history&view=compact","view=compact","mode=live&view=compact&extra=1"]){
        expect((await request("/api/system/activity?"+query)).statusCode,query).toBe(400);
      }
      expect(ctx.store.getCronRunDefinition(ws,last.id)).toMatchObject({message:"private scheduled instruction",target:{kind:"new_each_run"},deleteAfterRun:true});
      expect(last.definitionRevision).toMatch(/^[a-f0-9]{64}$/);
      const page=(await request(endpoint+"?limit=2")).json();
      expect(page.runs.map((r:{id:string})=>r.id)).toEqual([last.id,d.id]);
      expect(page.nextBeforeSeq).toBe(d.seq);
      const older=(await request(endpoint+"?limit=2&beforeSeq="+page.nextBeforeSeq)).json();
      expect(older.runs.map((r:{id:string})=>r.id)).toEqual([c.id,b.id]);
      expect((await request(endpoint+"?jobId="+fresh.id)).json().runs.map((r:{id:string})=>r.id)).toEqual([d.id,c.id]);
      expect((await request(endpoint+"?limit=101")).statusCode).toBe(400);
      expect((await request(endpoint,{})).statusCode).toBe(401);
      ctx.store.addCronJob({id:"foreign",name:"Foreign",workspaceId:"other",target:{kind:"new_each_run"},
        schedule:{kind:"every",everySec:60},enabled:true,message:"secret",deleteAfterRun:false});
      const foreign=ctx.store.claimCronJobForManualRun("foreign")!;
      expect((await request(endpoint+"/"+foreign.runId)).statusCode).toBe(404);
      expect((await request(endpoint+"?jobId=foreign")).json().runs).toEqual([]);
      const history=await request("/api/system/activity?mode=history");
      expect(history.json().history.some((event:{title:string})=>event.title==="Fixture schedule")).toBe(false);
      const origin=await ctx.app.listen({host:"127.0.0.1",port:0});
      const cli=async(args:string[])=>JSON.parse((await promisify(execFile)(path.resolve("bin/nexusctl"),["automation",...args],{
        env:{...process.env,NEXUS_HOME:ctx.env.NEXUS_HOME,NEXUS_BASE_URL:origin,GATEWAY_AUTH_TOKEN:"test-token"}
      })).stdout);
      expect(await cli(["run-detail",last.id])).toMatchObject({id:last.id,definitionAvailable:false});
      expect((await cli(["runs","--job-id",fresh.id,"--limit","1"])).runs[0].id).toBe(d.id);
    }finally{runtime.stop();await ctx.close();}
  },30000);

  it("retains real ambiguous native acceptance, pauses the schedule and does not replay the occurrence",async()=>{
    let sender!:RuntimeConversationSender;
    const send=vi.fn(async()=>{throw new Error("transport interrupted with private details");});
    const ctx=createTestApp({registerConversationSender:value=>{sender=value;},backend:{sendUserMessage:send}});
    const runtime=new CronRuntime({enabled:false,workspaceId:"default",store:ctx.store,eventBus:ctx.eventBus,
      appServerClient:ctx.appServerClient,sendConversationMessage:sender});
    try{
      const job=runtime.createJob({name:"Unconfirmed",enabled:true,schedule:{kind:"every",everySec:60},target:{kind:"new_each_run"},message:"Task",deleteAfterRun:false});
      const accepted=await runtime.runJobNow(job.id);
      if(accepted.status!=="queued")throw new Error("not claimed");
      await vi.waitFor(()=>expect(ctx.store.getCronRun("default",accepted.runId)?.state).toBe("uncertain"),{timeout:10000,interval:50});
      const run=ctx.store.getCronRun("default",accepted.runId)!;
      expect(run).toMatchObject({state:"uncertain",reasonCode:"cron_dispatch_unconfirmed",generation:0});
      expect(ctx.store.getCronJob(job.id)).toMatchObject({enabled:false,running:false,lastStatus:"error"});
      expect(ctx.store.getCronJob(job.id)?.nextRunAtMs).toBeUndefined();
      expect(ctx.store.conversations.requiresRecovery("default",run.conversationId!)).toBe(true);
      expect(projectCronRun(ctx.store,run)).toMatchObject({state:"uncertain",turnStatus:null,anchorMessageId:expect.any(Number)});
      expect(ctx.store.claimDueCronJobs(Date.now()+3600000,100,"default")).toEqual([]);
      expect(send).toHaveBeenCalledOnce();
    }finally{runtime.stop();await ctx.close();}
  },30000);

  it("uses a durable acceptance rather than callback failure to choose the next occurrence",async()=>{
    let sender!:RuntimeConversationSender;
    const nativeSend=vi.fn(async()=>({threadId:"native-callback",turnId:"turn-callback"}));
    const ctx=createTestApp({registerConversationSender:value=>{sender=value;},backend:{sendUserMessage:nativeSend,
      resumeConversation:async()=>({threadId:"native-callback"}),getThreadRunState:async()=>({running:false})}});
    const runtime=new CronRuntime({enabled:false,workspaceId:"default",store:ctx.store,eventBus:ctx.eventBus,
      appServerClient:ctx.appServerClient,sendConversationMessage:async input=>{
        await sender(input);
        throw new Error("callback lost after accepted send");
      }});
    try {
      const job=runtime.createJob({name:"Accepted after callback error",enabled:true,schedule:{kind:"every",everySec:600},
        target:{kind:"new_each_run"},message:"Task",deleteAfterRun:false});
      const request=await runtime.runJobNow(job.id);
      if(request.status!=="queued")throw new Error("not claimed");
      await vi.waitFor(()=>expect(ctx.store.getCronRun("default",request.runId)?.state).toBe("accepted"));
      const run=ctx.store.getCronRun("default",request.runId)!;
      expect(run).toMatchObject({state:"accepted",reasonCode:null,turnId:"turn-callback"});
      expect(ctx.store.getCronJob(job.id)).toMatchObject({enabled:true,lastStatus:"ok",nextRunAtMs:job.nextRunAtMs});
      expect(nativeSend).toHaveBeenCalledOnce();
    } finally {runtime.stop();await ctx.close();}
  });

  it("recovers stale persisted claims by receipt without a second dispatch and prevents stale finalizers",()=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),"nexus-cron-runs-"));
    let store=new SqliteStore(path.join(root,"fixture.sqlite"));
    const ws="default";
    try{
      applyTestMigrations(store);
      const claim=(id:string):CronJobClaim=>{
        store.addCronJob({id,name:id,workspaceId:ws,target:{kind:"new_each_run"},enabled:true,
          schedule:{kind:"every",everySec:60},message:"fixture",deleteAfterRun:false,nextRunAtMs:0});
        return store.claimCronJobForManualRun(id)!;
      };
      const interrupted=claim("before"),uncertain=claim("during"),accepted=claim("accepted");
      const noReceipt=claim("no-receipt");
      for(const job of [uncertain,accepted,noReceipt])store.beginCronDispatch(ws,job.runId,job.id+"-thread");
      for(const job of [uncertain,accepted]){
        const identity={workspaceId:ws,conversationId:job.id+"-thread",actorId:"legacy:cron",requestId:job.requestKey};
        store.conversations.reserveSend({...identity,requestHash:job.id,input:{text:"scheduled",fileRefs:[],artifactIds:[]}});
        if(job===accepted)store.conversations.acceptedSend({...identity,origin:"cron",inputKey:job.requestKey,text:"scheduled",
          backendKind:"codex",backendSessionId:"native",turnId:"turn",mode:"start",
          workTarget:{projectId:"fixture-project",workingDir:root,checkoutRoot:root}});
      }
      store.close();store=new SqliteStore(path.join(root,"fixture.sqlite"));
      store.conversations.markStaleReservationsUncertain(ws);
      expect(store.recoverStaleRunningCronJobs(0,[],ws).sort()).toEqual(["accepted","before","during","no-receipt"]);
      expect(store.getCronRun(ws,interrupted.runId)).toMatchObject({state:"interrupted",conversationId:null});
      expect(store.getCronRun(ws,uncertain.runId)).toMatchObject({state:"uncertain",generation:0});
      expect(store.getCronRun(ws,noReceipt.runId)).toMatchObject({state:"uncertain",generation:null});
      expect(store.getCronRun(ws,accepted.runId)).toMatchObject({state:"accepted",backendKind:"codex",turnId:"turn",projectId:"fixture-project",generation:0});
      expect(store.claimDueCronJobs(Date.now()+3600000,100,ws)).toEqual([]);
      expect(store.recoverStaleRunningCronJobs(0,[],ws)).toEqual([]);
      expect(store.listCronRuns({workspaceId:ws,limit:100})).toHaveLength(4);
      const newClaim=store.claimCronJobForManualRun(interrupted.id,ws)!;
      expect(newClaim.runId).not.toBe(interrupted.runId);
      expect(store.finishCronJob({id:interrupted.id,runId:interrupted.runId,outcome:"failed",finishedAtMs:Date.now()})).toEqual({updated:false,removed:false});
      expect(store.getCronRun(ws,newClaim.runId)?.state).toBe("preparing");
      expect(store.getCronJob(interrupted.id)?.running).toBe(true);
      // Keep the unsettled claim and exact running native turn even past cutoff.
      expect(store.pruneCronRuns(Date.now()+10000,2)).toBe(2);
      expect(store.getCronRun(ws,newClaim.runId)?.state).toBe("preparing");
      expect(store.getCronRun(ws,accepted.runId)?.state).toBe("accepted");
      expect(store.pruneCronRuns(Date.now()+10000,100)).toBe(1);
      expect(store.listCronRuns({workspaceId:ws,limit:100})).toHaveLength(2);
      expect(store.conversations.get(ws,"accepted-thread")).not.toBeNull();
    }finally{store.close();fs.rmSync(root,{recursive:true,force:true});}
  });
});
