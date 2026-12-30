import Fastify from "fastify";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { RestartDrainFailure } from "../../src/runtime/host-restart.js";
import { buildHostRequest } from "../../scripts/cli/ops/host-tool.mjs";
import { registerSystemActivityRoutes } from "../../src/server/http/routes/system-activity-routes.js";
import {TaskExecutionService} from "../../src/runtime/task-execution.js";
import { SqliteStore } from "../../src/storage/sqlite.js";
import { applyTestMigrations } from "../helpers/migrations.js";

describe("mobile system activity without Discord", () => {
  it("scopes task details and bounded log access to managed files and the operator workspace", async () => {
    const store=new SqliteStore(":memory:");
    applyTestMigrations(store);
    const root=fs.mkdtempSync(path.join(os.tmpdir(),"mobile-task-"));
    const app=Fastify();
    registerSystemActivityRoutes(app,{store,startedAt:"2026-12-03T00:00:00Z",serverVersion:"1.2.3",taskExecution:new TaskExecutionService({store,workspaceId:"default",logsRoot:root}),requestRestart:()=>({status:"requested",requestId:randomUUID()})});
    const make=(workspaceId:string,logPath?:(id:string)=>string)=>{
      const id=randomUUID();
      const log=logPath?.(id)??path.join(root,id+".log");
      store.createTask({id,workspaceId,conversationId:"missing",command:["private-arg"],commandDisplay:"private-arg",cwd:root,logPath:log,resultPath:path.join(root,"result")});
      return {id,log};
    };
    try{
      const active=make("default");
      const finished=make("default");
      store.markTaskFinished({id:finished.id,status:"failed",exitCode:2,lastError:"private-error"});
      const foreign=make("other");
      const unsafe=make("default",()=>path.join(root,"unrelated.log"));
      const symlink=make("default");
      const hardlink=make("default");
      fs.writeFileSync(active.log,"one\ntwo\nthree");
      fs.writeFileSync(foreign.log,"foreign");
      fs.writeFileSync(unsafe.log,"private-file");
      fs.symlinkSync(unsafe.log,symlink.log);
      fs.linkSync(unsafe.log,hardlink.log);
      const live=await app.inject("/api/system/activity?mode=live");
      expect(live.json().serverVersion).toBe("1.2.3");
      expect(live.json().cronEnabled).toBe(false);
      expect(live.json().tasks.map((t:{id:string})=>t.id)).toContain(finished.id);
      expect(live.json().tasks.map((t:{id:string})=>t.id)).not.toContain(foreign.id);
      const page=await app.inject("/api/system/activity/tasks?limit=2");
      expect(page.statusCode).toBe(200);
      const cursor=page.json().next;
      const older=await app.inject("/api/system/activity/tasks?limit=100&"+new URLSearchParams({beforeCreatedAt:cursor.createdAt,beforeId:cursor.id}));
      expect(older.statusCode).toBe(200);
      const ids=[...page.json().tasks,...older.json().tasks].map((t:{id:string})=>t.id);
      expect(ids).toHaveLength(5);
      expect(new Set(ids).size).toBe(5);
      expect(ids).not.toContain(foreign.id);
      expect((await app.inject("/api/system/activity/tasks?beforeId="+finished.id)).statusCode).toBe(400);
      expect(page.body).not.toContain("private-arg");
      const detail=await app.inject("/api/system/activity/tasks/"+finished.id);
      expect(detail.json()).toMatchObject({id:finished.id,status:"failed",exitCode:2});
      expect(detail.body).not.toContain("private-");
      expect(detail.body).not.toContain(root);
      const log=await app.inject("/api/system/activity/tasks/"+active.id+"/logs?tail=2");
      expect(log.statusCode).toBe(200);
      expect(log.json()).toEqual({content:"two\nthree",truncated:true});
      expect(log.headers["cache-control"]).toBe("no-store");
      expect((await app.inject("/api/system/activity/tasks/"+foreign.id)).statusCode).toBe(404);
      for(const id of [foreign.id,unsafe.id,symlink.id,hardlink.id]){
        expect((await app.inject("/api/system/activity/tasks/"+id+"/logs")).statusCode).toBe(404);
      }
      expect((await app.inject("/api/system/activity/tasks/"+active.id+"/logs?tail=501")).statusCode).toBe(400);
      expect((await app.inject({method:"POST",url:"/api/system/activity/tasks/"+active.id+"/cancel",payload:{}})).statusCode).toBe(409);
      expect((await app.inject({method:"POST",url:"/api/system/activity/tasks/"+foreign.id+"/cancel",payload:{}})).statusCode).toBe(404);
      expect((await app.inject({method:"POST",url:"/api/system/activity/tasks/"+active.id+"/cancel",payload:{pid:process.pid}})).statusCode).toBe(400);
      expect(detail.json()).toMatchObject({kind:"background",failureCode:"task_failed",projectId:null,cancelAvailable:false,cancelRequestedAt:null});
    } finally { await app.close();store.close();fs.rmSync(root,{recursive:true,force:true}); }
  });
  it("projects schedule metadata and classifies scheduled events without exposing raw job commands", async () => {
    const store=new SqliteStore(":memory:");
    applyTestMigrations(store);
    const app=Fastify();
    const schedule={kind:"daily",hour:9,minute:0,timeZone:"Asia/Tokyo"};
    const cron={schedulingEnabled:true,listJobs:()=>[{id:"review",name:"Daily backup",workspaceId:"default",enabled:true,running:false,schedule,conversationId:"missing",message:"secret job instructions"}]};
    registerSystemActivityRoutes(app,{store,taskExecution:new TaskExecutionService({store,workspaceId:"default"}),startedAt:"2026-12-03T00:00:00Z",requestRestart:()=>({status:"requested",requestId:randomUUID()}),cronRuntime:cron as never});
    try{
      const log=(eventType:string,payload:Record<string,unknown>)=>store.addEventLog({workspaceId:"default",source:"system",eventType,payloadJson:JSON.stringify(payload)});
      log("cron.run_started",{id:"review",jobName:"Daily backup"});
      log("cron.run_started",{id:"regular",jobName:"Self Review"});
      log("conversation_review.completed",{summary:"Review result"});
      const live=await app.inject({method:"GET",url:"/api/system/activity?mode=live"});
      expect(live.statusCode).toBe(200);
      expect(live.json().cronEnabled).toBe(true);
      expect(live.json().jobs).toEqual([expect.objectContaining({id:"review",schedule})]);
      expect(live.body).not.toContain("secret job instructions");
      const history=await app.inject({method:"GET",url:"/api/system/activity?mode=history"});
      expect(history.statusCode).toBe(200);
      expect(history.json().history).toEqual([
        expect.objectContaining({title:"Self Review",category:"task"}),
        expect.objectContaining({title:"Daily backup",category:"task"})
      ]);
    }finally{await app.close();store.close();}
  });

  it("projects correlated maintenance results without labelling arbitrary recovery or startup as a completed restart",async()=>{
    const store=new SqliteStore(":memory:");applyTestMigrations(store);
    const app=Fastify();
    registerSystemActivityRoutes(app,{store,taskExecution:new TaskExecutionService({store,workspaceId:"default"}),startedAt:"2026-12-06T00:00:00Z",requestRestart:()=>({status:"requested",requestId:randomUUID()})});
    const requestId=randomUUID(),updateId=randomUUID(),foreignId=randomUUID();
    const log=(eventType:string,payload:Record<string,unknown>,workspaceId="default")=>store.addEventLog({workspaceId,source:"system",eventType,payloadJson:JSON.stringify(payload)});
    try{
      log("system.restart_requested_mobile",{requestId});
      log("system.restart_scheduled",{requestId,operationKind:"restart",private:"not public"});
      log("system.restart_runtime_recovered",{requestId,operationKind:"restart"});
      log("system.started",{requestId,operationKind:"restart",outcome:"completed"});
      log("system.started",{});
      log("system.restart_runtime_recovered",{});
      log("system.update_requested",{requestId:updateId,operationKind:"update"});
      log("system.started",{requestId:updateId,operationKind:"update",outcome:"interrupted"});
      log("system.started",{requestId:foreignId,outcome:"completed"},"other");
      const history=await app.inject("/api/system/activity?mode=history");
      expect(history.statusCode).toBe(200);
      expect(history.json().history).toMatchObject([
        {title:"Nexus update",status:"Interrupted",operationId:updateId},
        {title:"Nexus update",status:"Requested",operationId:updateId},
        {title:"Restart state recovered",status:"State recovered"},
        {title:"Nexus started",status:"Online"},
        {title:"Nexus restarted",status:"Completed",operationId:requestId},
        {title:"Nexus restart",status:"Outcome unconfirmed",operationId:requestId},
        {title:"Nexus restart",status:"Restarting",operationId:requestId},
        {title:"Nexus restart",status:"Requested",operationId:requestId}
      ]);
      expect(history.body).not.toContain(foreignId);
      expect(history.body).not.toContain("not public");
      store.host.updateRestartRuntimeState({state:"draining",requestId});
      expect((await app.inject("/api/system/activity?mode=live")).json()).toMatchObject({restartState:"draining",restartRequestId:requestId});
    }finally{await app.close();store.close();}
  });
  it("returns only the operator activity projection and queues restart directly", async () => {
    const store = new SqliteStore(":memory:");
    applyTestMigrations(store);
    const app = Fastify();
    let maintenance=true;
    const requestRestart = vi.fn(({force:_force,actorId:_actorId}:{force:boolean;actorId:string})=>{
      if(maintenance)throw new RestartDrainFailure(409,{error:"provider_maintenance_in_progress"});
      return {status:"requested" as const,requestId:randomUUID()};
    });
    registerSystemActivityRoutes(app,{store,taskExecution:new TaskExecutionService({store,workspaceId:"default"}),startedAt:"2026-12-03T00:00:00Z",requestRestart,providerMaintenanceActive:()=>maintenance});
    try {
      store.addEventLog({workspaceId:"default",source:"system",eventType:"system.started",payloadJson:JSON.stringify({secret:"never return this"})});
      store.addEventLog({workspaceId:"default",source:"system",eventType:"unrelated.secret",payloadJson:"{}"});
      const activity=await app.inject({method:"GET",url:"/api/system/activity"});
      expect(activity.statusCode).toBe(200);
      expect(activity.json().history).toEqual([expect.objectContaining({title:"Nexus started",status:"Online"})]);
      expect(activity.body).not.toContain("never return this");
      expect(activity.json().providerMaintenanceActive).toBe(true);
      expect((await app.inject({method:"POST",url:"/api/system/activity/restart",payload:{force:false}})).statusCode).toBe(409);
      expect((await app.inject({method:"POST",url:"/api/system/activity/restart",payload:{force:true}})).statusCode).toBe(409);
      expect(requestRestart).toHaveBeenCalledTimes(2);
      maintenance=false;
      expect((await app.inject({method:"POST",url:"/api/system/activity/restart",payload:{force:false}})).statusCode).toBe(202);
      expect(requestRestart).toHaveBeenLastCalledWith({actorId:expect.any(String),force:false});
      expect((await app.inject({method:"POST",url:"/api/system/activity/restart",payload:{command:"not allowed"}})).statusCode).toBe(400);
      expect((await app.inject({method:"POST",url:"/api/system/activity/jobs/missing/run"})).statusCode).toBe(404);
    } finally {await app.close();store.close();}
  });
  it("passes opt-in same-version and target-tag options through HTTP and nexusctl host check-update", async () => {
    const store = new SqliteStore(":memory:");
    applyTestMigrations(store);
    const app = Fastify();
    const check = vi.fn(async (options?: { allowSameVersion?: boolean; targetTag?: string }) => ({
      updateAvailability: options?.allowSameVersion ? "available" : "current",
      sameVersion: Boolean(options?.allowSameVersion),
    }));
    registerSystemActivityRoutes(app, {
      store,
      taskExecution: new TaskExecutionService({ store, workspaceId: "default" }),
      startedAt: "2026-12-03T00:00:00Z",
      requestRestart: () => ({ status: "requested", requestId: randomUUID() }),
      host: {
        power: { view: () => ({}) } as never,
        maintenance: { view: () => ({}), check } as never,
        requestUpdate: vi.fn() as never,
      },
    });
    try {
      const def = await app.inject({ method: "POST", url: "/api/system/host/update/check", payload: {} });
      expect(def.statusCode).toBe(200);
      expect(check).toHaveBeenLastCalledWith({});
      const optIn = await app.inject({
        method: "POST",
        url: "/api/system/host/update/check",
        payload: { allowSameVersion: true, targetTag: "v0.2.0" },
      });
      expect(optIn.statusCode).toBe(200);
      expect(optIn.json()).toMatchObject({ updateAvailability: "available", sameVersion: true });
      expect(check).toHaveBeenLastCalledWith({ allowSameVersion: true, targetTag: "v0.2.0" });
      expect((await app.inject({ method: "POST", url: "/api/system/host/update/check", payload: { targetTag: "main" } })).statusCode).toBe(400);
      expect((await app.inject({ method: "POST", url: "/api/system/host/update/check", payload: { allowSameVersion: "yes" } })).statusCode).toBe(400);
      expect((await app.inject({ method: "POST", url: "/api/system/host/update/check", payload: { extra: true } })).statusCode).toBe(400);
      expect(buildHostRequest(["check-update"])).toMatchObject({ method: "POST", endpoint: "/api/system/host/update/check", body: {} });
      expect(buildHostRequest(["check-update", "--allow-same-version", "--target-tag", "v0.2.0"])).toMatchObject({
        method: "POST",
        endpoint: "/api/system/host/update/check",
        body: { allowSameVersion: true, targetTag: "v0.2.0" },
      });
      expect(buildHostRequest(["check-update", "--allow-same-version", "false"])).toMatchObject({
        method: "POST",
        endpoint: "/api/system/host/update/check",
        body: {},
      });
      expect(() => buildHostRequest(["check-update", "--target-tag", "main"])).toThrow(/target-tag/);
    } finally {
      await app.close();
      store.close();
    }
  });
});
