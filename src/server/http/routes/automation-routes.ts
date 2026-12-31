import type {FastifyInstance,FastifyRequest,FastifyReply} from "fastify";
import {z} from "zod";
import type {AgentBackendPort} from "../../../backends/port.js";
import {APP_WORKSPACE_ID as ws} from "../../../config/workspace.js";
import type {AutomationActionOptions,AutomationEventTrigger,CronJobEntry,CronJobTiming,SqliteStore} from "../../../storage/sqlite.js";
import {cronJobConfigVersion,type CronRuntime} from "../../../runtime/cron-runtime.js";
import {agentOptionsSchema,commandOptionsSchema,automationBackendSchema,automationEffortSchema,automationTargetSchema,automationActionOptionsSchema,resolveAutomationWorkTarget,validateAutomationAgent,resolveAutomationAgentSettings,needsAutomationSource,eventTriggerSchema,eventFilterSchema,validEventTiming} from "../../../runtime/automation-contract.js";
import {cronScheduleSchema,cronJobTargetSchema,cronJobProbeSchema,cronJobConditionSchema,normalizeCronCondition,normalizeCronProbe,cronJobDecisionSchema,normalizeCronDecision} from "../../../runtime/automation-contract.js";
import {getRequestActor,actorIdFromRequest,type AuthActor} from "../device-auth.js";
import {createHash} from "node:crypto";
import {projectCronRun} from "../../../runtime/cron-run-view.js";
import { sendJsonWithWeakETag } from "../etag.js";

const actionSchema=z.discriminatedUnion("kind",[
  z.object({kind:z.literal("agent"),target:z.union([cronJobTargetSchema,z.object({kind:z.literal("fork")}).strict()]),backend:automationBackendSchema.optional(),
    model:z.string().trim().min(1).max(256).optional(),reasoningEffort:automationEffortSchema.optional(),
    workTarget:automationTargetSchema.optional(),prompt:z.string().max(256*1024).refine(value=>Boolean(value.trim()))}).strict(),
  commandOptionsSchema.omit({checkoutRoot:true}).extend({script:z.string().max(64*1024).refine(value=>Boolean(value.trim()))}).strict()
]);
const definitionFields={
  name:z.string().trim().min(1).max(200),
  enabled:z.boolean(),
  trigger:z.discriminatedUnion("kind",[
    z.object({kind:z.literal("schedule"),schedule:cronScheduleSchema,deleteAfterRun:z.boolean().default(false)}).strict(),
    eventTriggerSchema.omit({filter:true})
  ]),
  filter:eventFilterSchema.extend({probe:cronJobProbeSchema.optional(),condition:cronJobConditionSchema.optional(),decision:cronJobDecisionSchema.optional()}).strict().optional(),
  action:actionSchema
};
const definitionSchema=z.object(definitionFields).strict();
const callerId=z.string().min(1).max(256);
const createSchema=definitionSchema.extend({caller:z.union([
  z.object({conversationId:callerId,backendKind:callerId,backendSessionId:callerId,turnId:callerId}).strict(),
  z.object({conversationId:callerId,taskId:z.string().uuid()}).strict()
]).optional()});
const revision=z.string().regex(/^[a-f0-9]{64}$/);
const updateSchema=z.object({...definitionFields,expectedRevision:revision}).strict();
const revisionSchema=z.object({expectedRevision:revision}).strict();
const manualRunSchema=revisionSchema.extend({resetInterval:z.boolean().optional(),clientRequestId:z.string().uuid().optional()});
const enabledSchema=z.object({expectedRevision:revision,enabled:z.boolean()}).strict();
// The schedule editor can change timing, prompt and the condition of an
// already registered probe, never the executable probe or action selection.
const scheduleEditSchema=enabledSchema.extend({
  name:definitionFields.name,
  trigger:z.object({kind:z.literal("schedule"),schedule:cronScheduleSchema,deleteAfterRun:z.boolean()}).strict(),
  action:z.object({prompt:z.string().max(256*1024).refine(value=>Boolean(value.trim()))}).strict(),
  filter:z.object({condition:cronJobConditionSchema.nullable().optional(),decision:cronJobDecisionSchema.optional()}).strict().optional()
}).strict();
const patchSchema=z.union([enabledSchema,scheduleEditSchema]);
const isAgentSchedule=(job:CronJobEntry)=>!job.eventTrigger&&(job.actionOptions?.kind??"agent")==="agent";
const idSchema=z.object({id:z.string().min(1).max(256)});
type Definition=z.infer<typeof definitionSchema>;

