import type { StatementSync } from "node:sqlite";
import type { ConversationRecord } from "./conversation-repository.js";
import { likePattern, matchSnippet } from "./message-match.js";
import { botThreadAttentionSql } from "./conversation-work.js";

/** Directory projections share the repository connection, not its command or transaction API. */
interface DirectoryReader {
  prepare(sql: string): Pick<StatementSync, "all" | "get">;
}

export interface ConversationPageQuery {
  workspaceId: string;
  limit: number;
  cursor?: string;
  q?: string;
  projectId?: string;
  includeArchived?: boolean;
  includeSystem?: boolean;
  order?: "recent" | "created";
  /** Bot Threads are excluded unless requested here or by `botId`. */
  botFilter?: "exclude" | "bots_only" | "all";
  botId?: string;
}

export interface NavigationQuery {
  workspaceId: string;
  limit: number;
  cursor?: string;
  q?: string;
  projectId?: string;
  unassigned?: boolean;
  archived?: boolean;
  activity?: boolean;
}

export type ActivityBucket = "needs_attention" | "running" | "unread";

const query = (...parts: string[]): string => parts.join(" ");

/** A conversation appears once, in its most important Activity bucket. */
export function classifyActivity(input: {
  pendingApprovalCount: number;
  pendingQuestionCount: number;
  lastTurnStatus: string | null;
  lastDirection: string | null;
}): ActivityBucket | null {
  if (input.pendingApprovalCount > 0 || input.pendingQuestionCount > 0 || input.lastTurnStatus === "failed") {
    return "needs_attention";
  }
  if (input.lastTurnStatus === "running") return "running";
  if (input.lastDirection === "outbound") return "unread";
  return null;
}

