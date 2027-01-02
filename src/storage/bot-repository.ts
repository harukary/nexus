import { BotMessageRepository } from "./bot-message-repository.js";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { BackendKind } from "../backends/port.js";
import type {
  BotAttention, BotHomeToolProfile, BotNoticeKind, BotNoticeRecord, BotNoticeScope, BotRecord, BotStatus, BotWakeRecord, BotWakeState
} from "../bots/types.js";
import { parseBotHomeToolProfileJson, serializeBotHomeToolProfile } from "../bots/home-tool-profile.js";
import { botWakeActor } from "../bots/types.js";
import { captureExecutionSource } from "./automation-provenance.js";
import { hasPendingThreadWork, recoveryRequiredSql } from "./conversation-work.js";

const BOT_COLUMNS = `id,workspace_id AS workspaceId,slug,name,icon,is_leader AS isLeader,status,
  create_request_id AS createRequestId,home_conversation_id AS homeConversationId,home_seed_json AS homeSeedJson,
  home_tool_profile_json AS homeToolProfileJson,project_ids_json AS projectIdsJson,
  paused_at AS pausedAt,pinned_at AS pinnedAt,muted_at AS mutedAt,last_read_message_id AS lastReadMessageId,
  revision,created_at AS createdAt,updated_at AS updatedAt`;
const WAKE_COLUMNS = `id,bot_id AS botId,reason,source_key AS sourceKey,payload_json AS payloadJson,batch_id AS batchId,
  batch_prompt AS batchPrompt,state,send_request_id AS sendRequestId,created_at AS createdAt,updated_at AS updatedAt`;
const NOTICE_COLUMNS = `id,bot_id AS botId,kind,topic_key AS topicKey,thread_id AS threadId,text,options_json AS optionsJson,scope,
  turn_id AS turnId,answer_json AS answerJson,answered_at AS answeredAt,delivered_to_home_at AS deliveredToHomeAt,state,
  created_at AS createdAt,updated_at AS updatedAt`;
/** Millisecond UTC, so a notice raised right after a look still counts as unseen. */
const NOW = "strftime('%Y-%m-%d %H:%M:%f','now')";
/** Notices Nexus raises itself. They never count against the Bot or reach its prompt. */
const SYSTEM_TOPIC = "system:";
/** Unread notices, or days without a look, after which clock-only work rests. */
export const QUIET_UNSEEN_NOTICES = 3;
export const QUIET_IDLE_DAYS = 7;

function mapBot(row: Record<string, unknown>): BotRecord {
  const { homeSeedJson, homeToolProfileJson, projectIdsJson, isLeader, ...rest } = row;
  return {
    ...(rest as unknown as Omit<BotRecord, "isLeader" | "homeSeed" | "homeToolProfile" | "projectIds">),
    isLeader: Boolean(isLeader),
    homeSeed: typeof homeSeedJson === "string" ? JSON.parse(homeSeedJson) as BotRecord["homeSeed"] : null,
    homeToolProfile: parseBotHomeToolProfileJson(homeToolProfileJson),
    projectIds: typeof projectIdsJson === "string" ? JSON.parse(projectIdsJson) as string[] : null
  };
}

/** Actor ids of canonical sends made for a Bot. */
export const botDispatchActor = (botId: string) => `bot:${botId}`;
export { botWakeActor };

/** Internal follow-ups that continue whoever started the work before them. */
const CONTINUATION_ACTORS = "('legacy:task','legacy:goal')";

export interface BotWorkThread {
  conversationId: string;
  title: string | null;
  projectId: string | null;
  updatedAt: string;
  archivedAt: string | null;
  attrRevision: number;
  lastTurnStatus: string | null;
}

type WorkTurn = { conversationId: string; backendKind: string; backendSessionId: string; turnId: string };
export type CronWorkCaller = WorkTurn | { conversationId: string; taskId: string };

/** The first accepted send owns a turn, even if another actor steers it.
 * A Task or Goal started under Automation carries its exact run on the start
 * input. Never substitute the latest cron in the Thread for that run. */
function workTurnActor(db: DatabaseSync, workspaceId: string, turn: WorkTurn): string | null {
  const { conversationId, backendKind, backendSessionId, turnId } = turn;
  const args = [workspaceId, conversationId, backendKind, backendSessionId, turnId];
  const owner = db.prepare(`SELECT rowid AS id, actor_id AS actor, request_id AS requestId FROM conversation_send_requests
    WHERE workspace_id=? AND conversation_id=? AND backend_kind=? AND backend_session_id=? AND turn_id=?
      AND status='accepted' ORDER BY rowid LIMIT 1`).get(...args);
  if (!owner) return null;
  if (owner.actor === "legacy:cron") {
    // The turn can finish before scheduler settlement. Dispatch already bound the exact target and key.
    const run = db.prepare(`SELECT work_actor_id AS actor FROM cron_runs
      WHERE workspace_id=? AND conversation_id=? AND request_key=?`).get(workspaceId, conversationId, owner.requestId!);
    return typeof run?.actor === "string" ? run.actor : null;
  }
  if (owner.actor === "legacy:task" || owner.actor === "legacy:goal") {
    const source = db.prepare(`SELECT i.automation_run_id AS runId, r.work_actor_id AS actor FROM conversation_inputs i
      LEFT JOIN cron_runs r ON r.id=i.automation_run_id AND r.workspace_id=i.workspace_id AND r.conversation_id=i.conversation_id
      WHERE i.workspace_id=? AND i.conversation_id=? AND i.backend_kind=? AND i.backend_session_id=? AND i.turn_id=?
        AND i.mode='start' ORDER BY i.id LIMIT 1`).get(...args);
    if (source?.runId) return typeof source.actor === "string" ? source.actor : null;
    const prior = db.prepare(`SELECT actor_id AS actor FROM conversation_send_requests WHERE workspace_id=? AND conversation_id=?
      AND rowid<? AND status='accepted' AND mode='start' AND actor_id NOT IN ${CONTINUATION_ACTORS} ORDER BY rowid DESC LIMIT 1`)
      .get(workspaceId, conversationId, owner.id!);
    return typeof prior?.actor === "string" ? prior.actor : null;
  }
  return String(owner.actor);
}

