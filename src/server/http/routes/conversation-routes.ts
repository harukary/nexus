import {approvalActionSchema,readApprovalCapabilities} from "../../../approval/capabilities.js";
import {assertThreadNativeIdle} from "../../../conversations/native-idle.js";
import type {createConversationBackendPolicy} from "../../../conversations/backend-policy.js";
import { listAllBackendModels, modelQuotaGroupId } from "../../../backends/model-catalog.js";
import {invocationSchema} from "../../../context/invocation-catalog.js";
import {QueueError,type InputQueue} from "../../../conversations/input-queue.js";
import {SubagentDispatchError,subagentDispatchFailure} from "../../../runtime/subagent-dispatch.js";
import {MarkdownStoreError} from "../../../context/markdown-store.js";
import {ContextTargetError} from "../../../context/markdown-context-target.js";
import { AntigravityPolicyError, antigravityErrorBody } from "../../../backends/antigravity/policy.js";
import { BACKEND_KINDS } from "../../../backends/contract.js";
import { getRequestActor } from "../device-auth.js";
import { sendJsonWithWeakETag } from "../etag.js";
import fs from "node:fs";
import {createHash} from "node:crypto";
import path from "node:path";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AgentBackendPort, BackendKind, BackendQuestionPrompt } from "../../../backends/port.js";
import { BackendMessageNotSentError, BackendTurnConflictError } from "../../../backends/send-error.js";
import type { SessionTurnOverrides } from "../../../backends/contract.js";
import type { SqliteStore } from "../../../storage/sqlite.js";
import type {AgentCaller} from "../../../storage/automation-provenance.js";
import type { ConversationService } from "../../../conversations/service.js";
import type {createConversationInteractions} from "../../../conversations/interactions.js";
import type { ConversationForkService } from "../../../conversations/fork-service.js";
import { readConversationExecutionContext } from "../../../conversations/execution-context.js";
import { buildRegisteredProjectRoots } from "../../../projects/workspace-reader.js";
import {unassignedFileRootId} from "../../../projects/unassigned-file-root.js";
import { workTargetDto, projectWorkRoots, WorkTargetError } from "../../../projects/worktrees.js";
import {
  classifyActivity,
  type ActivityBucket,
  type ConversationMessage,
  type ConversationTurn,
  type ForkBoundary,
  type ForkIntent
} from "../../../storage/conversation-repository.js";

/** Goal summary shown with a conversation; progress values are never estimated. */
export interface ConversationGoalSummary {
  id: string;
  status: string;
  objective: string;
  stopReason: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Project targets are root-relative; an explicitly selected No project cwd is absolute. */
export type ConversationWorkTargetDto =
  | {projectId:string;rootId:string;workingDirectory:string|null}
  | {projectId:null;rootId:string;workingDirectory:string};

const conversationIdParams = z.object({id: z.string().min(1)});
const SNAPSHOT_APPROVAL_LIMIT = 50;
// Just under the 300ms live checkpoint, so a growing reply arrives in small steps.
const STREAM_POLL_INTERVAL_MS = 250;
const STREAM_HEARTBEAT_INTERVAL_MS = 15_000;
const backendSchema = z.enum(BACKEND_KINDS);
const conversationMessageParams = z.object({id: z.string().min(1), requestId: z.string().min(1)});
const sendRequestParams = z.object({id: z.string().min(1), clientRequestId: z.string().min(1).max(160)});
const cursorQuery = z.object({limit: z.coerce.number().int().min(1).max(200).default(50),
  before:z.coerce.number().int().positive().optional(),around:z.coerce.number().int().positive().optional(),
  after:z.coerce.number().int().positive().optional()}).refine(v=>[v.before,v.around,v.after].filter(value=>value!==undefined).length<=1);
const eventQuery = z.object({after: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(200).default(100)});
const syncQuery = z.object({after: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(200).default(200),view:z.literal("timeline").optional()});
const timelineId=z.coerce.number().int().positive();
const timelineQuery=z.object({limit:z.coerce.number().int().min(1).max(20).default(1),
  before:timelineId.optional(),after:timelineId.optional(),around:timelineId.optional(),
  from:timelineId.optional(),through:timelineId.optional()}).strict().refine(v=>
    [v.before,v.after,v.around,v.from].filter(x=>x!==undefined).length<=1&&(v.through===undefined||v.from!==undefined));
const timelineWorkQuery=z.object({first:timelineId,last:timelineId,after:timelineId.optional(),
  limit:z.coerce.number().int().min(1).max(100).default(50)}).strict();
// Optional X-Nexus-Timeline-Blocks: "<block id>.<digest>" for blocks the reader holds.
const TIMELINE_DIGEST_LENGTH=32;
const TIMELINE_KNOWN_LIMIT=20;
const timelineBlockRef=`[1-9]\\d{0,15}\\.[0-9a-f]{${TIMELINE_DIGEST_LENGTH}}`;
const timelineBlocksHeader=new RegExp(`^${timelineBlockRef}(,${timelineBlockRef}){0,${TIMELINE_KNOWN_LIMIT-1}}$`);
const timelineBlocksHeaderMax=TIMELINE_KNOWN_LIMIT*(16+1+TIMELINE_DIGEST_LENGTH+1);
/** Null for an absent or malformed header, which is answered with the full page. */
function knownTimelineBlocks(header:string|string[]|undefined):Map<number,string>|null{
  if(typeof header!=="string"||header.length>timelineBlocksHeaderMax||!timelineBlocksHeader.test(header))return null;
  const known=new Map<number,string>();
  for(const entry of header.split(",")){
    const [id,digest]=entry.split(".") as [string,string];
    if(!Number.isSafeInteger(Number(id))||known.has(Number(id)))return null;
    known.set(Number(id),digest);
  }
  return known;
}
const fileRefSchema = z.object({
  kind:z.enum(["file","directory"]).optional(),
  rootId: z.string().min(1).max(128),
  path: z.string().min(1).max(1024),
  revision: z.string().min(1).max(128).optional(),
  startLine: z.number().int().positive().optional(),
  endLine: z.number().int().positive().optional()
}).strict();
const settingsSchema = z.object({
  backend: z.enum(BACKEND_KINDS).nullable().optional(),
  model: z.string().trim().min(1).max(256).nullable().optional(),
  reasoningEffort: z.enum(["none","minimal","low","medium","high","xhigh","max","ultra"]).nullable().optional()
}).strict();
const workTargetSchema=z.object({rootId:z.string().min(1).max(128),workingDirectory:z.string().max(1024).optional()}).strict();
const callerSchema=z.object({conversationId:z.string().min(1).max(256),taskId:z.string().uuid().optional()}).strict();
function agentCaller(request:FastifyRequest,caller:AgentCaller|undefined):AgentCaller|undefined{
  if(caller&&getRequestActor(request)?.kind==="device")throw new WorkTargetError("agent_caller_forbidden",403);
  return caller;
}
const createSchema = z.object({
  clientRequestId:z.string().min(1).max(160).optional(),
  projectId: z.string().min(1).optional(),
  target:workTargetSchema.optional(),
  cwd:z.string().min(1).max(2048).optional(),
  title: z.string().trim().min(1).max(200).optional(),
  aiSettings: settingsSchema.optional(),
  caller:callerSchema.optional()
}).strict();
// The /new shortcut is a variant of existing idempotent Thread creation.
const freshThreadSchema=z.object({
  clientRequestId:z.string().min(1).max(160),
  freshFrom:z.object({conversationId:z.string().min(1).max(256),expectedRevision:z.number().int().nonnegative()}).strict()
}).strict();
const patchConversationSchema = z.object({
  expectedRevision: z.number().int().min(0),
  title: z.string().max(200).nullable().optional(),
  pinned: z.boolean().optional(),
  archived: z.boolean().optional(),
  abandonExecution:z.literal(true).optional()
}).strict().refine(v=>!v.abandonExecution||v.archived===true);
const forkBoundarySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("latest"), expectedSeq: z.number().int().min(0) }).strict(),
  z.object({ kind: z.literal("beforeInput"), messageId: z.number().int().positive(), revision: z.number().int().min(1) }).strict(),
  z.object({ kind: z.literal("afterMessage"), messageId: z.number().int().positive(), revision: z.number().int().min(1) }).strict()
]);
const forkIntentSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("fork"), text: z.string().trim().min(1).max(200_000).optional() }).strict(),
  z.object({ kind: z.literal("edit"), text: z.string().trim().max(200_000) }).strict(),
  z.object({ kind: z.literal("retry") }).strict(),
  // Regenerate resolves the input that produced the answer and retries it; the boundary is derived.
  z.object({ kind: z.literal("regenerate"), assistantMessageId: z.number().int().positive() }).strict()
]);
const forkCreateSchema = z.object({
  boundary: forkBoundarySchema.optional(),
  intent: forkIntentSchema,
  clientRequestId: z.string().min(1).max(160),
  aiSettings: settingsSchema.optional(),
  fileRefs: z.array(fileRefSchema).max(20).optional(),
  artifactIds: z.array(z.string().min(1).max(128)).max(20).optional(),
  invocations:z.array(invocationSchema).max(20).optional(),
  target:workTargetSchema.optional(),
  cwd:z.string().min(1).max(2048).optional(),
  caller:callerSchema.optional()
}).strict();
const inputFields={
  text:z.string().trim().max(200_000),
  fileRefs:z.array(fileRefSchema).max(20).optional(),
  artifactIds:z.array(z.string().min(1).max(128)).max(20).optional(),
  invocations:z.array(invocationSchema).max(20).optional(),
};
const clientRequestIdSchema=z.string().min(1).max(160).refine(id=>!id.startsWith("queue:"));
const hasInput=(value:{text:string;invocations?:unknown[]|undefined})=>Boolean(value.text||value.invocations?.length);
const sendSchema=z.object({
  clientRequestId:clientRequestIdSchema,...inputFields,intent:z.enum(["send","steer"]).optional(),caller:callerSchema.optional()
}).strict().refine(hasInput,{message:"Input required"});
const queueInputSchema=z.object(inputFields).strict().refine(hasInput,{message:"Input required"});
const queueEnqueueSchema=z.object({
  clientRequestId:clientRequestIdSchema,input:queueInputSchema,caller:callerSchema.optional(),
  expectedSettings:z.object({
    revision:z.number().int().nonnegative(),backend:z.enum(BACKEND_KINDS),
    model:z.string().min(1).max(256).nullable(),
    reasoningEffort:z.enum(["none","minimal","low","medium","high","xhigh","max","ultra"]).nullable()
  }).strict().optional()
}).strict();
const queueRevision={expectedRevision:z.number().int().nonnegative()};
const queueItemId=z.string().uuid();
const queueMutationSchema=z.discriminatedUnion("action",[
  z.object({action:z.enum(["pause","resume","clear"]),...queueRevision}).strict(),
  z.object({action:z.literal("remove"),...queueRevision,itemId:queueItemId}).strict(),
  z.object({action:z.literal("reorder"),...queueRevision,itemIds:z.array(queueItemId).max(30)}).strict(),
  z.object({action:z.literal("edit"),...queueRevision,itemId:queueItemId,input:queueInputSchema,caller:callerSchema.optional()}).strict(),
  z.object({action:z.literal("steer"),...queueRevision,itemId:queueItemId}).strict()
]);
function typedInput(value:z.infer<typeof queueInputSchema>){
  return {text:value.text,fileRefs:(value.fileRefs??[]).map(ref=>({
    rootId:ref.rootId,path:ref.path,...(ref.kind?{kind:ref.kind}:{}),
    ...(ref.revision!==undefined?{revision:ref.revision}:{}),
    ...(ref.startLine!==undefined?{startLine:ref.startLine}:{}),
    ...(ref.endLine!==undefined?{endLine:ref.endLine}:{})
  })),artifactIds:value.artifactIds??[],...(value.invocations?{invocations:value.invocations}:{})};
}
const resolveSchema = z.discriminatedUnion("kind", [
  z.object({kind:z.literal("approval"), decision:z.enum(["accept","decline"]),
    action:approvalActionSchema.optional(), message:z.string().trim().min(1).max(4000).optional()}).strict(),
  z.object({kind:z.literal("question"), decision:z.enum(["answer","cancel"]),
    expectedRevision:z.number().int().min(0), answers:z.array(z.array(z.string().max(5000))).optional()}).strict()
]);

