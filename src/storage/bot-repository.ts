import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  BotAskRecord, BotAskScope, BotCheckRecord, BotRecord, BotStatus, BotWakeRecord, BotWakeState
} from "../bots/types.js";
import { recoveryRequiredSql } from "./conversation-work.js";

const BOT_COLUMNS = `id,workspace_id AS workspaceId,slug,name,icon,is_leader AS isLeader,status,
  create_request_id AS createRequestId,home_conversation_id AS homeConversationId,home_seed_json AS homeSeedJson,
  project_ids_json AS projectIdsJson,daily_wake_limit AS dailyWakeLimit,paused_at AS pausedAt,revision,
  created_at AS createdAt,updated_at AS updatedAt`;
const CHECK_COLUMNS = `id,bot_id AS botId,automation_id AS automationId,name,mechanical_rule_json AS mechanicalRuleJson,
  decision_rules AS decisionRules,last_observation_hash AS lastObservationHash,last_observation_text AS lastObservationText,
  last_checked_at AS lastCheckedAt,last_status AS lastStatus,created_at AS createdAt,updated_at AS updatedAt`;
const WAKE_COLUMNS = `id,bot_id AS botId,reason,source_key AS sourceKey,payload_json AS payloadJson,batch_id AS batchId,
  batch_prompt AS batchPrompt,state,send_request_id AS sendRequestId,created_at AS createdAt,updated_at AS updatedAt`;
const ASK_COLUMNS = `id,bot_id AS botId,thread_id AS threadId,text,options_json AS optionsJson,scope,answer_json AS answerJson,
  answered_at AS answeredAt,delivered_to_home_at AS deliveredToHomeAt,expires_at AS expiresAt,state,
  created_at AS createdAt,updated_at AS updatedAt`;

function mapBot(row: Record<string, unknown>): BotRecord {
  const { homeSeedJson, projectIdsJson, isLeader, ...rest } = row;
  return {
    ...(rest as unknown as Omit<BotRecord, "isLeader" | "homeSeed" | "projectIds">),
    isLeader: Boolean(isLeader),
    homeSeed: typeof homeSeedJson === "string" ? JSON.parse(homeSeedJson) as BotRecord["homeSeed"] : null,
    projectIds: typeof projectIdsJson === "string" ? JSON.parse(projectIdsJson) as string[] : null
  };
}

/** Actor ids of canonical sends made for a Bot. */
export const botDispatchActor = (botId: string) => `bot:${botId}`;
export const botWakeActor = (botId: string) => `bot-wake:${botId}`;

/** Internal follow-ups that continue whoever started the work before them. */
const CONTINUATION_ACTORS = "('legacy:task','legacy:goal')";
/** Local midnight expressed in the UTC format of CURRENT_TIMESTAMP. */
const TODAY = "datetime('now','localtime','start of day','utc')";

export interface BotWorkThread {
  conversationId: string;
  title: string | null;
  projectId: string | null;
  updatedAt: string;
  archivedAt: string | null;
  attrRevision: number;
  lastTurnStatus: string | null;
}

/** Called inside the transaction that commits a terminal turn. A turn wakes its
 * Bot only when the Bot started it, directly or through a task or Goal
 * continuation; operator turns in the same work Thread do not. */
export function recordBotTurnWake(db: DatabaseSync, input: {
  workspaceId: string; conversationId: string; backendKind: string; backendSessionId: string; turnId: string;
  status: "completed" | "failed" | "interrupted";
}): void {
  const thread = db.prepare(`SELECT c.bot_id AS botId FROM conversations c JOIN bots b ON b.id=c.bot_id AND b.workspace_id=c.workspace_id
    WHERE c.workspace_id=? AND c.conversation_id=? AND c.bot_role='work' AND b.status<>'deleted'`)
    .get(input.workspaceId, input.conversationId) as { botId: string } | undefined;
  if (!thread) return;
  let owner = db.prepare(`SELECT rowid AS id,actor_id AS actorId FROM conversation_send_requests WHERE workspace_id=? AND conversation_id=?
    AND backend_kind=? AND backend_session_id=? AND turn_id=? AND status='accepted' ORDER BY rowid LIMIT 1`)
    .get(input.workspaceId, input.conversationId, input.backendKind, input.backendSessionId, input.turnId) as
    { id: number; actorId: string } | undefined;
  if (owner?.actorId === "legacy:task" || owner?.actorId === "legacy:goal") {
    owner = db.prepare(`SELECT rowid AS id,actor_id AS actorId FROM conversation_send_requests WHERE workspace_id=? AND conversation_id=?
      AND rowid<? AND status='accepted' AND actor_id NOT IN ${CONTINUATION_ACTORS} ORDER BY rowid DESC LIMIT 1`)
      .get(input.workspaceId, input.conversationId, owner.id) as { id: number; actorId: string } | undefined;
  }
  if (owner?.actorId !== botDispatchActor(thread.botId)) return;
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
  asks: Array<BotAskRecord & { botName: string }>;
  uncertainWakes: Array<{ botId: string; botName: string; batchId: string; threadId: string | null; createdAt: string }>;
  recoveryThreads: NeedsYouThreadRow[];
}