/** Caller identity is a lookup key only. Resolve the current execution on this Host. */
export function captureCronWorkActor(db: DatabaseSync, workspaceId: string, caller: CronWorkCaller): string | null {
  const { conversationId } = caller;
  let turn: WorkTurn;
  if ("taskId" in caller) {
    const source = captureExecutionSource(db, { workspaceId, conversationId, parentTaskId: caller.taskId });
    if (!source?.backend || !source.backendSessionId || !source.turnId) return null;
    turn = { conversationId, backendKind: source.backend, backendSessionId: source.backendSessionId, turnId: source.turnId };
  } else {
    turn = caller;
  }
  // A managed Task may outlive its initiating turn, but never its Thread generation.
  const active = db.prepare(`SELECT 1 FROM conversation_turns t JOIN conversations c USING(workspace_id,conversation_id,generation)
    WHERE t.workspace_id=? AND t.conversation_id=? AND t.backend_kind=? AND t.backend_session_id=? AND t.turn_id=?
      AND (t.status='running' OR ?=1) AND c.archived_at IS NULL AND c.execution_closed_at IS NULL AND c.bot_role='work'`)
    .get(workspaceId, conversationId, turn.backendKind, turn.backendSessionId, turn.turnId, "taskId" in caller ? 1 : 0);
  return active ? workTurnActor(db, workspaceId, turn) : null;
}

/** Called inside the transaction that commits a terminal turn. */
export function recordBotTurnWake(db: DatabaseSync, input: WorkTurn & {
  workspaceId: string; status: "completed" | "failed" | "interrupted";
}): void {
  const thread = db.prepare(`SELECT c.bot_id AS botId FROM conversations c JOIN bots b ON b.id=c.bot_id AND b.workspace_id=c.workspace_id
    WHERE c.workspace_id=? AND c.conversation_id=? AND c.bot_role='work' AND b.status<>'deleted'`)
    .get(input.workspaceId, input.conversationId) as { botId: string } | undefined;
  if (!thread || workTurnActor(db, input.workspaceId, input) !== botDispatchActor(thread.botId)) return;
  db.prepare("INSERT INTO bot_wakes(id,bot_id,reason,source_key,payload_json) VALUES(?,?,?,?,?) ON CONFLICT(bot_id,source_key) DO NOTHING")
    .run("wake_" + randomUUID(), thread.botId, "turn_" + input.status, `turn:${input.conversationId}:${input.turnId}`,
      JSON.stringify({ conversationId: input.conversationId, turnId: input.turnId, status: input.status }));
}

interface NeedsYouThreadRow {
  botId: string;
  botName: string;
  threadId: string;
  threadRole: "home" | "work";
  title: string | null;
  createdAt: string;
}

export interface BotNeedsYouRows {
  approvals: Array<NeedsYouThreadRow & { requestKey: string; method: string }>;
  questions: Array<NeedsYouThreadRow & { requestId: string; promptsJson: string }>;
  asks: Array<BotNoticeRecord & { botName: string }>;
  uncertainWakes: Array<{ botId: string; botName: string; batchId: string; threadId: string | null; createdAt: string }>;
  recoveryThreads: NeedsYouThreadRow[];
}

export interface BotRunDelivery {
  state: "queued" | "dispatching" | "accepted" | "uncertain" | "skipped";
  actorId: string;
  requestId: string | null;
  conversationId: string | null;
  generation: number | null;
  backendKind: BackendKind | null;
  backendSessionId: string | null;
  turnId: string | null;
  noticeCount: number;
}

/** Drive each history lookup from the Bot's Homes. CROSS JOIN keeps SQLite from
 * scanning every message or input in the workspace before checking Home ownership. */
const LAST_SEEN = `WITH homes AS MATERIALIZED (
  SELECT h.workspace_id,h.conversation_id FROM bots b
  JOIN conversations h ON h.workspace_id=b.workspace_id AND h.bot_id=b.id AND h.bot_role='home'
  WHERE b.id=@botId
), human AS (
  SELECT max(julianday(i.created_at)) AS at,max(i.message_id) AS id FROM homes h
  CROSS JOIN conversation_inputs i ON i.workspace_id=h.workspace_id AND i.conversation_id=h.conversation_id
  WHERE i.origin='human'
), seen AS MATERIALIZED (
  SELECT max(julianday(COALESCE(b.seen_at,b.created_at)),COALESCE(human.at,0)) AS at,
    CASE WHEN b.last_read_message_id IS NOT NULL THEN max(b.last_read_message_id,COALESCE(human.id,0)) END AS position
  FROM bots b CROSS JOIN human WHERE b.id=@botId)`;
const LAST_HUMAN_INPUT = `SELECT max(julianday(i.created_at)) FROM conversation_inputs i
  JOIN conversations c ON c.workspace_id=i.workspace_id AND c.conversation_id=i.conversation_id
  WHERE c.bot_id=@botId AND c.bot_role='home' AND i.origin='human'`;

/** A reply of a turn that has not ended may still turn out to be silent. */
const ENDED_REPLY = `m.direction='outbound' AND m.kind='assistant' AND m.phase='final' AND m.silent=0
  AND NOT EXISTS(SELECT 1 FROM conversation_turns t WHERE t.workspace_id=m.workspace_id
    AND t.conversation_id=m.conversation_id AND t.turn_id=m.turn_id AND t.status='running')`;
/** Home replies the person has not read, across replaced Homes: one per turn, because
 * commentary before the answer is not a message of its own. Without a read position
 * (no visit since it was introduced) the time of the last visit decides. */
const UNREAD_REPLIES = `${LAST_SEEN}, latest AS (
  SELECT max(m.id) AS id FROM homes h
  CROSS JOIN conversation_messages m ON m.workspace_id=h.workspace_id AND m.conversation_id=h.conversation_id
  WHERE m.direction='outbound' AND m.kind='assistant' AND m.phase='final'
  GROUP BY h.conversation_id,m.turn_id,CASE WHEN m.turn_id IS NULL THEN m.id END
), unread AS (
  -- A silent final suppresses earlier commentary too. Check visibility only after grouping.
  SELECT m.id,m.workspace_id,m.conversation_id,m.turn_id FROM latest
  CROSS JOIN conversation_messages m ON m.id=latest.id
  CROSS JOIN seen
  WHERE ${ENDED_REPLY}
    AND CASE WHEN seen.position IS NULL THEN julianday(m.updated_at)>seen.at ELSE m.id>seen.position END
)`;

/** Where the unread replies start and how many there are. */
export interface BotUnreadFrom {
  messageId: number;
  count: number;
}

export class BotRepository {
  constructor(private readonly db: DatabaseSync) {}

  messaging(workspaceId: string) {
    return new BotMessageRepository(this.db, this, workspaceId);
  }