function extractApprovalDetails(payloadJson: string): {
  command: string | null;
  cwd: string | null;
  files: string[];
  resources: string[];
  reason: string | null;
  detail: string | null;
} {
  try {
    const parsed = JSON.parse(payloadJson) as Record<string, unknown>;
    const command =
      typeof parsed.command === "string"
        ? parsed.command
        : Array.isArray(parsed.command)
          ? parsed.command.map(String).join(" ")
          : typeof parsed.cmd === "string"
            ? parsed.cmd
            : null;
    const cwd = typeof parsed.cwd === "string" ? parsed.cwd : typeof parsed.workingDir === "string" ? parsed.workingDir : null;
    const reason = typeof parsed.reason === "string" ? parsed.reason : typeof parsed.description === "string" ? parsed.description : null;
    const files: string[] = [];
    if (Array.isArray(parsed.files)) {
      for (const item of parsed.files) {
        if (typeof item === "string") files.push(item);
      }
    } else if (typeof parsed.filePath === "string") {
      files.push(parsed.filePath);
    } else if (typeof parsed.path === "string") {
      files.push(parsed.path);
    }
    const resources = Array.isArray(parsed.patterns)
      ? parsed.patterns.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
      : [];
    const detail = typeof parsed.detail === "string" ? parsed.detail : null;
    return { command, cwd, files, resources, reason, detail };
  } catch {
    return { command: null, cwd: null, files: [], resources: [], reason: null, detail: null };
  }
}

function toPublicPrompts(prompts: BackendQuestionPrompt[]) {
  return prompts.map((prompt,index)=>({
    id:String(index),header:prompt.header,question:prompt.question,
    multiple:Boolean(prompt.multiple),custom:Boolean(prompt.custom),
    options:prompt.options.map((option,index)=>({
      id:String(index),label:option.label,description:option.description
    }))
  }));
}

function errorStatus(error: unknown): {code: number; error: string} {
  if(error instanceof QueueError||error instanceof WorkTargetError)return {code:error.statusCode,error:error.code};
  if(error instanceof BackendMessageNotSentError&&error.message==="subagent_selection_changed"&&error.cause)
    return errorStatus(error.cause);
  if(error instanceof SubagentDispatchError||error instanceof MarkdownStoreError||error instanceof ContextTargetError){
    const result=subagentDispatchFailure(error);return {code:result.statusCode,error:result.error};
  }
  const message = error instanceof Error ? error.message : "unknown_error";
  if(message==="queue_item_not_found")return {code:404,error:message};
  if(message==="queue_limit_exceeded")return {code:413,error:message};
  if(["compaction_no_session","compaction_not_supported","side_question_no_session","side_question_not_supported"].includes(message))return {code:409,error:message};
  if(message==="side_question_timeout")return {code:504,error:message};
  if(message==="side_question_failed")return {code:502,error:message};
  if(["queue_dispatching","queue_recovery_required","queue_head_failed","queue_order_conflict","queue_item_not_steerable","queue_steer_rejected","steer_attachments_not_supported","steer_not_supported","steer_blocked_by_interaction","turn_not_active"].includes(message))return {code:409,error:message};
  if (
    message === "conversation_not_found" ||
    message === "project_not_found" ||
    message === "fork_boundary_not_found" ||
    message === "artifact_not_found" ||
    message === "regenerate_target_not_found"
  ) return {code: 404, error: message};
  if (
    message === "client_request_id_conflict" ||
    message === "source_conversation_unavailable" ||
    message === "automation_parent_task_unavailable" ||
    message.endsWith("revision_conflict") ||
    message === "conversation_running" ||
    message === "conversation_archived" ||
    message === "conversation_has_pending_work" ||
    message === "conversation_has_linked_schedule" ||
    message === "bot_home_managed" ||
    message === "bot_home_reset_required" ||
    message === "bot_home_fork_unsupported" ||
    message === "conversation_system_managed" ||
    message === "fork_generation_conflict" ||
    message === "conversation_generation_conflict" ||
    message === "conversation_recovery_required" ||
    message === "conversation_execution_closed" ||
    message === "conversation_recovery_not_required" ||
    message === "fork_recovery_requires_isolated_target" ||
    message === "fork_recovery_history_only" ||
    message === "native_fork_unconfirmed" ||
    message === "send_reservation_conflict" ||
    message === "file_ref_revision_mismatch" ||
    message === "steer_backend_mismatch" ||
    message === "regenerate_input_unresolved"
  ) return {code: 409, error: message};
  if (message === "artifact_limit_exceeded"||message==="invocation_limit_exceeded") return {code: 413, error: message};
  if(["invocation_unavailable","invocation_disabled","invocation_conflict","invocation_backend_excluded"].includes(message))return {code:409,error:message};
  if (
    message === "project_working_dir_outside_roots" ||
    message.startsWith("project_path_not_directory") ||
    message === "fork_boundary_invalid" ||
    message === "fork_boundary_not_input" ||
    message === "file_ref_invalid" ||
    message === "invalid_conversation_send"
  ) return {code: 400, error: message.startsWith("project_") ? "project_working_dir_invalid" : message};
  if (message === "session_cwd_policy_violation") return {code: 403, error: message};
  if (error instanceof BackendTurnConflictError) return {code:409,error:error.reason==="busy"?"conversation_running":error.reason==="changed"?"turn_changed":"turn_not_active"};
  if(error instanceof BackendMessageNotSentError&&error.message==="host_maintenance_in_progress")return {code:409,error:"host_maintenance_in_progress"};
  if (error instanceof BackendMessageNotSentError&&["backend_models_unavailable","backend_default_model_unverified"].includes(message))
    return {code:503,error:message};
  if (error instanceof BackendMessageNotSentError) return {code:422,error:"backend_input_not_sent"};
  return {code: 503, error: "backend_unavailable_or_state_uncertain"};
}

