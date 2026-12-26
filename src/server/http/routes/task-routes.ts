import fs from "node:fs";
import path from "node:path";
import {createHash} from "node:crypto";
import { APP_WORKSPACE_ID as WORKSPACE_ID } from "../../../config/workspace.js";

import type { FastifyInstance,FastifyReply } from "fastify";
import {actorIdFromRequest} from "../device-auth.js";
import {subagentDispatchFailure,subagentRunRequestSchema,subagentTaskReceipt,type SubagentDispatcher} from "../../../runtime/subagent-dispatch.js";
import { z } from "zod";

import type { SqliteStore, TaskEntry } from "../../../storage/sqlite.js";
import {TaskExecutionError,type TaskExecutionService} from "../../../runtime/task-execution.js";
import type {TaskLauncher,TaskLaunchInput} from "../../../runtime/task-launcher.js";
import type {TaskDelegationMode} from "../../../backends/contract.js";

const taskCreateSchema = z.object({
  clientRequestId:z.string().uuid().optional(),
  conversationId: z.string().min(1),
  command: z.array(z.string().min(1)).min(1),
  cwd: z.string().min(1).optional(),
  noGoal: z.boolean().optional(),
  goalRole: z.string().trim().min(1).optional(),
  parentTaskId:z.string().uuid().optional()
});

const taskIdParamsSchema = z.object({
  taskId: z.string().uuid()
});

const taskLogsQuerySchema = z.object({
  tail: z.coerce.number().int().min(1).max(2000).default(120)
});


/** A refused caller learns why and what the operator would have to change; it never gains another route. */
function delegationUnavailable(reason:"nested"|Exclude<TaskDelegationMode,"direct">):string{
  if(reason==="nested")return "A managed Task cannot start another detached Task. No Task was created.";
  return (reason==="native_controlled"
    ?"This turn is under the provider's approval or sandbox control."
    :"The provider did not confirm that this turn runs without approvals and sandboxing.")+
    " No Task was created. Use this turn's own tools, or ask the operator to review the provider permissions in Settings."+
    " Detached Tasks need Codex danger-full-access with approvals never; Claude bypassPermissions without its shell sandbox;"+
    " Antigravity approvals never without the terminal sandbox; or OpenCode shell, edit and external_directory allowed.";
}