  transaction<T>(operation: () => T): T {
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

  findByCreateRequest(workspaceId: string, requestId: string): BotRecord | null {
    const row = this.db.prepare(`SELECT ${BOT_COLUMNS} FROM bots WHERE workspace_id=? AND create_request_id=?`).get(workspaceId, requestId);
    return row ? mapBot(row) : null;
  }

  /** Includes deleted Bots, whose folders and memory remain on disk. */
  isSlugUsed(workspaceId: string, slug: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM bots WHERE workspace_id=? AND slug=? LIMIT 1").get(workspaceId, slug));
  }

  listWorkThreads(workspaceId: string, botId: string, includeArchived = false): BotWorkThread[] {
    return this.db.prepare(`SELECT c.conversation_id AS conversationId,c.title,b.project_id AS projectId,c.updated_at AS updatedAt,
      c.archived_at AS archivedAt,c.attr_revision AS attrRevision,
      (SELECT t.status FROM conversation_turns t WHERE t.workspace_id=c.workspace_id AND t.conversation_id=c.conversation_id ORDER BY t.rowid DESC LIMIT 1) AS lastTurnStatus
      FROM conversations c LEFT JOIN conversation_project_bindings b ON b.workspace_id=c.workspace_id AND b.conversation_id=c.conversation_id
      WHERE c.workspace_id=? AND c.bot_id=? AND c.bot_role='work' ${includeArchived ? "" : "AND c.archived_at IS NULL"}
      ORDER BY c.updated_at DESC,c.conversation_id DESC`).all(workspaceId, botId) as unknown as BotWorkThread[];
  }

  /** One statement for the compact Threads list, in Thread list order. No message or Bot file text. */
  listWorkThreadStates(workspaceId: string, botId: string, limit: number) {
    return this.db.prepare(`SELECT c.conversation_id AS conversationId,c.title,p.name AS projectName,c.updated_at AS updatedAt,
      (SELECT t.status FROM conversation_turns t WHERE t.workspace_id=c.workspace_id AND t.conversation_id=c.conversation_id
        ORDER BY t.updated_at DESC,t.rowid DESC LIMIT 1) AS lastTurnStatus,
      (SELECT COUNT(*) FROM pending_approvals a JOIN conversation_turns t ON t.workspace_id=a.workspace_id AND t.backend_kind=a.backend_kind
        AND t.backend_session_id=a.thread_id AND t.turn_id=a.turn_id WHERE t.workspace_id=c.workspace_id AND t.conversation_id=c.conversation_id
        AND t.generation=c.generation AND c.execution_closed_at IS NULL AND a.status IN ('pending','uncertain')) AS pendingApprovalCount,
      (SELECT COUNT(*) FROM conversation_question_progress q WHERE q.workspace_id=c.workspace_id AND q.conversation_id=c.conversation_id
        AND q.generation=c.generation AND c.execution_closed_at IS NULL AND q.status IN ('open','uncertain')) AS pendingQuestionCount
      FROM conversations c
      LEFT JOIN conversation_project_bindings b ON b.workspace_id=c.workspace_id AND b.conversation_id=c.conversation_id
      LEFT JOIN projects p ON p.workspace_id=b.workspace_id AND p.id=b.project_id
      WHERE c.workspace_id=? AND c.bot_id=? AND c.bot_role='work' AND c.archived_at IS NULL
      ORDER BY c.pinned DESC,c.updated_at DESC,c.conversation_id DESC LIMIT ?`).all(workspaceId, botId, limit) as unknown as Array<{
      conversationId: string; title: string | null; projectName: string | null; updatedAt: string;
      lastTurnStatus: string | null; pendingApprovalCount: number; pendingQuestionCount: number;
    }>;
  }

  /** Enqueue one-shot wakes for active Bots whose work Thread turn has been running past the threshold. */
  recordStalledWorkWakes(workspaceId: string, runningHours = 3): number {
    const rows = this.db.prepare(`SELECT b.id AS botId,c.conversation_id AS conversationId,c.title,t.turn_id AS turnId,t.started_at AS startedAt
      FROM bots b
      JOIN conversations c ON c.workspace_id=b.workspace_id AND c.bot_id=b.id AND c.bot_role='work' AND c.archived_at IS NULL
      JOIN conversation_turns t ON t.rowid=(SELECT MAX(l.rowid) FROM conversation_turns l
        WHERE l.workspace_id=c.workspace_id AND l.conversation_id=c.conversation_id)
      WHERE b.workspace_id=@workspaceId AND b.status='active' AND b.paused_at IS NULL
        AND t.status IN ('queued','running') AND datetime(t.started_at)<=datetime('now',@age)
      ORDER BY c.conversation_id`).all({ workspaceId, age: `-${runningHours} hours` }) as Array<{
      botId: string; conversationId: string; title: string | null; turnId: string; startedAt: string;
    }>;
    let added = 0;
    const insert = this.db.prepare("INSERT INTO bot_wakes(id,bot_id,reason,source_key,payload_json) VALUES(?,?,?,?,?) ON CONFLICT(bot_id,source_key) DO NOTHING");
    for (const row of rows) {
      const result = insert.run(
        "wake_" + randomUUID(),
        row.botId,
        "work_stalled",
        `stalled:${row.conversationId}:${row.turnId}`,
        JSON.stringify({ conversationId: row.conversationId, title: row.title, turnId: row.turnId, startedAt: row.startedAt, runningHours })
      );
      if (result.changes === 1) added += 1;
    }
    return added;
  }

  /** Where an Automation run went after the inbox: waiting, or the Home turn that took it. */
  runDelivery(workspaceId: string, runId: string): BotRunDelivery | null {
    const row = this.db.prepare(`SELECT w.state AS wakeState,w.bot_id AS botId,w.send_request_id AS requestId,
        r.conversation_id AS conversationId,r.backend_kind AS backendKind,r.backend_session_id AS backendSessionId,r.turn_id AS turnId,
        (SELECT t.generation FROM conversation_turns t WHERE t.workspace_id=r.workspace_id AND t.conversation_id=r.conversation_id
          AND t.backend_kind=r.backend_kind AND t.backend_session_id=r.backend_session_id AND t.turn_id=r.turn_id) AS generation,
        (SELECT COUNT(*) FROM bot_notices n WHERE n.bot_id=w.bot_id AND n.turn_id=r.turn_id)
          + EXISTS(SELECT 1 FROM conversation_messages m WHERE m.workspace_id=r.workspace_id AND m.conversation_id=r.conversation_id
            AND m.turn_id=r.turn_id AND m.direction='outbound' AND m.kind='assistant' AND m.phase='final' AND m.silent=0) AS noticeCount
      FROM bot_wakes w JOIN bots b ON b.id=w.bot_id AND b.workspace_id=@workspaceId
      LEFT JOIN conversation_send_requests r ON r.workspace_id=b.workspace_id AND r.actor_id='bot-wake:'||w.bot_id
        AND r.request_id=w.send_request_id
      WHERE w.source_key=@sourceKey`).get({ workspaceId, sourceKey: "automation:" + runId }) as Record<string, unknown> | undefined;
    if (!row) return null;
    const states: Record<BotWakeState, BotRunDelivery["state"]> = {
      pending: "queued", claimed: "queued", dispatching: "dispatching", accepted: "accepted",
      uncertain: "uncertain", cancelled: "skipped"
    };
    const { wakeState, botId, ...rest } = row;
    return {
      ...(rest as unknown as Omit<BotRunDelivery, "state" | "actorId" | "noticeCount">),
      state: states[wakeState as BotWakeState], actorId: botWakeActor(String(botId)), noticeCount: Number(row.noticeCount)
    };
  }

  /** With a turn id, only what that turn replied. */
  latestReply(workspaceId: string, conversationId: string, turnId?: string): { messageId: number; text: string } | null {
    const row = this.db.prepare(`SELECT m.id AS messageId,COALESCE(b.text,m.draft_text) AS text FROM conversation_messages m
      LEFT JOIN conversation_message_bodies b ON b.id=m.body_id
      WHERE m.workspace_id=? AND m.conversation_id=? AND m.kind='assistant' ${turnId === undefined ? "" : "AND m.turn_id=?"} ORDER BY m.id DESC LIMIT 1`)
      .get(workspaceId, conversationId, ...(turnId === undefined ? [] : [turnId])) as { messageId: number; text: string | null } | undefined;
    return row?.text != null ? { messageId: Number(row.messageId), text: row.text } : null;
  }

  /** Running Threads of the given Projects that do not belong to this Bot. */
  listOtherRunningThreads(workspaceId: string, botId: string, projectIds: string[]): Array<{
    conversationId: string; title: string | null; projectId: string; botId: string | null;
  }> {
    return this.db.prepare(`SELECT c.conversation_id AS conversationId,c.title,b.project_id AS projectId,c.bot_id AS botId
      FROM conversations c JOIN conversation_project_bindings b ON b.workspace_id=c.workspace_id AND b.conversation_id=c.conversation_id
      WHERE c.workspace_id=? AND (c.bot_id IS NULL OR c.bot_id<>?) AND b.project_id IN (SELECT value FROM json_each(?))
        AND EXISTS(SELECT 1 FROM conversation_turns t WHERE t.workspace_id=c.workspace_id AND t.conversation_id=c.conversation_id AND t.status='running')
      ORDER BY c.updated_at DESC LIMIT 50`).all(workspaceId, botId, JSON.stringify(projectIds)) as unknown as Array<{
      conversationId: string; title: string | null; projectId: string; botId: string | null;
    }>;
  }

  /** Bot work Threads of every Bot that are running or about to run. */
  countRunningWorkThreads(workspaceId: string, exceptConversationId = ""): number {
    const row = this.db.prepare(`SELECT COUNT(*) AS count FROM conversations c WHERE c.workspace_id=? AND c.bot_role='work' AND c.conversation_id<>?
      AND (EXISTS(SELECT 1 FROM conversation_turns t WHERE t.workspace_id=c.workspace_id AND t.conversation_id=c.conversation_id AND t.status='running')
        OR EXISTS(SELECT 1 FROM conversation_send_requests r WHERE r.workspace_id=c.workspace_id AND r.conversation_id=c.conversation_id AND r.status='reserved'))`)
      .get(workspaceId, exceptConversationId) as { count: number };
    return Number(row.count);
  }

  runningTurnIds(workspaceId: string, conversationId: string): string[] {
    return this.db.prepare("SELECT turn_id AS id FROM conversation_turns WHERE workspace_id=? AND conversation_id=? AND status='running'")
      .all(workspaceId, conversationId).map(row => String(row.id));
  }

  hasQueuedInput(workspaceId: string, conversationId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM conversation_queue_items WHERE workspace_id=? AND conversation_id=? AND status IN ('queued','dispatching') LIMIT 1")
      .get(workspaceId, conversationId));
  }