export function registerConversationRoutes(secured: FastifyInstance, deps: {
  store: SqliteStore;
  service: ConversationService;
  forkService:ConversationForkService;
  queue:InputQueue;
  workspaceId: string;
  agent: AgentBackendPort;
  defaultBackend: BackendKind;
  resolveBackend: (id: string) => BackendKind;
  resolveOverrides: (id: string) => SessionTurnOverrides | undefined;
  backendPolicy:Pick<ReturnType<typeof createConversationBackendPolicy>,"effectiveSettings"|"validateAiSettings">;
  notifyChanged: () => void;
  interactions:ReturnType<typeof createConversationInteractions>;
  resolveActorId?: (request: FastifyRequest) => string;
  registerDeviceStream?: (request: FastifyRequest, close: () => void) => () => void;
  resolveGoalSummary?: (conversationId: string) => ConversationGoalSummary | null;
  resolveOpencodeRootSession?: ((sessionId: string) => string) | undefined;
}): void {
  const repo = deps.store.conversations;
  const ws = deps.workspaceId;
  const {forkService}=deps;
  const resolveActor = (request: FastifyRequest): string =>
    deps.resolveActorId?.(request) ?? "authenticated_operator";
  const load = (id: string) => deps.service.get(id);
  const {effectiveSettings,validateAiSettings}=deps.backendPolicy;

  /** Resolves the registered root containing workingDir and expresses it root-relative. */
  const toWorkTarget = (projectId: string|null, workingDir: string, checkoutRoot?:string): ConversationWorkTargetDto | null => {
    if(projectId===null)return {projectId:null,rootId:unassignedFileRootId(workingDir),workingDirectory:workingDir};
    const project = deps.store.getProject({workspaceId:ws,projectId});
    if (!project) return null;
    if(checkoutRoot)return workTargetDto(projectId,project.primaryRoot,workingDir,checkoutRoot);
    // Only legacy records need filesystem inference. The persisted target
    // of a new execution must not change if a checkout moves or disappears.
    const roots = workingDir.includes(path.sep+".worktree"+path.sep)
      ? projectWorkRoots(deps.store,ws,projectId)?.roots??[]
      : buildRegisteredProjectRoots({
      primaryRoot: project.primaryRoot,
      secondaryRoots: deps.store.listProjectRoots({workspaceId:ws,projectId})
        .map((root) => ({path: root.path, access: root.access}))
    });
    let canonical = path.resolve(workingDir);
    try { canonical = fs.realpathSync.native(canonical); } catch { /* keep the recorded path */ }
    let best: {rootId: string; relative: string; depth: number} | null = null;
    for (const root of roots) {
      const relative = path.relative(root.canonicalPath, canonical);
      if (relative.startsWith("..") || path.isAbsolute(relative)) continue;
      if (!best || root.canonicalPath.length > best.depth) {
        best = {rootId: root.rootId, relative: relative || ".", depth: root.canonicalPath.length};
      }
    }
    return best
      ? {projectId, rootId: best.rootId, workingDirectory: best.relative}
      : {projectId, rootId: "primary", workingDirectory: null};
  };
  const workTargetFor = (id: string): ConversationWorkTargetDto | null => {
    const binding = deps.store.getConversationProjectBinding({workspaceId:ws,conversationId:id});
    if(binding)return toWorkTarget(binding.projectId,binding.workingDir,binding.checkoutRoot);
    const cwd=repo.getUnassignedCwd(ws,id);
    return cwd?toWorkTarget(null,cwd):null;
  };
  const approvalDto=(approval:ReturnType<typeof repo.listConversationApprovals>[number],generation:number|null)=>({
    id:approval.requestKey,kind:"approval" as const,status:approval.status,
    method:approval.method,backend:approval.backendKind,turnId:approval.turnId,
    current:generation!==null&&approval.generation===generation,actionable:generation!==null&&approval.generation===generation&&approval.status==="pending",
    attemptedDecision:approval.attemptedDecision,
    createdAt:approval.createdAt,resolvedAt:approval.resolvedAt,...extractApprovalDetails(approval.payloadJson),
    capabilities:readApprovalCapabilities(approval.payloadJson)
  });
  const questionDto=(question:ReturnType<typeof repo.listQuestions>[number],generation:number|null)=>({
    id:question.requestId,kind:"question" as const,status:question.status,
    current:generation!==null&&question.generation===generation,actionable:generation!==null&&question.generation===generation&&question.status==="open",
    revision:question.revision,answers:question.answers,backend:question.backendKind,prompts:toPublicPrompts(question.prompts),
    createdAt:question.createdAt,updatedAt:question.updatedAt
  });
  const currentInteractions=(id:string)=>{
    const thread=load(id)!;
    const generation=thread.generation, current=thread.executionClosedAt?null:generation;
    return [
      ...repo.listQuestions(ws,id,generation,SNAPSHOT_APPROVAL_LIMIT).map(q=>questionDto(q,current)),
      ...repo.listConversationApprovals(ws,id,SNAPSHOT_APPROVAL_LIMIT).map(a=>approvalDto(a,current))
    ];
  };
  const snapshotExtras = (id: string) => {
    const binding=deps.store.getConversationProjectBinding({workspaceId:ws,conversationId:id});
    const project=binding ? deps.store.getProject({workspaceId:ws,projectId:binding.projectId}) : null;
    return {
      aiSettings:effectiveSettings(id),
      project:project ? {id:project.id,name:project.name} : null,
      workTarget:workTargetFor(id),
      goal:deps.resolveGoalSummary?.(id) ?? null,
      recoveryRequired:repo.requiresRecovery(ws,id),
      queue:deps.queue.view(id),
      turnSteer:(()=>{
        try{
          const running=repo.listRunningTurnsForConversation(ws,id).find(turn=>turn.generation===load(id)?.generation);
          const backend=running?.backendKind??deps.resolveBackend(id);
          return deps.agent.getCapabilities?.({workspaceId:ws,conversationId:id,backend})?.turnSteer??(backend==="codex"||backend==="claude");
        }catch{return false;}
      })(),
      interactions:currentInteractions(id)
    };
  };
  /** Inherited messages expose their original work target without host paths. */
  const toMessageDto = (message: ConversationMessage) => {
    const {sourceWorkTarget,generation,...rest} = message;
    const owner=load(message.conversationId);
    const inContext=!!owner&&generation>=owner.contextStartGeneration&&generation<=owner.generation;
    const target = sourceWorkTarget ? toWorkTarget(sourceWorkTarget.projectId, sourceWorkTarget.workingDir,sourceWorkTarget.checkoutRoot) : null;
    const artifacts = message.artifactIds.length > 0
      ? deps.store.artifacts.getArtifactsByIds(ws, message.artifactIds).map((record) => ({
          id: record.id,
          fileName: record.originalName,
          mimeType: record.mimeType,
          sizeBytes: record.sizeBytes
        }))
      : [];
    return {
      ...rest,
      inContext,
      ...(target ? {sourceWorkTarget: target} : {}),
      ...(artifacts.length > 0 ? {artifacts} : {})
    };
  };

  // A Bot's Home also shows the Homes it replaced; the current session never read those.
  const toTimelineMessageDto=(id:string,message:ConversationMessage)=>{
    const dto=toMessageDto(message);
    return message.conversationId===id?dto:{...dto,inContext:false};
  };

  const toTurnDto=(turn:ConversationTurn)=>{
    const {workTarget,generation,handoff,...rest}=turn;
    const owner=load(turn.conversationId);
    const publicHandoff=handoff?(({sourceGeneration,sourceStartGeneration,...value})=>value)(handoff):null;
    return {...rest,handoff:publicHandoff,current:!!owner&&generation===owner.generation,workTarget:workTarget?toWorkTarget(workTarget.projectId,workTarget.workingDir,workTarget.checkoutRoot):null};
  };

  const publicConversation=(conversation:NonNullable<ReturnType<typeof load>>)=>{
    const {generation,contextStartGeneration,executionHeadGeneration,parentGeneration,...rest}=conversation;
    return rest;
  };

  const enrich = (id: string, bucketOverride?: ActivityBucket) => {
    const conversation = load(id);
    if (!conversation) return null;
    const binding = deps.store.getConversationProjectBinding({workspaceId:ws,conversationId:id});
    const project = binding ? deps.store.getProject({workspaceId:ws,projectId:binding.projectId}) : null;
    const turn = repo.listTurns(ws, id, 1)[0] ?? null;
    const lastMessage=repo.listMessages(ws,id,1)[0] ?? null;
    const pendingApprovalCount=repo.countPendingApprovals(ws,id);
    const pendingQuestionCount=repo.countPendingQuestions(ws,id,conversation.generation);
    const hasFailedTurn = turn?.status === "failed";
    const activityBucket: ActivityBucket | null = bucketOverride ?? classifyActivity({
      pendingApprovalCount,
      pendingQuestionCount,
      lastTurnStatus: turn?.status ?? null,
      lastDirection: lastMessage?.direction ?? null
    });
    const latestSeq = repo.latestSeq(ws, id);
    return {
      ...publicConversation(conversation),
      lastMessagePreview:lastMessage?.text.slice(0,200) ?? null,
      firstUserMessagePreview: conversation.title?.trim() ? null : repo.firstUserMessage(ws,id)?.text.slice(0,200) ?? null,
      project: project ? {id:project.id,name:project.name} : null,
      workingDirectory:workTargetFor(id)?.workingDirectory??null,
      workTarget:workTargetFor(id),
      activeTurn:turn?toTurnDto(turn):null,
      aiSettings:effectiveSettings(id),
      executionHead: conversation.executionHeadBackend
        ? {
            backend: conversation.executionHeadBackend,
            sessionId: conversation.executionHeadSessionId
          }
        : null,
      pendingApprovalCount,
      pendingQuestionCount,
      hasFailedTurn,
      scheduledTaskCount: deps.store.countCronJobsForConversation(ws, id),
      activityBucket,
      latestSeq
    };
  };

  const summary=(id:string)=>{
    const conversation=load(id);
    if(!conversation)return null;
    const row=repo.summarizePage(ws,[id])[0];
    if(!row)return null;
    const turn=repo.listTurns(ws,id,1)[0];
    return {...row,workspaceId:ws,executionClosedAt:conversation.executionClosedAt,
      project:row.projectId?{id:row.projectId}:null,
      activeTurn:turn?toTurnDto(turn):null,
      aiSettings:effectiveSettings(id),latestSeq:repo.latestSeq(ws,id)};
  };

  // Native session identity belongs to the Thread owner, not Browser.
  secured.get("/api/conversations/resolve-native-session", async (request,reply) => {
    const q=z.object({sessionId:z.string().min(1),backend:backendSchema.optional(),view:z.literal("summary").optional()}).strict().parse(request.query);
    const owners=new Set<string>();
    for(const backend of q.backend?[q.backend]:BACKEND_KINDS){
      const sessionId=backend==="opencode"?deps.resolveOpencodeRootSession?.(q.sessionId)??q.sessionId:q.sessionId;
      const bindings=deps.store.listBackendSessionsBySessionId({workspaceId:ws,backendKind:backend,backendSessionId:sessionId});
      const owner=repo.resolveByBackendSession(ws,backend,sessionId);
      if(bindings.length>0&&!owner)return reply.code(409).send({error:"native_session_ambiguous"});
      if(owner)owners.add(owner.conversationId);
    }
    if(owners.size>1)return reply.code(409).send({error:"native_session_ambiguous"});
    const conversationId=[...owners][0];
    if(!conversationId)return reply.code(404).send({error:"native_session_not_found"});
    return q.view==="summary"?(summary(conversationId)??reply.code(404).send({error:"conversation_not_found"})):{conversationId};
  });

  // Metadata only, for host-local CLI file access. Device DTOs do not expose
  // host checkout paths. No page action or file contents are served here.
  secured.get("/api/conversations/:id/local-file-scope", async (request,reply)=>{
    if(getRequestActor(request)?.kind!=="admin"||!["127.0.0.1","::1","::ffff:127.0.0.1"].includes(request.raw.socket.remoteAddress??""))
      return reply.code(403).send({error:"local_admin_required"});
    const {id}=conversationIdParams.parse(request.params);
    try{
      const {path:file}=z.object({path:z.string().min(1).max(4096).optional()}).parse(request.query);
      const scope=deps.service.resolveLocalFileScope(id)??(file?deps.service.resolveBotAttachScope(id,file):null);
      return scope?reply.header("Cache-Control","private, no-store").send(scope):reply.code(404).send({error:"file_scope_unavailable"});
    }catch(error){
      if(error instanceof WorkTargetError)return reply.code(error.statusCode).send({error:error.code});
      throw error;
    }
  });

  // Local-admin-only route so paired mobile devices cannot forge assistant replies.
  secured.post("/api/conversations/:id/assistant-artifacts", async (request, reply) => {
    if (getRequestActor(request)?.kind !== "admin" || !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(request.raw.socket.remoteAddress ?? "")) {
      return reply.code(403).send({ error: "local_admin_required" });
    }
    const { id } = conversationIdParams.parse(request.params);
    const parsed = z.object({
      clientRequestId: z.string().trim().min(1).max(128),
      artifactIds: z.array(z.string().trim().min(1).max(128)).min(1).max(20),
      caption: z.string().max(4000).optional()
    }).strict().safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "validation_error", issues: parsed.error.issues });
    }
    const conversation = load(id);
    if (!conversation) return reply.code(404).send({ error: "conversation_not_found" });
    if (conversation.archivedAt) return reply.code(409).send({ error: "conversation_archived" });
    const runningTurn = repo.listRunningTurnsForConversation(ws, id).find((turn) => turn.generation === conversation.generation);
    try {
      const result = repo.appendAssistantArtifactMessage({
        workspaceId: ws,
        conversationId: id,
        requestId: parsed.data.clientRequestId,
        text: parsed.data.caption ?? "",
        artifactIds: parsed.data.artifactIds,
        backendKind: runningTurn?.backendKind ?? null,
        backendSessionId: runningTurn?.backendSessionId ?? null,
        turnId: runningTurn?.turnId ?? null
      });
      return reply.code(result.replayed ? 200 : 201).send({
        message: toMessageDto(result.message),
        replayed: result.replayed
      });
    } catch (error) {
      const code = error instanceof Error ? error.message : "";
      if (code === "conversation_not_found") return reply.code(404).send({ error: code });
      if (code === "conversation_archived") return reply.code(409).send({ error: code });
      if (code === "artifact_not_found") return reply.code(404).send({ error: code });
      if (code === "invalid_artifact_ids") return reply.code(400).send({ error: code });
      throw error;
    }
  });

  secured.get("/api/conversations/models", async (request,reply) => {
    const parsed=z.object({backend:backendSchema}).safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({error:"invalid_backend"});
    try {
      const catalog=await listAllBackendModels(deps.agent, parsed.data.backend);
      return {backend:parsed.data.backend,data:catalog.data.map((model)=>({
        model:model.model,name:model.displayName ?? model.model,isDefault:model.isDefault,
        reasoningEfforts:model.supportedReasoningEfforts ?? [],
        quotaGroupId:modelQuotaGroupId(parsed.data.backend, model.model)
      }))};
    } catch (error) {
      if (error instanceof AntigravityPolicyError) return reply.code(503).send(antigravityErrorBody(error));
      return reply.code(503).send({error:"backend_models_unavailable"});
    }
  });
  secured.get("/api/conversations/navigation", async (request,reply) => {
    const parsed=z.object({
      limit:z.coerce.number().int().min(1).max(100).default(20),
      cursor:z.string().min(1).max(512).optional(),
      q:z.string().max(200).optional(),projectId:z.string().min(1).max(128).optional(),
      unassigned:z.enum(["true","false"]).optional(),archived:z.enum(["true","false"]).optional(),
      activity:z.enum(["true","false"]).optional()
    }).strict().safeParse(request.query);
    if(!parsed.success)return reply.code(400).send({error:"invalid_query"});
    const {limit,cursor,q,projectId,unassigned,archived,activity}=parsed.data;
    if((projectId&&unassigned==="true")||(activity==="true"&&(cursor||archived==="true"||projectId||q||unassigned==="true")))
      return reply.code(400).send({error:"invalid_query"});
    try{
      const page=repo.listNavigation({workspaceId:ws,limit,...(cursor?{cursor}:{}),...(q?{q}:{}),...(projectId?{projectId}:{}),
        unassigned:unassigned==="true",archived:archived==="true",activity:activity==="true"});
      return sendJsonWithWeakETag(request,reply,{...page,conversations:page.conversations.map(row=>({...row,backend:row.backend??deps.defaultBackend}))});
    }catch(error){
      if(error instanceof Error&&error.message==="invalid_navigation_cursor")return reply.code(400).send({error:error.message});
      throw error;
    }
  });
  secured.get("/api/conversations", async (request,reply) => {
    const query = z.object({
      limit: z.coerce.number().int().min(1).max(100).default(50),
      cursor: z.string().min(1).max(512).optional(),
      q: z.string().max(200).optional(),
      projectId: z.string().min(1).max(128).optional(),
      includeArchived: z.enum(["true", "false"]).optional(),
      includeSystem: z.enum(["true", "false"]).default("true"),
      view: z.enum(["all", "activity","summary"]).default("all"),
      order: z.enum(["recent", "created"]).default("recent"),
      // "active" lists ordinary Threads; archived rows are governed by includeArchived.
      botFilter: z.enum(["active", "bots", "all"]).default("active")
    }).safeParse(request.query);
    if (!query.success) return reply.code(400).send({error:"invalid_query"});
    const includeArchived = query.data.includeArchived === "true";
    const filtered = repo.listFiltered({
      workspaceId: ws,
      limit: query.data.limit,
      ...(query.data.cursor ? { cursor: query.data.cursor } : {}),
      ...(query.data.q ? { q: query.data.q } : {}),
      ...(query.data.projectId ? { projectId: query.data.projectId } : {}),
      includeArchived,
      includeSystem: query.data.includeSystem === "true",
      order: query.data.order,
      botFilter: ({active: "exclude", bots: "bots_only", all: "all"} as const)[query.data.botFilter]
    });
    if(query.data.view==="summary")return {conversations:repo.summarizePage(ws,filtered.items.map(row=>row.conversationId)),nextCursor:filtered.nextCursor};
    const present = <T,>(item: T | null): item is T => item !== null;
    const conversations = filtered.items.map((row) => enrich(row.conversationId)).filter(present);
    if (query.data.view === "activity") {
      // Buckets come from all non-archived conversations, independent of the list page.
      const activity = repo.listActivityConversations(ws, query.data.limit);
      return {
        conversations,
        nextCursor: filtered.nextCursor,
        activity: {
          needsAttention: activity.needsAttention.map((row) => enrich(row.conversationId, "needs_attention")).filter(present),
          running: activity.running.map((row) => enrich(row.conversationId, "running")).filter(present),
          unread: activity.unread.map((row) => enrich(row.conversationId, "unread")).filter(present)
        },
        activityTotals: activity.totals
      };
    }
    return {conversations, nextCursor: filtered.nextCursor};
  });
  secured.get("/api/conversation-create-requests/:requestId",async(request,reply)=>{
    const {requestId}=z.object({requestId:z.string().min(1).max(160)}).parse(request.params);
    const conversationId=repo.getCreationReceipt(ws,resolveActor(request),requestId);
    if(!conversationId)return reply.code(404).send({error:"creation_request_not_found"});
    return {conversationId,requestId,status:load(conversationId)?"accepted":"deleted"};
  });
  secured.post("/api/conversations", async (request,reply) => {
    const fresh=freshThreadSchema.safeParse(request.body);
    if(fresh.success){
      const {clientRequestId,freshFrom}=fresh.data;
      const identity={actorId:resolveActor(request),id:clientRequestId,
        hash:createHash("sha256").update(JSON.stringify({freshFrom})).digest("hex")};
      try{
        const child=await deps.service.createFreshThread({sourceId:freshFrom.conversationId,
          expectedRevision:freshFrom.expectedRevision,request:identity,
          settings:()=>effectiveSettings(freshFrom.conversationId).effective});
        deps.notifyChanged();
        return reply.code(201).send({conversation:enrich(child.conversationId),
          sourceArchived:Boolean(load(freshFrom.conversationId)?.archivedAt),requestId:clientRequestId});
      }catch(error){
        if(error instanceof Error&&error.message==="conversation_deleted")return reply.code(410).send({error:"conversation_deleted"});
        const mapped=errorStatus(error);return reply.code(mapped.code).send({error:mapped.error});
      }
    }
    const parsed = createSchema.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({error:parsed.error.issues});
    const {clientRequestId,...body}=parsed.data;
    const identity=clientRequestId?{actorId:resolveActor(request),id:clientRequestId,hash:createHash("sha256").update(JSON.stringify(body)).digest("hex")}:undefined;
    if(identity){
      try{
        const existing=repo.getCreationReceipt(ws,identity.actorId,identity.id,identity.hash);
        if(existing){
          const found=enrich(existing);
          return found?reply.code(201).send(found):reply.code(410).send({error:"conversation_deleted",conversationId:existing});
        }
      }catch(error){const mapped=errorStatus(error);return reply.code(mapped.code).send({error:mapped.error});}
    }
    const requested=parsed.data.aiSettings;
    if (requested) {
      const invalid=await validateAiSettings(
        requested.backend ?? deps.defaultBackend,
        requested.model ?? null,requested.reasoningEffort ?? null
      );
      if (invalid) {
        const {code,...body}=invalid;
        return reply.code(code).send(body);
      }
    }
    try {
      const caller=agentCaller(request,parsed.data.caller);
      const created=deps.service.create({origin:caller?"system":"human",...(caller?{caller}:{}),...(identity?{request:identity}:{}),
        ...(parsed.data.projectId?{projectId:parsed.data.projectId}:{}),
        ...(parsed.data.cwd!==undefined?{cwd:parsed.data.cwd}:{}),
        ...(parsed.data.target?{selection:{rootId:parsed.data.target.rootId,...(parsed.data.target.workingDirectory!==undefined?{workingDirectory:parsed.data.target.workingDirectory}:{})}}:{}),
        ...(parsed.data.title?{title:parsed.data.title}:{}),
        ...(requested?{aiSettings:{backendKind:requested.backend??null,model:requested.model??null,reasoningEffort:requested.reasoningEffort??null}}:{})});
      deps.notifyChanged();
      return reply.code(201).send(enrich(created.conversationId));
    } catch(error) {const mapped=errorStatus(error);return reply.code(mapped.code).send({error:mapped.error});}
  });
  secured.get("/api/conversations/:id", async (request,reply) => {
    const {id} = conversationIdParams.parse(request.params);
    const query=z.object({view:z.enum(["summary","full"]).default("full")}).strict().safeParse(request.query??{});
    if(!query.success)return reply.code(400).send({error:"invalid_query"});
    const found = query.data.view==="summary"?summary(id):enrich(id);
    return found ?? reply.code(404).send({error:"conversation_not_found"});
  });
  secured.patch("/api/conversations/:id", async (request,reply) => {
    const {id} = conversationIdParams.parse(request.params);
    const parsed = patchConversationSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({error:parsed.error.issues});
    try {
      await deps.service.patchAttributes(id, {
        expectedRevision: parsed.data.expectedRevision,
        ...(parsed.data.title !== undefined ? { title: parsed.data.title } : {}),
        ...(parsed.data.pinned !== undefined ? { pinned: parsed.data.pinned } : {}),
        ...(parsed.data.archived !== undefined ? { archived: parsed.data.archived } : {}),
        ...(parsed.data.abandonExecution ? {abandonExecution:true} : {})
      },()=>assertThreadNativeIdle(deps.store,deps.agent,ws,id));
      deps.notifyChanged();
      return enrich(id);
    } catch (error) {
      const mapped = errorStatus(error);
      return reply.code(mapped.code).send({error: mapped.error});
    }
  });
  secured.delete("/api/conversations/:id", async (request,reply) => {
    const {id}=conversationIdParams.parse(request.params);
    const parsed=z.object({expectedRevision:z.number().int().min(0)}).strict().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({error:"invalid_delete_request"});
    try {
      await deps.service.delete(id,parsed.data.expectedRevision,()=>assertThreadNativeIdle(deps.store,deps.agent,ws,id));
      // The repository removed this Thread's bindings; forget only its in-memory execution mapping.
      try { deps.agent.clearConversationBinding?.({workspaceId:ws,conversationId:id}); } catch { /* deletion already committed */ }
      deps.notifyChanged();
      return {status:"deleted"};
    } catch(error){const mapped=errorStatus(error);return reply.code(mapped.code).send({error:mapped.error});}
  });
  secured.post("/api/conversations/:id/forks", async (request, reply) => {
    const {id} = conversationIdParams.parse(request.params);
    const parsed = forkCreateSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({error: parsed.error.issues});
    if (!load(id)) return reply.code(404).send({error: "conversation_not_found"});
    if (parsed.data.aiSettings) {
      const requested = parsed.data.aiSettings;
      const invalid = await validateAiSettings(
        requested.backend ?? deps.resolveBackend(id),
        requested.model ?? null,
        requested.reasoningEffort ?? null
      );
      if (invalid) {
        const {code, ...body} = invalid;
        return reply.code(code).send(body);
      }
    }
    const requested = parsed.data.intent;
    let boundary: ForkBoundary;
    let intent: ForkIntent;
    if (requested.kind === "regenerate") {
      if (parsed.data.boundary) return reply.code(400).send({error: "fork_boundary_not_allowed_for_regenerate"});
      let resolved: ReturnType<typeof repo.resolveRegenerateInput>;
      try {
        resolved = repo.resolveRegenerateInput(ws, id, requested.assistantMessageId);
      } catch (error) {
        const mapped = errorStatus(error);
        return reply.code(mapped.code).send({error: mapped.error});
      }
      if (resolved.status === "ambiguous") {
        // Steer inputs share the turn; the client must choose an explicit beforeInput boundary.
        return reply.code(409).send({
          error: "regenerate_ambiguous_input",
          candidates: resolved.candidates.map((candidate) => ({
            messageId: candidate.messageId,
            revision: candidate.revision,
            textPreview: candidate.text.slice(0, 200),
            createdAt: candidate.createdAt
          }))
        });
      }
      boundary = {kind: "beforeInput", messageId: resolved.userMessage.messageId, revision: resolved.userMessage.revision};
      intent = {kind: "retry"};
    } else {
      if (!parsed.data.boundary) return reply.code(400).send({error: "fork_boundary_required"});
      boundary = parsed.data.boundary;
      intent = requested;
    }
    try {
      const caller=agentCaller(request,parsed.data.caller);
      const result = await forkService.createFork({
        sourceConversationId: id,
        operatorCreated:!caller,...(caller?{caller}:{}),
        boundary,
        intent,
        actorId: resolveActor(request),
        clientRequestId: parsed.data.clientRequestId,
        ...(parsed.data.aiSettings ? {
          aiSettings: {
            ...(parsed.data.aiSettings.backend !== undefined ? { backend: parsed.data.aiSettings.backend } : {}),
            ...(parsed.data.aiSettings.model !== undefined ? { model: parsed.data.aiSettings.model } : {}),
            ...(parsed.data.aiSettings.reasoningEffort !== undefined ? { reasoningEffort: parsed.data.aiSettings.reasoningEffort } : {})
          }
        } : {}),
        ...(parsed.data.fileRefs ? {
          fileRefs: parsed.data.fileRefs.map((ref) => ({
            ...(ref.kind!==undefined?{kind:ref.kind}:{}),
            rootId: ref.rootId,
            path: ref.path,
            ...(ref.revision !== undefined ? { revision: ref.revision } : {}),
            ...(ref.startLine !== undefined ? { startLine: ref.startLine } : {}),
            ...(ref.endLine !== undefined ? { endLine: ref.endLine } : {})
          }))
        } : {}),
        ...(parsed.data.artifactIds ? { artifactIds: parsed.data.artifactIds } : {}),
        ...(parsed.data.invocations!==undefined?{invocations:parsed.data.invocations}:{}),
        ...(parsed.data.cwd!==undefined?{cwd:parsed.data.cwd}:{}),
        ...(parsed.data.target?{target:{rootId:parsed.data.target.rootId,...(parsed.data.target.workingDirectory!==undefined?{workingDirectory:parsed.data.target.workingDirectory}:{})}}:{})
      });
      deps.notifyChanged();
      return reply.code(result.fork.replayed ? 200 : 201).send({
        conversation: enrich(result.fork.conversation.conversationId),
        forkMode: result.fork.conversation.forkMode,
        copiedMessageCount: result.fork.copiedMessageCount,
        replayed: result.fork.replayed,
        ...(intent.kind!=="fork"?{sourceArchived:Boolean(load(id)?.archivedAt)}:{}),
        sendStatus: result.sendStatus,
        ...(result.sendResult ? { sendResult: result.sendResult } : {}),
        ...(result.sendInput&&result.sendStatus!=="accepted"?{sendInput:result.sendInput}:{}),
        ...(result.sendError ? { sendError: result.sendError } : {})
      });
    } catch (error) {
      const mapped = errorStatus(error);
      return reply.code(mapped.code).send({error: mapped.error});
    }
  });
  secured.get("/api/conversations/:id/branches", async (request, reply) => {
    const {id} = conversationIdParams.parse(request.params);
    if (!load(id)) return reply.code(404).send({error: "conversation_not_found"});
    return sendJsonWithWeakETag(request, reply, { branches: repo.listBranches(ws, id) });
  });
  secured.get("/api/conversations/:id/send-requests/:clientRequestId", async (request, reply) => {
    const {id, clientRequestId} = sendRequestParams.parse(request.params);
    if (!load(id)) return reply.code(404).send({error: "conversation_not_found"});
    const found = deps.service.getSendRequest(id, resolveActor(request), clientRequestId);
    if (!found) return reply.code(404).send({error: "send_request_not_found"});
    return {
      conversationId: found.conversationId,
      clientRequestId: found.requestId,
      status: found.status,
      abandoned:found.status==="uncertain"&&(found.generation!==load(id)!.generation||!!load(id)!.executionClosedAt),
      backend: found.backendKind,
      threadId: found.backendSessionId,
      turnId: found.turnId,
      mode: found.mode
    };
  });
  secured.get("/api/conversations/:id/snapshot", async (request,reply) => {
    const {id} = conversationIdParams.parse(request.params);
    if (!load(id)) return reply.code(404).send({error:"conversation_not_found"});
    const query=z.object({view:z.literal("timeline").optional()}).safeParse(request.query);
    if(!query.success)return reply.code(400).send({error:"invalid_query"});
    const snapshot=repo.snapshot(ws,id,()=>snapshotExtras(id),query.data.view!=="timeline");
    return snapshot ? {
      ...snapshot,conversation:publicConversation(snapshot.conversation),
      executionContext: readConversationExecutionContext(snapshot.conversation, snapshot.turns),
      messages: snapshot.messages.map(toMessageDto),
      turns:snapshot.turns.map(toTurnDto)
    } : reply.code(404).send({error:"conversation_not_found"});
  });
  secured.get("/api/conversations/:id/messages", async (request,reply) => {
    const {id}=conversationIdParams.parse(request.params);
    const query=cursorQuery.safeParse(request.query);
    if (!query.success) return reply.code(400).send({error:"invalid_query"});
    if (!load(id)) return reply.code(404).send({error:"conversation_not_found"});
    const {around,after,before,limit}=query.data;
    const messages=around?repo.listMessagesAround(ws,id,around,limit):after?repo.listMessagesAfter(ws,id,after,limit):repo.listMessages(ws,id,limit,before);
    const turnIds=new Set(messages.flatMap((message)=>message.turnId ? [message.turnId] : []));
    const turns=[...turnIds].flatMap((turnId)=>repo.findConversationTurnsById(ws,id,turnId));
    return {messages:messages.map(toMessageDto),turns:turns.map(toTurnDto)};
  });
  secured.get("/api/conversations/:id/timeline",async(request,reply)=>{
    const {id}=conversationIdParams.parse(request.params);
    const query=timelineQuery.safeParse(request.query);
    if(!query.success)return reply.code(400).send({error:"invalid_query"});
    if(!load(id))return reply.code(404).send({error:"conversation_not_found"});
    const {limit,before,after,around,from,through}=query.data;
    const page=repo.listTimeline(ws,id,{limit,...(before!==undefined?{before}:{}),...(after!==undefined?{after}:{}),
      ...(around!==undefined?{around}:{}),...(from!==undefined?{from}:{}),...(through!==undefined?{through}:{})});
    if(!page)return reply.code(404).send({error:"timeline_boundary_not_found"});
    const blocks=page.blocks.map(block=>({...block,parts:block.parts.map(part=>
      part.kind==="message"?{kind:"message" as const,message:toTimelineMessageDto(id,part.message)}:part)}));
    const known=knownTimelineBlocks(request.headers["x-nexus-timeline-blocks"]);
    if(!known)return {...page,blocks};
    return {...page,view:"delta",blocks:blocks.map(block=>{
      // The digest covers the returned block, so any visible change resends it.
      const digest=createHash("sha256").update(JSON.stringify(block)).digest("hex").slice(0,TIMELINE_DIGEST_LENGTH);
      return known.get(block.id)===digest?{id:block.id,digest,unchanged:true}:{id:block.id,digest,block};
    })};
  });
  secured.get("/api/conversations/:id/timeline/work",async(request,reply)=>{
    const {id}=conversationIdParams.parse(request.params);
    const query=timelineWorkQuery.safeParse(request.query);
    if(!query.success)return reply.code(400).send({error:"invalid_query"});
    if(!load(id))return reply.code(404).send({error:"conversation_not_found"});
    const {first,last,after,limit}=query.data;
    const page=repo.listTimelineWork(ws,id,{first,last,limit,...(after!==undefined?{after}:{})});
    if(!page)return reply.code(404).send({error:"timeline_work_not_found"});
    return {...page,messages:page.messages.map(message=>toTimelineMessageDto(id,message))};
  });
  secured.get("/api/conversations/:id/search",async(request,reply)=>{
    const {id}=conversationIdParams.parse(request.params);
    const query=z.object({q:z.string().trim().min(1).max(200),limit:z.coerce.number().int().min(1).max(100).default(50)}).strict().safeParse(request.query);
    if(!query.success)return reply.code(400).send({error:"invalid_query"});
    if(!load(id))return reply.code(404).send({error:"conversation_not_found"});
    return {matches:repo.searchMessages(ws,id,query.data.q,query.data.limit)};
  });
  secured.get("/api/conversations/:id/input-target",async(request,reply)=>{
    const {id}=conversationIdParams.parse(request.params);
    const query=z.object({before:z.coerce.number().int().positive().optional(),after:z.coerce.number().int().positive().optional()})
      .strict().refine(v=>!(v.before!==undefined&&v.after!==undefined)).safeParse(request.query);
    if(!query.success)return reply.code(400).send({error:"invalid_query"});
    if(!load(id))return reply.code(404).send({error:"conversation_not_found"});
    const {before,after}=query.data;
    return {messageId:repo.findInputMessageId(ws,id,before,after)};
  });
  secured.get("/api/conversations/:id/sync", async (request,reply) => {
    const {id}=conversationIdParams.parse(request.params);
    const query=syncQuery.safeParse(request.query);
    if (!query.success) return reply.code(400).send({error:"invalid_query"});
    if (!load(id)) return reply.code(404).send({error:"conversation_not_found"});
    const latestSeq=repo.latestSeq(ws,id);
    const cursorIsValid=repo.isSyncCursorValid(ws,id,query.data.after);
    if (!cursorIsValid) return {resetRequired:true,cursor:latestSeq,latestSeq,hasMore:false};
    const events=repo.listEvents(ws,id,query.data.after,query.data.limit);
    const cursor=events.at(-1)?.seq ?? query.data.after;
    const messageIds=new Set<number>();
    const turnIds=new Set<string>();
    for (const event of events) {
      if (event.type==="message.upserted" && typeof event.payload.messageId==="number") {
        messageIds.add(event.payload.messageId);
      }
      if (typeof event.payload.turnId==="string") turnIds.add(event.payload.turnId);
    }
    const messages=query.data.view==="timeline"?[]:[...messageIds]
      .map((messageId)=>repo.getMessage(ws,id,messageId))
      .filter((message): message is ConversationMessage=>Boolean(message));
    const turns=[...turnIds].flatMap((turnId)=>repo.findConversationTurnsById(ws,id,turnId));
    const conversation=repo.get(ws,id)!;
    // Interactions, queue and context change without events, so they are read on every call.
    const extras={...snapshotExtras(id),
      executionContext:readConversationExecutionContext(conversation,repo.listTurns(ws,id,100))};
    const delta={
      resetRequired:false,cursor,latestSeq,hasMore:cursor<latestSeq,
      conversation:publicConversation(conversation),messages:messages.map(toMessageDto),turns:turns.map(toTurnDto)
    };
    if(query.data.view!=="timeline")return {...delta,...extras};
    const extrasRevision=createHash("sha256").update(JSON.stringify(extras)).digest("hex").slice(0,32);
    // An absent or malformed header never equals the digest and is answered in full.
    return request.headers["x-nexus-extras-revision"]===extrasRevision
      ?{...delta,extrasRevision}:{...delta,...extras,extrasRevision};
  });
  secured.get("/api/conversations/:id/events", async (request,reply) => {
    const {id}=conversationIdParams.parse(request.params);
    const query=eventQuery.safeParse(request.query);
    if (!query.success) return reply.code(400).send({error:"invalid_query"});
    if (!load(id)) return reply.code(404).send({error:"conversation_not_found"});
    const latestSeq=repo.latestSeq(ws,id);
    if (!repo.isSyncCursorValid(ws,id,query.data.after)) return {events:[],latestSeq,resetRequired:true};
    return {events:repo.listEvents(ws,id,query.data.after,query.data.limit),latestSeq,resetRequired:false};
  });
  secured.get("/api/conversations/:id/stream", async (request,reply) => {
    const {id}=conversationIdParams.parse(request.params);
    if (!load(id)) return reply.code(404).send({error:"conversation_not_found"});
    const afterParam = eventQuery.safeParse(request.query);
    if (!afterParam.success) return reply.code(400).send({error:"invalid_query"});
    const lastEventId = Number(request.headers["last-event-id"]);
    let cursor = Number.isSafeInteger(lastEventId) && lastEventId >= 0
      ? Math.max(afterParam.data.after, lastEventId) : afterParam.data.after;
    reply.raw.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    reply.raw.setHeader("Cache-Control", "no-cache, no-transform");
    reply.raw.setHeader("Connection", "keep-alive");
    reply.raw.write(": connected\nretry: 1000\n\n");
    reply.hijack();
    let closed=false;
    // ": connected" above counts as traffic; heartbeats only follow a full idle interval.
    let writtenAt=performance.now();
    const flush=() => {
      if (closed) return;
      try {
        if (!repo.get(ws,id)) { close(); return; }
        if (!repo.isSyncCursorValid(ws,id,cursor)) {
          cursor=repo.latestSeq(ws,id);
          const event={seq:cursor,conversationId:id,type:"sync.reset_required",payload:{},createdAt:new Date().toISOString()};
          reply.raw.write("id: "+cursor+"\nevent: "+event.type+"\ndata: "+JSON.stringify(event)+"\n\n");
          writtenAt=performance.now();
          return;
        }
        const events=repo.listEvents(ws,id,cursor,200);
        for (const event of events) {
          reply.raw.write("id: "+event.seq+"\nevent: "+event.type+"\ndata: "+JSON.stringify(event)+"\n\n");
          cursor=event.seq;
          writtenAt=performance.now();
        }
        if (!events.length && performance.now()-writtenAt>=STREAM_HEARTBEAT_INTERVAL_MS) {
          reply.raw.write(": heartbeat\n\n");
          writtenAt=performance.now();
        }
      } catch { close(); }
    };
    const interval=setInterval(flush,STREAM_POLL_INTERVAL_MS);
    let unregisterStream: (() => void) | null = null;
    const close=()=>{
      if(closed)return;
      closed=true;
      clearInterval(interval);
      unregisterStream?.();
      unregisterStream=null;
      reply.raw.end();
    };
    unregisterStream = deps.registerDeviceStream?.(request, close) ?? null;
    request.raw.on("close",close);
    flush();
  });
  secured.get("/api/conversations/:id/settings", async (request,reply) => {
    const {id}=conversationIdParams.parse(request.params);
    return load(id) ? effectiveSettings(id) : reply.code(404).send({error:"conversation_not_found"});
  });
  secured.patch("/api/conversations/:id/settings", async (request,reply) => {
    const {id}=conversationIdParams.parse(request.params);
    if (!load(id)) return reply.code(404).send({error:"conversation_not_found"});
    const parsed=z.object({expectedRevision:z.number().int().min(0)}).merge(settingsSchema).strict().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({error:parsed.error.issues});
    const current=repo.getAiOverride(ws,id);
    const backend=parsed.data.backend !== undefined ? parsed.data.backend : current.backendKind;
    const model=parsed.data.model !== undefined ? parsed.data.model : current.model;
    const reasoningEffort=parsed.data.reasoningEffort !== undefined
      ? parsed.data.reasoningEffort : current.reasoningEffort;
    const invalid=await validateAiSettings(backend ?? deps.resolveBackend(id),model,reasoningEffort);
    if (invalid) {
      const {code,...body}=invalid;
      return reply.code(code).send(body);
    }
    try {
      await deps.service.withThreadLock(id,()=>repo.setAiOverride({
        workspaceId:ws,conversationId:id,expectedRevision:parsed.data.expectedRevision,
        backendKind:backend,model,reasoningEffort
      }));
      deps.notifyChanged();
      return effectiveSettings(id);
    } catch(error){const mapped=errorStatus(error);return reply.code(mapped.code).send({error:mapped.error});}
  });
  secured.get("/api/conversations/:id/completions",async(request,reply)=>{
    const {id}=conversationIdParams.parse(request.params);
    const parsed=z.object({kind:z.enum(["file","context","subagent"]),query:z.string().max(1024).default("")}).strict().safeParse(request.query);
    if(!parsed.success)return reply.code(400).send({error:"invalid_completion_query"});
    if(!load(id))return reply.code(404).send({error:"conversation_not_found"});
    reply.header("Cache-Control","private, no-store");
    try{return await deps.service.completeInput(id,parsed.data.query,parsed.data.kind);}
    catch(error){const mapped=errorStatus(error);return reply.code(mapped.code).send({error:mapped.error});}
  });
  secured.get("/api/conversations/:id/queue",async(request,reply)=>{
    const {id}=conversationIdParams.parse(request.params);
    reply.header("Cache-Control","private, no-store");
    try{return deps.queue.view(id);}catch(error){const mapped=errorStatus(error);return reply.code(mapped.code).send({error:mapped.error});}
  });
  secured.get("/api/conversations/:id/queue/:itemId",async(request,reply)=>{
    const parsed=z.object({id:z.string().min(1),itemId:queueItemId}).safeParse(request.params);
    if(!parsed.success)return reply.code(400).send({error:"invalid_queue_item"});
    reply.header("Cache-Control","private, no-store");
    try{return deps.queue.receipt(parsed.data.id,parsed.data.itemId);}catch(error){const mapped=errorStatus(error);return reply.code(mapped.code).send({error:mapped.error});}
  });
  secured.get("/api/conversations/:id/queue/requests/:clientRequestId",async(request,reply)=>{
    const parsed=z.object({id:z.string().min(1),clientRequestId:clientRequestIdSchema}).safeParse(request.params);
    if(!parsed.success)return reply.code(400).send({error:"invalid_queue_request"});
    reply.header("Cache-Control","private, no-store");
    try{return deps.queue.receiptByRequest(parsed.data.id,resolveActor(request),parsed.data.clientRequestId);}
    catch(error){const mapped=errorStatus(error);return reply.code(mapped.code).send({error:mapped.error});}
  });
  secured.post("/api/conversations/:id/queue",async(request,reply)=>{
    const {id}=conversationIdParams.parse(request.params);
    const parsed=queueEnqueueSchema.safeParse(request.body);
    if(!parsed.success)return reply.code(400).send({error:"invalid_queue_input"});
    reply.header("Cache-Control","private, no-store");
    try{
      const caller=agentCaller(request,parsed.data.caller);
      return reply.code(202).send(await deps.queue.enqueue(id,resolveActor(request),{
        clientRequestId:parsed.data.clientRequestId,input:typedInput(parsed.data.input),
        ...(parsed.data.expectedSettings?{expectedSettings:parsed.data.expectedSettings}:{}),...(caller?{caller}:{})
      }));
    }
    catch(error){const mapped=errorStatus(error);return reply.code(mapped.code).send({error:mapped.error});}
  });
  secured.patch("/api/conversations/:id/queue",async(request,reply)=>{
    const {id}=conversationIdParams.parse(request.params);
    const parsed=queueMutationSchema.safeParse(request.body);
    if(!parsed.success)return reply.code(400).send({error:"invalid_queue_mutation"});
    reply.header("Cache-Control","private, no-store");
    try{
      const mutation=parsed.data;
      if(mutation.action==="edit"){
        const {caller:source,input,...edit}=mutation;
        return await deps.queue.mutate(id,{...edit,input:typedInput(input)},agentCaller(request,source));
      }
      return await deps.queue.mutate(id,mutation);
    }catch(error){const mapped=errorStatus(error);return reply.code(mapped.code).send({error:mapped.error});}
  });
  secured.post("/api/conversations/:id/messages", async (request,reply) => {
    const {id}=conversationIdParams.parse(request.params);
    const parsed=sendSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({error:parsed.error.issues});
    if (!load(id)) return reply.code(404).send({error:"conversation_not_found"});
    try {
      const overrides = deps.resolveOverrides(id);
      const caller=agentCaller(request,parsed.data.caller);
      const result=await deps.service.send({
        conversationId:id, actorId:resolveActor(request),
        clientRequestId:parsed.data.clientRequestId, origin:caller?"system":"human",...(caller?{caller}:{}),
        inputKey:"api:"+parsed.data.clientRequestId, message:parsed.data.text,
        backend:deps.resolveBackend(id), ...(overrides ? {overrides} : {}),
        ...(parsed.data.fileRefs ? {
          fileRefs: parsed.data.fileRefs.map((ref) => ({
            ...(ref.kind!==undefined?{kind:ref.kind}:{}),
            rootId: ref.rootId,
            path: ref.path,
            ...(ref.revision !== undefined ? { revision: ref.revision } : {}),
            ...(ref.startLine !== undefined ? { startLine: ref.startLine } : {}),
            ...(ref.endLine !== undefined ? { endLine: ref.endLine } : {})
          }))
        } : {}),
        ...(parsed.data.artifactIds ? { artifactIds: parsed.data.artifactIds } : {}),
        ...(parsed.data.invocations!==undefined?{invocations:parsed.data.invocations}:{}),
        ...(parsed.data.intent ? { intent: parsed.data.intent } : {}),
      });
      return reply.code(202).send(result);
    } catch(error) {
      if (error instanceof AntigravityPolicyError) return reply.code(409).send(antigravityErrorBody(error));
      const mapped = errorStatus(error);
      return reply.code(mapped.code).send({error:mapped.error});
    }
  });
  secured.post("/api/conversations/:id/side-questions", async (request,reply) => {
    const {id}=conversationIdParams.parse(request.params);
    const parsed=z.object({question:z.string().trim().min(1).max(20_000)}).strict().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({error:parsed.error.issues});
    if (!load(id)) return reply.code(404).send({error:"conversation_not_found"});
    try {
      const overrides = deps.resolveOverrides(id);
      return await deps.service.askSide({conversationId:id,question:parsed.data.question,backend:deps.resolveBackend(id),
        ...(overrides?{overrides}:{})},deps.agent);
    } catch(error) {
      const mapped = errorStatus(error);
      return reply.code(mapped.code).send({error:mapped.error});
    }
  });
  secured.post("/api/conversations/:id/compact", async (request,reply) => {
    const {id}=conversationIdParams.parse(request.params);
    const parsed=z.object({clientRequestId:clientRequestIdSchema}).strict().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({error:parsed.error.issues});
    if (!load(id)) return reply.code(404).send({error:"conversation_not_found"});
    try {
      const overrides = deps.resolveOverrides(id);
      await deps.service.compact({conversationId:id,actorId:resolveActor(request),clientRequestId:parsed.data.clientRequestId,
        backend:deps.resolveBackend(id),...(overrides?{overrides}:{})},deps.agent,
        ()=>assertThreadNativeIdle(deps.store,deps.agent,ws,id));
      return reply.code(202).send({status:"accepted"});
    } catch(error) {
      if (error instanceof AntigravityPolicyError) return reply.code(409).send(antigravityErrorBody(error));
      const mapped = errorStatus(error);
      return reply.code(mapped.code).send({error:mapped.error});
    }
  });
  secured.post("/api/conversations/:id/turns/:turnId/abort", async (request,reply) => {
    const {id,turnId}=z.object({id:z.string().min(1),turnId:z.string().min(1)}).parse(request.params);
    const result=await deps.service.abortTurn(id,turnId,deps.agent,()=>deps.queue.pauseForAbort(id));
    if(result.body.status==="interrupted")await deps.interactions.refreshQuestions(id,true);
    return reply.code(result.statusCode).send(result.body);
  });


  secured.get("/api/conversations/:id/interactions", async (request,reply) => {
    const {id}=conversationIdParams.parse(request.params);
    if (!load(id)) return reply.code(404).send({error:"conversation_not_found"});
    await deps.interactions.refreshQuestions(id);
    return {interactions:currentInteractions(id)};
  });
  secured.get("/api/conversations/:id/interactions/history",async(request,reply)=>{
    const {id}=conversationIdParams.parse(request.params);
    const conversation=load(id);
    if(!conversation)return reply.code(404).send({error:"conversation_not_found"});
    const query=z.object({kind:z.enum(["approval","question"]),limit:z.coerce.number().int().min(1).max(100).default(50),before:z.string().min(1).max(512).optional()}).strict().safeParse(request.query);
    if(!query.success)return reply.code(400).send({error:"invalid_query"});
    const {kind,limit,before}=query.data;
    try{
      const items=kind==="approval"
        ? repo.listApprovalHistory(ws,id,limit+1,before).map(a=>approvalDto(a,conversation.executionClosedAt?null:conversation.generation))
        : repo.listQuestionHistory(ws,id,limit+1,before).map(q=>questionDto(q,conversation.executionClosedAt?null:conversation.generation));
      const interactions=items.slice(0,limit);
      return {interactions,nextCursor:items.length>limit?interactions.at(-1)!.id:null};
    }catch(error){
      if(error instanceof Error&&error.message==="invalid_interaction_cursor")return reply.code(400).send({error:error.message});
      throw error;
    }
  });
  secured.post("/api/conversations/:id/interactions/:requestId/resolve",async (request,reply)=>{
    const {id,requestId}=conversationMessageParams.parse(request.params);
    const parsed=resolveSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({error:parsed.error.issues});
    if (!load(id)) return reply.code(404).send({error:"conversation_not_found"});
    const result=await deps.interactions.resolve(id,requestId,parsed.data);
    return reply.code(result.statusCode).send(result.body);
  });
}
