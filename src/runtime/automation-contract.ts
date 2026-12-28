import {z} from "zod";
import {BACKEND_KINDS} from "../backends/contract.js";
import type {AgentBackendPort} from "../backends/port.js";
import {listAllBackendModels,uniqueCatalogDefault} from "../backends/model-catalog.js";
import type {AutomationActionOptions,SqliteStore} from "../storage/sqlite.js";
import {projectWorkRoots,resolveWorkTarget} from "../projects/worktrees.js";
import {isWithinRoot} from "../projects/workspace-reader.js";
import {isValidTimeZone} from "../core/time-zone.js";
import {AUTOMATION_EVENTS,type CronJobTiming,type AutomationEventTrigger,type AutomationEvent,type CronJobCondition,type CronJobProbe,type CronJobDecision} from "../storage/types.js";

export const cronJobTargetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("conversation"), conversationId: z.string().trim().min(1) }).strict(),
  z.object({ kind: z.literal("dedicated") }).strict(),
  z.object({ kind: z.literal("new_each_run") }).strict(),
  z.object({ kind: z.literal("bot"), botId: z.string().trim().min(1).max(128) }).strict()
]);

export const cronJobProbeSchema = z.object({
  kind: z.literal("command"),
  command: z.string().min(1),
  cwd: z.string().min(1).optional(),
  timeoutSec: z.coerce.number().int().min(1).max(3600).optional()
});

export const cronJobConditionSchema = z.union([
  z.object({
    kind: z.literal("always")
  }),
  z.object({
    kind: z.literal("command_success")
  }),
  z.object({
    kind: z.literal("command_exit_code"),
    exitCode: z.coerce.number().int()
  }),
  z.object({
    kind: z.literal("stdout_contains"),
    value: z.string()
  }),
  z.object({
    kind: z.literal("stdout_changed")
  }),
  z.object({
    kind: z.literal("stdout_regex"),
    pattern: z.string(),
    flags: z.string().regex(/^[dgimsuvy]*$/, "invalid regex flags").optional()
  }).superRefine((value, ctx) => {
    try {
      new RegExp(value.pattern, value.flags);
    } catch (error) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: error instanceof Error ? error.message : "invalid regex",
        path: ["pattern"]
      });
    }
  })
]);

export const cronJobDecisionSchema = z.object({
  enabled: z.boolean(),
  prompt: z.string().trim().max(4000)
}).strict().refine(value => !value.enabled || value.prompt.length > 0, {message: "decision prompt is required", path: ["prompt"]});

/** An untouched, switched-off filter is not part of the definition. */
export function normalizeCronDecision(
  decision: z.infer<typeof cronJobDecisionSchema> | undefined
): CronJobDecision | undefined {
  return decision && (decision.enabled || decision.prompt) ? {enabled: decision.enabled, prompt: decision.prompt} : undefined;
}

export function normalizeCronProbe(probe: z.infer<typeof cronJobProbeSchema> | undefined): CronJobProbe | undefined {
  if (!probe) {
    return undefined;
  }
  return {
    kind: "command",
    command: probe.command,
    ...(probe.cwd ? { cwd: probe.cwd } : {}),
    ...(probe.timeoutSec !== undefined ? { timeoutSec: probe.timeoutSec } : {})
  };
}

export function normalizeCronCondition(
  condition: z.infer<typeof cronJobConditionSchema> | undefined
): CronJobCondition | undefined {
  if (!condition) {
    return undefined;
  }
  if (condition.kind === "always" || condition.kind === "command_success" || condition.kind === "stdout_changed") {
    return condition;
  }
  if (condition.kind === "command_exit_code") {
    return { kind: condition.kind, exitCode: condition.exitCode };
  }
  if (condition.kind === "stdout_contains") {
    return { kind: condition.kind, value: condition.value };
  }
  return {
    kind: condition.kind,
    pattern: condition.pattern,
    ...(condition.flags ? { flags: condition.flags } : {})
  };
}



const timeZoneSchema = z
  .string()
  .min(1)
  .refine((value) => isValidTimeZone(value), { message: "invalid timeZone" });

const intervalEverySecSchema = z.coerce
  .number()
  .int()
  .min(3600)
  .refine((value) => value % 3600 === 0, { message: "interval everySec must be a multiple of 3600" })
  .refine((value) => 86400 % value === 0, { message: "interval everySec must divide 86400" });