  listActiveTaskIds(workspaceId: string, botId: string): string[] {
    return this.db.prepare(`SELECT t.id FROM tasks t JOIN conversations c ON c.workspace_id=t.workspace_id AND c.conversation_id=t.conversation_id
      WHERE t.workspace_id=? AND c.bot_id=? AND c.bot_role='work' AND t.status IN ('queued','running')`)
      .all(workspaceId, botId).map(row => String(row.id));
  }

  recentTurnStatuses(workspaceId: string, conversationId: string, limit: number): string[] {
    return this.db.prepare("SELECT status FROM conversation_turns WHERE workspace_id=? AND conversation_id=? ORDER BY rowid DESC LIMIT ?")
      .all(workspaceId, conversationId, limit).map(row => String(row.status));
  }

  /** Everything waiting for the operator across active Bots, or one of them. */
  listNeedsYou(workspaceId: string, botId: string | null = null): BotNeedsYouRows {
    const params = { workspaceId, botId };
    const activeBot = "b.workspace_id=@workspaceId AND b.status='active' AND (@botId IS NULL OR b.id=@botId)";
    // `bc`, because recoveryRequiredSql uses c, r, t, q and a itself.
    const threads = `bots b JOIN conversations bc ON bc.workspace_id=b.workspace_id AND bc.bot_id=b.id
      AND bc.archived_at IS NULL AND bc.execution_closed_at IS NULL`;
    const columns = `b.id AS botId,b.name AS botName,bc.conversation_id AS threadId,bc.bot_role AS threadRole,bc.title`;
    const approvals = this.db.prepare(`SELECT ${columns},a.created_at AS createdAt,a.request_key AS requestKey,a.method
      FROM ${threads}
      JOIN conversation_turns t ON t.workspace_id=bc.workspace_id AND t.conversation_id=bc.conversation_id AND t.generation=bc.generation
      JOIN pending_approvals a ON a.workspace_id=t.workspace_id AND a.backend_kind=t.backend_kind AND a.thread_id=t.backend_session_id AND a.turn_id=t.turn_id
      WHERE ${activeBot} AND a.status='pending' ORDER BY a.created_at,a.request_key`).all(params);
    const questions = this.db.prepare(`SELECT ${columns},q.created_at AS createdAt,q.request_id AS requestId,q.prompts_json AS promptsJson
      FROM ${threads}
      JOIN conversation_question_progress q ON q.workspace_id=bc.workspace_id AND q.conversation_id=bc.conversation_id AND q.generation=bc.generation
      WHERE ${activeBot} AND q.status='open' ORDER BY q.created_at,q.request_id`).all(params);
    const asks = this.db.prepare(`SELECT ${NOTICE_COLUMNS.split(",").map(column => "k." + column.trim()).join(",")},b.name AS botName
      FROM bots b JOIN bot_notices k ON k.bot_id=b.id WHERE ${activeBot} AND k.kind='ask' AND k.state='open'
      ORDER BY k.created_at,k.id`).all(params);
    // An uncertain wake is never retried, so it stops counting once its Home is replaced or closed.
    const uncertainWakes = this.db.prepare(`SELECT b.id AS botId,b.name AS botName,w.batch_id AS batchId,
        r.conversation_id AS threadId,MIN(w.updated_at) AS createdAt
      FROM bots b JOIN bot_wakes w ON w.bot_id=b.id AND w.state='uncertain'
      LEFT JOIN conversation_send_requests r ON r.workspace_id=b.workspace_id AND r.actor_id='bot-wake:'||b.id AND r.request_id=w.send_request_id
      LEFT JOIN conversations h ON h.workspace_id=r.workspace_id AND h.conversation_id=r.conversation_id
      WHERE ${activeBot} AND (r.conversation_id IS NULL OR
        (r.status<>'accepted' AND r.conversation_id=b.home_conversation_id AND h.execution_closed_at IS NULL))
      GROUP BY b.id,w.batch_id ORDER BY createdAt,w.batch_id`).all(params);
    const recoveryThreads = this.db.prepare(`SELECT ${columns},bc.updated_at AS createdAt FROM ${threads}
      WHERE ${activeBot} AND ${recoveryRequiredSql("bc.workspace_id", "bc.conversation_id")}
      ORDER BY bc.updated_at,bc.conversation_id`).all(params);
    return { approvals, questions, asks, uncertainWakes, recoveryThreads } as unknown as BotNeedsYouRows;
  }