export function readConversationPage(
  db: DirectoryReader,
  input: ConversationPageQuery,
  mapConversation: (row: Record<string, unknown>) => ConversationRecord
): { items: ConversationRecord[]; nextCursor: string | null } {
  const conditions: string[] = ["c.workspace_id = ?"];
  const params: Array<string | number> = [input.workspaceId];

  if (input.botId) {
    conditions.push("c.bot_id = ?");
    params.push(input.botId);
  } else if (input.botFilter === "bots_only") {
    conditions.push("c.bot_id IS NOT NULL");
  } else if (input.botFilter !== "all") {
    conditions.push("c.bot_id IS NULL");
  }
  if (!input.includeArchived) {
    conditions.push("c.archived_at IS NULL");
  }
  if (input.includeSystem === false) {
    conditions.push("c.conversation_id NOT LIKE 'system:%'");
  }
  if (input.projectId) {
    conditions.push(
      "EXISTS (SELECT 1 FROM conversation_project_bindings b WHERE b.workspace_id = c.workspace_id AND b.conversation_id = c.conversation_id AND b.project_id = ?)"
    );
    params.push(input.projectId);
  }
  const search = input.q?.trim();
  if (search) {
    const pattern = `%${search}%`;
    conditions.push(
      "(LOWER(COALESCE(c.title, '')) LIKE LOWER(?) OR LOWER(c.conversation_id) LIKE LOWER(?) OR EXISTS (SELECT 1 FROM conversation_messages m LEFT JOIN conversation_message_bodies b ON b.id=m.body_id WHERE m.workspace_id=c.workspace_id AND m.conversation_id=c.conversation_id AND LOWER(COALESCE(b.text,m.draft_text)) LIKE LOWER(?)))"
    );
    params.push(pattern, pattern, pattern);
  }
  if (input.cursor) {
    try {
      const decoded = JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8")) as {
        pinned?: number;
        updatedAt?: string;
        createdAt?: string;
        conversationId?: string;
      };
      if (input.order === "created" && typeof decoded.createdAt === "string" && typeof decoded.conversationId === "string") {
        conditions.push("(c.created_at > ? OR (c.created_at = ? AND c.conversation_id > ?))");
        params.push(decoded.createdAt, decoded.createdAt, decoded.conversationId);
      } else if (
        input.order !== "created" && typeof decoded.pinned === "number" &&
        typeof decoded.updatedAt === "string" &&
        typeof decoded.conversationId === "string"
      ) {
        conditions.push(
          "(c.pinned < ? OR (c.pinned = ? AND (c.updated_at < ? OR (c.updated_at = ? AND c.conversation_id < ?))))"
        );
        params.push(decoded.pinned, decoded.pinned, decoded.updatedAt, decoded.updatedAt, decoded.conversationId);
      }
    } catch {
      // Ignore malformed cursor and fall back cleanly from start.
    }
  }

  const fetchLimit = Math.max(1, Math.min(200, input.limit)) + 1;
  const rows = db.prepare(query(
    "SELECT",
    "c.workspace_id AS workspaceId, c.conversation_id AS conversationId, c.generation,",
    "c.title, c.pinned, c.archived_at AS archivedAt, c.attr_revision AS attrRevision, c.execution_closed_at AS executionClosedAt,",
    "c.execution_head_backend AS executionHeadBackend,",
    "c.execution_head_session_id AS executionHeadSessionId,",
    "c.execution_head_generation AS executionHeadGeneration,",
    "c.parent_conversation_id AS parentConversationId,",
    "c.parent_generation AS parentGeneration,",
    "c.fork_boundary_kind AS forkBoundaryKind,",
    "c.fork_boundary_message_id AS forkBoundaryMessageId,",
    "c.fork_boundary_revision AS forkBoundaryRevision,",
    "c.fork_intent AS forkIntent, c.fork_mode AS forkMode,",
    "c.handoff_meta_json AS handoffMetaJson,",
    "c.bot_id AS botId, c.bot_role AS botRole,",
    "c.created_at AS createdAt, c.updated_at AS updatedAt",
    "FROM conversations c WHERE", conditions.join(" AND "),
    input.order === "created"
      ? "ORDER BY c.created_at ASC, c.conversation_id ASC LIMIT ?"
      : "ORDER BY c.pinned DESC, c.updated_at DESC, c.conversation_id DESC LIMIT ?"
  )).all(...params, fetchLimit) as Array<Record<string, unknown>>;

  const hasMore = rows.length > input.limit;
  const sliced = (hasMore ? rows.slice(0, input.limit) : rows).map((row) => mapConversation(row));
  const tail = sliced[sliced.length - 1];
  const nextCursor =
    hasMore && tail
      ? Buffer.from(
          JSON.stringify(input.order === "created"
            ? { createdAt: tail.createdAt, conversationId: tail.conversationId }
            : { pinned: tail.pinned ? 1 : 0, updatedAt: tail.updatedAt, conversationId: tail.conversationId })
        ).toString("base64url")
      : null;
  return { items: sliced, nextCursor };
}

/** Reuse the filtered page's cursor/order and project only activity metadata.
 * No message bodies, worktree inspection, or per-thread lookups. */
