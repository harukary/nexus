import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {AutomationEvent,AutomationEventType} from "./types.js";
import {botThreadAttentionSql,hasPendingThreadWork,recoveryRequiredSql,runtimeInputReadySql} from "./conversation-work.js";
import type {BotHomeSeed,BotRole} from "../bots/types.js";
import {recordBotTurnWake} from "./bot-repository.js";
import {captureAgentSource,continuationExecutionSource,parseAgentSource,type AgentCaller,type AgentOperationSource} from "./automation-provenance.js";
import type { BackendKind, BackendQuestionPrompt } from "../backends/port.js";
import { advanceTurnMetadata, type TurnMetadata, type TurnMetadataFact } from "../conversations/turn-metadata.js";
import type { TurnHandoff } from "../conversations/handoff.js";
import { ArtifactRepository } from "./artifact-repository.js";
import type {InvocationRef} from "../context/invocation-catalog.js";
import {readTimelinePage,readTimelineWork,searchTimelineMessages,type TimelineCursor,type TimelineScope} from "./conversation-timeline.js";
import {
  classifyActivity, readConversationPage, readNavigationPage, readPageSummaries,
  type ConversationPageQuery, type NavigationQuery
} from "./conversation-directory.js";

const INLINE_ARTIFACT_URI_RE = /!?\[[^\]]*\]\(nexus-artifact:(art_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\)/gi;

/** Extracts unique `nexus-artifact:art_<uuid>` IDs outside fenced code blocks and inline code spans. */
export function extractInlineArtifactIds(markdown: string, limit = 20): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  let inFence = false;
  for (const line of lines) {
    if (line.trim().startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const parts = line.split(/(`[^`]*`)/g);
    for (let i = 0; i < parts.length; i += 2) {
      const segment = parts[i] ?? "";
      INLINE_ARTIFACT_URI_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = INLINE_ARTIFACT_URI_RE.exec(segment)) !== null) {
        const id = match[1];
        if (!id || seen.has(id)) continue;
        seen.add(id);
        found.push(id);
        if (found.length >= limit) return found;
      }
    }
  }
  return found;
}

export interface FileRef {
  /** Absence denotes a file for existing stored history. Directories are path-only references. */
  kind?: "file" | "directory";
  rootId: string;
  path: string;
  revision?: string;
  startLine?: number;
  endLine?: number;
}

export interface ConversationInput {
  text:string;
  fileRefs:FileRef[];
  artifactIds:string[];
  invocations?:InvocationRef[];
}

export type ForkBoundary =
  | { kind: "latest"; expectedSeq: number }
  | { kind: "beforeInput"; messageId: number; revision: number }
  | { kind: "afterMessage"; messageId: number; revision: number };

export type ForkIntent =
  | { kind: "fork"; text?: string | undefined }
  | { kind: "edit"; text: string }
  | { kind: "retry" };

export type ForkMode = "native_fork" | "context_handoff" | "fresh";

export interface ConversationRecord {
  workspaceId: string;
  conversationId: string;
  generation: number;
  contextStartGeneration:number;
  nativeSessionUnavailable:boolean;
  executionClosedAt:string|null;
  title: string | null;
  pinned: boolean;
  archivedAt: string | null;
  attrRevision: number;
  executionHeadBackend: BackendKind | null;
  executionHeadSessionId: string | null;
  executionHeadGeneration: number;
  parentConversationId: string | null;
  parentGeneration: number | null;
  forkBoundaryKind: ForkBoundary["kind"] | null;
  forkBoundaryMessageId: number | null;
  forkBoundaryRevision: number | null;
  forkIntent: ForkIntent["kind"] | null;
  forkMode: ForkMode | null;
  handoffMeta: Record<string, unknown> | null;
  botId: string | null;
  botRole: BotRole | null;
  createdAt: string;
  updatedAt: string;
}

export interface ForkResult {
  conversation: ConversationRecord;
  copiedMessageCount: number;
  retryText: string | null;
  /** Exact original input for retry/edit, including inherited references. */
  sourceInput?: ConversationInput & {sourceWorkTarget:SourceWorkTarget|null};
  replayed: boolean;
  agentSource?:AgentOperationSource;
}

export interface BranchSummary {
  conversationId: string;
  title: string | null;
  parentConversationId: string | null;
  forkMode: ForkMode | null;
  forkIntent: ForkIntent["kind"] | null;
  forkBoundaryKind: ForkBoundary["kind"] | null;
  forkBoundaryMessageId: number | null;
  handoffMeta: Record<string, unknown> | null;
  relation: "parent" | "self" | "sibling" | "child";
  createdAt: string;
  updatedAt: string;
}

export interface ConversationMessage extends ConversationInput {
  messageId: number;
  conversationId: string;
  generation: number;
  turnId: string | null;
  /** Original execution provenance, including for inherited history. Never used as child execution authority. */
  execution?: { backendKind: BackendKind | null; backendSessionId: string; turnId: string | null; itemId: string | null;
    requestedModel?:string;requestedEffort?:string;metadata?:TurnMetadata };
  direction: "inbound" | "outbound";
  kind: string;
  phase: string;
  mediaUrls: string[];
  sourceConversationId: string | null;
  sourceMessageId: number | null;
  sourceWorkTarget: SourceWorkTarget | null;
  committedSeq: number | null;
  /** Latest conversation event seq observed strictly before this inbound input was accepted. */
  inputBoundarySeq: number | null;
  automated?: AutomatedInputKind;
  /** Part of a Bot Home's <no_reply/>: history only, never unread or pushed. */
  silent?: boolean;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

/** Inputs the Host wrote itself. Clients present them apart from what the user said. */
export type AutomatedInputKind = "bot_wake" | "automation" | "task" | "goal" | "heartbeat";

export type SourceWorkTarget =
  | { projectId: string; workingDir: string; checkoutRoot?: string }
  | { projectId: null; workingDir: string; checkoutRoot?: never };

export interface ForkRequestRecord {
  requestHash: string;
  childConversationId: string;
}

export type RegenerateInputResolution =
  | { status: "ok"; userMessage: ConversationMessage }
  | { status: "ambiguous"; candidates: ConversationMessage[] };

export { classifyActivity };
export type { ActivityBucket } from "./conversation-directory.js";

export interface ActivityConversations {
  needsAttention: ConversationRecord[];
  running: ConversationRecord[];
  unread: ConversationRecord[];
  totals: { needsAttention: number; running: number; unread: number };
}

export interface ConversationApprovalRecord {
  requestKey: string;
  threadId: string;
  turnId: string;
  backendKind: BackendKind;
  method: string;
  payloadJson: string;
  status: string;
  attemptedDecision: "accept" | "decline" | null;
  createdAt: string;
  resolvedAt: string | null;
  generation: number;
}

export interface ConversationTurn {
  conversationId: string;
  generation: number;
  backendKind: BackendKind;
  backendSessionId: string;
  turnId: string;
  status: "running" | "completed" | "failed" | "interrupted" | "unknown";
  updatedAt: string;
  requestedModel: string | null;
  requestedEffort: string | null;
  metadata: TurnMetadata | null;
  workTarget: SourceWorkTarget | null;
  handoff: TurnHandoff | null;
}

export type ConversationSendStatus = "reserved" | "accepted" | "uncertain" | "rejected";

export interface ConversationSendRequest {
  conversationId: string;
  actorId: string;
  requestId: string;
  requestHash: string;
  generation: number;
  status: ConversationSendStatus;
  backendKind: BackendKind | null;
  backendSessionId: string | null;
  turnId: string | null;
  mode: "start" | "steer" | null;
}

type SendIdentity = {workspaceId:string;conversationId:string;actorId:string;requestId:string};
type PendingSendInput = ConversationInput;

export interface ConversationEvent {
  seq: number;
  conversationId: string;
  type: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface ConversationAiOverride {
  backendKind: BackendKind | null;
  model: string | null;
  reasoningEffort: string | null;
  revision: number;
}

const query = (...parts: string[]): string => parts.join(" ");

const UNCOMMITTED_PHASES = new Set(["delta", "streaming", "partial"]);
const STREAMING_PHASES = new Set(["delta", "streaming"]);
/** A Bot Home answers with exactly this when nothing is worth the person's attention. */
export const BOT_NO_REPLY = "<no_reply/>";
export const MAX_TRANSIENT_SYNC_EVENTS = 512;

/** Streaming fragments are never part of a stable fork/handoff prefix. */
export function isCommittedPhase(phase: string): boolean {
  return !UNCOMMITTED_PHASES.has(phase);
}

const TURN_COLUMNS = "conversation_id AS conversationId, generation, backend_kind AS backendKind, backend_session_id AS backendSessionId, turn_id AS turnId, status, updated_at AS updatedAt, requested_model AS requestedModel, requested_effort AS requestedEffort, metadata_json AS metadataJson, work_target_json AS workTargetJson, handoff_json AS handoffJson";

type TurnRow = Omit<ConversationTurn,"metadata"|"workTarget"|"handoff"> & {
  metadataJson:string|null;workTargetJson:string|null;handoffJson:string|null;
};

function mapTurn({metadataJson,workTargetJson,handoffJson,...turn}:TurnRow):ConversationTurn {
  return {...turn,
    metadata:metadataJson?JSON.parse(metadataJson) as TurnMetadata:null,
    workTarget:workTargetJson?JSON.parse(workTargetJson) as SourceWorkTarget:null,
    handoff:handoffJson?JSON.parse(handoffJson) as TurnHandoff:null
  };
}

const MESSAGE_FROM = "FROM conversation_messages m LEFT JOIN conversation_message_bodies b ON b.id = m.body_id LEFT JOIN conversation_turns t ON t.workspace_id=m.workspace_id AND t.backend_kind=m.backend_kind AND t.backend_session_id=m.backend_session_id AND t.turn_id=m.turn_id";
/** The Host actor recorded in an input's key, with inherited history read from its source message. */
const AUTOMATED_INPUT_ACTORS: ReadonlyArray<[AutomatedInputKind, string]> = [
  ["automation", "legacy:cron"], ["task", "legacy:task"], ["goal", "legacy:goal"], ["heartbeat", "legacy:heartbeat"]
];
const INPUT_KEY = "COALESCE((SELECT source.item_key FROM conversation_messages source WHERE source.id = m.source_message_id), m.item_key)";
const AUTOMATED_INPUT = query(
  "CASE WHEN m.direction <> 'inbound' THEN NULL",
  `WHEN ${INPUT_KEY} LIKE 'input:["bot-wake:%' THEN 'bot_wake'`,
  ...AUTOMATED_INPUT_ACTORS.map(([kind, actor]) =>
    `WHEN ${INPUT_KEY} LIKE 'input:["${actor}",%' OR ${INPUT_KEY} LIKE 'input:${actor}:%' THEN '${kind}'`),
  "END"
);
const MESSAGE_SELECT_COLUMNS = query(
  "m.id, m.conversation_id AS conversationId, m.generation, m.turn_id AS nativeTurnId,",
  "CASE WHEN m.source_conversation_id IS NULL THEN m.turn_id END AS turnId,",
  "m.backend_kind AS backendKind, m.backend_session_id AS backendSessionId, m.native_item_id AS nativeItemId,",
  "t.requested_model AS requestedModel, t.requested_effort AS requestedEffort, t.metadata_json AS executionMetadataJson,",
  "m.direction, m.kind, m.phase, m.silent, COALESCE(b.text, m.draft_text) AS text,",
  "COALESCE(b.media_urls_json, m.draft_media_urls_json) AS mediaUrlsJson, m.revision, m.file_refs_json AS fileRefsJson, m.invocations_json AS invocationsJson,",
  "(SELECT json_group_array(artifact_id) FROM (SELECT artifact_id FROM conversation_message_artifacts WHERE message_id = m.id ORDER BY position)) AS artifactIdsJson,",
  "m.source_conversation_id AS sourceConversationId, m.source_message_id AS sourceMessageId,",
  "m.source_work_target_json AS sourceWorkTargetJson, m.committed_seq AS committedSeq,",
  "m.input_boundary_seq AS inputBoundarySeq, m.created_at AS createdAt, m.updated_at AS updatedAt,",
  AUTOMATED_INPUT, "AS automated"
);

function readMediaUrls(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((url): url is string => typeof url === "string" && /^https:\/\//i.test(url)) : [];
  } catch { return []; }
}

export function computeForkRequestHash(input: {
  sourceGeneration: number;
  boundary: ForkBoundary;
  intent: ForkIntent;
  aiSettings?: { backendKind: BackendKind | null; model: string | null; reasoningEffort: string | null };
  fileRefs?: FileRef[];
  artifactIds?: string[];
  invocations?:InvocationRef[];
  target?: {rootId:string;workingDirectory?:string};
  cwd?: string;
  caller?:AgentCaller;
}): string {
  return createHash("sha256")
    .update(JSON.stringify({
      sourceGeneration: input.sourceGeneration,
      boundary: input.boundary,
      intent: input.intent,
      aiSettings: input.aiSettings ?? null,
      fileRefs: input.fileRefs ?? [],
      artifactIds: input.artifactIds ?? [],
      ...(input.invocations!==undefined?{invocations:input.invocations}:{}),
      ...(input.target?{target:input.target}:{}),
      ...(input.cwd!==undefined?{cwd:input.cwd}:{}),
      ...(input.caller?{caller:input.caller}:{})
    }))
    .digest("hex");
}

export class ConversationRepository {
  constructor(private readonly db: DatabaseSync,private readonly enqueueAutomationEvent?:(event:AutomationEvent)=>void) {}

  /** Observes terminal turns. It must not write to the database. */
  onTurnTerminal?:(workspaceId:string,conversationId:string)=>void;

  private transaction<T>(operation: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  ensure(workspaceId: string, conversationId: string): ConversationRecord {
    this.db.prepare("INSERT OR IGNORE INTO conversations(workspace_id, conversation_id) VALUES (?, ?)").run(workspaceId, conversationId);
    return this.get(workspaceId, conversationId)!;
  }

  captureAgentSource(workspaceId:string,caller:AgentCaller):AgentOperationSource{
    return captureAgentSource(this.db,workspaceId,caller);
  }

  private emitThreadCreated(input:{workspaceId:string;conversationId:string;boundarySeq:number;workTarget?:SourceWorkTarget;
    aiSettings?:Omit<ConversationAiOverride,"revision">;backendSessionId?:string}):void{
    this.enqueueAutomationEvent?.({
      id:createHash("sha256").update(JSON.stringify([input.workspaceId,"thread.created",input.conversationId])).digest("hex"),
      type:"thread.created",workspaceId:input.workspaceId,conversationId:input.conversationId,generation:0,occurredAtMs:Date.now(),
      backend:input.aiSettings?.backendKind??null,backendSessionId:input.backendSessionId??null,turnId:null,origin:"human",automationRunId:null,
      inputMessageId:null,boundarySeq:input.boundarySeq,model:null,requestedModel:input.aiSettings?.model??null,
      reasoningEffort:input.aiSettings?.reasoningEffort??null,workTarget:input.workTarget??null
    });
  }

  getCreationReceipt(workspaceId:string,actorId:string,requestId:string,hash?:string):string|null {
    const row=this.db.prepare("SELECT conversation_id AS id,request_hash AS hash FROM conversation_create_requests WHERE workspace_id=? AND actor_id=? AND request_id=?")
      .get(workspaceId,actorId,requestId) as {id:string;hash:string}|undefined;
    if(row&&hash!==undefined&&row.hash!==hash)throw new Error("client_request_id_conflict");
    return row?.id??null;
  }

  /** Explicit creation owns the initial settings, target and creation event.
   * Low-level ensure/binding calls have no authenticated creation origin. */
  createThread(input:{workspaceId:string;conversationId:string;workTarget?:SourceWorkTarget;title?:string;
    aiSettings?:{backendKind:BackendKind|null;model:string|null;reasoningEffort:string|null};origin:"human"|"system";caller?:AgentCaller;request?:{actorId:string;id:string;hash:string};archiveSource?:{conversationId:string;expectedRevision:number};
    bot?:{id:string;role:BotRole}}):ConversationRecord{
    return this.transaction(()=>{
      const {workspaceId,conversationId,workTarget,title,aiSettings,origin,request}=input;
      if(request){
        const existing=this.getCreationReceipt(workspaceId,request.actorId,request.id,request.hash);
        if(existing){
          const row=this.get(workspaceId,existing);
          if(!row)throw new Error("conversation_not_found");
          return row;
        }
        this.db.prepare("INSERT INTO conversation_create_requests(workspace_id,actor_id,request_id,request_hash,conversation_id) VALUES(?,?,?,?,?)")
          .run(workspaceId,request.actorId,request.id,request.hash,conversationId);
      }
      const agentSource=input.caller?this.captureAgentSource(workspaceId,input.caller):null;
      this.db.prepare("INSERT INTO conversations(workspace_id,conversation_id,unassigned_cwd,title,attr_revision,creation_agent_source_json) VALUES(?,?,?,?,?,?)")
        .run(workspaceId,conversationId,workTarget?.projectId===null?workTarget.workingDir:null,title??null,title?1:0,agentSource?JSON.stringify(agentSource):null);
      if(workTarget?.projectId)this.db.prepare(`INSERT INTO conversation_project_bindings(workspace_id,conversation_id,project_id,working_dir,checkout_root)
        VALUES(?,?,?,?,?)`).run(workspaceId,conversationId,workTarget.projectId,workTarget.workingDir,workTarget.checkoutRoot??null);
      if(aiSettings)this.db.prepare(`INSERT INTO conversation_ai_settings(workspace_id,conversation_id,backend_kind,model,reasoning_effort,revision)
        VALUES(?,?,?,?,?,1)`).run(workspaceId,conversationId,aiSettings.backendKind,aiSettings.model,aiSettings.reasoningEffort);
      if(input.bot)this.assignBot(workspaceId,conversationId,input.bot);
      const boundarySeq=this.insertEvent(workspaceId,conversationId,"conversation.created",{});
      // The fresh creation receipt and the ordinary Archive decision commit
      // together. A replay returns above, without repeating source archival.
      if(input.archiveSource){
        const source=this.get(workspaceId,input.archiveSource.conversationId);
        if(source&&!source.archivedAt)this.archiveReplacedThread(workspaceId,source,conversationId,input.archiveSource.expectedRevision);
      }
      if(origin==="human"&&!agentSource)this.emitThreadCreated({workspaceId,conversationId,boundarySeq,
        ...(workTarget?{workTarget}:{}),...(aiSettings?{aiSettings}:{})});
      return this.get(workspaceId,conversationId)!;
    });
  }

  /** Archive a Thread that a new one replaces and move its Pin. Unfinished work,
   * a linked schedule or a concurrent attribute change keeps it as it was. */
  private archiveReplacedThread(workspaceId:string,source:ConversationRecord,childId:string,expectedRevision:number):void{
    try{
      this.patchAttributesWithinTransaction({workspaceId,conversationId:source.conversationId,expectedRevision,
        archived:true,...(source.pinned?{pinned:false}:{})});
    }catch(error){
      if(!(error instanceof Error)||!["conversation_attr_revision_conflict","conversation_has_pending_work","conversation_has_linked_schedule"].includes(error.message))throw error;
      return;
    }
    if(source.pinned)this.db.prepare("UPDATE conversations SET pinned = 1 WHERE workspace_id = ? AND conversation_id = ?")
      .run(workspaceId,childId);
  }

  assignBot(workspaceId:string,conversationId:string,bot:{id:string;role:BotRole}):void {
    const changed=this.db.prepare("UPDATE conversations SET bot_id=?,bot_role=? WHERE workspace_id=? AND conversation_id=?")
      .run(bot.id,bot.role,workspaceId,conversationId);
    if(changed.changes!==1)throw new Error("conversation_not_found");
  }

  private isCurrentBotHome(workspaceId:string,conversationId:string):boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM bots WHERE workspace_id=? AND home_conversation_id=? AND status<>'deleted'")
      .get(workspaceId,conversationId));
  }

  /** Point a Bot at a fresh Home and archive the previous one in one transaction.
   * Schedules follow the new Home; unfinished work on the old one rejects the reset. */
  replaceBotHome(input:{workspaceId:string;botId:string;previousId:string;conversationId:string;title:string;seed:BotHomeSeed}):ConversationRecord{
    return this.transaction(()=>{
      const {workspaceId,botId,previousId,conversationId}=input;
      const previous=this.get(workspaceId,previousId);
      this.db.prepare("INSERT INTO conversations(workspace_id,conversation_id,title,attr_revision,bot_id,bot_role) VALUES(?,?,?,1,?,'home')")
        .run(workspaceId,conversationId,input.title,botId);
      this.db.prepare(`INSERT INTO conversation_ai_settings(workspace_id,conversation_id,backend_kind,model,reasoning_effort,revision)
        SELECT workspace_id,?,backend_kind,model,reasoning_effort,1 FROM conversation_ai_settings WHERE workspace_id=? AND conversation_id=?`)
        .run(conversationId,workspaceId,previousId);
      this.insertEvent(workspaceId,conversationId,"conversation.created",{});
      const moved=this.db.prepare(`UPDATE bots SET home_conversation_id=?,home_seed_json=?,revision=revision+1,updated_at=CURRENT_TIMESTAMP
        WHERE workspace_id=? AND id=? AND home_conversation_id=?`)
        .run(conversationId,JSON.stringify(input.seed),workspaceId,botId,previousId);
      if(moved.changes!==1)throw new Error("bot_revision_conflict");
      for(const table of ["cron_jobs","heartbeat_settings"]){
        this.db.prepare(`UPDATE ${table} SET conversation_id=? WHERE workspace_id=? AND conversation_id=?`)
          .run(conversationId,workspaceId,previousId);
      }
      // Idle observations describe the old Thread's activity and are not carried over.
      this.db.prepare("DELETE FROM automation_idle_candidates WHERE workspace_id=? AND conversation_id=?").run(workspaceId,previousId);
      if(previous&&!previous.archivedAt){
        this.patchAttributesWithinTransaction({workspaceId,conversationId:previousId,expectedRevision:previous.attrRevision,
          archived:true,...(previous.pinned?{pinned:false}:{})});
        if(previous.pinned)this.db.prepare("UPDATE conversations SET pinned=1 WHERE workspace_id=? AND conversation_id=?")
          .run(workspaceId,conversationId);
      }
      return this.get(workspaceId,conversationId)!;
    });
  }

  getUnassignedCwd(workspaceId:string,conversationId:string):string|null {
    const row=this.db.prepare("SELECT unassigned_cwd AS cwd FROM conversations WHERE workspace_id=? AND conversation_id=?")
      .get(workspaceId,conversationId) as {cwd:string|null}|undefined;
    return row?.cwd??null;
  }

  private mapConversation(row: Record<string, unknown>): ConversationRecord {
    let handoffMeta: Record<string, unknown> | null = null;
    if (typeof row.handoffMetaJson === "string" && row.handoffMetaJson.length > 0) {
      try {
        handoffMeta = JSON.parse(row.handoffMetaJson) as Record<string, unknown>;
      } catch {
        handoffMeta = null;
      }
    }
    return {
      workspaceId: String(row.workspaceId),
      conversationId: String(row.conversationId),
      generation: Number(row.generation ?? 0),
      contextStartGeneration:Number(row.contextStartGeneration??row.generation??0),
      nativeSessionUnavailable:Boolean(Number(row.nativeSessionUnavailable??0)),
      executionClosedAt:row.executionClosedAt!=null?String(row.executionClosedAt):null,
      title: row.title != null ? String(row.title) : null,
      pinned: Boolean(Number(row.pinned ?? 0)),
      archivedAt: row.archivedAt != null ? String(row.archivedAt) : null,
      attrRevision: Number(row.attrRevision ?? 0),
      executionHeadBackend: row.executionHeadBackend != null ? (String(row.executionHeadBackend) as BackendKind) : null,
      executionHeadSessionId: row.executionHeadSessionId != null ? String(row.executionHeadSessionId) : null,
      executionHeadGeneration: Number(row.executionHeadGeneration ?? 0),
      parentConversationId: row.parentConversationId != null ? String(row.parentConversationId) : null,
      parentGeneration: row.parentGeneration != null ? Number(row.parentGeneration) : null,
      forkBoundaryKind: row.forkBoundaryKind != null ? (String(row.forkBoundaryKind) as ForkBoundary["kind"]) : null,
      forkBoundaryMessageId: row.forkBoundaryMessageId != null ? Number(row.forkBoundaryMessageId) : null,
      forkBoundaryRevision: row.forkBoundaryRevision != null ? Number(row.forkBoundaryRevision) : null,
      forkIntent: row.forkIntent != null ? (String(row.forkIntent) as ForkIntent["kind"]) : null,
      forkMode: row.forkMode != null ? (String(row.forkMode) as ForkMode) : null,
      handoffMeta,
      botId: row.botId != null ? String(row.botId) : null,
      botRole: row.botRole != null ? (String(row.botRole) as BotRole) : null,
      createdAt: String(row.createdAt),
      updatedAt: String(row.updatedAt)
    };
  }

  private readonly conversationSelectColumns = query(
    "workspace_id AS workspaceId, conversation_id AS conversationId, generation,",
    "context_start_generation AS contextStartGeneration, native_session_unavailable AS nativeSessionUnavailable, execution_closed_at AS executionClosedAt,",
    "title, pinned, archived_at AS archivedAt, attr_revision AS attrRevision,",
    "execution_head_backend AS executionHeadBackend,",
    "execution_head_session_id AS executionHeadSessionId,",
    "execution_head_generation AS executionHeadGeneration,",
    "parent_conversation_id AS parentConversationId,",
    "parent_generation AS parentGeneration,",
    "fork_boundary_kind AS forkBoundaryKind,",
    "fork_boundary_message_id AS forkBoundaryMessageId,",
    "fork_boundary_revision AS forkBoundaryRevision,",
    "fork_intent AS forkIntent, fork_mode AS forkMode,",
    "handoff_meta_json AS handoffMetaJson,",
    "bot_id AS botId, bot_role AS botRole,",
    "created_at AS createdAt, updated_at AS updatedAt"
  );

  get(workspaceId: string, conversationId: string): ConversationRecord | null {
    const row = this.db.prepare(query(
      "SELECT", this.conversationSelectColumns,
      "FROM conversations WHERE workspace_id = ? AND conversation_id = ?"
    )).get(workspaceId, conversationId) as Record<string, unknown> | undefined;
    return row ? this.mapConversation(row) : null;
  }

  list(workspaceId: string, limit: number, before?: string): ConversationRecord[] {
    const rows = this.db.prepare(query(
      "SELECT", this.conversationSelectColumns,
      "FROM conversations WHERE workspace_id = ?",
      before ? "AND conversation_id < ? " : "",
      "ORDER BY updated_at DESC, conversation_id DESC LIMIT ?"
    )).all(workspaceId, ...(before ? [before] : []), limit) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapConversation(row));
  }

  listFiltered(input: ConversationPageQuery) {
    return readConversationPage(this.db, input, row => this.mapConversation(row));
  }

  summarizePage(workspaceId: string, ids: string[]) {
    return readPageSummaries(this.db, workspaceId, ids);
  }

  listNavigation(input: NavigationQuery) {
    return readNavigationPage(this.db, input);
  }

  // Check actual persisted resources, not the bounded activity projection used by clients.
  private assertArchivable(workspaceId: string, conversationId: string): void {
    const params = {workspaceId, conversationId};
    if (hasPendingThreadWork(this.db,workspaceId,conversationId)) throw new Error("conversation_has_pending_work");

    const schedule = this.db.prepare(`
      SELECT 1 FROM cron_jobs WHERE workspace_id = @workspaceId AND conversation_id = @conversationId
      UNION ALL
      SELECT 1 FROM heartbeat_settings
        WHERE workspace_id = @workspaceId AND conversation_id = @conversationId AND enabled = 1
      LIMIT 1
    `).get(params);
    if (schedule) throw new Error("conversation_has_linked_schedule");

    // A Bot's current Home is replaced by Home reset, not archived. An
    // abandoned (execution-closed) Home may be archived so it can be reset.
    if (this.isCurrentBotHome(workspaceId,conversationId) && !this.get(workspaceId,conversationId)?.executionClosedAt) {
      throw new Error("bot_home_managed");
    }
  }

  isDeleted(workspaceId: string, conversationId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM deleted_conversations WHERE workspace_id = ? AND conversation_id = ?").get(workspaceId, conversationId));
  }

  workTargetError(workspaceId: string, conversationId: string): "conversation_not_found" | "conversation_archived" | "conversation_execution_closed" | "conversation_recovery_required" | null {
    if (this.isDeleted(workspaceId, conversationId)) return "conversation_not_found";
    const thread=this.get(workspaceId,conversationId);
    if(thread?.archivedAt)return "conversation_archived";
    if(thread?.executionClosedAt)return "conversation_execution_closed";
    if(thread&&this.requiresRecovery(workspaceId,conversationId))return "conversation_recovery_required";
    return null;
  }

  assertDeletable(workspaceId: string, conversationId: string, expectedRevision: number): void {
    const current = this.get(workspaceId, conversationId);
    if (!current) throw new Error("conversation_not_found");
    if (conversationId.startsWith("system:")) throw new Error("conversation_system_managed");
    if (current.attrRevision !== expectedRevision) throw new Error("conversation_attr_revision_conflict");
    if (this.isCurrentBotHome(workspaceId, conversationId)) throw new Error("bot_home_managed");
    this.assertArchivable(workspaceId, conversationId);
  }

  /** Delete only this logical Thread; native sessions, files and separate completed run history are untouched. */
  delete(workspaceId: string, conversationId: string, expectedRevision: number): string[] {
    return this.transaction(() => {
      this.assertDeletable(workspaceId, conversationId, expectedRevision);
      const params = {workspaceId, conversationId};
      const bodies = this.db.prepare(`
        SELECT body_id AS id FROM conversation_messages WHERE workspace_id = @workspaceId AND conversation_id = @conversationId AND body_id IS NOT NULL
        UNION SELECT body_id AS id FROM conversation_message_snapshots WHERE workspace_id = @workspaceId AND conversation_id = @conversationId
      `).all(params).map(row => Number(row.id));
      const artifacts = this.db.prepare(`
        SELECT a.id FROM artifacts a WHERE a.workspace_id = @workspaceId AND a.conversation_id = @conversationId
        UNION SELECT r.artifact_id AS id FROM conversation_message_artifacts r
          JOIN conversation_messages m ON m.id = r.message_id WHERE m.workspace_id = @workspaceId AND m.conversation_id = @conversationId
        UNION SELECT artifact_id AS id FROM conversation_send_request_artifacts WHERE workspace_id=@workspaceId AND conversation_id=@conversationId
        UNION SELECT artifact_id AS id FROM conversation_fork_input_artifacts WHERE workspace_id=@workspaceId AND conversation_id=@conversationId
      `).all(params).map(row => String(row.id));

      this.db.prepare(`DELETE FROM pending_approvals AS a WHERE a.workspace_id = @workspaceId
        AND EXISTS (SELECT 1 FROM conversation_turns t WHERE t.workspace_id = a.workspace_id
          AND t.conversation_id = @conversationId AND t.backend_kind = a.backend_kind
          AND t.backend_session_id = a.thread_id AND t.turn_id = a.turn_id)`).run(params);
      for (const table of [
        "conversation_message_snapshots", "conversation_messages", "conversation_events",
        "conversation_send_requests", "conversation_question_progress",
        "conversation_backend_sessions", "conversation_ai_settings", "conversation_project_bindings",
        "conversation_host_bindings",
        "conversation_inputs"
      ]) {
        this.db.prepare(`DELETE FROM ${table} WHERE workspace_id = ? AND conversation_id = ?`).run(workspaceId, conversationId);
      }
      // An incoming fork request is retained: a retry must not recreate a deleted child.
      this.db.prepare("DELETE FROM conversation_fork_requests WHERE workspace_id = ? AND source_conversation_id = ?").run(workspaceId, conversationId);
      this.db.prepare("DELETE FROM conversation_native_fork_attempts WHERE workspace_id = ? AND source_conversation_id = ?").run(workspaceId, conversationId);
      this.db.prepare("INSERT INTO deleted_conversations(workspace_id, conversation_id) VALUES (?, ?)").run(workspaceId, conversationId);
      this.db.prepare("DELETE FROM conversations WHERE workspace_id = ? AND conversation_id = ?").run(workspaceId, conversationId);

      // Historical native execution facts remain while any descendant membership refers to them.
      // A deleted owner can no longer receive events or accept execution operations.
      this.db.prepare(`DELETE FROM conversation_turns AS t WHERE t.workspace_id=?
        AND EXISTS (SELECT 1 FROM deleted_conversations d WHERE d.workspace_id=t.workspace_id AND d.conversation_id=t.conversation_id)
        AND NOT EXISTS (SELECT 1 FROM conversation_messages m WHERE m.workspace_id=t.workspace_id
          AND m.backend_kind=t.backend_kind AND m.backend_session_id=t.backend_session_id AND m.turn_id=t.turn_id)`).run(workspaceId);

      this.db.prepare(`DELETE FROM conversation_message_bodies AS b WHERE b.id IN (SELECT value FROM json_each(?))
        AND NOT EXISTS (SELECT 1 FROM conversation_messages m WHERE m.body_id = b.id)
        AND NOT EXISTS (SELECT 1 FROM conversation_message_snapshots s WHERE s.body_id = b.id)`).run(JSON.stringify(bodies));
      // An upload from a still-existing owner is eligible for the normal draft expiration instead.
      return this.db.prepare(`DELETE FROM artifacts AS a WHERE a.id IN (SELECT value FROM json_each(?))
        AND EXISTS (SELECT 1 FROM deleted_conversations d WHERE d.workspace_id = a.workspace_id AND d.conversation_id = a.conversation_id)
        AND NOT EXISTS (SELECT 1 FROM conversation_message_artifacts r WHERE r.artifact_id = a.id)
        AND NOT EXISTS (SELECT 1 FROM conversation_send_request_artifacts r WHERE r.artifact_id = a.id)
        AND NOT EXISTS (SELECT 1 FROM conversation_fork_input_artifacts r WHERE r.artifact_id = a.id)
        AND NOT EXISTS (SELECT 1 FROM conversation_queue_artifacts r WHERE r.artifact_id=a.id)
        RETURNING storage_key AS storageKey`).all(JSON.stringify(artifacts)).map(row => String(row.storageKey));
    });
  }

  patchAttributes(input: {
    workspaceId: string;
    conversationId: string;
    expectedRevision: number;
    title?: string | null;
    pinned?: boolean;
    archived?: boolean;
    abandonExecution?:boolean;
  }): ConversationRecord {
    return this.transaction(() => this.patchAttributesWithinTransaction(input));
  }

  private patchAttributesWithinTransaction(input:Parameters<ConversationRepository["patchAttributes"]>[0]):ConversationRecord{
      const current = this.get(input.workspaceId, input.conversationId);
      if (!current) throw new Error("conversation_not_found");
      if (current.attrRevision !== input.expectedRevision) {
        throw new Error("conversation_attr_revision_conflict");
      }
      if(input.abandonExecution){
        if(input.archived!==true)throw new Error("invalid_execution_abandonment");
        this.closeExecution(input.workspaceId,input.conversationId);
      }
      if (input.archived === true && (!current.archivedAt||input.abandonExecution)) {
        this.assertArchivable(input.workspaceId, input.conversationId);
      }
      const nextTitle = input.title !== undefined ? (input.title?.trim() || null) : current.title;
      const nextPinned = input.pinned !== undefined ? (input.pinned ? 1 : 0) : (current.pinned ? 1 : 0);
      const nextArchivedAt =
        input.archived === undefined
          ? current.archivedAt
          : input.archived
            ? current.archivedAt ?? new Date().toISOString()
            : null;
      const result = this.db.prepare(query(
        "UPDATE conversations SET title = ?, pinned = ?, archived_at = ?,",
        "attr_revision = attr_revision + 1, updated_at = CURRENT_TIMESTAMP",
        "WHERE workspace_id = ? AND conversation_id = ? AND attr_revision = ?"
      )).run(
        nextTitle,
        nextPinned,
        nextArchivedAt,
        input.workspaceId,
        input.conversationId,
        input.expectedRevision
      );
      if (result.changes !== 1) throw new Error("conversation_attr_revision_conflict");
      this.insertEvent(input.workspaceId, input.conversationId, "conversation.updated", {
        title: nextTitle,
        pinned: Boolean(nextPinned),
        archived: Boolean(nextArchivedAt),
        attrRevision: input.expectedRevision + 1
      });
      return this.get(input.workspaceId, input.conversationId)!;
  }

  getSendRequest(input: {workspaceId: string; conversationId: string; actorId: string; requestId: string}): ConversationSendRequest | null {
    const row = this.db.prepare(query(
      "SELECT conversation_id AS conversationId, actor_id AS actorId, request_id AS requestId,",
      "request_hash AS requestHash, generation, status, backend_kind AS backendKind,",
      "backend_session_id AS backendSessionId, turn_id AS turnId, mode",
      "FROM conversation_send_requests WHERE workspace_id = ? AND conversation_id = ? AND actor_id = ? AND request_id = ?"
    )).get(input.workspaceId, input.conversationId, input.actorId, input.requestId) as ConversationSendRequest | undefined;
    return row ?? null;
  }

  reserveSend(input: SendIdentity & {requestHash:string;input?:PendingSendInput;agentSource?:AgentOperationSource}): ConversationSendRequest {
    return this.transaction(()=>{
      const conversation = this.ensure(input.workspaceId, input.conversationId);
      if (conversation.archivedAt) throw new Error("conversation_archived");
      if(conversation.executionClosedAt)throw new Error("conversation_execution_closed");
      const inserted=this.db.prepare(query(
        "INSERT OR IGNORE INTO conversation_send_requests",
        "(workspace_id, conversation_id, actor_id, request_id, request_hash, generation, status, input_text, input_file_refs_json,input_invocations_json,agent_source_json)",
        "VALUES (?, ?, ?, ?, ?, ?, 'reserved', ?, ?, ?, ?)"
      )).run(input.workspaceId,input.conversationId,input.actorId,input.requestId,input.requestHash,conversation.generation,
        input.input?.text??null,input.input?.fileRefs.length?JSON.stringify(input.input.fileRefs):null,
        input.input?.invocations?.length?JSON.stringify(input.input.invocations):null,input.agentSource?JSON.stringify(input.agentSource):null);
      const row=this.getSendRequest(input)!;
      if(row.requestHash!==input.requestHash)throw new Error("client_request_id_conflict");
      if(inserted.changes===1 && input.input) {
        const attach=this.db.prepare(`INSERT INTO conversation_send_request_artifacts(workspace_id,conversation_id,actor_id,request_id,artifact_id,position)
          SELECT ?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM artifacts WHERE id=? AND workspace_id=?)`);
        for(const [position,id] of [...new Set(input.input.artifactIds)].entries()){
          if(attach.run(input.workspaceId,input.conversationId,input.actorId,input.requestId,id,position,id,input.workspaceId).changes!==1)
            throw new Error("artifact_not_found");
        }
      }
      return row;
    });
  }

  /** Persist the exact verified references before any native dispatch can become uncertain. */
  updateReservedSendReferences(input:SendIdentity,fileRefs:FileRef[],workTarget?:SourceWorkTarget):void {
    const changed=this.db.prepare("UPDATE conversation_send_requests SET input_file_refs_json=?,input_work_target_json=? WHERE workspace_id=? AND conversation_id=? AND actor_id=? AND request_id=? AND status='reserved'")
      .run(fileRefs.length?JSON.stringify(fileRefs):null,workTarget?JSON.stringify(workTarget):null,input.workspaceId,input.conversationId,input.actorId,input.requestId);
    if(changed.changes!==1)throw new Error("send_reservation_conflict");
  }

  /** An uncertain receipt or unknown turn blocks new dispatches, regardless of client or automation. */
  requiresRecovery(workspaceId:string,conversationId:string):boolean {
    return Boolean(this.db.prepare(`SELECT 1 WHERE ${recoveryRequiredSql("?","?")}`).get(workspaceId,conversationId));
  }

  /** Advisory retry gate; canonical send still owns the final native admission. */
  canAttemptRuntimeInput(input:SendIdentity):boolean {
    return Boolean(this.db.prepare(`SELECT 1 WHERE ${runtimeInputReadySql("@workspaceId","@conversationId","@actorId","@requestId")}`).get(input));
  }

  markNativeSessionUnavailable(workspaceId:string,conversationId:string,generation:number):void {
    this.transaction(()=>{
      const changed=this.db.prepare("UPDATE conversations SET native_session_unavailable=1,updated_at=CURRENT_TIMESTAMP WHERE workspace_id=? AND conversation_id=? AND generation=? AND native_session_unavailable=0")
        .run(workspaceId,conversationId,generation);
      if(changed.changes===1)this.insertEvent(workspaceId,conversationId,"conversation.recovery_required",{});
    });
  }

  releaseUnsentSend(input: SendIdentity): void {
    this.db.prepare("DELETE FROM conversation_send_requests WHERE workspace_id = ? AND conversation_id = ? AND actor_id = ? AND request_id = ? AND status = 'reserved'")
      .run(input.workspaceId, input.conversationId, input.actorId, input.requestId);
  }

  private clearPendingSendInput(input:SendIdentity):void {
    this.db.prepare("DELETE FROM conversation_send_request_artifacts WHERE workspace_id=? AND conversation_id=? AND actor_id=? AND request_id=?")
      .run(input.workspaceId,input.conversationId,input.actorId,input.requestId);
    this.db.prepare("UPDATE conversation_send_requests SET input_text=NULL,input_file_refs_json=NULL,input_work_target_json=NULL,input_invocations_json=NULL WHERE workspace_id=? AND conversation_id=? AND actor_id=? AND request_id=?")
      .run(input.workspaceId,input.conversationId,input.actorId,input.requestId);
  }

  /** Preserve an unconfirmed original input, without treating it as an accepted native message. */
  markSendUncertain(input: SendIdentity): void {
    this.transaction(()=>{
      const row=this.db.prepare(`SELECT generation,input_text AS text,input_file_refs_json AS fileRefsJson,input_work_target_json AS workTargetJson,input_invocations_json AS invocationsJson FROM conversation_send_requests
        WHERE workspace_id=? AND conversation_id=? AND actor_id=? AND request_id=? AND status='reserved'`)
        .get(input.workspaceId,input.conversationId,input.actorId,input.requestId) as {generation:number;text:string|null;fileRefsJson:string|null;workTargetJson:string|null;invocationsJson:string|null}|undefined;
      if(!row)return;
      this.db.prepare("UPDATE conversation_send_requests SET status='uncertain',updated_at=CURRENT_TIMESTAMP WHERE workspace_id=? AND conversation_id=? AND actor_id=? AND request_id=?")
        .run(input.workspaceId,input.conversationId,input.actorId,input.requestId);
      if(row.text!==null && this.get(input.workspaceId,input.conversationId)){
        const artifactIds=this.db.prepare("SELECT artifact_id AS id FROM conversation_send_request_artifacts WHERE workspace_id=? AND conversation_id=? AND actor_id=? AND request_id=? ORDER BY position")
          .all(input.workspaceId,input.conversationId,input.actorId,input.requestId).map(r=>String(r.id));
        const itemKey="input:"+JSON.stringify([input.actorId,input.requestId]);
        const message=this.putMessageInTransaction({...input,generation:row.generation,backendKind:null,backendSessionId:null,turnId:null,
          itemKey,direction:"inbound",kind:"user",phase:"unconfirmed",text:row.text,mediaUrls:[],
          fileRefs:row.fileRefsJson?JSON.parse(row.fileRefsJson) as FileRef[]:[],artifactIds,
          ...(row.invocationsJson?{invocations:JSON.parse(row.invocationsJson) as InvocationRef[]}:{}),
          ...(row.workTargetJson?{sourceWorkTarget:JSON.parse(row.workTargetJson) as SourceWorkTarget}:{})});
        const seq=this.insertEvent(input.workspaceId,input.conversationId,"message.upserted",{messageId:message.messageId,revision:message.revision,phase:"unconfirmed",turnId:null},itemKey);
        if(seq>0)this.commitMessageInTransaction(input.workspaceId,input.conversationId,message.messageId,seq);
        this.clearPendingSendInput(input);
      }
      if(this.get(input.workspaceId,input.conversationId))this.insertEvent(input.workspaceId,input.conversationId,"send.uncertain",{});
    });
  }

  markStaleReservationsUncertain(workspaceId: string): void {
    const rows=this.db.prepare("SELECT conversation_id AS conversationId,actor_id AS actorId,request_id AS requestId FROM conversation_send_requests WHERE workspace_id=? AND status='reserved'")
      .all(workspaceId) as unknown as Array<Omit<SendIdentity,"workspaceId">>;
    for(const row of rows)this.markSendUncertain({workspaceId,...row});
  }

  markStaleQuestionRepliesUncertain(workspaceId: string): void {
    this.db.prepare("UPDATE conversation_question_progress SET status = 'uncertain', revision = revision + 1, updated_at = CURRENT_TIMESTAMP WHERE workspace_id = ? AND status = 'forwarding'").run(workspaceId);
  }

  /** Authority belongs to the accepted input for this turn, never the channel's latest speaker. */
  getTurnActor(input: {
    workspaceId: string; conversationId: string; backendKind: BackendKind; backendSessionId: string; turnId: string;
  }): string | null {
    const row = this.db.prepare(query(
      "SELECT actor_id AS actorId FROM conversation_send_requests AS accepted",
      "WHERE workspace_id = ? AND conversation_id = ? AND backend_kind = ? AND backend_session_id = ?",
      "AND turn_id = ? AND status = 'accepted'",
      "AND EXISTS (SELECT 1 FROM conversation_turns AS turn",
      "JOIN conversations AS current ON current.workspace_id = turn.workspace_id AND current.conversation_id = turn.conversation_id",
      "JOIN conversation_backend_sessions AS session ON session.workspace_id = turn.workspace_id",
      "AND session.conversation_id = turn.conversation_id AND session.backend_kind = turn.backend_kind",
      "AND session.backend_session_id = turn.backend_session_id",
      "WHERE turn.workspace_id = accepted.workspace_id AND turn.conversation_id = accepted.conversation_id",
      "AND turn.backend_kind = accepted.backend_kind AND turn.backend_session_id = accepted.backend_session_id",
      "AND turn.turn_id = accepted.turn_id AND turn.generation = current.generation AND current.execution_closed_at IS NULL)",
      // A newer request may be steering this same native turn before acceptance is confirmed.
      "AND NOT EXISTS (SELECT 1 FROM conversation_send_requests AS pending",
      "WHERE pending.workspace_id = accepted.workspace_id AND pending.conversation_id = accepted.conversation_id",
      "AND pending.generation=accepted.generation AND pending.rowid > accepted.rowid AND pending.status IN ('reserved', 'uncertain'))",
      "ORDER BY rowid DESC LIMIT 1"
    )).get(input.workspaceId, input.conversationId, input.backendKind, input.backendSessionId, input.turnId) as
      { actorId: string } | undefined;
    return row?.actorId ?? null;
  }

  acceptedSend(input: {
    workspaceId: string; conversationId: string; actorId: string; requestId: string;
    origin: string; inputKey: string; text: string; backendKind: BackendKind;
    backendSessionId: string; turnId: string; mode: "start" | "steer";
    requestedModel?: string; requestedEffort?: string;
    workTarget?: SourceWorkTarget; handoff?: TurnHandoff;
    fileRefs?: FileRef[];
    artifactIds?: string[];
    invocations?:InvocationRef[];
  }): ConversationMessage {
    return this.transaction(() => {
      const conversation = this.ensure(input.workspaceId, input.conversationId);
      // Everything committed up to here precedes this input; later outputs never cross this boundary.
      const beforeSeq = this.latestSeq(input.workspaceId, input.conversationId);
      const receipt=this.db.prepare(query(
        "UPDATE conversation_send_requests SET status = 'accepted', generation = ?, backend_kind = ?, backend_session_id = ?,",
        "turn_id = ?, mode = ?, updated_at = CURRENT_TIMESTAMP",
        "WHERE workspace_id = ? AND conversation_id = ? AND actor_id = ? AND request_id = ? AND status = 'reserved' AND generation = ?"
      )).run(conversation.generation, input.backendKind, input.backendSessionId, input.turnId, input.mode,
        input.workspaceId, input.conversationId, input.actorId, input.requestId,conversation.generation);
      if(receipt.changes!==1)throw new Error("send_reservation_conflict");
      // The native receipt and the budget charge share the transaction.
      // Replaying an accepted send, retrying a claim or duplicate terminal
      // events cannot charge another automatic idle turn.
      if(input.actorId==="legacy:goal"&&input.origin==="goal"&&input.mode==="start"){
        this.db.prepare(`UPDATE nexus_goals SET idle_continuation_count=idle_continuation_count+1
          WHERE workspace_id=? AND conversation_id=? AND status='active'
            AND continuation_reason IN ('assistant_final','turn_completed')
            AND ?='goal:'||id||':'||generation||':request:'||continuation_request_id`)
          .run(input.workspaceId,input.conversationId,input.requestId);
      }
      // Publish the backend binding before releasing the conversation send lock.
      // The next distinct first-send must observe this session rather than create another.
      this.db.prepare(query(
        "INSERT INTO conversation_backend_sessions",
        "(workspace_id, conversation_id, backend_kind, backend_session_id, backend_session_directory, updated_at)",
        "VALUES (?, ?, ?, ?, NULL, CURRENT_TIMESTAMP)",
        "ON CONFLICT (workspace_id, conversation_id, backend_kind) DO UPDATE SET",
        "backend_session_directory = CASE",
        "WHEN conversation_backend_sessions.backend_session_id = excluded.backend_session_id",
        "THEN conversation_backend_sessions.backend_session_directory ELSE NULL END,",
        "backend_session_id = excluded.backend_session_id, updated_at = CURRENT_TIMESTAMP"
      )).run(input.workspaceId, input.conversationId, input.backendKind, input.backendSessionId);
      this.db.prepare(query(
        "INSERT INTO conversation_turns",
        "(workspace_id, conversation_id, generation, backend_kind, backend_session_id, turn_id, status, requested_model, requested_effort, work_target_json, handoff_json)",
        "VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?)",
        "ON CONFLICT (workspace_id, backend_kind, backend_session_id, turn_id) DO NOTHING"
      )).run(input.workspaceId, input.conversationId, conversation.generation, input.backendKind, input.backendSessionId, input.turnId,
        input.requestedModel??null,input.requestedEffort??null,input.workTarget?JSON.stringify(input.workTarget):null,input.handoff?JSON.stringify(input.handoff):null);
      const recordedTurn=this.findTurn(input.workspaceId,input.backendKind,input.backendSessionId,input.turnId);
      if(!recordedTurn || recordedTurn.conversationId!==input.conversationId || recordedTurn.generation!==conversation.generation) {
        throw new Error("native_turn_ownership_conflict");
      }
      const message = this.putMessageInTransaction({
        workspaceId: input.workspaceId, conversationId: input.conversationId, generation: conversation.generation,
        backendKind: input.backendKind, backendSessionId: input.backendSessionId, turnId: input.turnId,
        itemKey: "input:"+JSON.stringify([input.actorId,input.requestId]),
        direction: "inbound", kind: "user", phase: "final", text: input.text, mediaUrls: [],
        ...(recordedTurn.workTarget?{sourceWorkTarget:recordedTurn.workTarget}:{}),
        ...(input.fileRefs ? { fileRefs: input.fileRefs } : {}),
        ...(input.artifactIds ? { artifactIds: input.artifactIds } : {}),
        ...(input.invocations?.length?{invocations:input.invocations}:{})
      });
      this.db.prepare(query(
        "UPDATE conversations SET execution_head_backend = ?, execution_head_session_id = ?,",
        "execution_head_generation = ?, updated_at = CURRENT_TIMESTAMP",
        "WHERE workspace_id = ? AND conversation_id = ?"
      )).run(input.backendKind, input.backendSessionId, conversation.generation, input.workspaceId, input.conversationId);
      const seq = this.insertEvent(input.workspaceId, input.conversationId, "message.upserted",
        {messageId: message.messageId, revision: message.revision, turnId: input.turnId, phase: "final"},
        "input:"+JSON.stringify([input.actorId,input.requestId]));
      if (seq > 0) {
        this.db.prepare("UPDATE conversation_messages SET input_boundary_seq = COALESCE(input_boundary_seq, ?) WHERE id = ?")
          .run(beforeSeq, message.messageId);
        this.commitMessageInTransaction(input.workspaceId, input.conversationId, message.messageId, seq);
      }
      const direct=input.origin==="cron"?this.db.prepare("SELECT id FROM cron_runs WHERE workspace_id=? AND request_key=?").get(input.workspaceId,input.inputKey):undefined;
      const ancestor=input.mode==="steer"?this.db.prepare(`SELECT origin,causal_origin AS causalOrigin,automation_run_id AS runId FROM conversation_inputs
        WHERE workspace_id=? AND conversation_id=? AND generation=? AND backend_kind=? AND backend_session_id=? AND turn_id=?
        AND (mode='start' OR automation_run_id IS NOT NULL)
        ORDER BY automation_run_id IS NOT NULL DESC,id LIMIT 1`).get(input.workspaceId,input.conversationId,conversation.generation,input.backendKind,input.backendSessionId,input.turnId):undefined;
      const continuation=continuationExecutionSource(this.db,input);
      const agentSource=parseAgentSource(this.db.prepare("SELECT agent_source_json AS agentSource FROM conversation_send_requests WHERE workspace_id=? AND conversation_id=? AND actor_id=? AND request_id=?")
        .get(input.workspaceId,input.conversationId,input.actorId,input.requestId)?.agentSource);
      const origin=agentSource?"system":input.origin;
      const automationRunId=(direct?.id??ancestor?.runId??agentSource?.automationRunId??continuation?.automationRunId??null) as string|null;
      const eligible=input.mode!=="steer"||Boolean(ancestor&&["human","bot"].includes(String(ancestor.origin)));
      const causalOrigin=automationRunId?"cron":agentSource?"system":continuation?.origin??(input.mode==="steer"?String(ancestor?.causalOrigin??ancestor?.origin??"system"):origin);
      this.db.prepare(`INSERT INTO conversation_inputs(workspace_id,conversation_id,input_key,origin,backend_kind,backend_session_id,turn_id,
        generation,message_id,automation_run_id,mode,causal_origin) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(input.workspaceId,input.conversationId,"accepted:"+JSON.stringify([input.actorId,input.requestId]),origin,input.backendKind,
          input.backendSessionId,input.turnId,conversation.generation,message.messageId,automationRunId,input.mode,causalOrigin);
      this.clearPendingSendInput(input);
      if(eligible)this.emitAutomationEvent(input.workspaceId,recordedTurn,"input.accepted",{
        origin,automationRunId,messageId:message.messageId
      },seq);
      return this.getMessage(input.workspaceId, input.conversationId, message.messageId)!;
    });
  }

  /**
   * Records the committed order of a message and an immutable snapshot of its committed revision.
   * committed_seq keeps the first commit; later revisions only add snapshots.
   */
  private commitMessageInTransaction(workspaceId: string, conversationId: string, messageId: number, seq: number): void {
    const row = this.db.prepare("SELECT draft_text AS text, draft_media_urls_json AS mediaUrlsJson, body_id AS bodyId, phase, revision FROM conversation_messages WHERE id = ?")
      .get(messageId) as { text: string; mediaUrlsJson: string; bodyId: number | null; phase: string; revision: number } | undefined;
    if (!row) return;
    const phase = row.phase ?? "final";
    // A terminal partial answer is durable history, but is not a completed answer for handoff.
    if (STREAMING_PHASES.has(phase)) return;
    const bodyId = row.bodyId ?? this.insertMessageBody(row.text, row.mediaUrlsJson);
    this.db.prepare("UPDATE conversation_messages SET committed_seq = COALESCE(committed_seq, ?), body_id = ?, draft_text = '', draft_media_urls_json = '[]' WHERE id = ?")
      .run(seq, bodyId, messageId);
    this.db.prepare(query(
      "INSERT OR IGNORE INTO conversation_message_snapshots",
      "(workspace_id, conversation_id, message_id, revision, committed_seq, body_id, phase) VALUES (?, ?, ?, ?, ?, ?, ?)"
    )).run(workspaceId, conversationId, messageId, row.revision, seq, bodyId, phase);
  }

  private insertMessageBody(text: string, mediaUrlsJson: string): number {
    return Number(this.db.prepare("INSERT INTO conversation_message_bodies(text,media_urls_json) VALUES (?,?)").run(text,mediaUrlsJson).lastInsertRowid);
  }

  /** Inherited membership refers to the exact committed revision, not the parent's mutable latest row. */
  private forkMessageBody(workspaceId: string, message: ConversationMessage): number {
    const row = this.db.prepare(query(
      "SELECT body_id AS bodyId FROM conversation_message_snapshots",
      "WHERE workspace_id = ? AND conversation_id = ? AND message_id = ? AND revision = ?"
    )).get(workspaceId, message.conversationId, message.messageId, message.revision) as {bodyId: number} | undefined;
    if (row) return row.bodyId;
    const current = this.db.prepare(
      "SELECT body_id AS bodyId, draft_text AS text, draft_media_urls_json AS mediaUrlsJson FROM conversation_messages WHERE workspace_id = ? AND conversation_id = ? AND id = ? AND revision = ?"
    ).get(workspaceId, message.conversationId, message.messageId, message.revision) as {bodyId: number|null; text: string; mediaUrlsJson: string} | undefined;
    if (!current) throw new Error("fork_message_revision_missing");
    if (current.bodyId !== null) return current.bodyId;
    const bodyId = this.insertMessageBody(current.text,current.mediaUrlsJson);
    this.db.prepare("UPDATE conversation_messages SET body_id = ?, draft_text = '', draft_media_urls_json = '[]' WHERE id = ?").run(bodyId, message.messageId);
    return bodyId;
  }

  private attachArtifacts(messageId: number, workspaceId: string, ids: string[]): void {
    const insert = this.db.prepare(`
      INSERT OR IGNORE INTO conversation_message_artifacts(message_id, artifact_id, position)
        SELECT ?, id, ? FROM artifacts WHERE id = ? AND workspace_id = ?
    `);
    for (const [position, id] of [...new Set(ids)].entries()) {
      insert.run(messageId, position, id, workspaceId);
      if (!this.db.prepare("SELECT 1 FROM conversation_message_artifacts WHERE message_id = ? AND artifact_id = ?").get(messageId, id)) {
        throw new Error("artifact_not_found");
      }
    }
  }

  private putMessageInTransaction(input: {
    workspaceId: string; conversationId: string; generation: number; backendKind: BackendKind|null; backendSessionId: string|null;
    turnId: string | null; itemKey: string; nativeItemId?: string; direction: "inbound" | "outbound";
    kind: string; phase: string; text: string; mediaUrls: string[];
    fileRefs?: FileRef[]; artifactIds?: string[]; sourceWorkTarget?:SourceWorkTarget;invocations?:InvocationRef[];
  }): ConversationMessage {
    const mediaUrlsJson = JSON.stringify([...new Set(input.mediaUrls.filter(url => /^https:\/\//i.test(url)))]);
    const fileRefsJson = input.fileRefs?.length ? JSON.stringify(input.fileRefs) : null;
    this.db.prepare(query(
      "INSERT OR IGNORE INTO conversation_messages",
      "(workspace_id, conversation_id, generation, backend_kind, backend_session_id, turn_id, native_item_id,",
      "item_key, direction, kind, phase, draft_text, draft_media_urls_json, file_refs_json, source_work_target_json, invocations_json)",
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    )).run(input.workspaceId,input.conversationId,input.generation,input.backendKind,input.backendSessionId,input.turnId,input.nativeItemId??null,
      input.itemKey,input.direction,input.kind,input.phase,input.text,mediaUrlsJson,fileRefsJson,input.sourceWorkTarget?JSON.stringify(input.sourceWorkTarget):null,
      input.invocations?.length?JSON.stringify(input.invocations):null);
    const row = this.db.prepare(query(
      "SELECT m.id, COALESCE(b.text,m.draft_text) AS text, COALESCE(b.media_urls_json,m.draft_media_urls_json) AS mediaUrlsJson, m.phase",
      MESSAGE_FROM, "WHERE m.workspace_id=? AND m.conversation_id=? AND m.generation=? AND m.item_key=?"
    )).get(input.workspaceId,input.conversationId,input.generation,input.itemKey) as {id:number;text:string;mediaUrlsJson:string;phase:string};
    if (input.artifactIds?.length) this.attachArtifacts(row.id,input.workspaceId,input.artifactIds);
    const contentChanged=row.text!==input.text || row.mediaUrlsJson!==mediaUrlsJson;
    if (contentChanged || row.phase!==input.phase) {
      this.db.prepare(query(
        "UPDATE conversation_messages SET draft_text=CASE WHEN ? THEN ? ELSE draft_text END,",
        "draft_media_urls_json=CASE WHEN ? THEN ? ELSE draft_media_urls_json END,",
        "body_id=CASE WHEN ? THEN NULL ELSE body_id END, phase=?,revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=?"
      )).run(contentChanged?1:0,input.text,contentChanged?1:0,mediaUrlsJson,contentChanged?1:0,input.phase,row.id);
    }
    return this.getMessage(input.workspaceId, input.conversationId, row.id)!;
  }

  upsertOutput(input: {
    workspaceId: string; conversationId: string; generation: number; backendKind: BackendKind; backendSessionId: string;
    turnId: string | null; itemKey: string; nativeItemId?: string; phase: string; text: string; mediaUrls: string[];
    sourceKey: string;
    kind?: "assistant" | "tool" | "plan" | "compaction" | "subagent" | "reasoning" | "error";
  }): ConversationMessage | null {
    return this.transaction(() => {
      const current = this.get(input.workspaceId, input.conversationId);
      if (!current || current.generation !== input.generation) return null;
      if (this.db.prepare("SELECT seq FROM conversation_events WHERE workspace_id = ? AND conversation_id = ? AND source_key = ?")
        .get(input.workspaceId, input.conversationId, input.sourceKey)) return null;
      const prior = this.db.prepare(query(
        "SELECT m.revision, m.phase, m.body_id AS bodyId, COALESCE(b.text,m.draft_text) AS text, COALESCE(b.media_urls_json,m.draft_media_urls_json) AS mediaUrlsJson",
        MESSAGE_FROM, "WHERE m.workspace_id = ? AND m.conversation_id = ? AND m.generation = ? AND m.item_key = ?"
      )).get(input.workspaceId, input.conversationId, input.generation, input.itemKey) as {revision:number;phase:string;bodyId:number|null;text:string;mediaUrlsJson:string} | undefined;
      const mediaUrlsJson=JSON.stringify([...new Set(input.mediaUrls.filter(url=>/^https:\/\//i.test(url)))]);
      const isAssistant=(input.kind??"assistant")==="assistant";
      const candidateArtifactIds=isAssistant?extractInlineArtifactIds(input.text):[];
      const verifiedArtifactIds=candidateArtifactIds.length>0?(() => {
        const artifacts=new ArtifactRepository(this.db);
        return candidateArtifactIds.filter(id=>artifacts.canUseArtifact(input.workspaceId,input.conversationId,id));
      })():[];
      if (prior && prior.phase===input.phase && prior.text===input.text && prior.mediaUrlsJson===mediaUrlsJson &&
          verifiedArtifactIds.length===0 && (prior.bodyId!==null || STREAMING_PHASES.has(input.phase))) return null;
      if (prior?.bodyId!=null && isCommittedPhase(prior.phase) && input.phase==="partial") return null;
      // A terminal work result is an observation, not a mutable assistant text revision.
      if (prior?.phase === "final" && ["tool","subagent","compaction"].includes(input.kind ?? "")) return null;
      if (STREAMING_PHASES.has(input.phase)) {
        // Delayed snapshots cannot turn finished history back into a live draft.
        if (prior && (prior.bodyId !== null || isCommittedPhase(prior.phase))) return null;
        const turn = input.turnId ? this.findTurn(input.workspaceId,input.backendKind,input.backendSessionId,input.turnId) : null;
        if (turn && ["completed","failed","interrupted"].includes(turn.status)) return null;
        // All assistant checkpoints are cumulative. A stale prefix must not regress them.
        if ((input.kind ?? "assistant") === "assistant" && prior && prior.text.length > input.text.length && prior.text.startsWith(input.text)) return null;
      }
      const owner=input.turnId?this.findTurn(input.workspaceId,input.backendKind,input.backendSessionId,input.turnId):null;
      if(owner && (owner.conversationId!==input.conversationId || owner.generation!==input.generation))return null;
      const priorArtifactIds=prior && verifiedArtifactIds.length>0?new Set(
        (this.db.prepare("SELECT r.artifact_id AS id FROM conversation_message_artifacts r JOIN conversation_messages m ON m.id=r.message_id WHERE m.workspace_id=? AND m.conversation_id=? AND m.generation=? AND m.item_key=?")
          .all(input.workspaceId,input.conversationId,input.generation,input.itemKey) as Array<{id:string}>).map(row=>row.id)
      ):new Set<string>();
      const artifactsChanged=verifiedArtifactIds.some(id=>!priorArtifactIds.has(id));
      if (prior && prior.phase===input.phase && prior.text===input.text && prior.mediaUrlsJson===mediaUrlsJson &&
          !artifactsChanged && (prior.bodyId!==null || STREAMING_PHASES.has(input.phase))) return null;
      const message = this.putMessageInTransaction({
        ...input, direction: "outbound", kind: input.kind ?? "assistant",
        ...(verifiedArtifactIds.length>0?{artifactIds:verifiedArtifactIds}:{}),
        ...(owner?.workTarget?{sourceWorkTarget:owner.workTarget}:{})
      });
      if (prior && message.revision === prior.revision && !artifactsChanged && prior.bodyId!==null) return null;
      if (isAssistant && current.botRole === "home") {
        this.db.prepare("UPDATE conversation_messages SET silent=? WHERE id=?")
          .run(input.text.trim() === BOT_NO_REPLY ? 1 : 0, message.messageId);
      }
      const seq = this.insertEvent(input.workspaceId, input.conversationId, "message.upserted",
        {messageId: message.messageId, revision: message.revision, turnId: input.turnId, phase: input.phase},
        input.sourceKey);
      if (seq > 0) this.commitMessageInTransaction(input.workspaceId, input.conversationId, message.messageId, seq);
      this.db.prepare("UPDATE conversations SET updated_at = CURRENT_TIMESTAMP WHERE workspace_id = ? AND conversation_id = ?")
        .run(input.workspaceId, input.conversationId);
      return this.getMessage(input.workspaceId, input.conversationId, message.messageId);
    });
  }

  /**
   * Appends a committed outbound assistant message carrying verified artifacts.
   * Deduplicated idempotently by `(generation, "artifact:" + requestId)`.
   */
  appendAssistantArtifactMessage(input: {
    workspaceId: string;
    conversationId: string;
    requestId: string;
    text: string;
    artifactIds: string[];
    backendKind?: BackendKind | null;
    backendSessionId?: string | null;
    turnId?: string | null;
  }): { message: ConversationMessage; replayed: boolean } {
    return this.transaction(() => {
      const conversation = this.get(input.workspaceId, input.conversationId);
      if (!conversation) throw new Error("conversation_not_found");
      if (conversation.archivedAt) throw new Error("conversation_archived");
      const uniqueIds = [...new Set(input.artifactIds.map((id) => id.trim()).filter(Boolean))];
      if (uniqueIds.length === 0 || uniqueIds.length > 20) {
        throw new Error("invalid_artifact_ids");
      }
      const itemKey = `artifact:${input.requestId}`;
      const existing = this.db.prepare(query(
        "SELECT m.id FROM conversation_messages m",
        "WHERE m.workspace_id = ? AND m.conversation_id = ? AND m.generation = ? AND m.item_key = ?"
      )).get(input.workspaceId, input.conversationId, conversation.generation, itemKey) as { id: number } | undefined;
      if (existing) {
        const message = this.getMessage(input.workspaceId, input.conversationId, existing.id);
        if (!message) throw new Error("artifact_message_missing");
        return { message, replayed: true };
      }
      const artifacts = new ArtifactRepository(this.db);
      for (const id of uniqueIds) {
        if (!artifacts.canUseArtifact(input.workspaceId, input.conversationId, id)) {
          throw new Error("artifact_not_found");
        }
      }
      const message = this.putMessageInTransaction({
        workspaceId: input.workspaceId,
        conversationId: input.conversationId,
        generation: conversation.generation,
        backendKind: input.backendKind ?? null,
        backendSessionId: input.backendSessionId ?? null,
        turnId: input.turnId ?? null,
        itemKey,
        direction: "outbound",
        kind: "assistant",
        phase: "final",
        text: input.text,
        mediaUrls: [],
        artifactIds: uniqueIds
      });
      const seq = this.insertEvent(
        input.workspaceId,
        input.conversationId,
        "message.upserted",
        { messageId: message.messageId, revision: message.revision, turnId: input.turnId ?? null, phase: "final" },
        itemKey
      );
      if (seq > 0) this.commitMessageInTransaction(input.workspaceId, input.conversationId, message.messageId, seq);
      this.db.prepare("UPDATE conversations SET updated_at = CURRENT_TIMESTAMP WHERE workspace_id = ? AND conversation_id = ?")
        .run(input.workspaceId, input.conversationId);
      return {
        message: this.getMessage(input.workspaceId, input.conversationId, message.messageId)!,
        replayed: false
      };
    });
  }

  /** Exact logical input anchor for a retained execution receipt. */
  findSendInputMessageId(input:SendIdentity&{generation:number}):number|null{
    const row=this.db.prepare(`SELECT id FROM conversation_messages WHERE workspace_id=? AND conversation_id=?
      AND generation=? AND item_key=? AND direction='inbound' AND kind='user'`)
      .get(input.workspaceId,input.conversationId,input.generation,"input:"+JSON.stringify([input.actorId,input.requestId]));
    return typeof row?.id==="number"?row.id:null;
  }

  getMessage(workspaceId: string, conversationId: string, messageId: number): ConversationMessage | null {
    const row = this.db.prepare(query(
      "SELECT", MESSAGE_SELECT_COLUMNS, MESSAGE_FROM,
      "WHERE m.workspace_id = ? AND m.conversation_id = ? AND m.id = ?"
    )).get(workspaceId, conversationId, messageId) as Record<string, unknown> | undefined;
    return row ? this.mapMessage(row) : null;
  }

  listMessages(workspaceId: string, conversationId: string, limit: number, before?: number): ConversationMessage[] {
    const rows = this.db.prepare(query(
      "SELECT", MESSAGE_SELECT_COLUMNS, MESSAGE_FROM,
      "WHERE m.workspace_id = ? AND m.conversation_id = ?",
      before ? "AND m.id < ?" : "", "ORDER BY m.id DESC LIMIT ?"
    )).all(workspaceId, conversationId, ...(before ? [before] : []), limit) as Array<Record<string, unknown>>;
    return rows.reverse().map((row) => this.mapMessage(row));
  }

  listMessagesAfter(workspaceId:string,conversationId:string,after:number,limit:number):ConversationMessage[]{
    const rows=this.db.prepare(query("SELECT",MESSAGE_SELECT_COLUMNS,MESSAGE_FROM,
      "WHERE m.workspace_id = ? AND m.conversation_id = ? AND m.id > ? ORDER BY m.id ASC LIMIT ?"))
      .all(workspaceId,conversationId,after,limit) as Array<Record<string,unknown>>;
    return rows.map(row=>this.mapMessage(row));
  }

  listMessagesAround(workspaceId:string,conversationId:string,anchor:number,limit:number):ConversationMessage[] {
    if(!this.getMessage(workspaceId,conversationId,anchor))return [];
    const before=this.listMessages(workspaceId,conversationId,Math.ceil(limit/2),anchor+1);
    return [...before,...this.listMessagesAfter(workspaceId,conversationId,anchor,Math.max(0,limit-before.length))];
  }

  /** A Bot keeps one visible history: its current Home also shows the Homes it replaced. */
  private timelineScope(workspaceId:string,conversationId:string):TimelineScope {
    const previous=this.db.prepare(`SELECT c.conversation_id AS id FROM bots b
      JOIN conversations c ON c.workspace_id=b.workspace_id AND c.bot_id=b.id AND c.bot_role='home' AND c.conversation_id<>b.home_conversation_id
      WHERE b.workspace_id=? AND b.home_conversation_id=?`).all(workspaceId,conversationId) as {id:string}[];
    return [conversationId,...previous.map(row=>row.id)];
  }

  private getTimelineMessage(workspaceId:string,scope:TimelineScope,messageId:number):ConversationMessage|null {
    for(const id of scope){
      const message=this.getMessage(workspaceId,id,messageId);
      if(message)return message;
    }
    return null;
  }

  listTimeline(workspaceId:string,conversationId:string,cursor:TimelineCursor) {
    const scope=this.timelineScope(workspaceId,conversationId);
    return readTimelinePage(this.db,workspaceId,scope,cursor,
      id=>this.getTimelineMessage(workspaceId,scope,id),()=>this.latestSeq(workspaceId,conversationId));
  }

  searchMessages(workspaceId:string,conversationId:string,q:string,limit:number,includeAutomated=true) {
    return searchTimelineMessages(this.db,workspaceId,this.timelineScope(workspaceId,conversationId),q,limit,
      includeAutomated?"":`AND ${AUTOMATED_INPUT} IS NULL`);
  }

  /** The newest inputs a person sent on this timeline, each with the reply that closed it, oldest first. */
  listPersonExchanges(workspaceId:string,conversationId:string,limit:number,before?:number):ConversationMessage[] {
    const scope=this.timelineScope(workspaceId,conversationId);
    const where=query("m.workspace_id=? AND m.conversation_id IN (",scope.map(()=>"?").join(","),")");
    const inputs=this.db.prepare(query("SELECT m.id FROM conversation_messages m WHERE",where,"AND m.direction='inbound' AND",
      AUTOMATED_INPUT,"IS NULL",before!==undefined?"AND m.id<?":"","ORDER BY m.id DESC LIMIT ?"))
      .all(workspaceId,...scope,...(before!==undefined?[before]:[]),limit) as {id:number}[];
    const next=this.db.prepare(query("SELECT MIN(m.id) AS id FROM conversation_messages m WHERE",where,"AND m.direction='inbound' AND m.id>?"));
    return inputs.reverse().flatMap(({id})=>{
      const end=(next.get(workspaceId,...scope,id) as {id:number|null}).id;
      const reply=this.listReplies(workspaceId,conversationId,1,id,end??undefined);
      return [this.getTimelineMessage(workspaceId,scope,id)!,...reply];
    });
  }

  /** The newest finished assistant replies on this timeline, oldest first. */
  listReplies(workspaceId:string,conversationId:string,limit:number,after=0,before?:number):ConversationMessage[] {
    const scope=this.timelineScope(workspaceId,conversationId);
    const rows=this.db.prepare(query("SELECT id FROM conversation_messages WHERE workspace_id=? AND conversation_id IN (",
      scope.map(()=>"?").join(","),") AND direction='outbound' AND kind='assistant' AND phase='final' AND silent=0 AND id>?",
      before!==undefined?"AND id<?":"","ORDER BY id DESC LIMIT ?"))
      .all(workspaceId,...scope,after,...(before!==undefined?[before]:[]),limit) as {id:number}[];
    return rows.reverse().map(row=>this.getTimelineMessage(workspaceId,scope,row.id)!);
  }

  listTimelineWork(workspaceId:string,conversationId:string,cursor:{first:number;last:number;after?:number;limit:number}) {
    const scope=this.timelineScope(workspaceId,conversationId);
    return readTimelineWork(this.db,workspaceId,scope,cursor,id=>this.getTimelineMessage(workspaceId,scope,id));
  }

  /** Nearest durable input someone sent in the same Thread, independent of output volume or cached pages. */
  findInputMessageId(workspaceId:string,conversationId:string,before?:number,after?:number):number|null {
    const scope=this.timelineScope(workspaceId,conversationId);
    const row=this.db.prepare(query(
      "SELECT m.id FROM conversation_messages m WHERE m.workspace_id = ? AND m.conversation_id IN (",scope.map(()=>"?").join(","),") AND m.direction = 'inbound'",
      "AND", AUTOMATED_INPUT, "IS NULL",
      before!==undefined?"AND m.id < ?":after!==undefined?"AND m.id > ?":"",
      after!==undefined?"ORDER BY m.id ASC LIMIT 1":"ORDER BY m.id DESC LIMIT 1"
    )).get(workspaceId,...scope,...(before!==undefined?[before]:after!==undefined?[after]:[])) as {id:number}|undefined;
    return row?.id??null;
  }

  /** Stable title fallback for conversations that have not been named. */
  firstUserMessage(workspaceId: string, conversationId: string): ConversationMessage | null {
    const row = this.db.prepare(query(
      "SELECT", MESSAGE_SELECT_COLUMNS, MESSAGE_FROM,
      "WHERE m.workspace_id = ? AND m.conversation_id = ? AND m.direction = 'inbound' ORDER BY m.id ASC LIMIT 1"
    )).get(workspaceId, conversationId) as Record<string, unknown> | undefined;
    return row ? this.mapMessage(row) : null;
  }

  /** The retained context range is inclusive; a fresh reset starts a new range. */
  listContextMessages(workspaceId: string, conversationId: string, startGeneration:number, generation: number): ConversationMessage[] {
    const rows = this.db.prepare(query(
      "SELECT", MESSAGE_SELECT_COLUMNS, MESSAGE_FROM,
      "WHERE m.workspace_id = ? AND m.conversation_id = ? AND m.generation BETWEEN ? AND ? ORDER BY m.id ASC"
    )).all(workspaceId, conversationId, startGeneration,generation) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapMessage(row));
  }

  private mapMessage(row: Record<string, unknown>): ConversationMessage {
    let sourceWorkTarget: SourceWorkTarget | null = null;
    if (typeof row.sourceWorkTargetJson === "string" && row.sourceWorkTargetJson.length > 0) {
      try {
        const parsed = JSON.parse(row.sourceWorkTargetJson) as Partial<SourceWorkTarget>;
        if (typeof parsed.workingDir === "string") {
          if(typeof parsed.projectId==="string"){
            sourceWorkTarget={projectId:parsed.projectId,workingDir:parsed.workingDir,
              ...(typeof parsed.checkoutRoot==="string"?{checkoutRoot:parsed.checkoutRoot}:{})};
          }else if(parsed.projectId===null)sourceWorkTarget={projectId:null,workingDir:parsed.workingDir};
        }
      } catch {
        sourceWorkTarget = null;
      }
    }
    let fileRefs: FileRef[] = [];
    if (typeof row.fileRefsJson === "string" && row.fileRefsJson.length > 0) {
      try { fileRefs = JSON.parse(row.fileRefsJson) as FileRef[]; } catch { fileRefs = []; }
    }
    let artifactIds: string[] = [];
    if (typeof row.artifactIdsJson === "string" && row.artifactIdsJson.length > 0) {
      try { artifactIds = JSON.parse(row.artifactIdsJson) as string[]; } catch { artifactIds = []; }
    }
    return {
      messageId: Number(row.id), conversationId: String(row.conversationId),
      generation: Number(row.generation ?? 0), turnId: row.turnId ? String(row.turnId) : null,
      direction: row.direction as "inbound" | "outbound",
      kind: String(row.kind), phase: String(row.phase), text: String(row.text),
      ...(row.backendSessionId ? {execution:{
        backendKind:row.backendKind == null ? null : row.backendKind as BackendKind,
        backendSessionId:String(row.backendSessionId),
        turnId:row.nativeTurnId == null ? null : String(row.nativeTurnId),
        itemId:row.nativeItemId == null ? null : String(row.nativeItemId),
        ...(typeof row.requestedModel==="string"?{requestedModel:row.requestedModel}:{}),
        ...(typeof row.requestedEffort==="string"?{requestedEffort:row.requestedEffort}:{}),
        ...(typeof row.executionMetadataJson==="string"?{metadata:JSON.parse(row.executionMetadataJson) as TurnMetadata}:{})
      }} : {}),
      mediaUrls: readMediaUrls(row.mediaUrlsJson),
      fileRefs,
      artifactIds,
      ...(typeof row.invocationsJson==="string"?{invocations:JSON.parse(row.invocationsJson) as InvocationRef[]}:{}),
      sourceConversationId: row.sourceConversationId != null ? String(row.sourceConversationId) : null,
      sourceMessageId: row.sourceMessageId != null ? Number(row.sourceMessageId) : null,
      sourceWorkTarget,
      committedSeq: row.committedSeq != null ? Number(row.committedSeq) : null,
      inputBoundarySeq: row.inputBoundarySeq != null ? Number(row.inputBoundarySeq) : null,
      ...(typeof row.automated === "string" ? {automated:row.automated as AutomatedInputKind} : {}),
      ...(row.silent ? {silent:true} : {}),
      revision: Number(row.revision), createdAt: String(row.createdAt), updatedAt: String(row.updatedAt)
    };
  }

  findTurn(workspaceId: string, backendKind: BackendKind, backendSessionId: string, turnId?: string): ConversationTurn | null {
    if (!turnId) {
      const owners = this.db.prepare(
        "SELECT DISTINCT conversation_id, generation FROM conversation_turns WHERE workspace_id = ? AND backend_kind = ? AND backend_session_id = ? LIMIT 2"
      ).all(workspaceId,backendKind,backendSessionId);
      if (owners.length > 1) return null;
    }
    const row = this.db.prepare(query(
      "SELECT", TURN_COLUMNS,
      "FROM conversation_turns WHERE workspace_id = ? AND backend_kind = ? AND backend_session_id = ?",
      turnId ? "AND turn_id = ?" : "",
      "ORDER BY CASE WHEN status = 'running' THEN 0 ELSE 1 END, updated_at DESC, rowid DESC LIMIT 1"
    )).get(workspaceId, backendKind, backendSessionId, ...(turnId ? [turnId] : [])) as TurnRow | undefined;
    return row ? mapTurn(row) : null;
  }

  currentExecutionTurn(workspaceId:string,conversationId:string):ConversationTurn|null {
    const c=this.get(workspaceId,conversationId);
    if(!c||c.executionHeadGeneration!==c.generation||!c.executionHeadBackend||!c.executionHeadSessionId)return null;
    const last=this.db.prepare(`SELECT backend_kind AS backend,backend_session_id AS session,turn_id AS turnId
      FROM conversation_send_requests WHERE workspace_id=? AND conversation_id=? AND generation=?
        AND status='accepted' ORDER BY rowid DESC LIMIT 1`).get(workspaceId,conversationId,c.generation);
    if(last?.backend!==c.executionHeadBackend||last.session!==c.executionHeadSessionId||typeof last.turnId!=="string")return null;
    const turn=this.findTurn(workspaceId,c.executionHeadBackend,c.executionHeadSessionId,last.turnId);
    return turn?.conversationId===conversationId&&turn.generation===c.generation?turn:null;
  }

  findConversationTurnsById(workspaceId: string, conversationId: string, turnId: string): ConversationTurn[] {
    return (this.db.prepare(query(
      "SELECT", TURN_COLUMNS,
      "FROM conversation_turns WHERE workspace_id = ? AND conversation_id = ? AND turn_id = ?",
      "ORDER BY updated_at DESC LIMIT 2"
    )).all(workspaceId, conversationId, turnId) as unknown as TurnRow[]).map(mapTurn);
  }

  listUnsettledTurnsForConversation(workspaceId:string,conversationId:string):ConversationTurn[]{
    return (this.db.prepare(query("SELECT",TURN_COLUMNS,"FROM conversation_turns WHERE workspace_id=? AND conversation_id=? AND status IN ('running','unknown')"))
      .all(workspaceId,conversationId) as unknown as TurnRow[]).map(mapTurn);
  }

  listRunningTurnsForConversation(workspaceId: string, conversationId: string): ConversationTurn[] {
    return (this.db.prepare(query(
      "SELECT", TURN_COLUMNS,
      "FROM conversation_turns WHERE workspace_id = ? AND conversation_id = ? AND status = 'running'"
    )).all(workspaceId, conversationId) as unknown as TurnRow[]).map(mapTurn);
  }

  hasRunningBackendTurns(workspaceId: string, backendKind: BackendKind): boolean {
    return Boolean(this.db.prepare(
      "SELECT 1 FROM conversation_turns WHERE workspace_id = ? AND backend_kind = ? AND status = 'running' LIMIT 1"
    ).get(workspaceId, backendKind));
  }

  listUnsettledTurns(workspaceId: string, limit = 200): ConversationTurn[] {
    return (this.db.prepare(query(
      "SELECT", TURN_COLUMNS,
      "FROM conversation_turns WHERE workspace_id = ? AND status IN ('running','unknown')",
      "AND EXISTS (SELECT 1 FROM conversations c WHERE c.workspace_id=conversation_turns.workspace_id AND c.conversation_id=conversation_turns.conversation_id AND c.generation=conversation_turns.generation)",
      "ORDER BY updated_at DESC LIMIT ?"
    )).all(workspaceId, limit) as unknown as TurnRow[]).map(mapTurn);
  }

  listTurns(workspaceId: string, conversationId: string, limit: number): ConversationTurn[] {
    return (this.db.prepare(query(
      "SELECT", TURN_COLUMNS,
      "FROM conversation_turns WHERE workspace_id = ? AND conversation_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT ?"
    )).all(workspaceId, conversationId, limit) as unknown as TurnRow[]).map(mapTurn);
  }

  resolveByBackendSession(workspaceId: string, backendKind: BackendKind, backendSessionId: string): {conversationId: string; generation: number} | null {
    const owners = this.db.prepare(
      "SELECT DISTINCT conversation_id, generation FROM conversation_turns WHERE workspace_id = ? AND backend_kind = ? AND backend_session_id = ? LIMIT 2"
    ).all(workspaceId,backendKind,backendSessionId);
    if (owners.length > 1) return null;
    const rows = this.db.prepare(query(
      "SELECT bs.conversation_id AS conversationId, c.generation FROM conversation_backend_sessions bs",
      "JOIN conversations c ON c.workspace_id = bs.workspace_id AND c.conversation_id = bs.conversation_id",
      "WHERE bs.workspace_id = ? AND bs.backend_kind = ? AND bs.backend_session_id = ? LIMIT 2"
    )).all(workspaceId, backendKind, backendSessionId) as Array<{conversationId: string; generation: number}>;
    if (rows.length > 1) return null;
    const byTurn = this.findTurn(workspaceId, backendKind, backendSessionId);
    if (byTurn) {
      const current = this.get(workspaceId, byTurn.conversationId);
      if (!current || current.generation !== byTurn.generation ||
          (rows.length === 1 && rows[0]!.conversationId !== byTurn.conversationId)) return null;
      return {conversationId: byTurn.conversationId, generation: byTurn.generation};
    }
    return rows.length === 1 ? rows[0]! : null;
  }

  /** Exact native identity is required. Metadata is durable and is not read from diagnostic tables. */
  recordTurnMetadata(input:{workspaceId:string;backendKind:BackendKind;backendSessionId:string;turnId:string;fact:TurnMetadataFact}):boolean {
    return this.transaction(()=>{
      const turn=this.findTurn(input.workspaceId,input.backendKind,input.backendSessionId,input.turnId);
      if(!turn || this.get(input.workspaceId,turn.conversationId)?.generation!==turn.generation)return false;
      const previous=turn.metadata??{};
      const next=advanceTurnMetadata(previous,input.backendKind,input.fact);
      if(JSON.stringify(previous)===JSON.stringify(next))return false;
      this.db.prepare("UPDATE conversation_turns SET metadata_json=? WHERE workspace_id=? AND backend_kind=? AND backend_session_id=? AND turn_id=?")
        .run(JSON.stringify(next),input.workspaceId,input.backendKind,input.backendSessionId,input.turnId);
      this.insertEvent(input.workspaceId,turn.conversationId,"turn.metadata",{turnId:turn.turnId,backend:turn.backendKind});
      return true;
    });
  }

  private emitAutomationEvent(workspaceId:string,turn:ConversationTurn,type:AutomationEventType,
    source:{origin:string;automationRunId:string|null;messageId:number|null},boundarySeq:number):void{
    if(!this.enqueueAutomationEvent||!boundarySeq||source.automationRunId||turn.conversationId.startsWith("system:")||!["human","bot"].includes(source.origin))return;
    const current=this.get(workspaceId,turn.conversationId);
    if(!current||current.archivedAt||current.executionClosedAt||current.generation!==turn.generation)return;
    const identity=type==="input.accepted"?[workspaceId,type,source.messageId]:
      [workspaceId,type,turn.conversationId,turn.generation,turn.backendKind,turn.backendSessionId,turn.turnId];
    this.enqueueAutomationEvent({
      id:createHash("sha256").update(JSON.stringify(identity)).digest("hex"),type,workspaceId,occurredAtMs:Date.now(),
      conversationId:turn.conversationId,generation:turn.generation,backend:turn.backendKind,backendSessionId:turn.backendSessionId,
      turnId:turn.turnId,origin:source.origin,automationRunId:source.automationRunId,inputMessageId:source.messageId,boundarySeq,
      model:turn.metadata?.model??null,requestedModel:turn.requestedModel,reasoningEffort:turn.metadata?.effort??turn.requestedEffort,
      workTarget:turn.workTarget
    });
  }

  private emitTurnEvent(workspaceId:string,turn:ConversationTurn,type:AutomationEventType,seq:number):void{
    if(!seq||!this.enqueueAutomationEvent)return;
    const args=[workspaceId,turn.conversationId,turn.generation,turn.backendKind,turn.backendSessionId,turn.turnId] as const;
    const source=this.db.prepare(`SELECT origin,message_id AS messageId,automation_run_id AS automationRunId FROM conversation_inputs
      WHERE workspace_id=? AND conversation_id=? AND generation=? AND backend_kind=? AND backend_session_id=? AND turn_id=?
      AND mode='start' ORDER BY id LIMIT 1`).get(...args) as {origin:string;messageId:number|null;automationRunId:string|null}|undefined;
    // Unknown historical provenance never becomes a human event. A turn with
    // any automation-descended input cannot recursively trigger an event trigger.
    if(!source||this.db.prepare(`SELECT 1 FROM conversation_inputs WHERE workspace_id=? AND conversation_id=? AND generation=?
      AND backend_kind=? AND backend_session_id=? AND turn_id=? AND automation_run_id IS NOT NULL`).get(...args))return;
    this.emitAutomationEvent(workspaceId,turn,type,source,seq);
  }

  markTurn(input: {workspaceId: string; backendKind: BackendKind; backendSessionId: string; turnId: string;
    status: ConversationTurn["status"];observedStart?:boolean}): void {
    this.transaction(() => {
      const existing = this.findTurn(input.workspaceId, input.backendKind, input.backendSessionId, input.turnId);
      if (!existing || (existing.status !== "running"&&existing.status !== "unknown")) return;
      const conversation = this.get(input.workspaceId, existing.conversationId);
      if (!conversation || conversation.generation !== existing.generation) return;
      if(input.observedStart&&input.status==="running"){
        const seq=this.insertEvent(input.workspaceId,existing.conversationId,"turn.started",
          {turnId:input.turnId,backend:input.backendKind},["turn",input.backendKind,input.backendSessionId,input.turnId,"started"].join(":"));
        this.emitTurnEvent(input.workspaceId,existing,"turn.started",seq);
      }
      if(existing.status===input.status)return;
      if (["completed","failed","interrupted"].includes(input.status)) {
        this.commitPartialDrafts(input.workspaceId, existing.conversationId, existing.generation, input);
      }
      if (input.status==="completed" && conversation.botRole==="home") this.silenceNoReplyTurn(input.workspaceId,existing);
      this.db.prepare(query(
        "UPDATE conversation_turns SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE workspace_id = ?",
        "AND backend_kind = ? AND backend_session_id = ? AND turn_id = ?"
      )).run(input.status, input.workspaceId, input.backendKind, input.backendSessionId, input.turnId);
      const seq=this.insertEvent(input.workspaceId, existing.conversationId, "turn." + input.status,
        {turnId: input.turnId, backend: input.backendKind});
      if(input.status==="completed"||input.status==="failed"||input.status==="interrupted"){
        this.emitTurnEvent(input.workspaceId,existing,"turn."+input.status as AutomationEventType,seq);
        recordBotTurnWake(this.db,{...input,conversationId:existing.conversationId,status:input.status});
        // A failed observer must not roll back the terminal status.
        try{this.onTurnTerminal?.(input.workspaceId,existing.conversationId);}catch{/* Settled again on the next read. */}
      }
      if(input.status==="completed"&&input.backendKind!=="antigravity"&&!conversation.executionClosedAt&&!conversation.archivedAt&&
          conversation.executionHeadGeneration===conversation.generation&&
          conversation.executionHeadBackend===input.backendKind&&conversation.executionHeadSessionId===input.backendSessionId){
        // Rearm once from an exact current terminal turn, atomically with its
        // status. Neither assistant prose nor duplicate lifecycle events can
        // replace a pending explicit continuation or a newer turn.
        const latest=this.db.prepare(`SELECT backend_kind AS backend,backend_session_id AS session,turn_id AS turnId
          FROM conversation_send_requests WHERE workspace_id=? AND conversation_id=? AND generation=?
            AND status='accepted' ORDER BY rowid DESC LIMIT 1`)
          .get(input.workspaceId,existing.conversationId,existing.generation);
        if(latest?.backend===input.backendKind&&latest.session===input.backendSessionId&&latest.turnId===input.turnId){
          this.db.prepare(`UPDATE nexus_goals SET continuation_requested_at=CURRENT_TIMESTAMP,
            continuation_request_id=?,continuation_reason='turn_completed',continuation_sent_at=NULL,
            continuation_claimed_at=NULL,continuation_last_error=NULL,updated_at=CURRENT_TIMESTAMP
            WHERE workspace_id=? AND conversation_id=? AND status='active'
              AND (continuation_request_id IS NULL OR
                (continuation_sent_at IS NOT NULL AND continuation_claimed_at IS NULL) OR EXISTS(
                  SELECT 1 FROM conversation_send_requests r WHERE r.workspace_id=nexus_goals.workspace_id
                    AND r.conversation_id=nexus_goals.conversation_id AND r.actor_id='legacy:goal'
                    AND r.request_id='goal:'||nexus_goals.id||':'||nexus_goals.generation||':request:'||nexus_goals.continuation_request_id
                    AND r.status='accepted'))
              AND NOT EXISTS(SELECT 1 FROM nexus_goal_task_attachments a JOIN tasks t ON t.id=a.task_id
                WHERE a.goal_id=nexus_goals.id AND a.goal_generation=nexus_goals.generation
                  AND a.detached_at IS NULL AND t.status IN ('succeeded','failed')
                  AND (a.resume_sent_at IS NULL OR a.resume_claimed_at IS NOT NULL)
                  AND NOT EXISTS(SELECT 1 FROM conversation_send_requests r
                    WHERE r.workspace_id=nexus_goals.workspace_id AND r.conversation_id=nexus_goals.conversation_id
                      AND r.actor_id='legacy:goal' AND r.status='accepted'
                      AND r.request_id='goal:'||nexus_goals.id||':'||nexus_goals.generation||':task:'||a.task_id))`)
            .run(randomUUID(),input.workspaceId,existing.conversationId);
        }
      }
    });
  }

  /** A wake turn whose last reply is <no_reply/> has nothing to report, commentary included.
   * A turn the person joined keeps its other replies. */
  private silenceNoReplyTurn(workspaceId: string, turn: ConversationTurn): void {
    const args = [workspaceId, turn.conversationId, turn.backendKind, turn.backendSessionId, turn.turnId] as const;
    const replies = `workspace_id=? AND conversation_id=? AND backend_kind=? AND backend_session_id=? AND turn_id=?
      AND direction='outbound' AND kind='assistant'`;
    const last = this.db.prepare(`SELECT silent FROM conversation_messages WHERE ${replies} ORDER BY id DESC LIMIT 1`)
      .get(...args) as { silent: number } | undefined;
    if (!last?.silent) return;
    if (this.db.prepare(`SELECT 1 FROM conversation_inputs WHERE workspace_id=? AND conversation_id=? AND backend_kind=?
      AND backend_session_id=? AND turn_id=? AND origin='human' LIMIT 1`).get(...args)) return;
    this.db.prepare(`UPDATE conversation_messages SET silent=1 WHERE ${replies}`).run(...args);
  }

  private commitPartialDrafts(workspaceId:string, conversationId:string, generation:number,
    turn?: {backendKind:BackendKind;backendSessionId:string;turnId:string}): void {
    const drafts = this.db.prepare(query(
      "SELECT id, revision, turn_id AS turnId FROM conversation_messages",
      "WHERE workspace_id=? AND conversation_id=? AND generation=? AND body_id IS NULL",
      "AND direction='outbound' AND phase IN ('streaming','delta','partial')",
      turn ? "AND backend_kind=? AND backend_session_id=? AND turn_id=?" : "",
      "ORDER BY id"
    )).all(workspaceId,conversationId,generation,...(turn?[turn.backendKind,turn.backendSessionId,turn.turnId]:[])) as Array<{id:number;revision:number;turnId:string|null}>;
    for (const draft of drafts) {
      const revision=draft.revision+1;
      this.db.prepare("UPDATE conversation_messages SET phase='partial',revision=?,updated_at=CURRENT_TIMESTAMP WHERE id=?").run(revision,draft.id);
      const seq=this.insertEvent(workspaceId,conversationId,"message.upserted",{messageId:draft.id,revision,turnId:draft.turnId,phase:"partial"});
      this.commitMessageInTransaction(workspaceId,conversationId,draft.id,seq);
    }
  }

  private insertEvent(workspaceId: string, conversationId: string, type: string, payload: Record<string, unknown>, sourceKey?: string): number {
    const transient = type === "turn.metadata" ||
      (type === "message.upserted" && typeof payload.phase === "string" && STREAMING_PHASES.has(payload.phase));
    const result = this.db.prepare(query(
      "INSERT OR IGNORE INTO conversation_events(workspace_id, conversation_id, event_type, payload_json, source_key, transient)",
      "VALUES (?, ?, ?, ?, ?, ?)"
    )).run(workspaceId, conversationId, type, JSON.stringify(payload), sourceKey ?? null, transient?1:0);
    // An ignored duplicate source key leaves lastInsertRowid pointing at an unrelated row.
    if (Number(result.changes) === 0) return 0;
    if (transient) {
      const expired = this.db.prepare(query(
        "SELECT seq FROM conversation_events WHERE workspace_id=? AND conversation_id=? AND transient=1",
        "ORDER BY seq DESC LIMIT 1 OFFSET ?"
      )).get(workspaceId,conversationId,MAX_TRANSIENT_SYNC_EVENTS) as {seq:number}|undefined;
      if (expired) {
        this.db.prepare("DELETE FROM conversation_events WHERE workspace_id=? AND conversation_id=? AND transient=1 AND seq<=?")
          .run(workspaceId,conversationId,expired.seq);
        this.db.prepare("UPDATE conversations SET sync_floor_seq=MAX(sync_floor_seq,?) WHERE workspace_id=? AND conversation_id=?")
          .run(expired.seq,workspaceId,conversationId);
      }
    }
    return Number(result.lastInsertRowid);
  }

  appendEvent(input: {workspaceId: string; conversationId: string; type: string; payload: Record<string, unknown>; sourceKey?: string}): void {
    this.insertEvent(input.workspaceId, input.conversationId, input.type, input.payload, input.sourceKey);
  }

  listEvents(workspaceId: string, conversationId: string, after: number, limit: number): ConversationEvent[] {
    const rows = this.db.prepare(query(
      "SELECT seq, conversation_id AS conversationId, event_type AS type, payload_json AS payloadJson, created_at AS createdAt",
      "FROM conversation_events WHERE workspace_id = ? AND conversation_id = ? AND seq > ? ORDER BY seq LIMIT ?"
    )).all(workspaceId, conversationId, after, limit) as Array<{seq: number; conversationId: string; type: string; payloadJson: string; createdAt: string}>;
    return rows.map(({payloadJson, ...row}) => ({...row, payload: JSON.parse(payloadJson) as Record<string, unknown>}));
  }

  isSyncCursorValid(workspaceId:string,conversationId:string,seq:number): boolean {
    const row=this.db.prepare("SELECT sync_floor_seq AS floor FROM conversations WHERE workspace_id=? AND conversation_id=?")
      .get(workspaceId,conversationId) as {floor:number}|undefined;
    if (!row || seq<row.floor || seq>this.latestSeq(workspaceId,conversationId)) return false;
    return seq===row.floor || Boolean(this.db.prepare(
      "SELECT 1 FROM conversation_events WHERE workspace_id=? AND conversation_id=? AND seq=?"
    ).get(workspaceId,conversationId,seq));
  }

  latestSeq(workspaceId: string, conversationId: string): number {
    const row = this.db.prepare("SELECT MAX(seq) AS seq FROM conversation_events WHERE workspace_id = ? AND conversation_id = ?")
      .get(workspaceId, conversationId) as {seq: number | null};
    return row.seq ?? 0;
  }

  snapshot<T extends Record<string, unknown> = Record<string, never>>(
    workspaceId: string, conversationId: string, extras?: () => T, includeMessages = true
  ): ({
    conversation: ConversationRecord;
    messages: ConversationMessage[];
    turns: ConversationTurn[];
    latestSeq: number;
  } & T) | null {
    this.db.exec("BEGIN");
    try {
      const conversation = this.get(workspaceId, conversationId);
      const result = conversation
        ? {conversation,
            messages: includeMessages ? this.listMessages(workspaceId, conversationId, 100) : [],
            turns: this.listTurns(workspaceId, conversationId, 100),
            ...(extras?.() ?? ({} as T)),
            latestSeq: this.latestSeq(workspaceId, conversationId)}
        : null;
      this.db.exec("COMMIT");
      return result;
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  getQuestionProgress(workspaceId: string, conversationId: string, requestId: string): {
    answers: string[][]; status: "open" | "forwarding" | "resolved" | "cancelled" | "uncertain"; revision: number;
  } | null {
    const row = this.db.prepare(
      "SELECT answers_json AS answersJson, status, revision FROM conversation_question_progress WHERE workspace_id = ? AND conversation_id = ? AND request_id = ?"
    ).get(workspaceId, conversationId, requestId) as {answersJson: string; status: "open" | "forwarding" | "resolved" | "cancelled" | "uncertain"; revision: number} | undefined;
    return row ? {answers: JSON.parse(row.answersJson) as string[][], status: row.status, revision: row.revision} : null;
  }

  ensureQuestion(input: {workspaceId: string; conversationId: string; requestId: string;
    backendKind: BackendKind; backendSessionId: string; prompts?: BackendQuestionPrompt[]}): void {
    this.transaction(() => {
      const result = this.db.prepare(
        "INSERT OR IGNORE INTO conversation_question_progress(workspace_id,conversation_id,request_id,backend_kind,backend_session_id,status,answers_json,prompts_json,revision,generation,created_at) SELECT ?,?,?,?,?,'open',?,?,0,c.generation,CURRENT_TIMESTAMP FROM conversations c WHERE c.workspace_id=? AND c.conversation_id=? AND c.archived_at IS NULL AND c.execution_closed_at IS NULL"
      ).run(input.workspaceId,input.conversationId,input.requestId,input.backendKind,input.backendSessionId,
        "[]",JSON.stringify(input.prompts??[]),input.workspaceId,input.conversationId);
      if (result.changes > 0) {
        this.insertEvent(input.workspaceId, input.conversationId, "interaction.opened", {requestId: input.requestId},
          "question:" + input.backendKind + ":" + input.backendSessionId + ":" + input.requestId);
      } else if (input.prompts && input.prompts.length > 0) {
        this.db.prepare(
          "UPDATE conversation_question_progress SET prompts_json=?,updated_at=CURRENT_TIMESTAMP WHERE workspace_id=? AND conversation_id=? AND request_id=? AND backend_kind=? AND backend_session_id=? AND generation=(SELECT generation FROM conversations c WHERE c.workspace_id=? AND c.conversation_id=?) AND prompts_json='[]'"
        ).run(JSON.stringify(input.prompts),input.workspaceId,input.conversationId,input.requestId,input.backendKind,input.backendSessionId,input.workspaceId,input.conversationId);
      }
    });
  }

  getQuestion(workspaceId:string,conversationId:string,requestId:string) {
    return this.readQuestions(workspaceId,conversationId,"AND request_id=?",[requestId],1)[0]??null;
  }

  countPendingQuestions(workspaceId:string,conversationId:string,generation:number):number {
    return Number(this.db.prepare("SELECT COUNT(*) AS count FROM conversation_question_progress q JOIN conversations c USING(workspace_id,conversation_id) WHERE q.workspace_id=? AND q.conversation_id=? AND q.generation=? AND c.execution_closed_at IS NULL AND q.status IN ('open','uncertain')")
      .get(workspaceId,conversationId,generation)?.count??0);
  }

  listQuestions(workspaceId:string,conversationId:string,generation:number,historyLimit:number) {
    return [
      ...this.readQuestions(workspaceId,conversationId,"AND generation=? AND status IN ('open','forwarding','uncertain')",[generation]),
      ...this.readQuestions(workspaceId,conversationId,"AND (generation IS NULL OR generation<>? OR status IN ('resolved','cancelled'))",[generation],historyLimit)
    ];
  }

  listQuestionHistory(workspaceId:string,conversationId:string,limit:number,before?:string){
    const anchor=before?this.getQuestion(workspaceId,conversationId,before):null;
    if(before&&!anchor)throw new Error("invalid_interaction_cursor");
    return this.readQuestions(workspaceId,conversationId,
      anchor?"AND (created_at<? OR (created_at=? AND request_id<?))":"",
      anchor?[anchor.createdAt,anchor.createdAt,anchor.requestId]:[],limit);
  }

  private readQuestions(workspaceId: string, conversationId: string,where:string,params:(string|number)[],limit?:number): Array<{
    requestId: string; backendKind: BackendKind; backendSessionId: string;
    prompts: BackendQuestionPrompt[]; answers: string[][];
    generation:number|null;createdAt:string;updatedAt:string;
    revision: number; status: "open" | "forwarding" | "resolved" | "cancelled" | "uncertain";
  }> {
    const rows = this.db.prepare(
      `SELECT request_id AS requestId,backend_kind AS backendKind,backend_session_id AS backendSessionId,prompts_json AS promptsJson,answers_json AS answersJson,revision,status,generation,created_at AS createdAt,updated_at AS updatedAt FROM conversation_question_progress WHERE workspace_id=? AND conversation_id=? ${where} ORDER BY created_at DESC,request_id DESC ${limit===undefined?"":"LIMIT ?"}`
    ).all(workspaceId,conversationId,...params,...(limit===undefined?[]:[limit])) as Array<{
      requestId: string; backendKind: BackendKind; backendSessionId: string;
      promptsJson: string; answersJson: string; generation:number|null;createdAt:string;updatedAt:string; revision: number; status: "open" | "forwarding" | "resolved" | "cancelled" | "uncertain";
    }>;
    return rows.map(({promptsJson,answersJson,...row})=>({
      ...row, prompts: JSON.parse(promptsJson) as BackendQuestionPrompt[],
      answers: JSON.parse(answersJson) as string[][]
    }));
  }

  /** A confirmed interrupted session no longer owns this unanswered native request.
   * Never rewrite a concurrent reply, an uncertain attempted answer or detached history. */
  cancelInterruptedQuestion(input:{workspaceId:string;conversationId:string;requestId:string;backendKind:BackendKind;
    backendSessionId:string;turnId:string;generation:number;expectedRevision:number}):boolean{
    return this.transaction(()=>{
      const owner=this.findTurn(input.workspaceId,input.backendKind,input.backendSessionId);
      if(!owner||owner.conversationId!==input.conversationId||owner.generation!==input.generation||
        owner.turnId!==input.turnId||owner.status!=="interrupted")return false;
      const result=this.db.prepare(`UPDATE conversation_question_progress SET status='cancelled',revision=revision+1,updated_at=CURRENT_TIMESTAMP
        WHERE workspace_id=? AND conversation_id=? AND request_id=? AND backend_kind=? AND backend_session_id=?
          AND generation=? AND revision=? AND status='open' AND generation=(SELECT generation FROM conversations c WHERE c.workspace_id=? AND c.conversation_id=?)`)
        .run(input.workspaceId,input.conversationId,input.requestId,input.backendKind,input.backendSessionId,
          input.generation,input.expectedRevision,input.workspaceId,input.conversationId);
      if(result.changes!==1)return false;
      this.insertEvent(input.workspaceId,input.conversationId,"interaction.cancelled",
        {requestId:input.requestId,status:"cancelled"});
      return true;
    });
  }

  reopenUncertainQuestion(input: {workspaceId: string; conversationId: string; requestId: string;
    backendKind: BackendKind; backendSessionId: string; prompts: BackendQuestionPrompt[]}): void {
    this.transaction(() => {
      // The caller has confirmed this exact question is still pending natively.
      // Never release a forwarding claim held by an active request.
      const result = this.db.prepare(
        "UPDATE conversation_question_progress SET status = 'open', revision = revision + 1, updated_at = CURRENT_TIMESTAMP WHERE workspace_id = ? AND conversation_id = ? AND request_id = ? AND backend_kind = ? AND backend_session_id = ? AND prompts_json = ? AND status = 'uncertain' AND generation=(SELECT generation FROM conversations c WHERE c.workspace_id=? AND c.conversation_id=? AND c.execution_closed_at IS NULL)"
      ).run(input.workspaceId,input.conversationId,input.requestId,input.backendKind,input.backendSessionId,JSON.stringify(input.prompts),input.workspaceId,input.conversationId);
      if (result.changes === 1) {
        this.insertEvent(input.workspaceId, input.conversationId, "interaction.opened", {requestId: input.requestId});
      }
    });
  }

  saveQuestionAnswer(input: {workspaceId: string; conversationId: string; requestId: string;
    questionIndex: number; selected: string[]}): boolean {
    return this.transaction(() => {
      const current = this.getQuestionProgress(input.workspaceId, input.conversationId, input.requestId);
      if (!current || current.status !== "open" || current.answers.length !== input.questionIndex) return false;
      const answers = [...current.answers, input.selected];
      const result = this.db.prepare(
        "UPDATE conversation_question_progress SET answers_json = ?, revision = revision + 1, updated_at = CURRENT_TIMESTAMP WHERE workspace_id = ? AND conversation_id = ? AND request_id = ? AND revision = ? AND status = 'open' AND generation=(SELECT generation FROM conversations c WHERE c.workspace_id=? AND c.conversation_id=? AND c.execution_closed_at IS NULL)"
      ).run(JSON.stringify(answers),input.workspaceId,input.conversationId,input.requestId,current.revision,input.workspaceId,input.conversationId);
      if (result.changes !== 1) return false;
      this.insertEvent(input.workspaceId, input.conversationId, "interaction.updated",
        {requestId: input.requestId, answeredPromptCount: answers.length, revision: current.revision + 1});
      return true;
    });
  }

  claimQuestionReply(input: {workspaceId: string; conversationId: string; requestId: string; expectedRevision: number; answers: string[][]}): void {
    this.transaction(() => {
      const updated = this.db.prepare(
        "UPDATE conversation_question_progress SET answers_json = ?, status = 'forwarding', revision = revision + 1, updated_at = CURRENT_TIMESTAMP WHERE workspace_id = ? AND conversation_id = ? AND request_id = ? AND status = 'open' AND revision = ? AND generation=(SELECT generation FROM conversations c WHERE c.workspace_id=? AND c.conversation_id=? AND c.execution_closed_at IS NULL)"
      ).run(JSON.stringify(input.answers),input.workspaceId,input.conversationId,input.requestId,input.expectedRevision,input.workspaceId,input.conversationId);
      if (updated.changes !== 1) throw new Error("question_revision_conflict");
      this.insertEvent(input.workspaceId, input.conversationId, "interaction.forwarding",
        {requestId: input.requestId, revision: input.expectedRevision + 1});
    });
  }

  finishQuestionReply(input: {workspaceId: string; conversationId: string; requestId: string; status: "resolved" | "cancelled" | "uncertain"}): void {
    this.transaction(() => {
      const updated = this.db.prepare(
        "UPDATE conversation_question_progress SET status = ?, revision = revision + 1, updated_at = CURRENT_TIMESTAMP WHERE workspace_id = ? AND conversation_id = ? AND request_id = ? AND status = 'forwarding' AND generation=(SELECT generation FROM conversations c WHERE c.workspace_id=? AND c.conversation_id=?)"
      ).run(input.status,input.workspaceId,input.conversationId,input.requestId,input.workspaceId,input.conversationId);
      if (updated.changes !== 1) return;
      this.insertEvent(input.workspaceId, input.conversationId, "interaction." + input.status,
        {requestId: input.requestId, status: input.status});
    });
  }

  /** Native evidence can settle an in-flight or uncertain answer, never a
   * different attempt, a detached generation, or an already settled request. */
  confirmQuestionReceipt(input:{workspaceId:string;backendKind:BackendKind;threadId:string;requestId:string;status:"resolved"|"cancelled";answers:string[][]}):boolean {
    if(input.status==="cancelled"&&input.answers.length!==0)return false;
    return this.transaction(()=>{
      const owner=this.resolveByBackendSession(input.workspaceId,input.backendKind,input.threadId);
      if(!owner)return false;
      const updated=this.db.prepare(`UPDATE conversation_question_progress
        SET status=?,revision=revision+1,updated_at=CURRENT_TIMESTAMP
        WHERE workspace_id=? AND conversation_id=? AND request_id=? AND backend_kind=? AND backend_session_id=?
          AND generation=? AND (status IN ('forwarding','uncertain') OR (status='open' AND revision>0)) AND answers_json=?`)
        .run(input.status,input.workspaceId,owner.conversationId,input.requestId,input.backendKind,input.threadId,owner.generation,JSON.stringify(input.answers));
      if(updated.changes!==1)return false;
      this.insertEvent(input.workspaceId,owner.conversationId,"interaction."+input.status,{requestId:input.requestId,status:input.status});
      return true;
    });
  }

  getAiOverride(workspaceId: string, conversationId: string): ConversationAiOverride {
    const row = this.db.prepare(query(
      "SELECT backend_kind AS backendKind, model, reasoning_effort AS reasoningEffort, revision",
      "FROM conversation_ai_settings WHERE workspace_id = ? AND conversation_id = ?"
    )).get(workspaceId, conversationId) as ConversationAiOverride | undefined;
    return row ?? {backendKind: null, model: null, reasoningEffort: null, revision: 0};
  }

  setAiOverride(input: {workspaceId: string; conversationId: string; expectedRevision: number;
    backendKind: BackendKind | null; model: string | null; reasoningEffort: string | null}): ConversationAiOverride {
    return this.transaction(() => {
      if (!this.get(input.workspaceId, input.conversationId)) throw new Error("conversation_not_found");
      const error = this.workTargetError(input.workspaceId, input.conversationId);
      if (error) throw new Error(error);
      this.db.prepare(query(
        "INSERT OR IGNORE INTO conversation_ai_settings(workspace_id, conversation_id) VALUES (?, ?)"
      )).run(input.workspaceId, input.conversationId);
      const changed = this.db.prepare(query(
        "UPDATE conversation_ai_settings SET backend_kind = ?, model = ?, reasoning_effort = ?,",
        "revision = revision + 1, updated_at = CURRENT_TIMESTAMP",
        "WHERE workspace_id = ? AND conversation_id = ? AND revision = ?"
      )).run(input.backendKind, input.model, input.reasoningEffort,
        input.workspaceId, input.conversationId, input.expectedRevision);
      if (changed.changes !== 1) throw new Error("ai_settings_revision_conflict");
      this.insertEvent(input.workspaceId, input.conversationId, "settings.changed", {revision: input.expectedRevision + 1});
      return this.getAiOverride(input.workspaceId, input.conversationId);
    });
  }

  resolveForkPrefix(input: {
    workspaceId: string;
    conversationId: string;
    sourceGeneration: number;
    boundary: ForkBoundary;
  }): { prefixMessages: ConversationMessage[]; retryText: string | null } {
    const source = this.get(input.workspaceId, input.conversationId);
    if (!source) throw new Error("conversation_not_found");
    if (source.generation !== input.sourceGeneration) {
      throw new Error("fork_generation_conflict");
    }
    // Filter the full generation before any truncation so old boundaries remain resolvable.
    const all = this.listContextMessages(input.workspaceId,input.conversationId,source.contextStartGeneration,input.sourceGeneration).filter(m=>m.phase!=="unconfirmed");
    // Pre-070 outputs were committed without an order record. They are only provably committed
    // before boundaries that are themselves positioned after them.
    const isLegacyCommitted = (msg: ConversationMessage): boolean =>
      msg.committedSeq === null && isCommittedPhase(msg.phase);

    const boundary = input.boundary;
    if (boundary.kind === "latest") {
      const latest = this.latestSeq(input.workspaceId, input.conversationId);
      if (boundary.expectedSeq > latest) {
        throw new Error("fork_boundary_invalid");
      }
      const cutoff = boundary.expectedSeq;
      const includeLegacy = cutoff >= latest;
      const bounded = all.filter((msg) =>
        msg.committedSeq !== null ? msg.committedSeq <= cutoff : includeLegacy && isLegacyCommitted(msg)
      );
      return { prefixMessages: this.applyCommittedSnapshots(input.workspaceId, input.conversationId, bounded, cutoff), retryText: null };
    }

    const targetMessageId = boundary.messageId;
    const target = all.find((msg) => msg.messageId === targetMessageId);
    if (!target || (target.committedSeq === null && !isLegacyCommitted(target))) {
      throw new Error("fork_boundary_not_found");
    }
    if (target.revision !== boundary.revision) {
      throw new Error("fork_boundary_revision_conflict");
    }

    if (boundary.kind === "beforeInput") {
      if (target.direction !== "inbound") {
        throw new Error("fork_boundary_not_input");
      }
      if (target.inputBoundarySeq !== null) {
        const cutoff = target.inputBoundarySeq;
        const bounded = all.filter((msg) =>
          msg.messageId !== target.messageId &&
          (msg.committedSeq !== null
            ? msg.committedSeq <= cutoff
            : isLegacyCommitted(msg) && msg.messageId < target.messageId)
        );
        return {
          prefixMessages: this.applyCommittedSnapshots(input.workspaceId, input.conversationId, bounded, cutoff),
          retryText: target.text
        };
      }
      // Legacy input without a recorded boundary: row order, never anything committed after the input.
      const targetSeq = target.committedSeq;
      const bounded = all.filter((msg) =>
        msg.messageId < target.messageId &&
        (msg.committedSeq !== null
          ? targetSeq === null || msg.committedSeq < targetSeq
          : isLegacyCommitted(msg))
      );
      return {
        prefixMessages: targetSeq === null
          ? bounded
          : this.applyCommittedSnapshots(input.workspaceId, input.conversationId, bounded, targetSeq - 1),
        retryText: target.text
      };
    }

    // For revised messages (revision >= 2), cut at the target revision's snapshot sequence rather than
    // the initial row's committed_seq so messages committed before that revision are included faithfully.
    const snapshotRow = this.db.prepare(query(
      "SELECT committed_seq AS committedSeq FROM conversation_message_snapshots",
      "WHERE workspace_id = ? AND conversation_id = ? AND message_id = ? AND revision = ?"
    )).get(input.workspaceId, input.conversationId, target.messageId, target.revision) as
      { committedSeq: number } | undefined;
    const effectiveCutoff = snapshotRow ? Number(snapshotRow.committedSeq) : target.committedSeq;
    if (effectiveCutoff !== null) {
      const cutoff = effectiveCutoff;
      const bounded = all.filter((msg) =>
        msg.committedSeq !== null
          ? msg.committedSeq <= cutoff
          : isLegacyCommitted(msg) && msg.messageId <= target.messageId
      );
      return {
        prefixMessages: this.applyCommittedSnapshots(input.workspaceId, input.conversationId, bounded, cutoff),
        retryText: null
      };
    }
    return {
      prefixMessages: all.filter((msg) =>
        msg.messageId <= target.messageId && (msg.committedSeq !== null || isLegacyCommitted(msg))
      ),
      retryText: null
    };
  }

  /** Replaces current text with the latest committed snapshot at or before cutoffSeq. */
  private applyCommittedSnapshots(
    workspaceId: string,
    conversationId: string,
    messages: ConversationMessage[],
    cutoffSeq: number
  ): ConversationMessage[] {
    if (messages.length === 0) return messages;
    const rows = this.db.prepare(query(
      "SELECT s.message_id AS messageId, s.revision, b.text, b.media_urls_json AS mediaUrlsJson, s.phase FROM conversation_message_snapshots s",
      "JOIN conversation_message_bodies b ON b.id = s.body_id",
      "WHERE s.workspace_id = ? AND s.conversation_id = ? AND s.committed_seq <= ? ORDER BY s.committed_seq ASC"
    )).all(workspaceId, conversationId, cutoffSeq) as Array<{ messageId: number; revision: number; text: string; mediaUrlsJson: string; phase: string }>;
    const latestByMessage = new Map<number, { revision: number; text: string; mediaUrlsJson: string; phase: string }>();
    for (const row of rows) latestByMessage.set(Number(row.messageId), row);
    const ordered = [...messages].sort((a, b) => {
      if (a.committedSeq !== null && b.committedSeq !== null && a.committedSeq !== b.committedSeq) {
        return a.committedSeq - b.committedSeq;
      }
      return a.messageId - b.messageId;
    });
    return ordered.map((msg) => {
      const snapshot = latestByMessage.get(msg.messageId);
      if (!snapshot) return msg;
      return { ...msg, text: snapshot.text, mediaUrls: readMediaUrls(snapshot.mediaUrlsJson), phase: snapshot.phase, revision: Number(snapshot.revision) };
    });
  }

  assertNoNativeForkAttempt(input: {
    workspaceId: string; sourceConversationId: string; actorId: string; clientRequestId: string; requestHash: string;
  }): void {
    const attempt = this.db.prepare(`SELECT request_hash AS requestHash FROM conversation_native_fork_attempts
      WHERE workspace_id = ? AND source_conversation_id = ? AND actor_id = ? AND client_request_id = ?`)
      .get(input.workspaceId,input.sourceConversationId,input.actorId,input.clientRequestId);
    if (attempt) throw new Error(attempt.requestHash === input.requestHash ? "native_fork_unconfirmed" : "client_request_id_conflict");
  }

  beginNativeForkAttempt(input: Parameters<ConversationRepository["assertNoNativeForkAttempt"]>[0]): void {
    this.transaction(() => {
      this.assertNoNativeForkAttempt(input);
      this.db.prepare(`INSERT INTO conversation_native_fork_attempts
        (workspace_id,source_conversation_id,actor_id,client_request_id,request_hash) VALUES (?,?,?,?,?)`)
        .run(input.workspaceId,input.sourceConversationId,input.actorId,input.clientRequestId,input.requestHash);
    });
  }

  findForkRequest(input: {
    workspaceId: string;
    sourceConversationId: string;
    actorId: string;
    clientRequestId: string;
  }): ForkRequestRecord | null {
    const row = this.db.prepare(query(
      "SELECT request_hash AS requestHash, child_conversation_id AS childConversationId",
      "FROM conversation_fork_requests",
      "WHERE workspace_id = ? AND source_conversation_id = ? AND actor_id = ? AND client_request_id = ?"
    )).get(input.workspaceId, input.sourceConversationId, input.actorId, input.clientRequestId) as
      ForkRequestRecord | undefined;
    return row ?? null;
  }

  /**
   * Returns the already-created child for a durable fork request, independent of the parent's
   * current generation or boundary validity. Throws on a request hash mismatch.
   */
  replayFork(input: {
    workspaceId: string;
    sourceConversationId: string;
    actorId: string;
    clientRequestId: string;
    requestHash: string;
    intent: ForkIntent;
    boundary: ForkBoundary;
  }): ForkResult | null {
    const prior = this.findForkRequest(input);
    if (!prior) return null;
    if (prior.requestHash !== input.requestHash) {
      throw new Error("client_request_id_conflict");
    }
    const existingChild = this.get(input.workspaceId, prior.childConversationId);
    if (!existingChild) throw new Error("conversation_not_found");
    const agentSource=parseAgentSource(this.db.prepare("SELECT creation_agent_source_json AS agentSource FROM conversations WHERE workspace_id=? AND conversation_id=?")
      .get(input.workspaceId,existingChild.conversationId)?.agentSource);
    const copied = this.db.prepare(
      "SELECT COUNT(*) AS count FROM conversation_messages WHERE workspace_id = ? AND conversation_id = ? AND item_key LIKE 'inherited:%'"
    ).get(input.workspaceId, existingChild.conversationId) as { count: number };
    const sourceInput = input.intent.kind!=="fork"&&input.boundary.kind==="beforeInput"
      ? this.getMessage(input.workspaceId,input.sourceConversationId,input.boundary.messageId) : null;
    return {
      conversation: existingChild,
      copiedMessageCount: Number(copied.count),
      retryText:input.intent.kind==="retry"?sourceInput?.text??null:null,
      ...(sourceInput?{sourceInput:{text:sourceInput.text,fileRefs:sourceInput.fileRefs,artifactIds:sourceInput.artifactIds,...(sourceInput.invocations?.length?{invocations:sourceInput.invocations}:{}),sourceWorkTarget:sourceInput.sourceWorkTarget}}:{}),
      replayed: true,
      ...(agentSource?{agentSource}:{})
    };
  }

  /**
   * Resolves the user input that produced an assistant message. Steer inputs share the native turn,
   * so more than one inbound input on that turn is reported as ambiguous instead of guessed.
   */
  resolveRegenerateInput(workspaceId: string, conversationId: string, assistantMessageId: number): RegenerateInputResolution {
    const assistant = this.getMessage(workspaceId, conversationId, assistantMessageId);
    if (!assistant || assistant.direction !== "outbound") {
      throw new Error("regenerate_target_not_found");
    }
    if (!assistant.turnId) {
      throw new Error("regenerate_input_unresolved");
    }
    const rows = this.db.prepare(query(
      "SELECT", MESSAGE_SELECT_COLUMNS, MESSAGE_FROM,
      "WHERE m.workspace_id = ? AND m.conversation_id = ? AND m.generation = ?",
      "AND m.source_conversation_id IS NULL AND m.backend_kind IS ? AND m.backend_session_id IS ?",
      "AND m.turn_id = ? AND m.direction = 'inbound' ORDER BY m.id ASC"
    )).all(workspaceId, conversationId, assistant.generation, assistant.execution?.backendKind??null, assistant.execution?.backendSessionId??null, assistant.turnId) as Array<Record<string, unknown>>;
    const candidates = rows.map((row) => this.mapMessage(row));
    if (candidates.length === 0) {
      throw new Error("regenerate_input_unresolved");
    }
    if (candidates.length > 1) {
      return { status: "ambiguous", candidates };
    }
    return { status: "ok", userMessage: candidates[0]! };
  }

  /**
   * Classifies every non-archived conversation before truncating each bucket, so page size never
   * hides a conversation that needs attention.
   */
  listActivityConversations(workspaceId: string, limit: number): ActivityConversations {
    const rows = this.db.prepare(query(
      "SELECT", this.conversationSelectColumns + ",",
      "(SELECT COUNT(*) FROM pending_approvals a JOIN conversation_turns t ON t.workspace_id=a.workspace_id AND t.backend_kind=a.backend_kind AND t.backend_session_id=a.thread_id AND t.turn_id=a.turn_id WHERE t.workspace_id=c.workspace_id AND t.conversation_id=c.conversation_id AND t.generation=c.generation AND a.status IN ('pending','uncertain')) AS pendingApprovalCount,",
      "(SELECT COUNT(*) FROM conversation_question_progress q WHERE q.workspace_id = c.workspace_id",
      "AND q.conversation_id = c.conversation_id AND q.generation=c.generation AND q.status IN ('open', 'uncertain')) AS pendingQuestionCount,",
      "(SELECT t.status FROM conversation_turns t WHERE t.workspace_id = c.workspace_id",
      "AND t.conversation_id = c.conversation_id ORDER BY t.updated_at DESC, t.rowid DESC LIMIT 1) AS lastTurnStatus,",
      "(SELECT m.direction FROM conversation_messages m WHERE m.workspace_id = c.workspace_id",
      "AND m.conversation_id = c.conversation_id ORDER BY m.id DESC LIMIT 1) AS lastDirection",
      "FROM conversations c WHERE c.workspace_id = ? AND c.archived_at IS NULL",
      "AND (c.bot_id IS NULL OR", botThreadAttentionSql("c"), ")",
      "ORDER BY c.pinned DESC, c.updated_at DESC, c.conversation_id DESC"
    )).all(workspaceId) as Array<Record<string, unknown>>;
    const result: ActivityConversations = {
      needsAttention: [], running: [], unread: [],
      totals: { needsAttention: 0, running: 0, unread: 0 }
    };
    const max = Math.max(1, limit);
    for (const row of rows) {
      const bucket = row.botId != null ? "needs_attention" : classifyActivity({
        pendingApprovalCount: Number(row.pendingApprovalCount ?? 0),
        pendingQuestionCount: Number(row.pendingQuestionCount ?? 0),
        lastTurnStatus: row.lastTurnStatus != null ? String(row.lastTurnStatus) : null,
        lastDirection: row.lastDirection != null ? String(row.lastDirection) : null
      });
      if (!bucket) continue;
      const key = bucket === "needs_attention" ? "needsAttention" : bucket;
      result.totals[key] += 1;
      if (result[key].length < max) result[key].push(this.mapConversation(row));
    }
    return result;
  }

  /** Native turn ownership is the history association, including after detaching its binding. */
  getConversationApproval(workspaceId:string,conversationId:string,requestKey:string):ConversationApprovalRecord|null {
    return this.readConversationApprovals(workspaceId,conversationId,"AND a.request_key=?", [requestKey],1)[0]??null;
  }

  currentTurnHasUnresolvedOrDeniedApproval(workspaceId:string,conversationId:string,turn:ConversationTurn):boolean{
    return this.readConversationApprovals(workspaceId,conversationId,
      "AND t.generation=c.generation AND t.backend_kind=? AND t.backend_session_id=? AND t.turn_id=? AND a.status!='accepted'",
      [turn.backendKind,turn.backendSessionId,turn.turnId],1).length>0;
  }

  /** Only canonical current-generation approval rows can gate Goal dispatch.
   * A declined operation on the latest Goal-owned turn stops automatic
   * continuation; an explicit operator resume does not replay that decision.
   */
  goalApprovalGate(workspaceId:string,conversationId:string,goalId:string,goalGeneration:number,automatic:boolean):"pending"|"denied"|null {
    const active=this.readConversationApprovals(workspaceId,conversationId,
      "AND t.generation=c.generation AND a.status IN ('pending','timing_out','forwarding','uncertain')",[],1);
    if(active.length)return "pending";
    if(!automatic)return null;
    const denied=this.db.prepare(`SELECT 1 FROM pending_approvals a
      JOIN conversation_turns t ON t.workspace_id=a.workspace_id AND t.backend_kind=a.backend_kind
        AND t.backend_session_id=a.thread_id AND t.turn_id=a.turn_id
      JOIN conversations c ON c.workspace_id=t.workspace_id AND c.conversation_id=t.conversation_id
      JOIN conversation_send_requests r ON r.rowid=(SELECT rowid FROM conversation_send_requests
        WHERE workspace_id=t.workspace_id AND conversation_id=t.conversation_id
          AND generation=t.generation AND status='accepted' ORDER BY rowid DESC LIMIT 1)
      WHERE t.workspace_id=? AND t.conversation_id=? AND t.generation=c.generation
        AND a.status IN ('declined','expired','orphaned') AND t.status='completed'
        AND r.actor_id='legacy:goal' AND substr(r.request_id,1,length(?))=?
        AND r.backend_kind=t.backend_kind AND r.backend_session_id=t.backend_session_id AND r.turn_id=t.turn_id
      LIMIT 1`).get(workspaceId,conversationId,"goal:"+goalId+":"+goalGeneration+":","goal:"+goalId+":"+goalGeneration+":");
    return denied?"denied":null;
  }

  countPendingApprovals(workspaceId:string,conversationId:string):number {
    return Number(this.db.prepare(`SELECT COUNT(*) AS count FROM pending_approvals a JOIN conversation_turns t ON t.workspace_id=a.workspace_id AND t.backend_kind=a.backend_kind AND t.backend_session_id=a.thread_id AND t.turn_id=a.turn_id
      JOIN conversations c ON c.workspace_id=t.workspace_id AND c.conversation_id=t.conversation_id
      WHERE t.workspace_id=? AND t.conversation_id=? AND t.generation=c.generation AND c.execution_closed_at IS NULL AND a.status IN ('pending','uncertain')`)
      .get(workspaceId,conversationId)?.count??0);
  }

  listConversationApprovals(workspaceId:string,conversationId:string,limit:number):ConversationApprovalRecord[] {
    // Active interactions must not disappear when the historical page is full.
    return [
      ...this.readConversationApprovals(workspaceId,conversationId,"AND a.status IN ('pending','timing_out','forwarding','uncertain') AND t.generation=c.generation",[]),
      ...this.readConversationApprovals(workspaceId,conversationId,"AND NOT (a.status IN ('pending','timing_out','forwarding','uncertain') AND t.generation=c.generation)",[],limit)
    ];
  }

  private readConversationApprovals(workspaceId:string,conversationId:string,where:string,params:(string|number)[],limit?:number):ConversationApprovalRecord[] {
    return this.db.prepare(`SELECT a.request_key AS requestKey,a.thread_id AS threadId,a.turn_id AS turnId,
      a.backend_kind AS backendKind,a.method,a.payload_json AS payloadJson,a.status,a.attempted_decision AS attemptedDecision,
      a.created_at AS createdAt,a.resolved_at AS resolvedAt,t.generation
      FROM pending_approvals a JOIN conversation_turns t ON t.workspace_id=a.workspace_id AND t.backend_kind=a.backend_kind AND t.backend_session_id=a.thread_id AND t.turn_id=a.turn_id
      JOIN conversations c ON c.workspace_id=t.workspace_id AND c.conversation_id=t.conversation_id
      WHERE t.workspace_id=? AND t.conversation_id=? ${where}
      ORDER BY a.created_at DESC,a.request_key DESC ${limit===undefined?"":"LIMIT ?"}`)
      .all(workspaceId,conversationId,...params,...(limit===undefined?[]:[limit])) as unknown as ConversationApprovalRecord[];
  }

  listApprovalHistory(workspaceId:string,conversationId:string,limit:number,before?:string):ConversationApprovalRecord[]{
    // A stable opaque keyset cursor identifies a row of this Thread, not a native request id.
    const anchor=before?this.getConversationApproval(workspaceId,conversationId,before):null;
    if(before&&!anchor)throw new Error("invalid_interaction_cursor");
    return this.readConversationApprovals(workspaceId,conversationId,
      anchor?"AND (a.created_at<? OR (a.created_at=? AND a.request_key<?))":"",
      anchor?[anchor.createdAt,anchor.createdAt,anchor.requestKey]:[],limit);
  }

  createFork(input: {
    workspaceId: string;
    sourceConversationId: string;
    sourceGeneration: number;
    boundary: ForkBoundary;
    intent: ForkIntent;
    forkMode: ForkMode;
    handoffMeta: Record<string, unknown> | null;
    actorId: string;
    clientRequestId: string;
    aiSettings?: {
      backendKind: BackendKind | null;
      model: string | null;
      reasoningEffort: string | null;
    };
    /** Resolved selection at creation; not part of the client-request hash. */
    initialAiSettings?: Omit<ConversationAiOverride, "revision">;
    fileRefs?: FileRef[];
    artifactIds?: string[];
    invocations?:InvocationRef[];
    target?: {rootId:string;workingDirectory?:string};
    cwd?:string;
    /** Resolved before the fork; persisted atomically with the child and replay receipt. */
    workTarget?: SourceWorkTarget;

    /** Native session created by a backend fork; becomes the child's execution head. */
    nativeBinding?: { backendKind: BackendKind; backendSessionId: string; backendSessionDirectory: string | null };
    /** Internal system-owned fork ID, never accepted from a client. */
    childConversationId?: string;
    agentSource?:AgentOperationSource;
    operatorCreated?:boolean;
  }): ForkResult {
    const requestHash = computeForkRequestHash({
      sourceGeneration: input.sourceGeneration,
      boundary: input.boundary,
      intent: input.intent,
      ...(input.aiSettings ? { aiSettings: input.aiSettings } : {}),
      ...(input.fileRefs ? { fileRefs: input.fileRefs } : {}),
      ...(input.artifactIds ? { artifactIds: input.artifactIds } : {}),
      ...(input.invocations!==undefined?{invocations:input.invocations}:{}),
      ...(input.target?{target:input.target}:{}),
      ...(input.cwd!==undefined?{cwd:input.cwd}:{}),
      ...(input.agentSource?{caller:input.agentSource.caller}:{})
    });
    return this.transaction(() => {
      // Durable replay wins over current parent state: the parent may have moved on since.
      const identity = {
        workspaceId: input.workspaceId,
        sourceConversationId: input.sourceConversationId,
        actorId: input.actorId,
        clientRequestId: input.clientRequestId,
        requestHash,
      };
      const replayed = this.replayFork({ ...identity, intent: input.intent, boundary: input.boundary });
      if (replayed) return replayed;
      if (!input.nativeBinding) this.assertNoNativeForkAttempt(identity);

      const source = this.get(input.workspaceId, input.sourceConversationId);
      if (!source) throw new Error("conversation_not_found");
      // A Home is owned by its Bot; a branch of it would have no Home cwd.
      if (source.botRole === "home") throw new Error("bot_home_fork_unsupported");
      const { prefixMessages, retryText } = this.resolveForkPrefix({
        workspaceId: input.workspaceId,
        conversationId: input.sourceConversationId,
        sourceGeneration: input.sourceGeneration,
        boundary: input.boundary
      });

      const sourceInput=input.intent.kind!=="fork"&&input.boundary.kind==="beforeInput"
        ? this.getMessage(input.workspaceId,input.sourceConversationId,input.boundary.messageId) : null;
      const childId = input.childConversationId ?? "conv_" + randomUUID();
      // Edit/Retry replaces the source Thread, so only an explicit Fork gets a distinguishing title.
      const replacesSource = input.intent.kind !== "fork";
      const childTitle = source.title && !replacesSource ? `${source.title} (fork)` : source.title;
      const latestAnchor = [...prefixMessages].reverse().find(msg => msg.direction === "inbound" || msg.kind === "assistant") ?? prefixMessages.at(-1);
      const boundaryMessageId = input.boundary.kind === "latest" ? latestAnchor?.messageId ?? null : input.boundary.messageId;
      const boundaryRevision = input.boundary.kind === "latest" ? latestAnchor?.revision ?? null : input.boundary.revision;

      this.db
        .prepare(
          query(
            "INSERT INTO conversations",
            "(workspace_id, conversation_id, generation, title, parent_conversation_id, parent_generation,",
            "fork_boundary_kind, fork_boundary_message_id, fork_boundary_revision, fork_intent, fork_mode, handoff_meta_json)",
            "VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
          )
        )
        .run(
          input.workspaceId,
          childId,
          childTitle,
          input.sourceConversationId,
          input.sourceGeneration,
          input.boundary.kind,
          boundaryMessageId,
          boundaryRevision,
          input.intent.kind,
          input.forkMode,
          input.handoffMeta ? JSON.stringify(input.handoffMeta) : null
        );

      if(source.botId&&source.botRole)this.assignBot(input.workspaceId,childId,{id:source.botId,role:source.botRole});
      if(input.agentSource)this.db.prepare("UPDATE conversations SET creation_agent_source_json=? WHERE workspace_id=? AND conversation_id=?")
        .run(JSON.stringify(input.agentSource),input.workspaceId,childId);
      if(input.workTarget?.projectId===null){
        this.db.prepare("UPDATE conversations SET unassigned_cwd=? WHERE workspace_id=? AND conversation_id=?")
          .run(input.workTarget.workingDir,input.workspaceId,childId);
      }else if(input.workTarget) {
        this.db.prepare("INSERT INTO conversation_project_bindings(workspace_id,conversation_id,project_id,working_dir,checkout_root) VALUES(?,?,?,?,?)")
          .run(input.workspaceId,childId,input.workTarget.projectId,input.workTarget.workingDir,input.workTarget.checkoutRoot??null);
      } else {
        const inheritedCwd=this.getUnassignedCwd(input.workspaceId,input.sourceConversationId);
        if(inheritedCwd)this.db.prepare("UPDATE conversations SET unassigned_cwd=? WHERE workspace_id=? AND conversation_id=?")
          .run(inheritedCwd,input.workspaceId,childId);
        // Low-level forks inherit the existing target in
        // the same transaction as the child, even if the host disconnects.
        this.db.prepare("INSERT INTO conversation_project_bindings(workspace_id,conversation_id,project_id,working_dir,checkout_root) SELECT workspace_id,?,project_id,working_dir,checkout_root FROM conversation_project_bindings WHERE workspace_id=? AND conversation_id=?")
          .run(childId,input.workspaceId,input.sourceConversationId);
      }
      if(input.intent.kind!=="fork"){
        new ArtifactRepository(this.db).grantForkInputArtifacts(input.workspaceId,input.sourceConversationId,childId,
          input.artifactIds??sourceInput?.artifactIds??[]);
      }
      for (let i = 0; i < prefixMessages.length; i += 1) {
        const msg = prefixMessages[i]!;
        const bodyId = this.forkMessageBody(input.workspaceId, msg);
        // A current project binding is not evidence of a historical execution path.
        const workTarget = msg.sourceWorkTarget;
        const beforeSeq = this.latestSeq(input.workspaceId, childId);
        const inserted = this.db
          .prepare(
            query(
              "INSERT INTO conversation_messages",
              "(workspace_id, conversation_id, generation, backend_kind, backend_session_id, turn_id,native_item_id,",
              "item_key,direction,kind,phase,source_conversation_id,source_message_id,source_work_target_json,",
              "file_refs_json,created_at,updated_at,body_id,invocations_json)",
              "VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
            )
          )
          .run(
            input.workspaceId,
            childId,
            msg.execution?.backendKind??null,
            msg.execution?.backendSessionId??null,
            msg.execution?.turnId??null,
            msg.execution?.itemId??null,
            `inherited:${msg.messageId}:${i}`,
            msg.direction,
            msg.kind,
            msg.phase,
            msg.sourceConversationId ?? input.sourceConversationId,
            msg.sourceMessageId ?? msg.messageId,
            workTarget ? JSON.stringify(workTarget) : null,
            msg.fileRefs.length > 0 ? JSON.stringify(msg.fileRefs) : null,
            msg.createdAt,
            msg.updatedAt,
            bodyId,
            msg.invocations?.length?JSON.stringify(msg.invocations):null
          );
        // Give inherited rows their own committed order in the child so the child can be forked again.
        const childMessageId = Number(inserted.lastInsertRowid);
        this.attachArtifacts(childMessageId, input.workspaceId, msg.artifactIds);
        const seq = this.insertEvent(input.workspaceId, childId, "message.upserted",
          { messageId: childMessageId, revision: 1, turnId: null, phase: msg.phase, inherited: true },
          `inherited:${childMessageId}`);
        if (msg.direction === "inbound") {
          this.db.prepare("UPDATE conversation_messages SET input_boundary_seq = ? WHERE id = ?").run(beforeSeq, childMessageId);
        }
        this.commitMessageInTransaction(input.workspaceId, childId, childMessageId, seq);
      }

      if (input.nativeBinding) {
        this.db.prepare(query(
          "INSERT INTO conversation_backend_sessions",
          "(workspace_id, conversation_id, backend_kind, backend_session_id, backend_session_directory, updated_at)",
          "VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)"
        )).run(input.workspaceId, childId, input.nativeBinding.backendKind, input.nativeBinding.backendSessionId,
          input.nativeBinding.backendSessionDirectory);
        this.db.prepare(query(
          "UPDATE conversations SET execution_head_backend = ?, execution_head_session_id = ?, execution_head_generation = 0",
          "WHERE workspace_id = ? AND conversation_id = ?"
        )).run(input.nativeBinding.backendKind, input.nativeBinding.backendSessionId, input.workspaceId, childId);
      }

      const childSettings = input.initialAiSettings ?? input.aiSettings;
      if (childSettings) {
        this.db
          .prepare(
            query(
              "INSERT INTO conversation_ai_settings(workspace_id, conversation_id, backend_kind, model, reasoning_effort, revision)",
              "VALUES (?, ?, ?, ?, ?, 1)"
            )
          )
          .run(
            input.workspaceId,
            childId,
            childSettings.backendKind,
            childSettings.model,
            childSettings.reasoningEffort
          );
      }

      this.db
        .prepare(
          query(
            "INSERT INTO conversation_fork_requests",
            "(workspace_id, source_conversation_id, actor_id, client_request_id, request_hash, child_conversation_id)",
            "VALUES (?, ?, ?, ?, ?, ?)"
          )
        )
        .run(
          input.workspaceId,
          input.sourceConversationId,
          input.actorId,
          input.clientRequestId,
          requestHash,
          childId
        );

      if (input.nativeBinding) {
        this.db.prepare(`DELETE FROM conversation_native_fork_attempts WHERE workspace_id = ? AND source_conversation_id = ?
          AND actor_id = ? AND client_request_id = ? AND request_hash = ?`)
          .run(input.workspaceId,input.sourceConversationId,input.actorId,input.clientRequestId,requestHash);
      }

      // Archived in the same transaction as the child. A replay returns above, so a
      // later Unarchive is never undone. Work that blocks Archive keeps the source.
      if(replacesSource&&!source.archivedAt)this.archiveReplacedThread(input.workspaceId,source,childId,source.attrRevision);

      const boundarySeq=this.insertEvent(input.workspaceId, childId, "conversation.forked", {
        parentConversationId: input.sourceConversationId,
        forkMode: input.forkMode,
        forkIntent: input.intent.kind,
        copiedMessageCount: prefixMessages.length
      });
      if(input.operatorCreated&&!input.agentSource)this.emitThreadCreated({workspaceId:input.workspaceId,conversationId:childId,boundarySeq,
        ...(input.workTarget?{workTarget:input.workTarget}:{}),...(childSettings?{aiSettings:childSettings}:{}),
        ...(input.nativeBinding?{backendSessionId:input.nativeBinding.backendSessionId}:{})});

      return {
        conversation: this.get(input.workspaceId, childId)!,
        copiedMessageCount: prefixMessages.length,
        retryText,
        ...(sourceInput?{sourceInput:{text:sourceInput.text,fileRefs:sourceInput.fileRefs,artifactIds:sourceInput.artifactIds,...(sourceInput.invocations?.length?{invocations:sourceInput.invocations}:{}),sourceWorkTarget:sourceInput.sourceWorkTarget}}:{}),
        replayed: false,
        ...(input.agentSource?{agentSource:input.agentSource}:{})
      };
    });
  }

  listBranches(workspaceId: string, conversationId: string): BranchSummary[] {
    const self = this.get(workspaceId, conversationId);
    if (!self) return [];
    const results: BranchSummary[] = [];
    const toBranch = (row: ConversationRecord, relation: BranchSummary["relation"]): BranchSummary => ({
      conversationId: row.conversationId,
      title: row.title,
      parentConversationId: row.parentConversationId,
      forkMode: row.forkMode,
      forkIntent: row.forkIntent,
      forkBoundaryKind: row.forkBoundaryKind,
      forkBoundaryMessageId: row.forkBoundaryMessageId,
      handoffMeta: row.handoffMeta,
      relation,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt
    });

    if (self.parentConversationId) {
      const parent = this.get(workspaceId, self.parentConversationId);
      if (parent) {
        results.push(toBranch(parent, "parent"));
      }
      const siblings = this.db
        .prepare(
          query(
            "SELECT",
            this.conversationSelectColumns,
            "FROM conversations WHERE workspace_id = ? AND parent_conversation_id = ? AND conversation_id <> ?",
            "ORDER BY created_at DESC"
          )
        )
        .all(workspaceId, self.parentConversationId, conversationId) as Array<Record<string, unknown>>;
      for (const row of siblings) {
        results.push(toBranch(this.mapConversation(row), "sibling"));
      }
    }

    results.push(toBranch(self, "self"));

    const children = this.db
      .prepare(
        query(
          "SELECT",
          this.conversationSelectColumns,
          "FROM conversations WHERE workspace_id = ? AND parent_conversation_id = ?",
          "ORDER BY created_at DESC"
        )
      )
      .all(workspaceId, conversationId) as Array<Record<string, unknown>>;
    for (const row of children) {
      results.push(toBranch(this.mapConversation(row), "child"));
    }

    return results;
  }

  /** Permanently end logical execution after explicit operator abandonment.
   * The caller holds the Thread lock and has checked all known native sessions.
   * This never claims that an uncertain input or external effect was cancelled. */
  private closeExecution(workspaceId:string,conversationId:string):void {
    const current=this.get(workspaceId,conversationId)!;
    if(current.executionClosedAt)return;
    if(!this.requiresRecovery(workspaceId,conversationId))throw new Error("conversation_recovery_not_required");
    this.assertNoInFlightExecution(workspaceId,conversationId);
    this.commitPartialDrafts(workspaceId,conversationId,current.generation);
    const scope={workspaceId,conversationId};
    this.db.prepare(`UPDATE conversations SET execution_closed_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP
      WHERE workspace_id=@workspaceId AND conversation_id=@conversationId`).run(scope);
    this.db.prepare(`UPDATE conversation_turns SET status='unknown',updated_at=CURRENT_TIMESTAMP
      WHERE workspace_id=@workspaceId AND conversation_id=@conversationId AND status='running'`).run(scope);
    this.db.prepare(`UPDATE pending_approvals AS a SET status='orphaned',status_updated_at=CURRENT_TIMESTAMP,
      resolved_at=CURRENT_TIMESTAMP WHERE a.workspace_id=@workspaceId AND a.status='pending'
      AND EXISTS(SELECT 1 FROM conversation_turns t WHERE t.workspace_id=a.workspace_id
        AND t.backend_kind=a.backend_kind AND t.backend_session_id=a.thread_id AND t.turn_id=a.turn_id
        AND t.conversation_id=@conversationId)`).run(scope);
    this.db.prepare(`UPDATE conversation_question_progress SET status='uncertain',revision=revision+1,updated_at=CURRENT_TIMESTAMP
      WHERE workspace_id=@workspaceId AND conversation_id=@conversationId AND status='open'`).run(scope);
    this.db.prepare(`UPDATE conversation_queue_items SET status='removed',error_code='conversation_execution_closed',
      revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE workspace_id=@workspaceId AND conversation_id=@conversationId
      AND status IN ('queued','failed','uncertain')`).run(scope);
    this.db.prepare(`UPDATE conversation_queues SET paused=1,pause_reason='conversation_execution_closed',revision=revision+1
      WHERE workspace_id=@workspaceId AND conversation_id=@conversationId`).run(scope);
    this.db.prepare(`UPDATE nexus_goals SET status='cancelled',cancelled_at=CURRENT_TIMESTAMP,
      blocked_reason='conversation_execution_closed',updated_at=CURRENT_TIMESTAMP
      WHERE workspace_id=@workspaceId AND conversation_id=@conversationId AND status NOT IN ('complete','cancelled')`).run(scope);
    // Receipt evidence wins over an unresolved notification claim.
    this.db.prepare(`UPDATE tasks AS t SET
      notified_finished_at=CASE WHEN EXISTS(SELECT 1 FROM conversation_send_requests r
        WHERE r.workspace_id=t.workspace_id AND r.conversation_id=t.conversation_id
          AND r.actor_id='legacy:task' AND r.request_id='task:'||t.id||':finished' AND r.status='accepted')
        THEN CURRENT_TIMESTAMP ELSE NULL END,
      finish_notification_abandoned_at=CASE WHEN EXISTS(SELECT 1 FROM conversation_send_requests r
        WHERE r.workspace_id=t.workspace_id AND r.conversation_id=t.conversation_id
          AND r.actor_id='legacy:task' AND r.request_id='task:'||t.id||':finished' AND r.status='accepted')
        THEN NULL ELSE CURRENT_TIMESTAMP END,
      finish_notification_abandon_reason=CASE WHEN EXISTS(SELECT 1 FROM conversation_send_requests r
        WHERE r.workspace_id=t.workspace_id AND r.conversation_id=t.conversation_id
          AND r.actor_id='legacy:task' AND r.request_id='task:'||t.id||':finished' AND r.status='accepted')
        THEN NULL ELSE 'conversation_execution_closed' END,
      finished_notification_claimed_at=NULL,updated_at=CURRENT_TIMESTAMP
      WHERE t.workspace_id=@workspaceId AND t.conversation_id=@conversationId
        AND t.status IN ('succeeded','failed') AND t.finish_notification_abandoned_at IS NULL
        AND (t.notified_finished_at IS NULL OR t.finished_notification_claimed_at IS NOT NULL)`).run(scope);
    this.db.prepare(`UPDATE cron_runs SET state='skipped',reason_code='conversation_execution_closed',
      finished_at_ms=CAST(unixepoch('subsec')*1000 AS INTEGER)
      WHERE workspace_id=@workspaceId AND state='queued'
        AND (conversation_id=@conversationId OR json_extract(event_json,'$.conversationId')=@conversationId)`).run(scope);
    this.insertEvent(workspaceId,conversationId,"conversation.execution_closed",{});
    this.insertEvent(workspaceId,conversationId,"queue.changed",{});
  }

  /** In-flight work cannot be abandoned as if its native operation had stopped. */
  assertNoInFlightExecution(workspaceId:string,conversationId:string):void{
    if(this.db.prepare(`
      SELECT 1 FROM conversation_send_requests WHERE workspace_id=@workspaceId AND conversation_id=@conversationId AND status='reserved'
      UNION ALL SELECT 1 FROM conversation_queue_items WHERE workspace_id=@workspaceId AND conversation_id=@conversationId AND status='dispatching'
      UNION ALL SELECT 1 FROM tasks WHERE workspace_id=@workspaceId AND conversation_id=@conversationId AND status IN ('queued','running')
      UNION ALL SELECT 1 FROM conversation_question_progress WHERE workspace_id=@workspaceId AND conversation_id=@conversationId AND status='forwarding'
      UNION ALL SELECT 1 FROM pending_approvals a JOIN conversation_turns t ON t.workspace_id=a.workspace_id
        AND t.backend_kind=a.backend_kind AND t.backend_session_id=a.thread_id AND t.turn_id=a.turn_id
        WHERE t.workspace_id=@workspaceId AND t.conversation_id=@conversationId AND a.status IN ('forwarding','timing_out')
      UNION ALL SELECT 1 FROM cron_runs WHERE workspace_id=@workspaceId AND state IN ('preparing','dispatching')
        AND (conversation_id=@conversationId OR json_extract(event_json,'$.conversationId')=@conversationId)
      LIMIT 1`).get({workspaceId,conversationId}))throw new Error("conversation_has_pending_work");
  }

  /** An uncertain start with no durable native identity cannot establish idle. */
  hasUnboundUncertainSend(workspaceId:string,conversationId:string):boolean{
    return Boolean(this.db.prepare(`SELECT 1 FROM conversation_send_requests r JOIN conversations c
      ON c.workspace_id=r.workspace_id AND c.conversation_id=r.conversation_id
      WHERE r.workspace_id=? AND r.conversation_id=? AND r.generation=c.generation
        AND r.status='uncertain' AND (r.backend_kind IS NULL OR r.backend_session_id IS NULL) LIMIT 1`)
      .get(workspaceId,conversationId));
  }
}