  /** Whether the latest turn this Bot started on the Thread had a declined approval. */
  isLatestDispatchDeclined(workspaceId: string, botId: string, conversationId: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM (SELECT backend_kind,backend_session_id,turn_id FROM conversation_send_requests
        WHERE workspace_id=@workspaceId AND conversation_id=@conversationId AND actor_id=@actor AND status='accepted' ORDER BY rowid DESC LIMIT 1) r
      JOIN pending_approvals a ON a.workspace_id=@workspaceId AND a.backend_kind=r.backend_kind AND a.thread_id=r.backend_session_id AND a.turn_id=r.turn_id
      WHERE a.status='declined' LIMIT 1`).get({ workspaceId, conversationId, actor: botDispatchActor(botId) }));
  }

  sendStatus(workspaceId: string, actorId: string, requestId: string): string | null {
    const row = this.db.prepare("SELECT status FROM conversation_send_requests WHERE workspace_id=? AND actor_id=? AND request_id=? LIMIT 1")
      .get(workspaceId, actorId, requestId) as { status: string } | undefined;
    return row?.status ?? null;
  }

  listInFlightWakes(botId?: string): BotWakeRecord[] {
    return this.db.prepare(`SELECT ${WAKE_COLUMNS} FROM bot_wakes WHERE state IN ('claimed','dispatching') ${botId ? "AND bot_id=?" : ""} ORDER BY created_at,id`)
      .all(...(botId ? [botId] : [])) as unknown as BotWakeRecord[];
  }

  listBatch(botId: string, batchId: string): BotWakeRecord[] {
    return this.db.prepare(`SELECT ${WAKE_COLUMNS} FROM bot_wakes WHERE bot_id=? AND batch_id=? ORDER BY created_at,id`)
      .all(botId, batchId) as unknown as BotWakeRecord[];
  }

  /** Return a batch that was never sent; the next claim builds a new one. */
  releaseBatch(botId: string, batchId: string, to: "pending" | "cancelled"): number {
    return Number(this.db.prepare(`UPDATE bot_wakes SET state=?,batch_id=NULL,batch_prompt=NULL,send_request_id=NULL,updated_at=CURRENT_TIMESTAMP
      WHERE bot_id=? AND batch_id=? AND state IN ('claimed','dispatching')`).run(to, botId, batchId).changes);
  }

  cancelPendingWakes(botId: string): void {
    this.db.prepare("UPDATE bot_wakes SET state='cancelled',updated_at=CURRENT_TIMESTAMP WHERE bot_id=? AND state='pending'").run(botId);
  }

  cancelOpenNotices(botId: string): void {
    this.db.prepare(`UPDATE bot_notices SET state='cancelled',updated_at=${NOW} WHERE bot_id=? AND state='open'`).run(botId);
  }

  unreadReplies(botId: string): BotUnreadFrom | null {
    const row = this.db.prepare(`${UNREAD_REPLIES} SELECT MIN(id) AS messageId,COUNT(*) AS count FROM unread`)
      .get({ botId }) as { messageId: number | null; count: number };
    return row.messageId === null ? null : { messageId: Number(row.messageId), count: Number(row.count) };
  }

  /** The person read the Home's reports. A passive read (a client refreshing an open
   * Home, answering or closing a notice) does not show they are still there, so it
   * keeps the last active presence. The read position stops before a running turn's
   * output, which the person has not seen in full. Leaves `revision` alone: looking
   * at a Bot must not invalidate a claimed wake or an open edit. */
  markSeen(workspaceId: string, botId: string, passive = false): void {
    const active = passive ? "COALESCE(active_seen_at,seen_at,created_at)" : NOW;
    // Compute the running boundary once, then seek the last eligible id in each Home.
    this.db.prepare(`WITH cutoff AS MATERIALIZED (
      SELECT COALESCE(min(r.id),9223372036854775807) AS id FROM bots b
      CROSS JOIN conversation_messages r ON r.workspace_id=b.workspace_id AND r.conversation_id=b.home_conversation_id
      JOIN conversation_turns t ON t.workspace_id=r.workspace_id AND t.conversation_id=r.conversation_id AND t.turn_id=r.turn_id
      WHERE b.workspace_id=@workspaceId AND b.id=@botId AND r.direction='outbound' AND t.status='running'
    )
    UPDATE bots SET active_seen_at=${active},seen_at=${NOW},
      last_read_message_id=max(COALESCE(last_read_message_id,0),COALESCE((
        SELECT max((SELECT max(m.id) FROM conversation_messages m
          WHERE m.workspace_id=h.workspace_id AND m.conversation_id=h.conversation_id AND m.id<(SELECT id FROM cutoff)))
        FROM conversations h WHERE h.workspace_id=bots.workspace_id AND h.bot_id=bots.id AND h.bot_role='home'
      ),0))
    WHERE workspace_id=@workspaceId AND id=@botId`).run({ workspaceId, botId });
  }

  /** Reader preferences. Like a visit, they leave `revision` alone. */
  setPreferences(workspaceId: string, botId: string, input: { pinned?: boolean; muted?: boolean }): BotRecord {
    const sets = ([["pinned_at", input.pinned], ["muted_at", input.muted]] as const).flatMap(([column, value]) =>
      value === undefined ? [] : [value ? `${column}=COALESCE(${column},${NOW})` : `${column}=NULL`]);
    if (sets.length) this.db.prepare(`UPDATE bots SET ${sets.join(",")} WHERE workspace_id=? AND id=?`).run(workspaceId, botId);
    const bot = this.getBot(workspaceId, botId);
    if (!bot) throw new Error("bot_not_found");
    return bot;
  }

  /** Derived on every read, so opening the Home ends the rest without a resume step. */
  attention(botId: string): BotAttention {
    const row = this.db.prepare(`${UNREAD_REPLIES}
      SELECT strftime('%Y-%m-%dT%H:%M:%fZ',seen.at) AS seenAt,julianday('now')-seen.at AS idleDays,
        (SELECT COUNT(*) FROM bot_notices n WHERE n.bot_id=@botId AND n.state='open' AND julianday(n.created_at)>seen.at
          AND n.topic_key NOT LIKE '${SYSTEM_TOPIC}%')
        + (SELECT COUNT(*) FROM unread u WHERE EXISTS(SELECT 1 FROM conversation_send_requests s
            WHERE s.workspace_id=u.workspace_id AND s.conversation_id=u.conversation_id AND s.turn_id=u.turn_id
              AND s.actor_id='bot-wake:'||@botId)
          AND NOT EXISTS(SELECT 1 FROM conversation_inputs i WHERE i.workspace_id=u.workspace_id
            AND i.conversation_id=u.conversation_id AND i.turn_id=u.turn_id AND i.origin='human')) AS unseen FROM seen`)
      .get({ botId }) as { seenAt: string; idleDays: number; unseen: number };
    const unseen = Number(row.unseen);
    return { seenAt: row.seenAt, unseen, quiet: unseen >= QUIET_UNSEEN_NOTICES || Number(row.idleDays) >= QUIET_IDLE_DAYS };
  }

  /** The person opened or returned to the Home, or wrote to it, within the last `minutes`. */
  isActiveWithin(botId: string, minutes: number): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM bots b WHERE b.id=@botId
      AND julianday('now')-max(julianday(COALESCE(b.active_seen_at,b.seen_at,b.created_at)),COALESCE((${LAST_HUMAN_INPUT}),0)) < @days`)
      .get({ botId, days: minutes / 1440 }));
  }

  /** The person wrote to the Home within the last `minutes`. */
  hasHumanInputWithin(botId: string, minutes: number): boolean {
    return Boolean(this.db.prepare(`SELECT 1 WHERE julianday('now')-(${LAST_HUMAN_INPUT}) < @days`)
      .get({ botId, days: minutes / 1440 }));
  }

  /** Queued input, open requests, goals or unreported tasks still bound to the Thread. */
  hasPendingWork(workspaceId: string, conversationId: string): boolean {
    return hasPendingThreadWork(this.db, workspaceId, conversationId);
  }

  /** Turns of this Thread that have finished, however they ended. */
  countEndedTurns(workspaceId: string, conversationId: string): number {
    return Number((this.db.prepare(`SELECT COUNT(*) AS count FROM conversation_turns
      WHERE workspace_id=? AND conversation_id=? AND status IN ('completed','failed','interrupted')`)
      .get(workspaceId, conversationId) as { count: number }).count);
  }

  /** The Thread has a finished turn and the most recent one ended more than `minutes` ago. */
  isLastEndedTurnOlderThan(workspaceId: string, conversationId: string, minutes: number): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM (
      SELECT max(julianday(updated_at)) AS last_ended FROM conversation_turns
      WHERE workspace_id=@workspaceId AND conversation_id=@conversationId
        AND status IN ('completed','failed','interrupted')
    ) WHERE last_ended IS NOT NULL AND julianday('now')-last_ended > @days`)
      .get({ workspaceId, conversationId, days: minutes / 1440 }));
  }

  /** Says once per silent period that clock-only work is resting. */
  recordQuietNotice(botId: string): void {
    const topicKey = `${SYSTEM_TOPIC}quiet:${this.attention(botId).seenAt}`;
    if (this.db.prepare("SELECT 1 FROM bot_notices WHERE bot_id=? AND topic_key=?").get(botId, topicKey)) return;
    this.createNotice({
      id: "notice_" + randomUUID(), botId, kind: "notify", topicKey,
      text: "Scheduled work rested because this chat was not being read. It resumes now that you opened it."
    });
  }

  /** Recent replaced Home Thread IDs, newest first, so clients still match notifications emitted before a reset. */
  listPreviousHomeConversationIds(workspaceId: string, botId: string, currentHomeId: string | null, limit = 100): string[] {
    return this.db.prepare(`SELECT conversation_id AS conversationId FROM conversations
      WHERE workspace_id=? AND bot_id=? AND bot_role='home' AND archived_at IS NOT NULL
        AND (? IS NULL OR conversation_id<>?)
      ORDER BY updated_at DESC,rowid DESC LIMIT ?`)
      .all(workspaceId, botId, currentHomeId, currentHomeId, limit)
      .map(row => String(row.conversationId));
  }

  /** Cloud Push accepts a fixed set of event types, so an explicit Bot notice is
   * delivered as a completion targeting the stable Bot ID (surviving Home resets)
   * and an ask as a question targeting it. False when Push is not enrolled. */
  enqueueNotification(identity: string, botId: string,
    eventType: "turn.completed" | "question.requested" = "turn.completed"): boolean {
    if (!this.db.prepare("SELECT 1 FROM cloud_notification_state").get()) return false;
    const result = this.db.prepare(`INSERT OR IGNORE INTO cloud_notification_outbox(event_identity,event_type,target_id,occurred_at,thread_name)
      SELECT ?,?,b.id,CAST(unixepoch('subsec')*1000 AS INTEGER),
        CASE WHEN s.include_context=1 THEN substr(b.name,1,512) END
      FROM bots b JOIN cloud_notification_state s ON s.singleton=1
      WHERE b.id=? AND b.status<>'deleted' AND b.muted_at IS NULL AND b.home_conversation_id IS NOT NULL`)
      .run(identity, eventType, botId);
    return Number(result.changes) === 1;
  }

  createBot(input: {
    id: string; workspaceId: string; slug: string; name: string; icon?: string | null;
    isLeader?: boolean; status?: BotStatus; createRequestId?: string | null;
  }): BotRecord {
    this.db.prepare("INSERT INTO bots(id,workspace_id,slug,name,icon,is_leader,status,create_request_id) VALUES(?,?,?,?,?,?,?,?)")
      .run(input.id, input.workspaceId, input.slug, input.name, input.icon ?? null, input.isLeader ? 1 : 0,
        input.status ?? "provisioning", input.createRequestId ?? null);
    return this.getBot(input.workspaceId, input.id)!;
  }

  getBot(workspaceId: string, id: string): BotRecord | null {
    const row = this.db.prepare(`SELECT ${BOT_COLUMNS} FROM bots WHERE workspace_id=? AND id=?`).get(workspaceId, id);
    return row ? mapBot(row) : null;
  }

  getLeader(workspaceId: string): BotRecord | null {
    const row = this.db.prepare(`SELECT ${BOT_COLUMNS} FROM bots WHERE workspace_id=? AND is_leader=1 AND status<>'deleted'`).get(workspaceId);
    return row ? mapBot(row) : null;
  }

  /** Non-deleted Bots, Leader first. */
  listBots(workspaceId: string): BotRecord[] {
    return this.db.prepare(`SELECT ${BOT_COLUMNS} FROM bots WHERE workspace_id=? AND status<>'deleted' ORDER BY is_leader DESC,created_at,id`)
      .all(workspaceId).map(mapBot);
  }

  updateBot(input: {
    workspaceId: string; id: string; expectedRevision?: number; name?: string; icon?: string | null; status?: BotStatus;
    homeConversationId?: string; homeToolProfile?: BotHomeToolProfile | null; projectIds?: string[] | null; paused?: boolean;
  }): BotRecord {
    const sets = ["revision=revision+1", "updated_at=CURRENT_TIMESTAMP"];
    const values: Array<string | number | null> = [];
    const set = (column: string, value: string | number | null) => { sets.push(`${column}=?`); values.push(value); };
    if (input.name !== undefined) set("name", input.name);
    if (input.icon !== undefined) set("icon", input.icon);
    if (input.status !== undefined) set("status", input.status);
    if (input.homeConversationId !== undefined) set("home_conversation_id", input.homeConversationId);
    if (input.homeToolProfile !== undefined) set("home_tool_profile_json", serializeBotHomeToolProfile(input.homeToolProfile));
    if (input.projectIds !== undefined) set("project_ids_json", input.projectIds === null ? null : JSON.stringify(input.projectIds));
    if (input.paused !== undefined) sets.push(input.paused ? "paused_at=COALESCE(paused_at,CURRENT_TIMESTAMP)" : "paused_at=NULL");
    const guard = input.expectedRevision === undefined ? [] : [input.expectedRevision];
    const result = this.db.prepare(`UPDATE bots SET ${sets.join(",")} WHERE workspace_id=? AND id=?${guard.length ? " AND revision=?" : ""}`)
      .run(...values, input.workspaceId, input.id, ...guard);
    if (result.changes !== 1) throw new Error(this.getBot(input.workspaceId, input.id) ? "bot_revision_conflict" : "bot_not_found");
    const bot = this.getBot(input.workspaceId, input.id)!;
    // Notifications and Thread lists show the Home title.
    if (input.name !== undefined && bot.homeConversationId) {
      this.db.prepare(`UPDATE conversations SET title=?,attr_revision=attr_revision+1
        WHERE workspace_id=? AND conversation_id=? AND title IS NOT ?`)
        .run(bot.name, input.workspaceId, bot.homeConversationId, bot.name);
    }
    return bot;
  }

  /** Same scope as the Home timeline, including replaced Homes. Read only the latest
   * body, and never select automated input, tool events, silent replies or a running turn's. */
  summaryActivity(workspaceId: string, botId: string) {
    const params = { workspaceId, botId };
    const scope = `SELECT conversation_id FROM conversations
      WHERE workspace_id=@workspaceId AND bot_id=@botId AND bot_role='home'`;
    const counts = this.db.prepare(`${LAST_SEEN}
      SELECT strftime('%Y-%m-%dT%H:%M:%fZ',seen.at) AS seenAt,
        (SELECT COUNT(*) FROM bot_notices n WHERE n.bot_id=@botId AND n.state='open'
          AND n.kind='notify' AND julianday(n.updated_at)>seen.at) AS unreadNotices
      FROM seen`).get({ botId }) as { seenAt: string; unreadNotices: number };
    const unreadFrom = this.unreadReplies(botId);
    const latest = this.db.prepare(`WITH homes AS (${scope}), candidates AS (
      SELECT (SELECT m.id FROM conversation_messages m WHERE m.workspace_id=@workspaceId
        AND m.conversation_id=h.conversation_id AND ${ENDED_REPLY} ORDER BY m.id DESC LIMIT 1) AS id FROM homes h
      UNION ALL
      SELECT (SELECT i.message_id FROM conversation_inputs i WHERE i.workspace_id=@workspaceId
        AND i.conversation_id=h.conversation_id AND i.origin='human' ORDER BY i.id DESC LIMIT 1) FROM homes h
    ), activity AS (
      SELECT m.id,m.updated_at AS at,m.kind,substr(COALESCE(b.text,m.draft_text),1,512) AS text
        FROM conversation_messages m LEFT JOIN conversation_message_bodies b ON b.id=m.body_id
        WHERE m.id=(SELECT MAX(id) FROM candidates) AND m.workspace_id=@workspaceId
      UNION ALL
      SELECT rowid,updated_at,kind,substr(text,1,512) FROM bot_notices
        WHERE bot_id=@botId AND state='open'
    )
    SELECT kind,strftime('%Y-%m-%dT%H:%M:%fZ',at) AS at,text FROM activity
      ORDER BY julianday(at) DESC,id DESC LIMIT 1`).get(params) as
      { kind: "ask" | "notify" | "assistant" | "user"; at: string; text: string } | undefined;
    const text = latest?.text.replace(/<\/?bot_(?:wake|message)\b[\s\S]*/gi, "")
      .replace(/!?\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/\*\*|`/g, "").replace(/\s+/g, " ").trim().slice(0, 160);
    return { seenAt: counts.seenAt, unreadCount: Number(counts.unreadNotices) + (unreadFrom?.count ?? 0), unreadFrom,
      lastActivity: latest && text ? { ...latest, text } : null, running: this.hasRunningWorkTurn(workspaceId, botId) };
  }

  summaryCounts(workspaceId: string, botId: string): { workThreads: number; automations: number; pendingAsks: number; pendingWakes: number } {
    const row = this.db.prepare(`SELECT
      (SELECT COUNT(*) FROM conversations WHERE workspace_id=@workspaceId AND bot_id=@botId AND bot_role='work' AND archived_at IS NULL) AS workThreads,
      (SELECT COUNT(*) FROM cron_jobs WHERE workspace_id=@workspaceId AND bot_id=@botId) AS automations,
      (SELECT COUNT(*) FROM bot_notices WHERE bot_id=@botId AND kind='ask' AND state='open') AS pendingAsks,
      (SELECT COUNT(*) FROM bot_wakes WHERE bot_id=@botId AND state='pending') AS pendingWakes`)
      .get({ workspaceId, botId }) as Record<string, number>;
    return {
      workThreads: Number(row.workThreads),
      automations: Number(row.automations),
      pendingAsks: Number(row.pendingAsks),
      pendingWakes: Number(row.pendingWakes)
    };
  }

  /** A reserved or running input means the Thread may still be reading its Bot files. */
  isThreadExecuting(workspaceId: string, conversationId: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM conversation_send_requests WHERE workspace_id=@workspaceId AND conversation_id=@conversationId AND status='reserved'
      UNION ALL SELECT 1 FROM conversation_turns WHERE workspace_id=@workspaceId AND conversation_id=@conversationId AND status='running' LIMIT 1`)
      .get({ workspaceId, conversationId }));
  }

  /** A turn is running in one of the Bot's open work Threads. */
  hasRunningWorkTurn(workspaceId: string, botId: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM conversations c
      JOIN conversation_turns t ON t.workspace_id=c.workspace_id AND t.conversation_id=c.conversation_id
      WHERE c.workspace_id=? AND c.bot_id=? AND c.bot_role='work' AND c.archived_at IS NULL AND c.execution_closed_at IS NULL
        AND t.status='running' LIMIT 1`).get(workspaceId, botId));
  }

  /** Idempotent per (bot, sourceKey): a repeated source keeps its original row. */
  enqueueWake(input: { id: string; botId: string; reason: string; sourceKey: string; payloadJson?: string | null }): BotWakeRecord {
    this.db.prepare("INSERT INTO bot_wakes(id,bot_id,reason,source_key,payload_json) VALUES(?,?,?,?,?) ON CONFLICT(bot_id,source_key) DO NOTHING")
      .run(input.id, input.botId, input.reason, input.sourceKey, input.payloadJson ?? null);
    return this.db.prepare(`SELECT ${WAKE_COLUMNS} FROM bot_wakes WHERE bot_id=? AND source_key=?`)
      .get(input.botId, input.sourceKey) as unknown as BotWakeRecord;
  }

  listWakes(botId: string, state?: BotWakeState): BotWakeRecord[] {
    return this.db.prepare(`SELECT ${WAKE_COLUMNS} FROM bot_wakes WHERE bot_id=? ${state ? "AND state=?" : ""} ORDER BY created_at,id`)
      .all(botId, ...(state ? [state] : [])) as unknown as BotWakeRecord[];
  }

  /** Compare-and-set so two dispatchers cannot advance the same wake. */
  transitionWake(input: {
    id: string; from: BotWakeState; to: BotWakeState; batchId?: string; batchPrompt?: string; sendRequestId?: string;
  }): boolean {
    return this.db.prepare(`UPDATE bot_wakes SET state=?,batch_id=COALESCE(?,batch_id),batch_prompt=COALESCE(?,batch_prompt),
      send_request_id=COALESCE(?,send_request_id),updated_at=CURRENT_TIMESTAMP WHERE id=? AND state=?`)
      .run(input.to, input.batchId ?? null, input.batchPrompt ?? null, input.sendRequestId ?? null, input.id, input.from).changes === 1;
  }

  /** Questions from the Bot and notices from Nexus itself. The push carries no text. */
  createNotice(input: {
    id: string; botId: string; kind: BotNoticeKind; topicKey: string; text: string;
    threadId?: string | null; optionsJson?: string | null; scope?: BotNoticeScope; turnId?: string | null;
  }): { notice: BotNoticeRecord; pushed: boolean } {
    this.db.prepare(`INSERT INTO bot_notices(id,bot_id,kind,topic_key,thread_id,text,options_json,scope,turn_id,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,${NOW},${NOW})`)
      .run(input.id, input.botId, input.kind, input.topicKey, input.threadId ?? null, input.text,
        input.optionsJson ?? null, input.scope ?? "once", input.turnId ?? null);
    const pushed = this.enqueueNotification(JSON.stringify(["bot-notice", input.id]), input.botId,
      input.kind === "ask" ? "question.requested" : "turn.completed");
    return { notice: this.getNotice(input.botId, input.id)!, pushed };
  }

  listOpenTopicNotices(botId: string, topicKey: string): BotNoticeRecord[] {
    return this.db.prepare(`SELECT ${NOTICE_COLUMNS} FROM bot_notices WHERE bot_id=? AND topic_key=? AND state='open' ORDER BY created_at,id`)
      .all(botId, topicKey) as unknown as BotNoticeRecord[];
  }

  isTopicDismissed(botId: string, topicKey: string, days: number): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM bot_notices WHERE bot_id=? AND topic_key=? AND state='dismissed'
      AND datetime(updated_at) > datetime('now',?) LIMIT 1`).get(botId, topicKey, `-${days} days`));
  }

  listRecentDismissed(botId: string, days: number, limit = 10): BotNoticeRecord[] {
    return this.db.prepare(`SELECT ${NOTICE_COLUMNS} FROM bot_notices WHERE bot_id=? AND state='dismissed'
      AND topic_key NOT LIKE '${SYSTEM_TOPIC}%' AND datetime(updated_at) > datetime('now',?) ORDER BY updated_at DESC,id DESC LIMIT ?`)
      .all(botId, `-${days} days`, limit) as unknown as BotNoticeRecord[];
  }

  getNotice(botId: string, id: string): BotNoticeRecord | null {
    return (this.db.prepare(`SELECT ${NOTICE_COLUMNS} FROM bot_notices WHERE bot_id=? AND id=?`).get(botId, id) as BotNoticeRecord | undefined) ?? null;
  }

  listOpenNotices(botId: string, kind: BotNoticeKind): BotNoticeRecord[] {
    return this.db.prepare(`SELECT ${NOTICE_COLUMNS} FROM bot_notices WHERE bot_id=? AND kind=? AND state='open' ORDER BY created_at,id`)
      .all(botId, kind) as unknown as BotNoticeRecord[];
  }

  answerAsk(input: { botId: string; id: string; answerJson: string }): boolean {
    return this.db.prepare(`UPDATE bot_notices SET state='answered',answer_json=?,answered_at=${NOW},updated_at=${NOW}
      WHERE bot_id=? AND id=? AND kind='ask' AND state='open'`).run(input.answerJson, input.botId, input.id).changes === 1;
  }

  /** Closes an open notice: the Bot withdraws it, the person dismisses it. */
  closeNotice(botId: string, id: string, state: "withdrawn" | "dismissed"): boolean {
    return this.db.prepare(`UPDATE bot_notices SET state=?,updated_at=${NOW} WHERE bot_id=? AND id=? AND state='open'`)
      .run(state, botId, id).changes === 1;
  }

  /** Dismissals start no turn, so they wait here for the next Home input. */
  listUndeliveredDismissals(botId: string): BotNoticeRecord[] {
    return this.db.prepare(`SELECT ${NOTICE_COLUMNS} FROM bot_notices
      WHERE bot_id=? AND state='dismissed' AND delivered_to_home_at IS NULL AND topic_key NOT LIKE '${SYSTEM_TOPIC}%'
      ORDER BY created_at,id`).all(botId) as unknown as BotNoticeRecord[];
  }

  markNoticeDelivered(botId: string, id: string): boolean {
    return this.db.prepare(`UPDATE bot_notices SET delivered_to_home_at=${NOW},updated_at=${NOW}
      WHERE bot_id=? AND id=? AND state IN('answered','dismissed') AND delivered_to_home_at IS NULL`).run(botId, id).changes === 1;
  }
}