export function readPageSummaries(db: DirectoryReader, workspaceId: string, ids: string[]) {
  if(!ids.length)return [];
  const rows=db.prepare(query(
    "WITH page AS (SELECT c.workspace_id,c.conversation_id,c.generation,c.title,c.pinned,c.archived_at,c.attr_revision,c.updated_at,p.id AS projectId",
    "FROM json_each(?) j JOIN conversations c ON c.conversation_id=j.value AND c.workspace_id=?",
    "LEFT JOIN conversation_project_bindings b ON b.workspace_id=c.workspace_id AND b.conversation_id=c.conversation_id",
    "LEFT JOIN projects p ON p.workspace_id=b.workspace_id AND p.id=b.project_id)",
    "SELECT page.conversation_id AS conversationId,page.title,page.pinned,page.archived_at AS archivedAt,page.attr_revision AS attrRevision,page.updated_at AS updatedAt,page.projectId,",
    "t.status AS lastTurnStatus,m.direction AS lastDirection,",
    "(SELECT COUNT(*) FROM pending_approvals a JOIN conversation_turns at ON at.workspace_id=a.workspace_id AND at.backend_kind=a.backend_kind AND at.backend_session_id=a.thread_id AND at.turn_id=a.turn_id WHERE at.workspace_id=page.workspace_id AND at.conversation_id=page.conversation_id AND at.generation=page.generation AND a.status IN ('pending','uncertain')) AS pendingApprovalCount,",
    "(SELECT COUNT(*) FROM conversation_question_progress q WHERE q.workspace_id=page.workspace_id AND q.conversation_id=page.conversation_id AND q.generation=page.generation AND q.status IN ('open','uncertain')) AS pendingQuestionCount",
    "FROM page LEFT JOIN conversation_turns t ON t.rowid=(SELECT x.rowid FROM conversation_turns x WHERE x.workspace_id=page.workspace_id AND x.conversation_id=page.conversation_id ORDER BY x.updated_at DESC,x.rowid DESC LIMIT 1)",
    "LEFT JOIN conversation_messages m ON m.id=(SELECT x.id FROM conversation_messages x WHERE x.workspace_id=page.workspace_id AND x.conversation_id=page.conversation_id ORDER BY x.id DESC LIMIT 1)"
  )).all(JSON.stringify(ids),workspaceId) as Array<Record<string,unknown>>;
  const byId=new Map(rows.map(row=>[String(row.conversationId),row]));
  return ids.flatMap(id=>{
    const row=byId.get(id);if(!row)return [];
    return [{conversationId:id,title:row.title==null?null:String(row.title),projectId:row.projectId==null?null:String(row.projectId),
      updatedAt:String(row.updatedAt),activity:classifyActivity({pendingApprovalCount:Number(row.pendingApprovalCount),
        pendingQuestionCount:Number(row.pendingQuestionCount),lastTurnStatus:row.lastTurnStatus==null?null:String(row.lastTurnStatus),
        lastDirection:row.lastDirection==null?null:String(row.lastDirection)}),
      attrRevision:Number(row.attrRevision),pinned:Boolean(row.pinned),archivedAt:row.archivedAt==null?null:String(row.archivedAt)}];
  });
}