/** Manage stored Agent actions within ordinary operator authority. Command
 * actions and event trigger probes retain their administrator-only execution boundary. */
function canManageDefinition(actor:AuthActor|null,job:CronJobEntry):boolean{
  return actor?.kind==="admin"||actor?.kind==="device"&&job.actionOptions?.kind!=="command"&&(!job.eventTrigger||!job.probe);
}
function publicDefinition(job:CronJobEntry,full=false,actor:AuthActor|null=null){
  const manage=canManageDefinition(actor,job);
  full=full&&manage;
  const options=job.actionOptions??{kind:"agent" as const};
  return {id:job.id,name:job.name,enabled:job.enabled,disabledBy:job.disabledBy??null,
    revision:cronJobConfigVersion(job),conversationId:job.conversationId??null,
    trigger:job.eventTrigger?{kind:"event" as const,event:job.eventTrigger.event,...(job.eventTrigger.idleSeconds!==undefined?{idleSeconds:job.eventTrigger.idleSeconds}:{})}:{kind:"schedule" as const,schedule:job.schedule,deleteAfterRun:job.deleteAfterRun},
    action:options.kind==="command"?
      {kind:options.kind,shell:options.shell,timeoutSec:options.timeoutSec,workTarget:options.workTarget,...(full?{script:job.message}:{})}:
      {kind:options.kind,backend:options.backend,model:options.model,reasoningEffort:options.reasoningEffort,
        workTarget:options.workTarget,target:options.sourceContext==="fork"?{kind:"fork"}:job.target,...(full?{prompt:job.message}:{})},
    conditional:Boolean(job.probe),
    ...(full?{filter:{...job.eventTrigger?.filter,...(job.probe?{probe:job.probe}:{}),...(job.condition?{condition:job.condition}:{}),...(job.decision?{decision:job.decision}:{})}}:
      {...(job.eventTrigger?.filter?{filter:job.eventTrigger.filter}:{})}),
    permissions:{readBody:manage,manage,run:manage&&!needsAutomationSource(options),test:manage&&Boolean(job.probe)},
    running:job.running,nextRunAtMs:job.nextRunAtMs??null,revisitAtMs:job.revisitAtMs??null,lastRunAtMs:job.lastRunAtMs??null,
    lastDispatchStatus:job.lastStatus??null};
}

/** All mutations share the scheduler's definition revisions and claims.
 * Full definition authoring and Command administration require host-admin authority.
 * Paired operators may create ordinary Thread schedules and edit timing/prompt/condition
 * without gaining control of executable probes or action selection.
 */
