import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { SqliteStore } from "../../../storage/sqlite.js";
import {TaskExecutionError,type TaskExecutionService} from "../../../runtime/task-execution.js";
import type { CronRuntime } from "../../../runtime/cron-runtime.js";
import {compactCronRun,projectCronRun} from "../../../runtime/cron-run-view.js";
import { APP_WORKSPACE_ID } from "../../../config/workspace.js";
import { actorIdFromRequest } from "../device-auth.js";
import { sendJsonWithWeakETag } from "../etag.js";
import {HostPowerError,type HostPowerController} from "../../../runtime/host-power.js";
import {HostMaintenanceError,type HostMaintenance} from "../../../runtime/host-maintenance.js";
import {RestartDrainFailure,type createHostRestart} from "../../../runtime/host-restart.js";

const activityTypes = [
  "system.started", "system.restart_requested_mobile", "system.restart_scheduled",
  "system.restart_runtime_recovered", "system.restart_runtime_expired", "system.restart_mobile_failed",
  "system.restart_approved", "system.restart_request_failed", "system.update_requested", "system.update_failed",
  "cron.run_started", "cron.run_finished", "cron.run_failed", "cron.run_skipped", "cron.run_recovered",
  "cron.tick_failed", "app_server.start_failed", "decision_model.auto_disabled"
];

