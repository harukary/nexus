import type { DatabaseSync } from "node:sqlite";
import type { BackendKind } from "../backends/contract.js";
import type { UsageAnalyticsQuery, UsageAnalyticsWindow } from "./usage-analytics-repository.js";

export interface UsageRecoveryItem {
  backend: BackendKind;
  conversationId: string;
  title: string | null;
  status: "running" | "quota_stopped";
  updatedAt: string;
  model: string | null;
  toolCalls: number | null;
  lastCompletedAt: string | null;
  resetAt: string | null;
}

const reasons = {
  claude: /^(?:You've hit your (?:usage )?limit|Usage limit reached)\b/i,
  codex: /^You've hit your usage limit\b/i,
  antigravity: /^(?:Model (?:usage )?quota exceeded|You have exhausted your (?:capacity|quota) (?:on|for) this model)\b/i,
  opencode: /^(?:insufficient_quota|You exceeded your current quota)\b/i
} satisfies Record<BackendKind, RegExp>;

function quotaFailure(backend: BackendKind, raw: string): {resetAt: string | null} | null {
  let payload;
  try { payload = JSON.parse(raw); } catch { return null; }
  const error = payload?.turn?.error ?? payload?.error;
  if (payload?.turn?.status && payload.turn.status !== "failed") return null;
  const message = error?.message ?? payload?.errorMessage ?? payload?.message;
  const explicitQuota = (backend === "codex" && error?.codexErrorInfo === "usageLimitExceeded") ||
    (backend === "opencode" && payload?.quotaExceeded === true);
  if (payload?.willRetry === true || (!explicitQuota && !(typeof message === "string" && reasons[backend].test(message)))) return null;
  const reset = typeof message === "string" && message.match(/\b(?:try again at|resets at) (\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d)?(?:Z|[+-]\d\d:\d\d))(?=\s|[.)]|$)/i)?.[1];
  return { resetAt: reset && Number.isFinite(Date.parse(reset)) ? reset : null };
}

/** Active ordinary Threads only. A backend is a possible shared pool, never proof of account identity. */
export function usageRecovery(db: DatabaseSync, query: UsageAnalyticsQuery, window: UsageAnalyticsWindow): UsageRecoveryItem[] {
  if (query.botId) return [];
  const workspace = query.workspaceId ?? "default";
  const rows = db.prepare(`
    SELECT t.backend_kind AS backend, t.backend_session_id AS sessionId, t.turn_id AS turnId,
      t.conversation_id AS conversationId, c.title, t.status,
      strftime('%Y-%m-%dT%H:%M:%fZ',t.updated_at) AS updatedAt, l.model, l.tool_calls AS toolCalls,
      (SELECT strftime('%Y-%m-%dT%H:%M:%fZ',p.updated_at) FROM conversation_turns p
       WHERE p.workspace_id=t.workspace_id AND p.conversation_id=t.conversation_id AND p.generation=t.generation
         AND p.status='completed' AND p.updated_at<t.updated_at ORDER BY p.updated_at DESC LIMIT 1) AS lastCompletedAt
    FROM conversation_turns t
    JOIN conversations c ON c.workspace_id=t.workspace_id AND c.conversation_id=t.conversation_id AND c.generation=t.generation
    LEFT JOIN usage_turn_ledger l ON l.workspace_id=t.workspace_id AND l.backend_kind=t.backend_kind
      AND l.backend_session_id=t.backend_session_id AND l.turn_id=t.turn_id AND l.conversation_id=t.conversation_id
    LEFT JOIN conversation_project_bindings cp ON cp.workspace_id=t.workspace_id AND cp.conversation_id=t.conversation_id
    WHERE t.workspace_id=? AND t.status IN ('running','failed')
      AND c.archived_at IS NULL AND c.bot_id IS NULL AND c.bot_role IS NULL AND c.conversation_id NOT LIKE 'system:%'
      AND (? IS NULL OR t.backend_kind=?) AND (? IS NULL OR COALESCE(cp.project_id,l.project_id)=?)
      AND (? IS NULL OR COALESCE(l.input_origin,l.causal_origin,'unknown')=?)
      AND (? IS NULL OR julianday(t.updated_at)>=julianday(?)) AND (? IS NULL OR julianday(t.updated_at)<=julianday(?))
      AND NOT EXISTS (SELECT 1 FROM conversation_turns n
        WHERE n.workspace_id=t.workspace_id AND n.conversation_id=t.conversation_id AND n.generation=t.generation
          AND n.rowid<>t.rowid AND (n.updated_at>=t.updated_at OR (t.status='failed' AND n.status='running')))
    ORDER BY t.backend_kind, t.updated_at DESC
  `).all(workspace, query.backend ?? null, query.backend ?? null, query.projectId ?? null, query.projectId ?? null,
    query.origin ?? null, query.origin ?? null, window.from, window.from, window.to, window.to) as unknown as Array<
      Omit<UsageRecoveryItem,"status"|"resetAt"> & {sessionId: string; turnId: string; status: "failed"|"running"}
    >;
  const result: UsageRecoveryItem[] = [];
  for (const {sessionId, turnId, status, ...item} of rows) {
    if (status === "running") {
      result.push({ ...item, status, resetAt: null });
      continue;
    }
    const backend = item.backend;
    if (!Object.hasOwn(reasons, backend)) continue;
    const kind = backend === "codex" ? "event_method" : "event_type";
    const events = db.prepare(`SELECT payload_json FROM ${backend}_backend_events
      WHERE workspace_id=? AND thread_id=? AND turn_id=? AND (conversation_id=? OR conversation_id IS NULL)
        AND ${kind} IN ('backend.claude.turn_failed','backend.opencode.turn_failed','turn/failed','turn/completed','error')
      ORDER BY id DESC LIMIT 4`).all(workspace, sessionId, turnId, item.conversationId);
    for (const event of events) {
      const failure = quotaFailure(backend, String(event.payload_json));
      if (!failure) continue;
      result.push({ ...item, status: "quota_stopped", ...failure });
      break;
    }
  }
  return result;
}