export function registerAutomationRoutes(app:FastifyInstance,deps:{
  store:SqliteStore;agent:AgentBackendPort;runtime?:CronRuntime;
}):void{
  const runtime=deps.runtime;
  const authorize=(request:FastifyRequest,reply:FastifyReply,adminOnly=true)=>{
    reply.header("Cache-Control","private, no-store");
    const actor=getRequestActor(request);
    if(!actor||(adminOnly&&actor.kind!=="admin")){reply.code(403).send({error:adminOnly?"administrator_required":"operator_required"});return false;}
    if(!runtime){reply.code(503).send({error:"automation_unavailable"});return false;}
    return true;
  };
  const editable=(id:string)=>{
    const job=deps.store.getCronJob(id);
    return job&&job.workspaceId===ws?job:null;
  };
  async function normalize(def:Definition){
    if(def.trigger.kind==="event"&&!validEventTiming(def.trigger))throw new Error("invalid_event_timing");
    if(def.enabled&&def.trigger.kind==="schedule"&&def.trigger.schedule.kind==="at"&&def.trigger.schedule.atMs<=Date.now())
      throw new Error("scheduled_time_must_be_future");
    if(!def.filter?.probe&&def.filter?.condition&&def.filter.condition.kind!=="always")
      throw new Error("condition_requires_probe");
    const probe=normalizeCronProbe(def.filter?.probe),condition=normalizeCronCondition(def.filter?.condition);
    const decision=normalizeCronDecision(def.filter?.decision);
    // The filter judges probe output; without a probe there is nothing to judge.
    if(!probe&&decision?.enabled)throw new Error("decision_requires_probe");
    const {action}=def;
    let target: CronJobEntry["target"],message:string,actionOptions:AutomationActionOptions;
    if(action.kind==="agent"){
      const {prompt,target:destination,...options}=action;
      target=destination.kind==="fork"?{kind:"new_each_run"}:destination;message=prompt;
      if(options.workTarget&&(destination.kind==="conversation"||destination.kind==="fork"||destination.kind==="bot"))throw new Error("automation_target_conflict");
      if(destination.kind==="bot"&&(options.backend!==undefined||options.model!==undefined||options.reasoningEffort!==undefined))throw new Error("automation_target_conflict");
      if(options.workTarget==="source"&&destination.kind!=="new_each_run")throw new Error("automation_target_conflict");
      const resolved=options.workTarget&&options.workTarget!=="source"?resolveAutomationWorkTarget(deps.store,ws,{workTarget:options.workTarget}):undefined;
      actionOptions=agentOptionsSchema.parse({...options,...(destination.kind==="fork"?{sourceContext:"fork",backend:options.backend??"inherit"}:{}),...(resolved?{checkoutRoot:resolved.checkoutRoot}:{})}) as AutomationActionOptions;
      if(destination.kind==="conversation"){
        const conversation=deps.store.conversations.get(ws,destination.conversationId);
        if(!conversation||conversation.archivedAt||destination.conversationId.startsWith("system:"))throw new Error("automation_target_unavailable");
      }
      if(destination.kind==="bot"){
        const bot=deps.store.bots.getBot(ws,destination.botId);
        if(bot?.status!=="active")throw new Error("automation_bot_unavailable");
      }
      if(actionOptions.kind==="agent"&&actionOptions.backend!=="inherit")
        await validateAutomationAgent(deps.agent,resolveAutomationAgentSettings(actionOptions));
    }else{
      const {script,...options}=action;
      const resolved=options.workTarget==="source"?undefined:resolveAutomationWorkTarget(deps.store,ws,{workTarget:options.workTarget});
      actionOptions=automationActionOptionsSchema.parse({...options,...(resolved?{checkoutRoot:resolved.checkoutRoot}:{})}) as AutomationActionOptions;
      // Commands have no Thread target; the action owns its cwd.
      target={kind:"new_each_run"};message=script;
    }
    if(needsAutomationSource(actionOptions)&&def.trigger.kind!=="event")throw new Error("automation_source_requires_event");
    const {probe:_probe,condition:_condition,decision:_decision,...eventFilter}=def.filter??{};
    if(def.trigger.kind==="schedule"&&Object.keys(eventFilter).length)throw new Error("event_filter_requires_event");
    const timing:CronJobTiming=def.trigger.kind==="schedule"?{schedule:def.trigger.schedule}:
      {eventTrigger:{...def.trigger,...(Object.keys(eventFilter).length?{filter:eventFilter}:{})} as AutomationEventTrigger};
    return {name:def.name,enabled:def.enabled,...timing,deleteAfterRun:def.trigger.kind==="schedule"&&def.trigger.deleteAfterRun,
      actionOptions,target,message,...(probe?{probe}:{}),...(condition?{condition}:{}),...(decision?{decision}:{})};
  }
  const invalid=(reply:FastifyReply,error:unknown)=>{
    // Do not return schema input or arbitrary provider details.
    const message=error instanceof Error?error.message:"invalid_automation";
    const known=["scheduled_time_must_be_future","condition_requires_probe","decision_requires_probe","event_filter_requires_event","invalid_event_timing","automation_target_unavailable",
      "automation_work_target_unavailable","automation_source_requires_event","automation_target_conflict","work_target_unavailable","work_target_invalid","project_not_found",
      "project_working_dir_outside_roots","backend_unavailable","backend_models_unavailable","invalid_ai_model",
      "default_model_unavailable","invalid_reasoning_effort","automation_bot_unavailable"];
    return reply.code(message==="backend_models_unavailable"?503:400).send({error:known.includes(message)?message:"invalid_automation"});
  };
  const mutationAllowed=(reply:FastifyReply)=>{
    if(deps.store.host.executionBlocked()){reply.code(409).send({error:"host_maintenance_in_progress"});return false;}
    return true;
  };
  const root="/api/automation/definitions";
  app.get(root,async(request,reply)=>{
    if(!authorize(request,reply,false))return;
    const parsed=z.object({kind:z.enum(["schedule","event"]).optional(),action:z.enum(["agent","command"]).optional(),
      conversationId:z.string().min(1).optional(),botId:z.string().min(1).optional()}).strict().safeParse(request.query??{});
    if(!parsed.success)return reply.code(400).send({error:"invalid_automation_query"});
    const q=parsed.data;
    const definitions=runtime!.listJobs({includeDisabled:true,limit:1000,...(q.botId?{botId:q.botId}:{})}).filter(job=>job.workspaceId===ws&&
      (!q.kind||q.kind===(job.eventTrigger?"event":"schedule"))&&(!q.action||q.action===(job.actionOptions?.kind??"agent"))&&
      (!q.conversationId||job.conversationId===q.conversationId)&&
      (!q.botId||(job.target.kind==="bot"&&job.target.botId===q.botId)))
      .map(job=>publicDefinition(job,false,getRequestActor(request)));
    return sendJsonWithWeakETag(request,reply,definitions);
  });
  app.get("/api/automation/runs/:id",async(request,reply)=>{
    if(!authorize(request,reply))return;
    const id=idSchema.parse(request.params).id,run=deps.store.getCronRun(ws,id);
    if(!run)return reply.code(404).send({error:"automation_run_not_found"});
    return {...projectCronRun(deps.store,run),definition:deps.store.getCronRunDefinition(ws,id),
      event:run.eventJson?JSON.parse(run.eventJson):null};
  });
  app.get(root+"/:id",async(request,reply)=>{
    if(!authorize(request,reply,false))return;
    const job=editable(idSchema.parse(request.params).id);
    return job?publicDefinition(job,true,getRequestActor(request)):reply.code(404).send({error:"automation_not_found"});
  });
  app.post("/api/automation/preview",async(request,reply)=>{
    if(!authorize(request,reply))return;
    const parsed=definitionSchema.safeParse(request.body);
    if(!parsed.success)return reply.code(400).send({error:"invalid_automation"});
    try{const definition=await normalize(parsed.data);return {valid:true,execution:false,
      requiresSource:needsAutomationSource(definition.actionOptions),authority:parsed.data.action.kind==="command"||parsed.data.filter?.probe?"host_os":"backend_policy"};}
    catch(error){return invalid(reply,error);}
  });
  app.post(root,async(request,reply)=>{
    if(!authorize(request,reply,false)||!mutationAllowed(reply))return;
    const parsed=createSchema.safeParse(request.body);
    if(!parsed.success)return reply.code(400).send({error:"invalid_automation"});
    try{
      const {caller,...def}=parsed.data,actor=getRequestActor(request);
      if(caller&&actor?.kind!=="admin")return reply.code(403).send({error:"agent_caller_forbidden"});
      // Ordinary paired-device authoring is intentionally narrower than the
      // full administrator contract and matches the existing schedule editor.
      if(actor?.kind==="device"){
        const {trigger,action,filter}=def;
        if(trigger.kind!=="schedule"||action.kind!=="agent"||(action.target.kind!=="conversation"&&action.target.kind!=="bot")||
          action.backend!==undefined||action.model!==undefined||action.reasoningEffort!==undefined||
          action.workTarget!==undefined||filter&&Object.keys(filter).length)
          return reply.code(403).send({error:"administrator_required"});
        if(action.target.kind==="conversation"){
          const conversation=deps.store.conversations.get(ws,action.target.conversationId);
          if(!conversation||conversation.archivedAt||action.target.conversationId.startsWith("system:"))
            return reply.code(400).send({error:"select_active_conversation"});
        }else{
          const bot=deps.store.bots.getBot(ws,action.target.botId);
          if(bot?.status!=="active")return reply.code(400).send({error:"automation_bot_unavailable"});
        }
        if(def.enabled&&trigger.schedule.kind==="at"&&trigger.schedule.atMs<=Date.now())
          return reply.code(400).send({error:"scheduled_time_must_be_future"});
        return reply.code(201).send(publicDefinition(runtime!.createJob({
          name:def.name,enabled:def.enabled,schedule:trigger.schedule,deleteAfterRun:trigger.deleteAfterRun,
          target:action.target,message:action.prompt,actionOptions:{kind:"agent"}
        },{disabledBy:def.enabled?null:"operator"}),true,actor));
      }
      const input=await normalize(def);
      if(!mutationAllowed(reply))return;
      return reply.code(201).send(publicDefinition(runtime!.createJob(input,{disabledBy:input.enabled?null:"operator",...(caller?{caller}:{})}),true,getRequestActor(request)));
    }catch(error){return invalid(reply,error);}
  });
  app.put(root+"/:id",async(request,reply)=>{
    if(!authorize(request,reply)||!mutationAllowed(reply))return;
    const id=idSchema.parse(request.params).id,parsed=updateSchema.safeParse(request.body);
    if(!editable(id))return reply.code(404).send({error:"automation_not_found"});
    if(!parsed.success)return reply.code(400).send({error:"invalid_automation"});
    try{
      const {expectedRevision,...definition}=parsed.data;
      const input=await normalize(definition);
      if(!mutationAllowed(reply))return;
      const result=runtime!.updateJob(id,input,expectedRevision,{disabledBy:input.enabled?null:"operator"});
      return result.status==="updated"?publicDefinition(result.job,true,getRequestActor(request)):reply.code(result.status==="not_found"?404:409).send({error:result.status});
    }catch(error){return invalid(reply,error);}
  });
  app.patch(root+"/:id",async(request,reply)=>{
    if(!authorize(request,reply,false)||!mutationAllowed(reply))return;
    const id=idSchema.parse(request.params).id,parsed=patchSchema.safeParse(request.body),job=editable(id);
    if(!job)return reply.code(404).send({error:"automation_not_found"});
    if(!canManageDefinition(getRequestActor(request),job))return reply.code(403).send({error:"administrator_required"});
    if(!parsed.success)return reply.code(400).send({error:"invalid_automation"});
    const patch=parsed.data;
    if("trigger" in patch){
      if(!isAgentSchedule(job))return reply.code(409).send({error:"not_agent_schedule"});
      if(patch.enabled&&patch.trigger.schedule.kind==="at"&&patch.trigger.schedule.atMs<=Date.now())
        return reply.code(400).send({error:"scheduled_time_must_be_future"});
      const condition=patch.filter?.condition===undefined?job.condition:normalizeCronCondition(patch.filter.condition??undefined);
      const decision=patch.filter?.decision===undefined?job.decision:normalizeCronDecision(patch.filter.decision);
      if(condition&&condition.kind!=="always"&&!job.probe)return reply.code(400).send({error:"condition_requires_registered_probe"});
      if(decision?.enabled&&!job.probe)return reply.code(400).send({error:"decision_requires_registered_probe"});
      const result=runtime!.updateJob(id,{
        name:patch.name,enabled:patch.enabled,schedule:patch.trigger.schedule,deleteAfterRun:patch.trigger.deleteAfterRun,
        target:job.target,message:patch.action.prompt,
        ...(job.actionOptions?{actionOptions:job.actionOptions}:{}),...(job.probe?{probe:job.probe}:{}),
        ...(condition?{condition}:{}),...(decision?{decision}:{})
      },patch.expectedRevision,{disabledBy:patch.enabled?null:"operator"});
      return result.status==="updated"?publicDefinition(result.job,true,getRequestActor(request)):
        reply.code(result.status==="not_found"?404:409).send({error:result.status});
    }
    const result=runtime!.setJobEnabled(id,patch.enabled,patch.expectedRevision,{disabledBy:patch.enabled?null:"operator"});
    return result.status==="updated"?publicDefinition(result.job,true,getRequestActor(request)):reply.code(result.status==="not_found"?404:409).send({error:result.status});
  });
  app.delete(root+"/:id",async(request,reply)=>{
    if(!authorize(request,reply,false)||!mutationAllowed(reply))return;
    const id=idSchema.parse(request.params).id,parsed=revisionSchema.safeParse(request.body),job=editable(id);
    if(!job)return reply.code(404).send({error:"automation_not_found"});
    if(!canManageDefinition(getRequestActor(request),job))return reply.code(403).send({error:"administrator_required"});
    if(!parsed.success)return reply.code(400).send({error:"expected_revision_required"});
    const status=runtime!.removeJob(id,parsed.data.expectedRevision);
    return status==="removed"?{status}:reply.code(status==="not_found"?404:409).send({error:status});
  });
  for(const action of ["run","test"] as const){
    app.post(root+"/:id/"+action,async(request,reply)=>{
      if(!authorize(request,reply,false))return;
      const {id}=idSchema.parse(request.params);
      const parsed=(action==="run"?manualRunSchema:revisionSchema).safeParse(request.body);
      if(!parsed.success){
        const invalidId=parsed.error.issues.some(issue=>issue.path[0]==="clientRequestId");
        return reply.code(400).send({error:invalidId?"invalid_client_request_id":"expected_revision_required"});
      }
      const requestId="clientRequestId" in parsed.data&&typeof parsed.data.clientRequestId==="string"?parsed.data.clientRequestId:undefined;
      const resetInterval="resetInterval" in parsed.data && parsed.data.resetInterval===true;
      // Retain the original fingerprint for all default requests.
      const identity=requestId?{id:requestId,hash:createHash("sha256").update(JSON.stringify([ws,actorIdFromRequest(request),id,parsed.data.expectedRevision,...(resetInterval?["resetInterval"]:[])])).digest("hex")}:undefined;
      if(identity){
        try{
          const existing=deps.store.getManualRunReceipt(ws,identity);
          if(existing)return reply.code(202).send({status:"queued",runId:existing});
        }catch(error){
          if(error instanceof Error&&error.message==="client_request_id_conflict")return reply.code(409).send({error:error.message});
          throw error;
        }
      }
      if(!mutationAllowed(reply))return;
      const job=editable(id);
      if(!job)return reply.code(404).send({error:"automation_not_found"});
      if(!canManageDefinition(getRequestActor(request),job))return reply.code(403).send({error:"administrator_required"});
      if(cronJobConfigVersion(job)!==parsed.data.expectedRevision)return reply.code(409).send({error:"scheduled_task_changed"});
      if(action==="test"){
        const result=await runtime!.testJobProbe(job.id);
        return result.status==="tested"?result:reply.code(result.status==="not_found"?404:result.status==="probe_failed"?422:409).send({error:result.status});
      }
      if(resetInterval&&(!job.enabled||job.schedule?.kind!=="every"))return reply.code(400).send({error:"enabled_interval_required"});
      const result=await runtime!.runJobNow(job.id,parsed.data.expectedRevision,identity,resetInterval);
      if(result.status==="queued")return reply.code(202).send(result);
      // Preserve status for existing consumers; use the standard error field
      // for clients handling races after the initial revision/receipt check.
      return reply.code(result.status==="not_found"?404:409).send({...result,error:result.status});
    });
  }
}