/** Bot state only. Thread creation, tagging and Home replacement stay with the conversation repository. */
export class BotRepository {
  constructor(private readonly db: DatabaseSync) {}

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

  /** Latest work turns the Bot has not been told about: finished ones without a wake, and ones running for too long. */
  listUnreportedWork(workspaceId: string, botId: string, runningHours: number): Array<{ conversationId: string; title: string | null; turnId: string; status: string }> {
    return this.db.prepare(`SELECT c.conversation_id AS conversationId,c.title,t.turn_id AS turnId,t.status
      FROM conversations c JOIN conversation_turns t ON t.rowid=(SELECT MAX(l.rowid) FROM conversation_turns l
        WHERE l.workspace_id=c.workspace_id AND l.conversation_id=c.conversation_id)
      WHERE c.workspace_id=@workspaceId AND c.bot_id=@botId AND c.bot_role='work' AND c.archived_at IS NULL
        AND CASE WHEN t.status IN ('queued','running') THEN datetime(t.started_at)<=datetime('now',@age)
          ELSE NOT EXISTS(SELECT 1 FROM bot_wakes w WHERE w.bot_id=@botId AND w.source_key='turn:'||c.conversation_id||':'||t.turn_id) END
      ORDER BY c.conversation_id`).all({ workspaceId, botId, age: `-${runningHours} hours` }) as never;
  }