export function registerTaskRoutes(
  secured: FastifyInstance,
  deps: {
    store: SqliteStore;
    repoRoot: string;
    resolveThreadCwd:(id:string)=>string|undefined;
    launchTask:TaskLauncher;
    reconcileTask: (taskId: string) => Promise<TaskEntry | null>;
    taskExecution:TaskExecutionService;
    agentTaskMode:(conversationId:string)=>TaskDelegationMode;
    subagents?:SubagentDispatcher;
  }
): void {
  // The existing route is a trusted Host-administrator interface. The supported
  // agent CLI uses the narrower route. This does not isolate processes that
  // already possess the same administrator credential.
  for(const agentOrigin of [false,true])secured.post(agentOrigin?"/api/tasks/agent":"/api/tasks", async (request, reply) => {
    const parsed = taskCreateSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues });
    }
    const {clientRequestId,...body}=parsed.data;
    if(agentOrigin&&!clientRequestId)return reply.code(400).send({error:"task_request_id_required"});
    const identity=clientRequestId?{id:clientRequestId,hash:createHash("sha256").update(JSON.stringify([WORKSPACE_ID,actorIdFromRequest(request),body])).digest("hex")}:undefined;
    if(identity){
      const existing=deps.store.getTask(identity.id);
      if(existing){
        if(existing.workspaceId!==WORKSPACE_ID||deps.store.getTaskRequestHash(identity.id)!==identity.hash)
          return reply.code(409).send({error:"client_request_id_conflict"});
        return reply.code(202).send({status:existing.status,taskId:existing.id,conversationId:existing.conversationId,logPath:existing.logPath});
      }
    }
    const targetError = deps.store.conversations.workTargetError(WORKSPACE_ID, parsed.data.conversationId);
    if (targetError) return reply.code(targetError === "conversation_not_found" ? 404 : 409).send({error:targetError});
    if(agentOrigin){
      const mode=deps.agentTaskMode(body.conversationId);
      // A managed child is not the parent native turn and its permissions
      // cannot be inferred from that parent. No detached nested delegation
      // until its own authority can be observed.
      if(mode!=="direct"||body.parentTaskId)return reply.code(403).send({error:"task_delegation_unavailable",mode:body.parentTaskId?"unverified":mode,
        message:delegationUnavailable(mode==="direct"?"nested":mode)});
    }
    let selectedCwd:string|undefined;
    try{selectedCwd=body.cwd??deps.resolveThreadCwd(body.conversationId);}
    catch{return reply.code(409).send({error:"task_work_target_unavailable"});}
    // Legacy requests without a caller-owned identity retain their existing default until migrated.
    if(!selectedCwd&&!identity)selectedCwd=deps.repoRoot;
    if(!selectedCwd||!path.isAbsolute(selectedCwd))return reply.code(400).send({error:"task_cwd_required"});
    const cwd=path.resolve(selectedCwd);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(cwd);
    } catch {
      return reply.code(400).send({ error: "task_cwd_not_found", cwd });
    }
    if (!stat.isDirectory()) {
      return reply.code(400).send({ error: "task_cwd_not_directory", cwd });
    }

    return launchTask(reply,{...body,cwd,...(identity?{request:identity}:{})});
  });

  async function launchTask(reply:FastifyReply,input:TaskLaunchInput){
    const result=await deps.launchTask(input);
    return reply.code(result.statusCode).send(result.body);
  }

  if(deps.subagents){
    const dispatcher=deps.subagents;
    secured.post("/api/conversations/:id/subagents",async(request,reply)=>{
      reply.header("Cache-Control","private, no-store");
      const {id}=z.object({id:z.string().min(1)}).parse(request.params);
      const body=subagentRunRequestSchema.safeParse(request.body);
      if(!body.success)return reply.code(400).send({error:"invalid_subagent_run"});
      const actor=actorIdFromRequest(request);
      try{
        const replay=dispatcher.replay(id,actor,body.data);
        if(replay)return reply.code(202).send(subagentTaskReceipt(replay));
        const prepare=await dispatcher.prepare(id,actor,body.data);
        return await dispatcher.withParentLock(id,async()=>{
          const duplicate=dispatcher.replay(id,actor,body.data);
          if(duplicate)return reply.code(202).send(subagentTaskReceipt(duplicate));
          const prepared=prepare();
          return launchTask(reply,{conversationId:id,cwd:prepared.cwd,noGoal:prepared.noGoal,
            ...(body.data.parentTaskId?{parentTaskId:body.data.parentTaskId}:{}),
            command:[],managed:prepared});
        });
      }catch(error){
        const failure=subagentDispatchFailure(error);
        return reply.code(failure.statusCode).send({error:failure.error});
      }
    });
    secured.get("/api/conversations/:id/subagents/:taskId",async(request,reply)=>{
      const params=z.object({id:z.string().min(1),taskId:z.string().uuid()}).safeParse(request.params);
      if(!params.success)return reply.code(400).send({error:"invalid_subagent_task"});
      const task=deps.store.getTask(params.data.taskId);
      if(!task?.subagent||task.workspaceId!==WORKSPACE_ID||task.conversationId!==params.data.id)
        return reply.code(404).send({error:"subagent_task_not_found"});
      // Receipt reads may reconcile status, but never resubmit a native worker.
      const current=await deps.reconcileTask(task.id);
      if(!current?.subagent)return reply.code(404).send({error:"subagent_task_not_found"});
      return reply.header("Cache-Control","private, no-store").send(subagentTaskReceipt(current));
    });
  }

  secured.get("/api/tasks/:taskId", async (request, reply) => {
    const params = taskIdParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: params.error.issues });
    }
    try{
      deps.taskExecution.get(params.data.taskId);
      const task=await deps.reconcileTask(params.data.taskId);
      if(!task)return reply.code(404).send({error:"task_not_found"});
      return reply.header("Cache-Control","no-store").send({task});
    }catch(error){
      if(error instanceof TaskExecutionError)return reply.code(error.statusCode).send({error:error.code});
      throw error;
    }
  });

  secured.get("/api/tasks/:taskId/logs", async (request, reply) => {
    const params = taskIdParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: params.error.issues });
    }
    const query = taskLogsQuerySchema.safeParse(request.query);
    if (!query.success) {
      return reply.code(400).send({ error: query.error.issues });
    }
    try{
      const task=deps.taskExecution.get(params.data.taskId);
      const log=await deps.taskExecution.logs(task.id,query.data.tail);
      return reply.header("Cache-Control","no-store").send({taskId:task.id,status:task.status,logPath:task.logPath,tail:query.data.tail,...log});
    }catch(error){
      if(error instanceof TaskExecutionError)return reply.code(error.statusCode).send({error:error.code});
      throw error;
    }
  });
}