export const cronScheduleSchema = z.union([
  z.object({
    kind: z.literal("at"),
    atMs: z.coerce.number().int().positive()
  }),
  z.object({
    kind: z.literal("every"),
    everySec: z.coerce.number().int().min(60)
  }),
  z.object({
    kind: z.literal("hourly"),
    minute: z.coerce.number().int().min(0).max(59),
    timeZone: timeZoneSchema.default(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC")
  }),
  z.object({
    kind: z.literal("interval"),
    everySec: intervalEverySecSchema,
    hour: z.coerce.number().int().min(0).max(23),
    minute: z.coerce.number().int().min(0).max(59),
    timeZone: timeZoneSchema.default(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC")
  }),
  z.object({
    kind: z.literal("daily"),
    hour: z.coerce.number().int().min(0).max(23),
    minute: z.coerce.number().int().min(0).max(59),
    timeZone: timeZoneSchema.default(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC")
  }),
  z.object({
    kind: z.literal("weekly"),
    weekday: z.coerce.number().int().min(0).max(6),
    hour: z.coerce.number().int().min(0).max(23),
    minute: z.coerce.number().int().min(0).max(59),
    timeZone: timeZoneSchema.default(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC")
  })
]);


export const eventFilterSchema=z.object({
  conversationIds:z.array(z.string().min(1).max(256)).min(1).max(100).optional(),
  projectIds:z.array(z.string().min(1).max(256)).min(1).max(100).optional(),
  backends:z.array(z.enum(BACKEND_KINDS)).min(1).max(4).optional(),
  origins:z.array(z.enum(["human","bot"])).min(1).max(2).optional()
}).strict();
export const eventTriggerSchema=z.object({kind:z.literal("event"),event:z.enum(AUTOMATION_EVENTS),
  idleSeconds:z.number().int().min(1).max(86400).optional(),filter:eventFilterSchema.optional()}).strict();
export function validEventTiming(eventTrigger:{event:AutomationEventTrigger["event"];idleSeconds?:number|undefined}):boolean{
  return eventTrigger.event==="thread.idle"?eventTrigger.idleSeconds!==undefined:eventTrigger.idleSeconds===undefined;
}
// Internal schedules may use shorter intervals than the public API minimum.
const persistedScheduleSchema=z.union([z.object({kind:z.literal("every"),everySec:z.number().int().positive()}),cronScheduleSchema]);
const timingSchema=z.union([z.object({kind:z.literal("schedule"),schedule:persistedScheduleSchema}).strict(),eventTriggerSchema]);
export function serializeAutomationTiming(input:CronJobTiming):string{
  return JSON.stringify(input.eventTrigger??{kind:"schedule",schedule:input.schedule});
}
export function parseAutomationTiming(json:string):CronJobTiming{
  const value=timingSchema.parse(JSON.parse(json));
  if(value.kind==="event"&&!validEventTiming(value))throw new Error("invalid_event_timing");
  return value.kind==="event"?{eventTrigger:value as AutomationEventTrigger}:{schedule:value.schedule};
}
export function matchesAutomationEvent(eventTrigger:AutomationEventTrigger,event:AutomationEvent):boolean{
  const filter=eventTrigger.filter;
  return eventTrigger.event===event.type&&!event.automationRunId
    && (filter?.origins??["human"]).some(origin=>origin===event.origin)
    && (!filter?.conversationIds||filter.conversationIds.includes(event.conversationId))
    && (!filter?.projectIds||Boolean(event.workTarget?.projectId&&filter.projectIds.includes(event.workTarget.projectId)))
    && (!filter?.backends||(event.backend!==null&&filter.backends.includes(event.backend)));
}


export const effortSchema=z.enum(["none","minimal","low","medium","high","xhigh","max","ultra"]);
export const automationWorkTargetSchema=z.object({projectId:z.string().min(1),rootId:z.string().min(1),workingDirectory:z.string().optional()}).strict();
export const automationBackendSchema=z.union([z.enum(BACKEND_KINDS),z.literal("inherit")]);
export const automationEffortSchema=z.union([effortSchema,z.literal("inherit")]);
export const automationTargetSchema=z.union([automationWorkTargetSchema,z.literal("source")]);
export const agentOptionsSchema=z.object({
  kind:z.literal("agent"),backend:automationBackendSchema.optional(),
  model:z.string().trim().min(1).max(256).optional(),reasoningEffort:automationEffortSchema.optional(),
  sourceContext:z.literal("fork").optional(),
  workTarget:automationTargetSchema.optional(),checkoutRoot:z.string().min(1).optional()
}).strict().refine(value=>value.backend!==undefined||(!value.model&&!value.reasoningEffort),
  "explicit model or effort requires a backend")
  .refine(value=>(value.model!=="inherit"&&value.reasoningEffort!=="inherit")||value.backend==="inherit","inherited model or effort requires inherited backend")
  .refine(value=>Boolean(value.workTarget&&value.workTarget!=="source")===Boolean(value.checkoutRoot),"incomplete work target")
  .refine(value=>value.sourceContext!=="fork"||!value.workTarget,"fork owns its source work target");
export const commandOptionsSchema=z.object({
  kind:z.literal("command"),shell:z.enum(["/bin/sh","/bin/bash"]),timeoutSec:z.number().int().min(1).max(86400),checkoutRoot:z.string().min(1).optional(),
  workTarget:automationTargetSchema
}).strict();
export const automationActionOptionsSchema=z.union([agentOptionsSchema,commandOptionsSchema.refine(value=>Boolean(value.workTarget!=="source")===Boolean(value.checkoutRoot),"incomplete work target")]);

type AgentOptions=Extract<AutomationActionOptions,{kind:"agent"}>;
type ConcreteAgentOptions={kind:"agent";backend?:import("../backends/contract.js").BackendKind;model?:string;reasoningEffort?:z.infer<typeof effortSchema>};
export function needsAutomationSource(options:AutomationActionOptions|undefined):boolean{
  return Boolean(options&&(options.workTarget==="source"||(options.kind==="agent"&&(options.sourceContext==="fork"||options.backend==="inherit"))));
}

export function resolveAutomationAgentSettings(options:AgentOptions,event?:AutomationEvent):ConcreteAgentOptions{
  if(options.backend==="inherit"&&!event)throw new Error("automation_source_required");
  if(options.backend==="inherit"&&!event?.backend)throw new Error("automation_source_settings_unavailable");
  const backend=options.backend==="inherit"?event!.backend:options.backend;
  const model=options.model==="inherit"?(event?.model??event?.requestedModel):options.model;
  const effort=options.reasoningEffort==="inherit"?effortSchema.safeParse(event?.reasoningEffort):null;
  if(options.model==="inherit"&&!model||effort&&!effort.success)throw new Error("automation_source_settings_unavailable");
  const reasoningEffort=effort?effort.data:options.reasoningEffort==="inherit"?undefined:options.reasoningEffort;
  return {kind:"agent",...(backend?{backend}:{}),...(model?{model}:{}),...(reasoningEffort?{reasoningEffort}:{})};
}

export function resolveAutomationSourceTarget(store:SqliteStore,workspaceId:string,event:AutomationEvent){
  const source=event.workTarget;
  if(!source?.projectId||!source.checkoutRoot)throw new Error("automation_source_work_target_unavailable");
  const scope=projectWorkRoots(store,workspaceId,source.projectId);
  const root=scope?.roots.find(item=>item.canonicalPath===source.checkoutRoot);
  if(!root||root.access!=="read_write"||root.readOnlyPaths?.some(readOnly=>isWithinRoot(readOnly,source.workingDir)))
    throw new Error("automation_source_work_target_unavailable");
  return resolveWorkTarget(store,{workspaceId,projectId:source.projectId,workingDir:source.workingDir,expectedCheckoutRoot:source.checkoutRoot});
}

export function parseAutomationActionOptions(value:string):AutomationActionOptions{
  return automationActionOptionsSchema.parse(JSON.parse(value)) as AutomationActionOptions;
}

export async function validateAutomationAgent(agent:Pick<AgentBackendPort,"listModels"|"listConfiguredBackends">,options:ConcreteAgentOptions):Promise<void>{
  if(!options.backend)return;
  const available=agent.listConfiguredBackends?.();
  if(available&&!available.includes(options.backend))throw new Error("backend_unavailable");
  if(!options.model&&!options.reasoningEffort)return;
  let catalog;
  try{catalog=await listAllBackendModels(agent,options.backend);}
  catch{throw new Error("backend_models_unavailable");}
  const selected=options.model?catalog.data.find(entry=>entry.model===options.model):uniqueCatalogDefault(catalog.data);
  if(!selected)throw new Error(options.model?"invalid_ai_model":"default_model_unavailable");
  if(options.reasoningEffort&&!(selected.supportedReasoningEfforts??[]).some(item=>item.reasoningEffort===options.reasoningEffort))
    throw new Error("invalid_reasoning_effort");
}

export function resolveAutomationWorkTarget(store:SqliteStore,workspaceId:string,options:{workTarget:z.infer<typeof automationWorkTargetSchema>;checkoutRoot?:string}){
  const {projectId,rootId,workingDirectory}=options.workTarget;
  const scope=projectWorkRoots(store,workspaceId,projectId);
  const root=scope?.roots.find(item=>item.rootId===rootId);
  if(!root||root.access!=="read_write"||(options.checkoutRoot!==undefined&&root.canonicalPath!==options.checkoutRoot))throw new Error("automation_work_target_unavailable");
  const resolved=resolveWorkTarget(store,{workspaceId,projectId,selection:{rootId,...(workingDirectory!==undefined?{workingDirectory}:{})}});
  if(root.readOnlyPaths?.some(readOnly=>isWithinRoot(readOnly,resolved.workingDir)))throw new Error("automation_work_target_unavailable");
  return resolved;
}