  /** With a turn id, only what that turn replied. */
  latestReply(workspaceId: string, conversationId: string, turnId?: string): string | null {
    const row = this.db.prepare(`SELECT COALESCE(b.text,m.draft_text) AS text FROM conversation_messages m
      LEFT JOIN conversation_message_bodies b ON b.id=m.body_id
      WHERE m.workspace_id=? AND m.conversation_id=? AND m.kind='assistant' ${turnId === undefined ? "" : "AND m.turn_id=?"} ORDER BY m.id DESC LIMIT 1`)
      .get(workspaceId, conversationId, ...(turnId === undefined ? [] : [turnId])) as { text: string } | undefined;
    return row?.text ?? null;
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

  countDispatchesToday(workspaceId: string, botId: string): number {
    const row = this.db.prepare(`SELECT COUNT(*) AS count FROM conversation_send_requests WHERE workspace_id=? AND actor_id=? AND created_at>=${TODAY}`)
      .get(workspaceId, botDispatchActor(botId)) as { count: number };
    return Number(row.count);
  }

  /** Home wakes sent today. Batches carrying an operator answer are not autonomous. */
  countWakeBatchesToday(botId: string, exceptBatchId = ""): number {
    const row = this.db.prepare(`SELECT COUNT(DISTINCT batch_id) AS count FROM bot_wakes
      WHERE bot_id=@botId AND batch_id<>@except AND state IN ('dispatching','accepted','uncertain') AND updated_at>=${TODAY}
        AND batch_id NOT IN (SELECT batch_id FROM bot_wakes WHERE bot_id=@botId AND reason='ask_answered' AND batch_id IS NOT NULL)`)
      .get({ botId, except: exceptBatchId }) as { count: number };
    return Number(row.count);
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
    const asks = this.db.prepare(`SELECT ${ASK_COLUMNS.split(",").map(column => "k." + column.trim()).join(",")},b.name AS botName
      FROM bots b JOIN bot_asks k ON k.bot_id=b.id WHERE ${activeBot} AND k.state='pending' ORDER BY k.created_at,k.id`).all(params);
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

  cancelPendingAsks(botId: string): void {
    this.db.prepare("UPDATE bot_asks SET state='cancelled',updated_at=CURRENT_TIMESTAMP WHERE bot_id=? AND state='pending'").run(botId);
  }

  /** Cloud Push accepts a fixed set of event types, so an explicit Bot notice is
   * delivered as a completion of its Home Thread and an ask as a question on it.
   * False when Push is not enrolled. */
  enqueueNotification(identity: string, homeConversationId: string,
    eventType: "turn.completed" | "question.requested" = "turn.completed"): boolean {
    if (!this.db.prepare("SELECT 1 FROM cloud_notification_state").get()) return false;
    this.db.prepare(`INSERT OR IGNORE INTO cloud_notification_outbox(event_identity,event_type,target_id,occurred_at,thread_name)
      SELECT ?,?,c.conversation_id,CAST(unixepoch('subsec')*1000 AS INTEGER),
        CASE WHEN s.include_context=1 THEN substr(c.title,1,512) END
      FROM conversations c JOIN cloud_notification_state s ON s.singleton=1 WHERE c.conversation_id=?`)
      .run(identity, eventType, homeConversationId);
    return true;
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
    homeConversationId?: string; projectIds?: string[] | null; dailyWakeLimit?: number; paused?: boolean;
  }): BotRecord {
    const sets = ["revision=revision+1", "updated_at=CURRENT_TIMESTAMP"];
    const values: Array<string | number | null> = [];
    const set = (column: string, value: string | number | null) => { sets.push(`${column}=?`); values.push(value); };
    if (input.name !== undefined) set("name", input.name);
    if (input.icon !== undefined) set("icon", input.icon);
    if (input.status !== undefined) set("status", input.status);
    if (input.homeConversationId !== undefined) set("home_conversation_id", input.homeConversationId);
    if (input.projectIds !== undefined) set("project_ids_json", input.projectIds === null ? null : JSON.stringify(input.projectIds));
    if (input.dailyWakeLimit !== undefined) set("daily_wake_limit", input.dailyWakeLimit);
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

  summaryCounts(workspaceId: string, botId: string): { workThreads: number; checks: number; pendingAsks: number; pendingWakes: number } {
    const row = this.db.prepare(`SELECT
      (SELECT COUNT(*) FROM conversations WHERE workspace_id=@workspaceId AND bot_id=@botId AND bot_role='work' AND archived_at IS NULL) AS workThreads,
      (SELECT COUNT(*) FROM bot_checks WHERE bot_id=@botId) AS checks,
      (SELECT COUNT(*) FROM bot_asks WHERE bot_id=@botId AND state='pending') AS pendingAsks,
      (SELECT COUNT(*) FROM bot_wakes WHERE bot_id=@botId AND state='pending') AS pendingWakes`)
      .get({ workspaceId, botId }) as Record<string, number>;
    return { workThreads: Number(row.workThreads), checks: Number(row.checks), pendingAsks: Number(row.pendingAsks), pendingWakes: Number(row.pendingWakes) };
  }

  /** A reserved or running input means the Thread may still be reading its Bot files. */
  isThreadExecuting(workspaceId: string, conversationId: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM conversation_send_requests WHERE workspace_id=@workspaceId AND conversation_id=@conversationId AND status='reserved'
      UNION ALL SELECT 1 FROM conversation_turns WHERE workspace_id=@workspaceId AND conversation_id=@conversationId AND status='running' LIMIT 1`)
      .get({ workspaceId, conversationId }));
  }

  upsertCheck(input: {
    id: string; botId: string; name: string; automationId?: string | null;
    mechanicalRuleJson?: string | null; decisionRules?: string | null;
  }): BotCheckRecord {
    const result = this.db.prepare(`INSERT INTO bot_checks(id,bot_id,automation_id,name,mechanical_rule_json,decision_rules) VALUES(?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET automation_id=excluded.automation_id,name=excluded.name,
        mechanical_rule_json=excluded.mechanical_rule_json,decision_rules=excluded.decision_rules,updated_at=CURRENT_TIMESTAMP
      WHERE bot_checks.bot_id=excluded.bot_id`)
      .run(input.id, input.botId, input.automationId ?? null, input.name, input.mechanicalRuleJson ?? null, input.decisionRules ?? null);
    if (result.changes !== 1) throw new Error("bot_check_conflict");
    return this.getCheck(input.botId, input.id)!;
  }

  getCheck(botId: string, id: string): BotCheckRecord | null {
    return (this.db.prepare(`SELECT ${CHECK_COLUMNS} FROM bot_checks WHERE bot_id=? AND id=?`).get(botId, id) as BotCheckRecord | undefined) ?? null;
  }

  listChecks(botId: string): BotCheckRecord[] {
    return this.db.prepare(`SELECT ${CHECK_COLUMNS} FROM bot_checks WHERE bot_id=? ORDER BY created_at,id`).all(botId) as unknown as BotCheckRecord[];
  }

  recordCheckObservation(input: { botId: string; id: string; hash: string | null; text: string | null; status: string }): boolean {
    return this.db.prepare(`UPDATE bot_checks SET last_observation_hash=?,last_observation_text=?,last_status=?,
      last_checked_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE bot_id=? AND id=?`)
      .run(input.hash, input.text, input.status, input.botId, input.id).changes === 1;
  }

  getEventStatus(botId: string, sourceKey: string): string | null {
    const row = this.db.prepare("SELECT status FROM bot_events WHERE bot_id=? AND source_key=?")
      .get(botId, sourceKey) as { status: string } | undefined;
    return row?.status ?? null;
  }

  recordEvent(botId: string, sourceKey: string, status: string): void {
    this.db.prepare("INSERT INTO bot_events(bot_id,source_key,status) VALUES(?,?,?)").run(botId, sourceKey, status);
  }

  countDecisionsToday(botId: string): number {
    const row = this.db.prepare(`SELECT COUNT(*) AS count FROM bot_decisions WHERE bot_id=? AND created_at>=${TODAY}`)
      .get(botId) as { count: number };
    return Number(row.count);
  }

  startDecision(botId: string): number {
    return Number(this.db.prepare("INSERT INTO bot_decisions(bot_id) VALUES(?)").run(botId).lastInsertRowid);
  }

  finishDecision(id: number, ok: boolean): void {
    this.db.prepare("UPDATE bot_decisions SET ok=? WHERE id=?").run(ok ? 1 : 0, id);
  }

  /** For a call that never left the Host. */
  discardDecision(id: number): void {
    this.db.prepare("DELETE FROM bot_decisions WHERE id=?").run(id);
  }

  /** Latest consecutive failures; cooling down for six hours after the last one. */
  decisionFailureStreak(botId: string): { count: number; coolingDown: boolean } {
    const rows = this.db.prepare(`SELECT ok,created_at>datetime('now','-6 hours') AS recent FROM bot_decisions
      WHERE bot_id=? AND ok IS NOT NULL ORDER BY id DESC LIMIT 100`).all(botId) as Array<{ ok: number; recent: number }>;
    const success = rows.findIndex(row => row.ok === 1);
    const count = success === -1 ? rows.length : success;
    return { count, coolingDown: count > 0 && rows[0]!.recent === 1 };
  }

  deleteCheck(botId: string, id: string): boolean {
    return this.db.prepare("DELETE FROM bot_checks WHERE bot_id=? AND id=?").run(botId, id).changes === 1;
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

  createAsk(input: {
    id: string; botId: string; text: string; scope: BotAskScope; threadId?: string | null;
    optionsJson?: string | null; expiresAt?: string | null;
  }): BotAskRecord {
    this.db.prepare("INSERT INTO bot_asks(id,bot_id,thread_id,text,options_json,scope,expires_at) VALUES(?,?,?,?,?,?,?)")
      .run(input.id, input.botId, input.threadId ?? null, input.text, input.optionsJson ?? null, input.scope, input.expiresAt ?? null);
    // A wake turn is not pushed, so the question itself has to reach the operator.
    const home = this.db.prepare("SELECT home_conversation_id AS id FROM bots WHERE id=?").get(input.botId) as { id: string | null } | undefined;
    if (home?.id) this.enqueueNotification(JSON.stringify(["bot-ask", input.id]), home.id, "question.requested");
    return this.getAsk(input.botId, input.id)!;
  }

  getAsk(botId: string, id: string): BotAskRecord | null {
    return (this.db.prepare(`SELECT ${ASK_COLUMNS} FROM bot_asks WHERE bot_id=? AND id=?`).get(botId, id) as BotAskRecord | undefined) ?? null;
  }

  listPendingAsks(botId: string): BotAskRecord[] {
    return this.db.prepare(`SELECT ${ASK_COLUMNS} FROM bot_asks WHERE bot_id=? AND state='pending' ORDER BY created_at,id`)
      .all(botId) as unknown as BotAskRecord[];
  }

  answerAsk(input: { botId: string; id: string; answerJson: string }): boolean {
    return this.db.prepare(`UPDATE bot_asks SET state='answered',answer_json=?,answered_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP
      WHERE bot_id=? AND id=? AND state='pending'`).run(input.answerJson, input.botId, input.id).changes === 1;
  }

  /** Closes an unanswered ask: the Bot withdraws it, the operator dismisses it. */
  closeAsk(botId: string, id: string, state: "withdrawn" | "dismissed"): boolean {
    return this.db.prepare("UPDATE bot_asks SET state=?,updated_at=CURRENT_TIMESTAMP WHERE bot_id=? AND id=? AND state='pending'")
      .run(state, botId, id).changes === 1;
  }

  /** Dismissals start no turn, so they wait here for the next Home input. */
  listUndeliveredDismissals(botId: string): BotAskRecord[] {
    return this.db.prepare(`SELECT ${ASK_COLUMNS} FROM bot_asks
      WHERE bot_id=? AND state='dismissed' AND delivered_to_home_at IS NULL ORDER BY created_at,id`)
      .all(botId) as unknown as BotAskRecord[];
  }

  markAskDelivered(botId: string, id: string): boolean {
    return this.db.prepare(`UPDATE bot_asks SET delivered_to_home_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP
      WHERE bot_id=? AND id=? AND state IN('answered','dismissed') AND delivered_to_home_at IS NULL`).run(botId, id).changes === 1;
  }
}