/** Compact navigation projection. No message/turn hydration, settings resolution or per-thread queries. */
export function readNavigationPage(db: DirectoryReader, input: NavigationQuery) {
  const conditions = ["c.workspace_id = ?", input.archived ? "c.archived_at IS NOT NULL" : "c.archived_at IS NULL"];
  const args: Array<string|number> = [input.workspaceId];
  // Bot work Threads are listed with the Project they work in; a Bot's own chat stays in Bots.
  conditions.push(input.activity ? "(c.bot_id IS NULL OR " + botThreadAttentionSql("c") + ")" : "(c.bot_id IS NULL OR c.bot_role='work')");
  if (input.projectId) {conditions.push("p.id = ?");args.push(input.projectId);}
  if (input.unassigned) conditions.push("p.id IS NULL");
  if (input.q?.trim()) {
    const pattern = likePattern(input.q.trim());
    conditions.push("(c.title LIKE ? ESCAPE '\\' OR c.conversation_id LIKE ? ESCAPE '\\' OR p.name LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM conversation_messages s LEFT JOIN conversation_message_bodies sb ON sb.id=s.body_id WHERE s.workspace_id=c.workspace_id AND s.conversation_id=c.conversation_id AND COALESCE(sb.text,s.draft_text) LIKE ? ESCAPE '\\'))");
    args.push(pattern,pattern,pattern,pattern);
  }
  // Browsing lists new Threads first; the activity projection stays oldest first.
  const [direction,after]=input.activity?["ASC",">"]:["DESC","<"];
  if (input.cursor) {
    let cursor: {createdAt?: unknown;conversationId?: unknown};
    try {cursor=JSON.parse(Buffer.from(input.cursor,"base64url").toString("utf8"));}
    catch {throw new Error("invalid_navigation_cursor");}
    if (!cursor || typeof cursor.createdAt!=="string" || typeof cursor.conversationId!=="string") throw new Error("invalid_navigation_cursor");
    conditions.push("(c.created_at "+after+" ? OR (c.created_at = ? AND c.conversation_id "+after+" ?))");
    args.push(cursor.createdAt,cursor.createdAt,cursor.conversationId);
  }
  // Read the durable, monotonic event watermark before the projection so a
  // completion between snapshots can be distinguished from historic activity.
  const activityCursor=input.activity?Number((db.prepare("SELECT COALESCE((SELECT seq FROM sqlite_sequence WHERE name='conversation_events'),0) AS seq").get() as {seq:number}).seq):undefined;
  const rows=db.prepare(query(
    "WITH page AS (SELECT c.workspace_id,c.conversation_id,c.generation,c.bot_id AS botId,c.created_at,c.title,c.pinned,c.archived_at,c.parent_conversation_id AS parentConversationId,p.id AS projectId,p.name AS projectName",
    "FROM conversations c LEFT JOIN conversation_project_bindings b ON b.workspace_id=c.workspace_id AND b.conversation_id=c.conversation_id",
    "LEFT JOIN projects p ON p.workspace_id=b.workspace_id AND p.id=b.project_id WHERE",conditions.join(" AND "),
    "ORDER BY c.created_at "+direction+",c.conversation_id "+direction,input.activity?"":"LIMIT ?", ")",
    "SELECT page.conversation_id AS conversationId,page.botId,page.created_at AS createdAt,page.title,page.pinned,page.archived_at AS archivedAt,page.parentConversationId,page.projectId,page.projectName,",
    // Same precedence as resolveBackendForConversation; the route supplies the default.
    "COALESCE((SELECT a.backend_kind FROM conversation_ai_settings a WHERE a.workspace_id=page.workspace_id AND a.conversation_id=page.conversation_id),",
    "(SELECT bs.backend_kind FROM conversation_backend_sessions bs WHERE bs.workspace_id=page.workspace_id AND bs.conversation_id=page.conversation_id ORDER BY bs.updated_at DESC LIMIT 1)) AS backend,",
    "t.status AS lastTurnStatus,m.direction AS lastDirection,COALESCE(mb.text,m.draft_text) AS lastText,",
    // Not conversations.updated_at, which also moves on rename, pin and archive.
    "COALESCE(m.updated_at,page.created_at) AS lastMessageAt,",
    input.activity?"CASE WHEN t.status IN ('completed','failed') THEN (SELECT MAX(e.seq) FROM conversation_events e WHERE e.workspace_id=page.workspace_id AND e.conversation_id=page.conversation_id AND e.event_type='turn.'||t.status) END AS terminalTurnSeq,":"",
    "CASE WHEN trim(COALESCE(page.title,''))='' THEN (SELECT COALESCE(sb.text,s.draft_text) FROM conversation_messages s LEFT JOIN conversation_message_bodies sb ON sb.id=s.body_id WHERE s.workspace_id=page.workspace_id AND s.conversation_id=page.conversation_id AND s.direction='inbound' ORDER BY s.id LIMIT 1) END AS firstText,",
    "(SELECT COUNT(*) FROM pending_approvals a JOIN conversation_turns t ON t.workspace_id=a.workspace_id AND t.backend_kind=a.backend_kind AND t.backend_session_id=a.thread_id AND t.turn_id=a.turn_id WHERE t.workspace_id=page.workspace_id AND t.conversation_id=page.conversation_id AND t.generation=page.generation AND a.status IN ('pending','uncertain')) AS pendingApprovalCount,",
    "(SELECT COUNT(*) FROM conversation_question_progress q WHERE q.workspace_id=page.workspace_id AND q.conversation_id=page.conversation_id AND q.generation=page.generation AND q.status IN ('open','uncertain')) AS pendingQuestionCount,",
    "(SELECT COUNT(*) FROM cron_jobs j WHERE j.workspace_id=page.workspace_id AND j.conversation_id=page.conversation_id) AS scheduledTaskCount,",
    "COALESCE((SELECT MAX(e.seq) FROM conversation_events e WHERE e.workspace_id=page.workspace_id AND e.conversation_id=page.conversation_id),0) AS latestSeq",
    "FROM page LEFT JOIN conversation_turns t ON t.rowid=(SELECT x.rowid FROM conversation_turns x WHERE x.workspace_id=page.workspace_id AND x.conversation_id=page.conversation_id ORDER BY x.updated_at DESC,x.rowid DESC LIMIT 1)",
    "LEFT JOIN conversation_messages m ON m.id=(SELECT x.id FROM conversation_messages x WHERE x.workspace_id=page.workspace_id AND x.conversation_id=page.conversation_id ORDER BY x.id DESC LIMIT 1)",
    "LEFT JOIN conversation_message_bodies mb ON mb.id=m.body_id",
    "ORDER BY page.created_at "+direction+",page.conversation_id "+direction
  )).all(...args,...(input.activity?[]:[input.limit+1])) as Array<Record<string,unknown>>;
  const preview=(text:unknown)=>typeof text==="string"?text.slice(0,200):null;
  const q=input.q?.trim()??"";
  // Visible messages first; a work row only explains the hit when nothing else matches.
  const findMatch=q?db.prepare("SELECT s.id,COALESCE(sb.text,s.draft_text) AS text FROM conversation_messages s LEFT JOIN conversation_message_bodies sb ON sb.id=s.body_id WHERE s.workspace_id=? AND s.conversation_id=? AND COALESCE(sb.text,s.draft_text) LIKE ? ESCAPE '\\' ORDER BY (s.direction='outbound' AND s.kind IN ('tool','tool_call','command','plan','reasoning','compaction','subagent')),s.id DESC LIMIT 1"):undefined;
  const match=(conversationId:string)=>{
    const found=findMatch?.get(input.workspaceId,conversationId,likePattern(q)) as {id:number;text:string}|undefined;
    return found?{match:{messageId:found.id,snippet:matchSnippet(found.text,q)}}:{};
  };
  const projected=rows.map(row=>{
    const conversationId=String(row.conversationId);
    const pendingApprovalCount=Number(row.pendingApprovalCount);
    const pendingQuestionCount=Number(row.pendingQuestionCount);
    const lastTurnStatus=row.lastTurnStatus==null?null:String(row.lastTurnStatus);
    // Activity admits a Bot row only when it needs attention.
    const bucket=input.activity&&row.botId!=null?"needs_attention" as const:
      classifyActivity({pendingApprovalCount,pendingQuestionCount,lastTurnStatus,lastDirection:row.lastDirection==null?null:String(row.lastDirection)});
    // The Bot reads and reports routine replies, so they are not unread for the person.
    const activityBucket=row.botId!=null&&bucket==="unread"?null:bucket;
    return {conversationId,backend:row.backend==null?null:String(row.backend),createdAt:String(row.createdAt),lastMessageAt:String(row.lastMessageAt),title:row.title==null?null:String(row.title),pinned:Boolean(row.pinned),botId:row.botId==null?null:String(row.botId),
      archivedAt:row.archivedAt==null?null:String(row.archivedAt),
      parentConversationId:row.parentConversationId==null?null:String(row.parentConversationId),
      project:row.projectId==null?null:{id:String(row.projectId),name:String(row.projectName)},
      firstUserMessagePreview:preview(row.firstText),lastMessagePreview:preview(row.lastText),pendingApprovalCount,pendingQuestionCount,
      activeTurn:lastTurnStatus?{status:lastTurnStatus}:null,hasFailedTurn:lastTurnStatus==="failed",
      scheduledTaskCount:Number(row.scheduledTaskCount),latestSeq:Number(row.latestSeq),activityBucket,...match(conversationId),
      ...(input.activity?{terminalTurnSeq:row.terminalTurnSeq==null?null:Number(row.terminalTurnSeq)}:{})};
  });
  // Activity rows are small and include the sequence necessary for device-local unread markers.
  // The normal browsing path always uses a bounded stable cursor page.
  if (input.activity) return {conversations:projected.filter(row=>row.activityBucket!==null),nextCursor:null,activityCursor};
  const conversations=projected.slice(0,input.limit);
  const last=conversations.at(-1);
  return {conversations,nextCursor:projected.length>input.limit&&last?Buffer.from(JSON.stringify({createdAt:last.createdAt,conversationId:last.conversationId})).toString("base64url"):null};
}