function objectPayload(raw: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch { return {}; }
}
function stringField(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

export function registerSystemActivityRoutes(secured: FastifyInstance, deps: {
  store: SqliteStore;
  cronRuntime?: CronRuntime;
  startedAt: string;
  serverVersion?: string;
  taskExecution:TaskExecutionService;
  requestRestart: ReturnType<typeof createHostRestart>["requestRestart"];
  providerMaintenanceActive?: () => boolean;
  host?:{power:HostPowerController;maintenance:HostMaintenance;requestUpdate:ReturnType<typeof createHostRestart>["requestUpdate"]};
}): void {
  const ws = APP_WORKSPACE_ID;
  const existingConversation = (id: string | null) => id && deps.store.conversations.get(ws,id) ? id : null;
  const taskId=z.object({id:z.string().uuid()});
  const execution=deps.taskExecution;
  secured.get("/api/system/activity/tasks",async(request,reply)=>{
    const parsed=z.object({limit:z.coerce.number().int().min(1).max(100).default(30),
      beforeCreatedAt:z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/).optional(),
      beforeId:z.string().uuid().optional(),status:z.enum(["queued","running","succeeded","failed"]).optional()}).strict().refine(v=>Boolean(v.beforeCreatedAt)===Boolean(v.beforeId)).safeParse(request.query??{});
    if(!parsed.success)return reply.code(400).send({error:"invalid_task_history_query"});
    const {limit,beforeCreatedAt,beforeId,status}=parsed.data;
    const rows=deps.store.listTasksByStatus({workspaceId:ws,limit:limit+1,...(status?{statuses:[status]}:{}),
      ...(beforeCreatedAt&&beforeId?{before:{createdAt:beforeCreatedAt,id:beforeId}}:{})});
    const page=rows.slice(0,limit),last=page.at(-1);
    return reply.header("Cache-Control","no-store").send({tasks:page.map(task=>execution.project(task)),
      next:rows.length>limit&&last?{createdAt:last.createdAt,id:last.id}:null});
  });
  secured.get("/api/system/activity/tasks/:id",async(request,reply)=>{
    const parsed=taskId.safeParse(request.params);
    if(!parsed.success)return reply.code(400).send({error:"invalid_task"});
    try{return reply.header("Cache-Control","no-store").send(execution.project(execution.get(parsed.data.id)));}
    catch(error){
      if(error instanceof TaskExecutionError)return reply.code(error.statusCode).send({error:error.code});
      throw error;
    }
  });
  secured.get("/api/system/activity/tasks/:id/logs",async(request,reply)=>{
    const parsed=taskId.safeParse(request.params);
    const query=z.object({tail:z.coerce.number().int().min(1).max(500).default(120)}).strict().safeParse(request.query??{});
    if(!parsed.success||!query.success)return reply.code(400).send({error:"invalid_task_log_query"});
    try{return reply.header("Cache-Control","no-store").send(await execution.logs(parsed.data.id,query.data.tail));}
    catch(error){
      if(error instanceof TaskExecutionError)return reply.code(error.statusCode).send({error:error.code});
      throw error;
    }
  });
  secured.post("/api/system/activity/tasks/:id/cancel",async(request,reply)=>{
    const parsed=taskId.safeParse(request.params);
    if(!parsed.success||!z.object({}).strict().safeParse(request.body??{}).success)
      return reply.code(400).send({error:"invalid_task_cancel"});
    try{return reply.header("Cache-Control","no-store").code(202).send(execution.requestCancellation(parsed.data.id));}
    catch(error){
      if(error instanceof TaskExecutionError)return reply.code(error.statusCode).send({error:error.code});
      throw error;
    }
  });
  secured.get("/api/system/activity/runs",async(request,reply)=>{
    const parsed=z.object({
      jobId:z.string().min(1).max(256).optional(),
      beforeSeq:z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
      limit:z.coerce.number().int().min(1).max(100).default(30)
    }).strict().safeParse(request.query??{});
    if(!parsed.success)return reply.code(400).send({error:"invalid_cron_run_query"});
    const {limit,jobId,beforeSeq}=parsed.data;
    const rows=deps.store.listCronRuns({workspaceId:ws,limit:limit+1,...(jobId?{jobId}:{}),...(beforeSeq?{beforeSeq}:{})});
    const page=rows.slice(0,limit);
    return reply.header("Cache-Control","no-store").send({runs:page.map(run=>projectCronRun(deps.store,run)),
      nextBeforeSeq:rows.length>limit?page.at(-1)!.seq:null});
  });
  secured.get("/api/system/activity/runs/:id",async(request,reply)=>{
    const parsed=taskId.safeParse(request.params);
    if(!parsed.success)return reply.code(400).send({error:"invalid_cron_run"});
    const run=deps.store.getCronRun(ws,parsed.data.id);
    if(!run)return reply.code(404).send({error:"cron_run_not_found"});
    return reply.header("Cache-Control","no-store").send(projectCronRun(deps.store,run));
  });
  if(deps.host){
    const host=deps.host;
    const busy=()=>deps.store.host.maintenanceActive()||Boolean(deps.providerMaintenanceActive?.());
    secured.get("/api/system/host",async(_request,reply)=>{
      const maintenanceBusy=busy();
      const restart=deps.store.host.refreshRestartRuntimeState();
      return reply.header("Cache-Control","no-store").send({
        serverId:deps.store.devices.getOrCreateServerId(),serverVersion:deps.serverVersion??"unknown",startedAt:deps.startedAt,
        restart:{state:restart.state,requestId:restart.requestId??null,
          failureCode:restart.state==="failed"?"restart_failed":null},
        maintenanceBusy,...host.maintenance.view(),power:host.power.view()
      });
    });
    secured.patch("/api/system/host/power",async(request,reply)=>{
      const parsed=z.object({expectedRevision:z.number().int().nonnegative(),keepAwake:z.boolean(),displayAwake:z.boolean(),closedLid:z.boolean(),resume:z.boolean().optional()}).strict().safeParse(request.body);
      if(!parsed.success)return reply.code(400).send({error:"invalid_power_settings"});
      if(busy()&&parsed.data.keepAwake)return reply.code(409).send({error:"host_maintenance_in_progress"});
      const {expectedRevision,resume,...intent}=parsed.data;
      try{return await host.power.configure(expectedRevision,intent,resume);}
      catch(error){if(error instanceof HostPowerError)return reply.code(error.statusCode).send({error:error.code});throw error;}
    });
    secured.post("/api/system/host/update/check",async(request,reply)=>{
      const parsed=z.object({
        allowSameVersion:z.boolean().optional(),
        targetTag:z.string().regex(/^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/).optional()
      }).strict().safeParse(request.body??{});
      if(!parsed.success)return reply.code(400).send({error:"invalid_update_check"});
      if(busy())return reply.code(409).send({error:"host_maintenance_in_progress"});
      try{return await host.maintenance.check(parsed.data);}
      catch(error){if(error instanceof HostMaintenanceError)return reply.code(error.statusCode).send({error:error.code});throw error;}
    });
    secured.post("/api/system/host/update",async(request,reply)=>{
      const parsed=z.object({expectedRevision:z.string().regex(/^[a-f0-9]{40}$/),targetRevision:z.string().regex(/^[a-f0-9]{40}$/),confirm:z.literal(true)}).strict().safeParse(request.body);
      if(!parsed.success)return reply.code(400).send({error:"invalid_host_update"});
      if(busy())return reply.code(409).send({error:"host_maintenance_in_progress"});
      try{
        return reply.code(202).send(host.requestUpdate(parsed.data.expectedRevision,parsed.data.targetRevision));
      }catch(error){
        if(error instanceof HostMaintenanceError)return reply.code(error.statusCode).send({error:error.code});
        if(error instanceof RestartDrainFailure)return reply.code(error.statusCode).send(error.responseBody);
        throw error;
      }
    });
  }
  secured.get("/api/system/activity", async (request,reply) => {
    const query=z.object({mode:z.enum(["full","live","history"]).default("full"),beforeId:z.coerce.number().int().positive().optional(),
      view:z.literal("compact").optional()}).strict().refine(v=>v.view===undefined||v.mode==="live").safeParse(request.query??{});
    if(!query.success)return reply.code(400).send({error:"invalid_activity_query"});
    const {mode,beforeId}=query.data;
    const compact=query.data.view==="compact";
    const jobs = (deps.cronRuntime?.listJobs({includeDisabled:true, limit:1000}) ?? []).filter(job=>job.workspaceId===ws&&!job.eventTrigger&&job.actionOptions?.kind!=="command");
    const jobNames = new Map(jobs.map(job=>[job.id,job.name]));
    const historyLimit=mode==="full"?150:30;
    const records=mode==="live"?[]:deps.store.listEventLogsByTypes({eventTypes:activityTypes,workspaceId:ws,limit:historyLimit+1,...(beforeId?{beforeId}:{})});
    const page=records.slice(0,historyLimit);
    const history=page.filter(event=>!event.eventType.startsWith("cron.run_")||!stringField(objectPayload(event.payloadJson).runId)).map(event=>{
        const payload=objectPayload(event.payloadJson);
        const cron=event.eventType.startsWith("cron.");
        const sourceId=existingConversation(stringField(payload.conversationId));
        const jobName=stringField(payload.jobName) ?? jobNames.get(stringField(payload.id) ?? "") ?? null;
        const requestId=stringField(payload.requestId);
        const maintenance=event.eventType.startsWith("system.restart")||event.eventType.startsWith("system.update")||
          (event.eventType==="system.started"&&requestId!==null&&["completed","interrupted"].includes(String(payload.outcome)));
        const operationId=maintenance&&requestId&&/^[a-f0-9-]{36}$/i.test(requestId)?requestId:null;
        const isUpdate=maintenance&&(payload.operationKind==="update"||event.eventType.startsWith("system.update")||payload.requestedConversationId==="system:update");
        let title=cron ? (jobName ?? "Scheduled Task") : maintenance ? (isUpdate?"Nexus update":"Nexus restart") : event.eventType==="system.started" ? "Nexus started" : "Backend error";
        let status="Recorded";
        if (event.eventType.endsWith("_failed") || event.eventType.endsWith(".failed") || event.eventType.endsWith("_expired")) status="Failed";
        else if(event.eventType.endsWith("_skipped")) status="Skipped";
        else if(event.eventType.endsWith(".started") || event.eventType.endsWith("_started")) status=event.eventType==="system.started"?"Online":"Started";
        else if(event.eventType.endsWith("_requested") || event.eventType.endsWith("_mobile") || event.eventType.endsWith("_scheduled") || event.eventType.endsWith("_approved")) status="Requested";
        else if(event.eventType==="cron.run_finished") {
          // Legacy events lack the exact generation/backend/session identity.
          status="Dispatched";
        } else if(event.eventType==="system.restart_runtime_recovered" || event.eventType==="cron.run_recovered") status="Recovered";
        if(event.eventType==="decision_model.auto_disabled"){title="Decision Model turned off: API key rejected";status="Failed";}
        if(maintenance){
          if(event.eventType==="system.started"){
            status=payload.outcome==="completed"?"Completed":"Interrupted";
            if(status==="Completed")title=isUpdate?"Nexus updated":"Nexus restarted";
          }else if(event.eventType==="system.restart_runtime_recovered"){
            status=operationId?"Outcome unconfirmed":"State recovered";
            if(!operationId)title="Restart state recovered";
          }else if(event.eventType==="system.restart_scheduled")status="Restarting";
        }
        const category = cron ? "task" : "system";
        return {id:event.id,title,status,category,createdAt:event.createdAt,conversationId:sourceId,sourceConversationId:null,detail:null,...(operationId?{operationId}:{})};
      });
    const nextBeforeId=records.length>historyLimit?page.at(-1)?.id??null:null;
    if(mode==="history")return sendJsonWithWeakETag(request,reply,{history,nextBeforeId});
    const restart=deps.store.host.refreshRestartRuntimeState();
    const scheduledRuns=[...new Map([
      ...deps.store.listCronRuns({workspaceId:ws,limit:100,activeOnly:true}),
      ...deps.store.listCronRuns({workspaceId:ws,limit:30})
    ].map(run=>[run.id,run])).values()].sort((a,b)=>b.seq-a.seq).map(run=>projectCronRun(deps.store,run));
    // A list only needs whether a job is running; definitions and run details have their own reads.
    const listedJobs=compact?jobs.filter(job=>job.running):jobs;
    return sendJsonWithWeakETag(request,reply,{
      startedAt:deps.startedAt,
      serverVersion:deps.serverVersion??null,
      providerMaintenanceActive:deps.providerMaintenanceActive?.()??false,
      restartState:restart.state,
      restartRequestId:restart.requestId??null,
      updateOperation:deps.store.host.update(),
      cronEnabled:deps.cronRuntime?.schedulingEnabled??false,
      jobs:listedJobs.map(job=>({id:job.id,name:job.name,conditional:Boolean(job.probe),schedule:job.schedule,enabled:job.enabled,running:job.running,nextRunAtMs:job.nextRunAtMs ?? null,lastRunAtMs:job.lastRunAtMs ?? null,lastStatus:job.lastStatus ?? null,conversationId:existingConversation(job.conversationId)})),
      tasks:[
        ...deps.store.listTasksByStatus({workspaceId:ws,statuses:["queued","running"],limit:100}),
        ...deps.store.listTasksByStatus({workspaceId:ws,statuses:["succeeded","failed"],limit:30})
      ].map(task=>execution.project(task)),
      scheduledRuns:compact?scheduledRuns.map(compactCronRun):scheduledRuns,
      history
    });
  });
  secured.post("/api/system/activity/restart", async (request,reply)=>{
    const body=z.object({force:z.boolean().default(false)}).strict().safeParse(request.body ?? {});
    if(!body.success)return reply.code(400).send({error:"invalid_restart_request"});
    try{return reply.code(202).send(deps.requestRestart({force:body.data.force,actorId:actorIdFromRequest(request)}));}
    catch(error){
      if(error instanceof RestartDrainFailure)return reply.code(error.statusCode).send(error.responseBody);
      throw error;
    }
  });

}
