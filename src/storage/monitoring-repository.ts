import { BACKEND_KINDS } from "../backends/contract.js";
import type { DatabaseSync } from "node:sqlite";
import { parseJsonObject, pickString, getNestedRecord, pickNumber } from "../core/payload.js";
import type {
  CodexBackendEventEntry,
  OpencodeBackendEventEntry,
  ClaudeBackendEventEntry,
  MonitoringBackend,
  MonitoringBackendItem,
  MonitoringFilters,
  MonitoringIncidentItem,
  MonitoringModelItem,
  MonitoringOverview,
  MonitoringTurnDimensionEntry,
  MonitoringTurnItem,
  MonitoringTurnStatus
} from "./types.js";

type MonitoringTimelineEvent = {
  kind:
    | "turn_started"
    | "turn_completed"
    | "turn_failed"
    | "turn_interrupted"
    | "waiting_input"
    | "waiting_resolved"
    | "tool_call"
    | "token_update";
  backend: MonitoringBackend | null;
  workspaceId: string;
  conversationId: string | null;
  threadId: string | null;
  turnId: string | null;
  createdAt: string;
  tokenInput?: number | null;
  tokenOutput?: number | null;
  tokenTotal?: number | null;
};

const MONITORING_TIMELINE_DIRECT_KINDS: Readonly<Record<string, MonitoringTimelineEvent["kind"]>> = {
  "backend.opencode.turn_started": "turn_started",
  "backend.claude.turn_started": "turn_started",
  "turn/started": "turn_started",
  "codex/event/task_started": "turn_started",
  "backend.claude.turn_completed": "turn_completed",
  "backend.opencode.turn_completed": "turn_completed",
  "backend.opencode.turn_failed": "turn_failed",
  "backend.opencode.turn_interrupted": "turn_interrupted",
  "backend.claude.turn_interrupted": "turn_interrupted",
  "turn/failed": "turn_failed",
  "turn/completed": "turn_completed",
  "backend.antigravity.tool_call": "tool_call",
  "codex/event/task_complete": "turn_completed",
  "codex/event/turn_aborted": "turn_interrupted",
  "backend.claude.turn_failed": "turn_failed",
  "item/tool/requestUserInput": "waiting_input",
  "serverRequest/resolved": "waiting_resolved",
};

function parseSqliteTimestampMs(value: string | null | undefined): number | null {
  if (!value) {
    return null;
  }
  const normalized = value.includes("T") ? value : `${value.replace(" ", "T")}Z`;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}

function percentile(values: number[], ratio: number): number | null {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1));
  return sorted[index] ?? null;
}

function extractTokenUsage(payload: Record<string, unknown> | null): {
  input: number | null;
  output: number | null;
  total: number | null;
} | null {
  if (!payload) {
    return null;
  }
  const candidates = [
    payload,
    getNestedRecord(payload, "usage"),
    getNestedRecord(payload, "tokenUsage"),
    getNestedRecord(payload, "token_usage"),
    getNestedRecord(payload, "tokens"),
    getNestedRecord(payload, "thread"),
    getNestedRecord(getNestedRecord(payload, "thread"), "tokenUsage"),
    getNestedRecord(getNestedRecord(payload, "thread"), "token_usage")
  ].filter((value): value is Record<string, unknown> => Boolean(value));

  for (const candidate of candidates) {
    const input =
      pickNumber(candidate, ["inputTokens", "input_tokens", "input", "promptTokens", "prompt_tokens"]) ??
      pickNumber(getNestedRecord(candidate, "input"), ["tokens", "tokenCount", "count", "value"]);
    const output =
      pickNumber(candidate, ["outputTokens", "output_tokens", "output", "completionTokens", "completion_tokens"]) ??
      pickNumber(getNestedRecord(candidate, "output"), ["tokens", "tokenCount", "count", "value"]);
    const total = pickNumber(candidate, ["totalTokens", "total_tokens", "total"]);
    if (input !== null || output !== null || total !== null) {
      return {
        input,
        output,
        total: total ?? (input !== null || output !== null ? (input ?? 0) + (output ?? 0) : null)
      };
    }
  }
  return null;
}

export class MonitoringRepository {
  constructor(
    private readonly db: DatabaseSync,
    private readonly executeWithRetry: <T>(operation: () => T, operationName?: string) => T
  ) {}

  addCodexBackendEvent(input: Omit<CodexBackendEventEntry, "id" | "createdAt">): number {
    return this.executeWithRetry(() => {
      const result = this.db
        .prepare(
          `INSERT INTO codex_backend_events
             (workspace_id, conversation_id, thread_id, turn_id, request_id, event_method, payload_json, created_at)
           VALUES
             (@workspaceId, @conversationId, @threadId, @turnId, @requestId, @eventMethod, @payloadJson, CURRENT_TIMESTAMP)`
        )
        .run({
          workspaceId: input.workspaceId,
          conversationId: input.conversationId ?? null,
          threadId: input.threadId ?? null,
          turnId: input.turnId ?? null,
          requestId: input.requestId ?? null,
          eventMethod: input.eventMethod,
          payloadJson: input.payloadJson
        });
      return Number(result.lastInsertRowid);
    }, "addCodexBackendEvent");
  }

  getUsageTriggerPurpose(workspaceId: string, threadId: string, turnId: string | null): string {
    // Historical review events remain readable for previously recorded usage.
    const rows = this.db.prepare(`SELECT event_type FROM event_log WHERE workspace_id = ? AND json_valid(payload_json)
      AND event_type IN ('nexus_goal.turn_started', 'cron.run_finished', 'heartbeat.sent', 'conversation_review.completed')
      AND ((json_extract(payload_json, '$.threadId') = ? AND json_extract(payload_json, '$.turnId') = ?)
        OR (event_type = 'conversation_review.completed' AND json_extract(payload_json, '$.reviewThreadId') = ?))
      ORDER BY id DESC LIMIT 2`).all(workspaceId, threadId, turnId, threadId);
    const purposes: Record<string, string> = { "nexus_goal.turn_started": "goal", "cron.run_finished": "cron", "heartbeat.sent": "heartbeat", "conversation_review.completed": "review" };
    const distinct = new Set(rows.map(row => purposes[String(row.event_type)]));
    return distinct.size === 1 ? [...distinct][0]! : "unknown";
  }

  listCodexBackendEvents(input: {
    workspaceId?: string;
    threadId?: string;
    turnId?: string;
    eventMethod?: string;
    limit?: number;
  }): CodexBackendEventEntry[] {
    const whereParts: string[] = [];
    const params: Array<string | number> = [];
    if (input.workspaceId) {
      whereParts.push("workspace_id = ?");
      params.push(input.workspaceId);
    }
    if (input.threadId) {
      whereParts.push("thread_id = ?");
      params.push(input.threadId);
    }
    if (input.turnId) {
      whereParts.push("turn_id = ?");
      params.push(input.turnId);
    }
    if (input.eventMethod) {
      whereParts.push("event_method = ?");
      params.push(input.eventMethod);
    }
    const whereClause = whereParts.length > 0 ? `WHERE ${whereParts.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT id,
                workspace_id AS workspaceId,
                conversation_id AS conversationId,
                thread_id AS threadId,
                turn_id AS turnId,
                request_id AS requestId,
                event_method AS eventMethod,
                payload_json AS payloadJson,
                created_at AS createdAt
         FROM codex_backend_events
         ${whereClause}
         ORDER BY id DESC
         LIMIT ?`
      )
      .all(...params, input.limit ?? 100) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: Number(row.id),
      workspaceId: String(row.workspaceId),
      ...(typeof row.conversationId === "string" ? { conversationId: String(row.conversationId) } : {}),
      ...(typeof row.threadId === "string" ? { threadId: String(row.threadId) } : {}),
      ...(typeof row.turnId === "string" ? { turnId: String(row.turnId) } : {}),
      ...(typeof row.requestId === "string" ? { requestId: String(row.requestId) } : {}),
      eventMethod: String(row.eventMethod),
      payloadJson: String(row.payloadJson),
      createdAt: String(row.createdAt)
    }));
  }

  addOpencodeBackendEvent(input: Omit<OpencodeBackendEventEntry, "id" | "createdAt">): number {
    return this.executeWithRetry(() => {
      const result = this.db
        .prepare(
          `INSERT INTO opencode_backend_events
             (workspace_id, conversation_id, thread_id, turn_id, request_id, event_type, payload_json, created_at)
           VALUES
             (@workspaceId, @conversationId, @threadId, @turnId, @requestId, @eventType, @payloadJson, CURRENT_TIMESTAMP)`
        )
        .run({
          workspaceId: input.workspaceId,
          conversationId: input.conversationId ?? null,
          threadId: input.threadId ?? null,
          turnId: input.turnId ?? null,
          requestId: input.requestId ?? null,
          eventType: input.eventType,
          payloadJson: input.payloadJson
        });
      return Number(result.lastInsertRowid);
    }, "addOpencodeBackendEvent");
  }

  listOpencodeBackendEvents(input: {
    workspaceId?: string;
    threadId?: string;
    turnId?: string;
    eventType?: string;
    limit?: number;
  }): OpencodeBackendEventEntry[] {
    const whereParts: string[] = [];
    const params: Array<string | number> = [];
    if (input.workspaceId) {
      whereParts.push("workspace_id = ?");
      params.push(input.workspaceId);
    }
    if (input.threadId) {
      whereParts.push("thread_id = ?");
      params.push(input.threadId);
    }
    if (input.turnId) {
      whereParts.push("turn_id = ?");
      params.push(input.turnId);
    }
    if (input.eventType) {
      whereParts.push("event_type = ?");
      params.push(input.eventType);
    }
    const whereClause = whereParts.length > 0 ? `WHERE ${whereParts.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT id,
                workspace_id AS workspaceId,
                conversation_id AS conversationId,
                thread_id AS threadId,
                turn_id AS turnId,
                request_id AS requestId,
                event_type AS eventType,
                payload_json AS payloadJson,
                created_at AS createdAt
         FROM opencode_backend_events
         ${whereClause}
         ORDER BY id DESC
         LIMIT ?`
      )
      .all(...params, input.limit ?? 100) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: Number(row.id),
      workspaceId: String(row.workspaceId),
      ...(typeof row.conversationId === "string" ? { conversationId: String(row.conversationId) } : {}),
      ...(typeof row.threadId === "string" ? { threadId: String(row.threadId) } : {}),
      ...(typeof row.turnId === "string" ? { turnId: String(row.turnId) } : {}),
      ...(typeof row.requestId === "string" ? { requestId: String(row.requestId) } : {}),
      eventType: String(row.eventType),
      payloadJson: String(row.payloadJson),
      createdAt: String(row.createdAt)
    }));
  }

  addStructuredBackendEvent(backend: "claude" | "antigravity", input: Omit<ClaudeBackendEventEntry, "id" | "createdAt">): number {
    return this.executeWithRetry(() => {
      const result = this.db
        .prepare(
          `INSERT INTO ${backend}_backend_events
             (workspace_id, conversation_id, thread_id, turn_id, request_id, event_type, payload_json, created_at)
           VALUES
             (@workspaceId, @conversationId, @threadId, @turnId, @requestId, @eventType, @payloadJson, CURRENT_TIMESTAMP)`
        )
        .run({
          workspaceId: input.workspaceId,
          conversationId: input.conversationId ?? null,
          threadId: input.threadId ?? null,
          turnId: input.turnId ?? null,
          requestId: input.requestId ?? null,
          eventType: input.eventType,
          payloadJson: input.payloadJson
        });
      return Number(result.lastInsertRowid);
    }, `addStructuredBackendEvent:${backend}`);
  }

  listStructuredBackendEvents(backend: "claude" | "antigravity", input: {
    workspaceId?: string;
    threadId?: string;
    turnId?: string;
    eventType?: string;
    limit?: number;
  }): ClaudeBackendEventEntry[] {
    const whereParts: string[] = [];
    const params: Array<string | number> = [];
    if (input.workspaceId) {
      whereParts.push("workspace_id = ?");
      params.push(input.workspaceId);
    }
    if (input.threadId) {
      whereParts.push("thread_id = ?");
      params.push(input.threadId);
    }
    if (input.turnId) {
      whereParts.push("turn_id = ?");
      params.push(input.turnId);
    }
    if (input.eventType) {
      whereParts.push("event_type = ?");
      params.push(input.eventType);
    }
    const whereClause = whereParts.length > 0 ? `WHERE ${whereParts.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT id,
                workspace_id AS workspaceId,
                conversation_id AS conversationId,
                thread_id AS threadId,
                turn_id AS turnId,
                request_id AS requestId,
                event_type AS eventType,
                payload_json AS payloadJson,
                created_at AS createdAt
         FROM ${backend}_backend_events
         ${whereClause}
         ORDER BY id DESC
         LIMIT ?`
      )
      .all(...params, input.limit ?? 100) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: Number(row.id),
      workspaceId: String(row.workspaceId),
      ...(typeof row.conversationId === "string" ? { conversationId: String(row.conversationId) } : {}),
      ...(typeof row.threadId === "string" ? { threadId: String(row.threadId) } : {}),
      ...(typeof row.turnId === "string" ? { turnId: String(row.turnId) } : {}),
      ...(typeof row.requestId === "string" ? { requestId: String(row.requestId) } : {}),
      eventType: String(row.eventType),
      payloadJson: String(row.payloadJson),
      createdAt: String(row.createdAt)
    }));
  }

  upsertMonitoringTurnDimension(input: {
    workspaceId: string;
    conversationId: string;
    backend: MonitoringBackend;
    threadId: string;
    turnId: string;
    model?: string | null;
    provider?: string | null;
    reasoningEffort?: string | null;
  }): number {
    return this.executeWithRetry(() => {
      const result = this.db
        .prepare(
          `INSERT INTO monitoring_turn_dimensions
             (workspace_id, conversation_id, backend_kind, thread_id, turn_id, model, provider, reasoning_effort, created_at, updated_at)
           VALUES
             (@workspaceId, @conversationId, @backend, @threadId, @turnId, @model, @provider, @reasoningEffort, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
           ON CONFLICT(workspace_id, backend_kind, thread_id, turn_id)
           DO UPDATE SET
             conversation_id = excluded.conversation_id,
             model = COALESCE(excluded.model, monitoring_turn_dimensions.model),
             provider = COALESCE(excluded.provider, monitoring_turn_dimensions.provider),
             reasoning_effort = CASE
               WHEN excluded.reasoning_effort IS NULL THEN monitoring_turn_dimensions.reasoning_effort
               ELSE excluded.reasoning_effort
             END,
             updated_at = CURRENT_TIMESTAMP`
        )
        .run({
          workspaceId: input.workspaceId,
          conversationId: input.conversationId,
          backend: input.backend,
          threadId: input.threadId,
          turnId: input.turnId,
          model: input.model ?? null,
          provider: input.provider ?? null,
          reasoningEffort: input.reasoningEffort ?? null
        });
      return Number(result.lastInsertRowid);
    }, "upsertMonitoringTurnDimension");
  }

  listMonitoringTurnDimensions(input: {
    workspaceId?: string;
    backend?: MonitoringBackend;
    model?: string;
    threadId?: string;
    turnId?: string;
    limit?: number;
  }): MonitoringTurnDimensionEntry[] {
    const whereParts: string[] = [];
    const params: Array<string | number> = [];
    if (input.workspaceId) {
      whereParts.push("workspace_id = ?");
      params.push(input.workspaceId);
    }
    if (input.backend) {
      whereParts.push("backend_kind = ?");
      params.push(input.backend);
    }
    if (input.model) {
      whereParts.push("model = ?");
      params.push(input.model);
    }
    if (input.threadId) {
      whereParts.push("thread_id = ?");
      params.push(input.threadId);
    }
    if (input.turnId) {
      whereParts.push("turn_id = ?");
      params.push(input.turnId);
    }
    const whereClause = whereParts.length > 0 ? `WHERE ${whereParts.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT id,
                workspace_id AS workspaceId,
                conversation_id AS conversationId,
                backend_kind AS backend,
                thread_id AS threadId,
                turn_id AS turnId,
                model,
                provider,
                reasoning_effort AS reasoningEffort,
                created_at AS createdAt,
                updated_at AS updatedAt
         FROM monitoring_turn_dimensions
         ${whereClause}
         ORDER BY updated_at DESC, id DESC
         LIMIT ?`
      )
      .all(...params, input.limit ?? 100) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: Number(row.id),
      workspaceId: String(row.workspaceId),
      conversationId: String(row.conversationId),
      backend: String(row.backend) as MonitoringBackend,
      threadId: String(row.threadId),
      turnId: String(row.turnId),
      ...(typeof row.model === "string" ? { model: String(row.model) } : {}),
      ...(typeof row.provider === "string" ? { provider: String(row.provider) } : {}),
      ...(typeof row.reasoningEffort === "string" || row.reasoningEffort === null
        ? { reasoningEffort: row.reasoningEffort === null ? null : String(row.reasoningEffort) }
        : {}),
      createdAt: String(row.createdAt),
      updatedAt: String(row.updatedAt)
    }));
  }

  listMonitoringTurns(input: MonitoringFilters & {
    status?: MonitoringTurnStatus;
    limit?: number;
    cursor?: string;
  }): { items: MonitoringTurnItem[]; nextCursor: string | null } {
    const all = this.buildMonitoringTurnItems(input);
    const offset = input.cursor ? Math.max(0, Number.parseInt(input.cursor, 10) || 0) : 0;
    const limit = Math.max(1, Math.min(input.limit ?? 50, 200));
    const filtered =
      input.status ? all.filter((item) => item.turnStatus === input.status) : all;
    const items = filtered.slice(offset, offset + limit);
    const nextCursor = offset + limit < filtered.length ? String(offset + limit) : null;
    return { items, nextCursor };
  }

  listMonitoringIncidents(input: MonitoringFilters): MonitoringIncidentItem[] {
    const rows = this.queryMonitoringEventRows(input);
    const now = Date.now();
    const buckets = new Map<string, MonitoringIncidentItem>();
    for (const row of rows) {
      const payload = parseJsonObject(String(row.payloadJson ?? ""));
      const eventType = String(row.eventType);
      const backend = this.mapIncidentBackend(eventType, payload);
      const canonical = this.mapIncidentCanonicalType(eventType);
      if (!canonical) {
        continue;
      }
      if (input.backend && backend && backend !== input.backend) {
        continue;
      }
      const key = `${canonical}:${backend ?? "all"}`;
      const createdAt = String(row.createdAt);
      const createdMs = parseSqliteTimestampMs(createdAt) ?? 0;
      const current = buckets.get(key) ?? {
        eventType: canonical,
        backend,
        count1h: 0,
        count24h: 0,
        latestAt: null
      };
      if (now - createdMs <= 3600_000) {
        current.count1h += 1;
      }
      if (now - createdMs <= 86_400_000) {
        current.count24h += 1;
      }
      if (!current.latestAt || createdAt > current.latestAt) {
        current.latestAt = createdAt;
      }
      buckets.set(key, current);
    }
    return [...buckets.values()].sort((a, b) => {
      if (a.eventType !== b.eventType) {
        return a.eventType.localeCompare(b.eventType);
      }
      return (a.backend ?? "").localeCompare(b.backend ?? "");
    });
  }

  listMonitoringBackends(input: MonitoringFilters): MonitoringBackendItem[] {
    const turns = this.buildMonitoringTurnItems(input);
    return BACKEND_KINDS.map((backend) => {
      const items = turns.filter((item) => item.backend === backend);
      const finished = items.filter((item) => item.turnStatus === "succeeded" || item.turnStatus === "failed" || item.turnStatus === "abandoned");
      const successCount = items.filter((item) => item.turnStatus === "succeeded").length;
      const turnLatencies = items.flatMap((item) => (item.turnLatencyMs === null ? [] : [item.turnLatencyMs]));
      const backendLatencies = items.flatMap((item) => (item.backendProcessingTimeMs === null ? [] : [item.backendProcessingTimeMs]));
      const toolCounts = items.flatMap((item) => (item.toolCalls === null ? [] : [item.toolCalls]));
      const tokenTotals = items.flatMap((item) => (item.tokenTotal === null ? [] : [item.tokenTotal]));
      const toolMetricsAvailable = toolCounts.length > 0;
      const tokenMetricsAvailable = tokenTotals.length > 0;
      const tokenTotalSum = tokenTotals.length > 0 ? tokenTotals.reduce((sum, value) => sum + value, 0) : null;
      const tokenTotalAvg = tokenTotals.length > 0 ? tokenTotalSum! / tokenTotals.length : null;
      const toolCallsAvg = toolCounts.length > 0 ? toolCounts.reduce((sum, value) => sum + value, 0) / toolCounts.length : null;

      return {
        backend,
        turnCount: items.length,
        successRate: finished.length > 0 ? successCount / finished.length : 0,
        turnLatencyP50Ms: percentile(turnLatencies, 0.5),
        turnLatencyP95Ms: percentile(turnLatencies, 0.95),
        backendProcessingTimeP50Ms: percentile(backendLatencies, 0.5),
        backendProcessingTimeP95Ms: percentile(backendLatencies, 0.95),
        toolCallsAvg,
        toolCallsP95: percentile(toolCounts, 0.95),
        tokenTotalSum,
        tokenTotalAvg,
        toolMetricsAvailable,
        tokenMetricsAvailable,
        toolMetricsReason: toolMetricsAvailable
          ? null
          : backend === "codex"
            ? "no commandExecution item was observed in the selected window"
            : backend === "antigravity" ? "no ACP turns were observed in the selected window"
              : "tool call counting is not yet normalized for this backend",
        tokenMetricsReason: tokenMetricsAvailable
          ? null
          : backend === "codex"
            ? "no token usage event was observed in the selected window"
            : "token usage is not yet normalized for this backend"
      };
    });
  }

  listMonitoringModels(input: MonitoringFilters): MonitoringModelItem[] {
    const turns = this.buildMonitoringTurnItems(input);
    const buckets = new Map<string, MonitoringTurnItem[]>();
    for (const turn of turns) {
      const key = JSON.stringify([
        turn.workspaceId,
        turn.backend,
        turn.model,
        turn.provider,
        turn.reasoningEffort
      ]);
      const current = buckets.get(key) ?? [];
      current.push(turn);
      buckets.set(key, current);
    }
    return [...buckets.entries()]
      .map(([key, items]) => {
        const [workspaceId, backend] = JSON.parse(key) as [string, MonitoringBackend, string, string, string];
        const finished = items.filter((item) => item.turnStatus === "succeeded" || item.turnStatus === "failed" || item.turnStatus === "abandoned");
        const successCount = items.filter((item) => item.turnStatus === "succeeded").length;
        const turnLatencies = items.flatMap((item) => (item.turnLatencyMs === null ? [] : [item.turnLatencyMs]));
        const backendLatencies = items.flatMap((item) => (item.backendProcessingTimeMs === null ? [] : [item.backendProcessingTimeMs]));
        const toolCounts = items.flatMap((item) => (item.toolCalls === null ? [] : [item.toolCalls]));
        const tokenTotals = items.flatMap((item) => (item.tokenTotal === null ? [] : [item.tokenTotal]));
        const model = items[0]?.model ?? null;
        const provider = items[0]?.provider ?? null;
        const reasoningEffort = items[0]?.reasoningEffort ?? null;
        const toolMetricsAvailable = toolCounts.length > 0;
        const tokenMetricsAvailable = tokenTotals.length > 0;
        const tokenTotalSum = tokenTotals.length > 0 ? tokenTotals.reduce((sum, value) => sum + value, 0) : null;
        return {
          workspaceId,
          backend: backend as MonitoringBackend,
          model,
          provider,
          reasoningEffort,
          turnCount: items.length,
          successRate: finished.length > 0 ? successCount / finished.length : 0,
          turnLatencyP50Ms: percentile(turnLatencies, 0.5),
          turnLatencyP95Ms: percentile(turnLatencies, 0.95),
          backendProcessingTimeP50Ms: percentile(backendLatencies, 0.5),
          backendProcessingTimeP95Ms: percentile(backendLatencies, 0.95),
          toolCallsAvg: toolCounts.length > 0 ? toolCounts.reduce((sum, value) => sum + value, 0) / toolCounts.length : null,
          toolCallsP95: percentile(toolCounts, 0.95),
          tokenTotalSum,
          tokenTotalAvg: tokenTotals.length > 0 ? tokenTotalSum! / tokenTotals.length : null,
          toolMetricsAvailable,
          tokenMetricsAvailable,
          toolMetricsReason: toolMetricsAvailable
            ? null
            : (items[0]?.backend === "codex"
                ? "no commandExecution item was observed in the selected window"
                : "tool call counting is not yet normalized for this backend"),
          tokenMetricsReason: tokenMetricsAvailable
            ? null
            : (items[0]?.backend === "codex"
                ? "no token usage event was observed in the selected window"
                : "token usage is not yet normalized for this backend")
        };
      })
      .sort((a, b) => {
        if (a.workspaceId !== b.workspaceId) {
          return a.workspaceId.localeCompare(b.workspaceId);
        }
        if (a.backend !== b.backend) {
          return a.backend.localeCompare(b.backend);
        }
        return (a.model ?? "").localeCompare(b.model ?? "");
      });
  }

  getMonitoringOverview(input: MonitoringFilters): MonitoringOverview {
    const turns = this.buildMonitoringTurnItems(input);
    const incidents = this.listMonitoringIncidents(input);
    const backends = this.listMonitoringBackends(input);
    const finished = turns.filter((item) => item.turnStatus === "succeeded" || item.turnStatus === "failed" || item.turnStatus === "abandoned");
    const successes = turns.filter((item) => item.turnStatus === "succeeded").length;
    const turnLatencies = turns.flatMap((item) => (item.turnLatencyMs === null ? [] : [item.turnLatencyMs]));
    const backendLatencies = turns.flatMap((item) => (item.backendProcessingTimeMs === null ? [] : [item.backendProcessingTimeMs]));
    return {
      generatedAt: new Date().toISOString(),
      window: {
        from: input.from ?? null,
        to: input.to ?? null
      },
      filters: {
        workspaceId: input.workspaceId ?? null,
        backend: input.backend ?? null
      },
      overview: {
        turnCount: turns.length,
        turnSuccessRate: finished.length > 0 ? successes / finished.length : 0,
        turnLatencyP50Ms: percentile(turnLatencies, 0.5),
        turnLatencyP95Ms: percentile(turnLatencies, 0.95),
        backendProcessingTimeP50Ms: percentile(backendLatencies, 0.5),
      },
      incidents,
      backends: backends.map((item) => ({
        backend: item.backend,
        turnCount: item.turnCount,
        successRate: item.successRate
      }))
    };
  }

  private buildMonitoringTurnItems(input: MonitoringFilters): MonitoringTurnItem[] {
    const sessionIndex = this.buildMonitoringSessionIndex(input.workspaceId);
    const rawRows = this.queryMonitoringTurnTimelineRows(input);
    const hasDedicatedBackendRows = rawRows.some((row) => row.source === "codex_backend" || row.source === "opencode_backend" || row.source === "claude_backend" || row.source === "antigravity_backend");
    const rows = hasDedicatedBackendRows
      ? rawRows
      : this.mergeMonitoringTurnTimelineRows(rawRows, this.queryLegacyMonitoringTurnTimelineRows(input), sessionIndex);
    const inboundIndex = this.buildMonitoringInboundIndex(this.queryMonitoringInboundMessages(input));
    const dimensionIndex = this.buildMonitoringTurnDimensionIndex(input);
    const receiptIndex = this.buildMonitoringReceiptIndex(input);
    const turns = new Map<string, {
      backend: MonitoringBackend;
      workspaceId: string | null;
      conversationId: string | null;
      threadId: string;
      turnId: string;
      model: string | null;
      provider: string | null;
      reasoningEffort: string | null;
      startedAt: string;
      completedAt: string | null;
      failedAt: string | null;
      interruptedAt: string | null;
      waitingInput: boolean;
      toolCalls: number;
      tokenInput: number | null;
      tokenOutput: number | null;
      tokenTotal: number | null;
    }>();
    const latestByThread = new Map<string, string>();

    for (const row of rows) {
      const timeline = this.toMonitoringTimelineEvent(row, sessionIndex);
      if (!timeline || !timeline.threadId || !timeline.backend) {
        continue;
      }
      if (input.backend && timeline.backend !== input.backend) {
        continue;
      }
      const session = sessionIndex.get(`${timeline.backend}:${timeline.threadId}`);
      const conversationId = timeline.conversationId ?? session?.conversationId;
      const workspaceId = timeline.workspaceId || session?.workspaceId;

      if (timeline.kind === "turn_started") {
        const turnId = timeline.turnId ?? `${timeline.threadId}:${timeline.createdAt}`;
        const key = `${timeline.backend}:${timeline.threadId}:${turnId}`;
        const current = turns.get(key);
        turns.set(key, {
          backend: timeline.backend,
          workspaceId: workspaceId ?? current?.workspaceId ?? null,
          conversationId: conversationId ?? current?.conversationId ?? null,
          threadId: timeline.threadId,
          turnId,
          model: current?.model ?? null,
          provider: current?.provider ?? null,
          reasoningEffort: current?.reasoningEffort ?? null,
          startedAt: current?.startedAt ?? timeline.createdAt,
          completedAt: current?.completedAt ?? null,
          failedAt: current?.failedAt ?? null,
          interruptedAt: current?.interruptedAt ?? null,
          waitingInput: current?.waitingInput ?? false,
          toolCalls: current?.toolCalls ?? 0,
          tokenInput: current?.tokenInput ?? null,
          tokenOutput: current?.tokenOutput ?? null,
          tokenTotal: current?.tokenTotal ?? null
        });
        latestByThread.set(`${timeline.backend}:${timeline.threadId}`, key);
        continue;
      }

      const activeKey = timeline.turnId ? `${timeline.backend}:${timeline.threadId}:${timeline.turnId}`
        : latestByThread.get(`${timeline.backend}:${timeline.threadId}`);
      if (!activeKey) {
        continue;
      }
      const active = turns.get(activeKey);
      if (!active) {
        continue;
      }
      if (timeline.turnId && timeline.turnId !== active.turnId) {
        continue;
      }
      active.workspaceId = workspaceId ?? active.workspaceId;
      active.conversationId = conversationId ?? active.conversationId;
      const dimension = dimensionIndex.get(`${timeline.backend}:${timeline.threadId}:${active.turnId}`);
      if (dimension) {
        active.model = dimension.model ?? active.model;
        active.provider = dimension.provider ?? active.provider;
        active.reasoningEffort = dimension.reasoningEffort ?? active.reasoningEffort;
      }

      if (timeline.kind === "turn_completed") {
        active.completedAt = timeline.createdAt;
      } else if (timeline.kind === "turn_failed") {
        active.failedAt = timeline.createdAt;
      } else if (timeline.kind === "turn_interrupted") {
        active.interruptedAt = timeline.createdAt;
      } else if (timeline.kind === "waiting_input") {
        active.waitingInput = true;
      } else if (timeline.kind === "waiting_resolved") {
        active.waitingInput = false;
      } else if (timeline.kind === "tool_call") {
        active.toolCalls += 1;
      } else if (timeline.kind === "token_update") {
        active.tokenInput = timeline.tokenInput ?? active.tokenInput;
        active.tokenOutput = timeline.tokenOutput ?? active.tokenOutput;
        active.tokenTotal = timeline.tokenTotal ?? active.tokenTotal;
      }
    }

    const items = [...turns.values()].flatMap((turn): MonitoringTurnItem[] => {
      if (!turn.workspaceId || !turn.conversationId) {
        return [];
      }
      const dimension = dimensionIndex.get(`${turn.backend}:${turn.threadId}:${turn.turnId}`);
      const model = dimension?.model ?? turn.model ?? null;
      const provider = dimension?.provider ?? turn.provider ?? null;
      const reasoningEffort = dimension?.reasoningEffort ?? turn.reasoningEffort ?? null;
      if (input.model && model !== input.model) {
        return [];
      }
      const receiptKey = JSON.stringify([turn.workspaceId, turn.backend, turn.threadId, turn.turnId]);
      const inboundAt = receiptIndex.get(receiptKey) ??
        this.findInboundAt(inboundIndex, turn.workspaceId, turn.backend, turn.threadId, turn.startedAt);
      const startedMs = parseSqliteTimestampMs(turn.startedAt);
      const inboundMs = parseSqliteTimestampMs(inboundAt ?? turn.startedAt);
      const endedMs = parseSqliteTimestampMs(turn.completedAt ?? turn.failedAt ?? turn.interruptedAt);

      let turnStatus: MonitoringTurnStatus = "running";
      if (turn.failedAt) {
        turnStatus = "failed";
      } else if (turn.interruptedAt) {
        turnStatus = "abandoned";
      } else if (turn.completedAt) {
        turnStatus = "succeeded";
      } else if (turn.waitingInput) {
        turnStatus = "waiting_input";
      }

      return [{
        backend: turn.backend,
        workspaceId: turn.workspaceId,
        conversationId: turn.conversationId,
        threadId: turn.threadId,
        turnId: turn.turnId,
        model,
        provider,
        reasoningEffort,
        turnStatus,
        turnLatencyMs: inboundMs !== null && endedMs !== null ? Math.max(0, endedMs - inboundMs) : null,
        backendProcessingTimeMs: startedMs !== null && endedMs !== null ? Math.max(0, endedMs - startedMs) : null,
        toolCalls: turn.backend === "codex" || turn.backend === "antigravity" ? turn.toolCalls : null,
        toolUnavailableReason: turn.backend === "codex" || turn.backend === "antigravity" ? null : "tool call counting is not yet normalized for this backend",
        tokenInput: turn.tokenInput,
        tokenOutput: turn.tokenOutput,
        tokenTotal: turn.tokenTotal,
        tokenUnavailableReason:
          turn.backend === "codex"
            ? turn.tokenTotal === null && turn.tokenInput === null && turn.tokenOutput === null
              ? "codex token usage event was not observed for this turn"
              : null
            : "token usage is not yet normalized for this backend"
      }];
    });

    return items.sort((a, b) => {
      const aMs = parseSqliteTimestampMs(
        turns.get(`${a.backend}:${a.threadId}:${a.turnId}`)?.startedAt ?? null
      ) ?? 0;
      const bMs = parseSqliteTimestampMs(
        turns.get(`${b.backend}:${b.threadId}:${b.turnId}`)?.startedAt ?? null
      ) ?? 0;
      if (aMs !== bMs) {
        return bMs - aMs;
      }
      return b.turnId.localeCompare(a.turnId);
    });
  }

  private queryMonitoringTurnTimelineRows(input: MonitoringFilters): Array<{
    rowId: number;
    workspaceId: string;
    eventType: string;
    payloadJson: string;
    createdAt: string;
    source: string;
  }> {
    const whereParts: string[] = [];
    const filterParams: string[] = [];
    if (input.workspaceId) {
      whereParts.push("workspace_id = ?");
      filterParams.push(input.workspaceId);
    }
    if (input.from) {
      whereParts.push("created_at >= ?");
      filterParams.push(input.from);
    }
    if (input.to) {
      whereParts.push("created_at <= ?");
      filterParams.push(input.to);
    }
    const timelineKinds = [...Object.keys(MONITORING_TIMELINE_DIRECT_KINDS),
      "item/started", "thread/tokenUsage/updated", "backend.opencode.event"];
    const branches: string[] = [];
    const params: string[] = [];
    const appendBranch = (table: string, eventColumn: string, source: string, kinds: string[]) => {
      branches.push(`SELECT workspace_id AS workspaceId,
        id AS rowId, ${eventColumn} AS eventType, payload_json AS payloadJson,
        created_at AS createdAt, ${source} AS source
        FROM ${table}
        WHERE ${[`${eventColumn} IN (${kinds.map(() => "?").join(", ")})`,
          `(${eventColumn} <> 'backend.opencode.event' OR CASE WHEN json_valid(payload_json)
            THEN json_extract(payload_json, '$.type') END IN ('question.asked', 'question.replied'))`,
          ...whereParts].join(" AND ")}`);
      params.push(...kinds, ...filterParams);
    };
    // Streaming output payloads are large and never contribute to turn metrics.
    // Filter them in SQL, and do not load another backend's history for a scoped query.
    if (!input.backend || input.backend === "codex") {
      appendBranch("codex_backend_events", "event_method", "'codex_backend'", timelineKinds);
    }
    if (!input.backend || input.backend === "claude") {
      appendBranch("claude_backend_events", "event_type", "'claude_backend'", timelineKinds);
    }
    if (!input.backend || input.backend === "opencode") {
      appendBranch("opencode_backend_events", "event_type", "'opencode_backend'", timelineKinds);
    }
    if (!input.backend || input.backend === "antigravity") {
      appendBranch("antigravity_backend_events", "event_type", "'antigravity_backend'", timelineKinds);
    }
    const rows = this.db.prepare(`${branches.join(" UNION ALL ")} ORDER BY createdAt ASC`).all(...params) as Array<{
      rowId: number;
      workspaceId: string;
      eventType: string;
      payloadJson: string;
      createdAt: string;
      source: string;
    }>;
    return rows.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.rowId - b.rowId);
  }

  private queryLegacyMonitoringTurnTimelineRows(input: MonitoringFilters): Array<{
    rowId: number;
    workspaceId: string;
    eventType: string;
    payloadJson: string;
    createdAt: string;
    source: string;
  }> {
    const whereParts: string[] = [];
    const params: Array<string> = [];
    if (input.workspaceId) {
      whereParts.push("workspace_id = ?");
      params.push(input.workspaceId);
    }
    if (input.from) {
      whereParts.push("created_at >= ?");
      params.push(input.from);
    }
    if (input.to) {
      whereParts.push("created_at <= ?");
      params.push(input.to);
    }
    whereParts.push(
      `(event_type IN (
        'backend.opencode.turn_started',
        'backend.opencode.turn_completed',
        'backend.opencode.turn_failed',
        'backend.opencode.turn_interrupted',
        'backend.claude.turn_interrupted',
        'turn/failed',
        'backend.opencode.event',
        'backend.claude.turn_started',
        'backend.claude.turn_completed',
        'backend.claude.turn_failed',
        'turn/started',
        'turn/completed',
        'codex/event/task_started',
        'codex/event/task_complete',
        'codex/event/turn_aborted',
        'item/tool/requestUserInput',
        'serverRequest/resolved',
        'item/started',
        'thread/tokenUsage/updated'
      ))`
    );
    const whereClause = `WHERE ${whereParts.join(" AND ")}`;
    return this.db
      .prepare(
        `SELECT workspace_id AS workspaceId,
                id AS rowId,
                event_type AS eventType,
                payload_json AS payloadJson,
                created_at AS createdAt,
                source
         FROM event_log
         ${whereClause}
         ORDER BY created_at ASC, id ASC`
      )
      .all(...params) as Array<{
      rowId: number;
      workspaceId: string;
      eventType: string;
      payloadJson: string;
      createdAt: string;
      source: string;
    }>;
  }

  private mergeMonitoringTurnTimelineRows(
    rawRows: Array<{ rowId: number; workspaceId: string; eventType: string; payloadJson: string; createdAt: string; source: string }>,
    legacyRows: Array<{ rowId: number; workspaceId: string; eventType: string; payloadJson: string; createdAt: string; source: string }>,
    sessionIndex: Map<string, { workspaceId: string; conversationId: string; backend: MonitoringBackend }>
  ): Array<{ rowId: number; workspaceId: string; eventType: string; payloadJson: string; createdAt: string; source: string }> {
    if (legacyRows.length === 0) {
      return rawRows;
    }
    const rawTurnKeys = new Set<string>();
    for (const row of rawRows) {
      const timeline = this.toMonitoringTimelineEvent(row, sessionIndex);
      const key = this.monitoringTurnIdentity(timeline);
      if (key) {
        rawTurnKeys.add(key);
      }
    }
    const supplemental = legacyRows.filter((row) => {
      const key = this.monitoringTurnIdentity(this.toMonitoringTimelineEvent(row, sessionIndex));
      return key ? !rawTurnKeys.has(key) : false;
    });
    if (supplemental.length === 0) {
      return rawRows;
    }
    return [...rawRows, ...supplemental].sort((a, b) => {
      if (a.createdAt !== b.createdAt) {
        return a.createdAt.localeCompare(b.createdAt);
      }
      const orderDiff = this.monitoringTimelineSortOrder(a.eventType) - this.monitoringTimelineSortOrder(b.eventType);
      if (orderDiff !== 0) {
        return orderDiff;
      }
      return a.rowId - b.rowId;
    });
  }

  private queryMonitoringEventRows(input: MonitoringFilters): Array<{
    workspaceId: string;
    eventType: string;
    payloadJson: string;
    createdAt: string;
    source: string;
  }> {
    const whereParts: string[] = [];
    const params: Array<string> = [];
    if (input.workspaceId) {
      whereParts.push("workspace_id = ?");
      params.push(input.workspaceId);
    }
    if (input.from) {
      whereParts.push("created_at >= ?");
      params.push(input.from);
    }
    if (input.to) {
      whereParts.push("created_at <= ?");
      params.push(input.to);
    }
    whereParts.push(
      `(event_type IN (
        'backend.opencode.turn_started',
        'backend.opencode.turn_completed',
        'backend.opencode.turn_failed',
        'backend.opencode.turn_interrupted',
        'backend.claude.turn_interrupted',
        'turn/failed',
        'backend.opencode.event',
        'backend.claude.turn_started',
        'backend.claude.turn_completed',
        'backend.claude.turn_failed',
        'turn/started',
        'turn/completed',
        'codex/event/task_started',
        'codex/event/task_complete',
        'codex/event/turn_aborted',
        'item/tool/requestUserInput',
        'serverRequest/resolved',
        'item/started',
        'approval.context_lost',
        'inbound.rejected',
        'app_server.exited',
        'opencode.exited',
        'claude.exited',
        'backend.turn_failed',
        'backend.exited',
        'system.restart_drain_failed'
      ))`
    );
    const whereClause = `WHERE ${whereParts.join(" AND ")}`;
    return this.db
      .prepare(
        `SELECT workspace_id AS workspaceId,
                event_type AS eventType,
                payload_json AS payloadJson,
                created_at AS createdAt,
                source
         FROM event_log
         ${whereClause}
         ORDER BY created_at ASC, id ASC`
      )
      .all(...params) as Array<{
      workspaceId: string;
      eventType: string;
      payloadJson: string;
      createdAt: string;
      source: string;
    }>;
  }

  // Reservations precede native dispatch; input messages can be persisted after readiness.
  // MIN retains the original receipt when later requests steer the same turn.
  private buildMonitoringReceiptIndex(input: MonitoringFilters): Map<string, string> {
    const where = ["status = 'accepted'", "backend_kind IS NOT NULL", "backend_session_id IS NOT NULL", "turn_id IS NOT NULL"];
    const params: string[] = [];
    if (input.workspaceId) {
      where.push("workspace_id = ?");
      params.push(input.workspaceId);
    }
    if (input.backend) {
      where.push("backend_kind = ?");
      params.push(input.backend);
    }
    const rows = this.db.prepare(`SELECT workspace_id AS workspaceId, backend_kind AS backend,
      backend_session_id AS threadId, turn_id AS turnId, MIN(created_at) AS receivedAt
      FROM conversation_send_requests WHERE ${where.join(" AND ")}
      GROUP BY workspace_id, backend_kind, backend_session_id, turn_id`).all(...params) as Array<{
        workspaceId: string; backend: string; threadId: string; turnId: string; receivedAt: string;
      }>;
    return new Map(rows.map((row) => [JSON.stringify([row.workspaceId, row.backend, row.threadId, row.turnId]), row.receivedAt]));
  }

  private queryMonitoringInboundMessages(input: MonitoringFilters): Array<{
    workspaceId: string;
    threadId: string; backend: string;
    createdAt: string;
  }> {
    const whereParts = ["direction = 'inbound'", "source_conversation_id IS NULL", "backend_kind IS NOT NULL", "backend_session_id IS NOT NULL"];
    const params: Array<string> = [];
    if (input.workspaceId) {
      whereParts.push("workspace_id = ?");
      params.push(input.workspaceId);
    }
    if (input.to) {
      whereParts.push("created_at <= ?");
      params.push(input.to);
    }
    return this.db
      .prepare(
        `SELECT workspace_id AS workspaceId,
                backend_session_id AS threadId, backend_kind AS backend,
                created_at AS createdAt
         FROM conversation_messages
         WHERE ${whereParts.join(" AND ")}
         ORDER BY created_at ASC, id ASC`
      )
      .all(...params) as Array<{ workspaceId: string; threadId: string; backend: string; createdAt: string }>;
  }

  private buildMonitoringInboundIndex(
    rows: Array<{ workspaceId: string; threadId: string; backend: string; createdAt: string }>
  ): Map<string, string[]> {
    const index = new Map<string, string[]>();
    for (const row of rows) {
      const key = JSON.stringify([row.workspaceId,row.backend,row.threadId]);
      const values = index.get(key) ?? [];
      values.push(row.createdAt);
      index.set(key, values);
    }
    return index;
  }

  private buildMonitoringSessionIndex(workspaceId?: string): Map<string, {
    workspaceId: string;
    conversationId: string;
    backend: MonitoringBackend;
  }> {
    const rows = workspaceId
      ? (this.db
          .prepare(
            `SELECT workspace_id AS workspaceId,
                    conversation_id AS conversationId,
                    backend_kind AS backend,
                    backend_session_id AS threadId
             FROM conversation_backend_sessions
             WHERE workspace_id = ?`
          )
          .all(workspaceId) as Array<Record<string, unknown>>)
      : (this.db
          .prepare(
            `SELECT workspace_id AS workspaceId,
                    conversation_id AS conversationId,
                    backend_kind AS backend,
                    backend_session_id AS threadId
             FROM conversation_backend_sessions`
          )
          .all() as Array<Record<string, unknown>>);
    const index = new Map<string, { workspaceId: string; conversationId: string; backend: MonitoringBackend }>();
    for (const row of rows) {
      const backend = String(row.backend) as MonitoringBackend;
      const threadId = String(row.threadId);
      const key = `${backend}:${threadId}`;
      if (!index.has(key)) {
        index.set(key, {
          workspaceId: String(row.workspaceId),
          conversationId: String(row.conversationId),
          backend
        });
      }
    }
    return index;
  }

  private buildMonitoringTurnDimensionIndex(input: MonitoringFilters): Map<string, {
    model: string | null;
    provider: string | null;
    reasoningEffort: string | null;
  }> {
    const rows = this.listMonitoringTurnDimensions({
      ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
      ...(input.backend ? { backend: input.backend } : {}),
      ...(input.model ? { model: input.model } : {}),
      limit: 100_000
    });
    const index = new Map<string, { model: string | null; provider: string | null; reasoningEffort: string | null }>();
    for (const row of rows) {
      const key = `${row.backend}:${row.threadId}:${row.turnId}`;
      if (!index.has(key)) {
        index.set(key, {
          model: row.model ?? null,
          provider: row.provider ?? null,
          reasoningEffort: row.reasoningEffort ?? null
        });
      }
    }
    return index;
  }

  private toMonitoringTimelineEvent(
    row: { rowId: number; workspaceId: string; eventType: string; payloadJson: string; createdAt: string; source: string },
    sessionIndex: Map<string, { workspaceId: string; conversationId: string; backend: MonitoringBackend }>
  ): MonitoringTimelineEvent | null {
    const payload = parseJsonObject(row.payloadJson);
    const nestedTurn = getNestedRecord(payload, "turn");
    const threadId = pickString(payload, ["threadId", "thread_id", "sessionID"]);
    const turnId = pickString(payload, ["turnId", "turn_id"]) ?? pickString(nestedTurn, ["id"]);
    const conversationId = pickString(payload, ["conversationId", "conversation_id"]);
    const payloadType = pickString(payload, ["type"]);
    const base = {
      workspaceId: row.workspaceId,
      conversationId,
      threadId,
      turnId,
      createdAt: row.createdAt
    };

    if (row.eventType === "item/started") {
      const itemType = pickString(getNestedRecord(payload, "item"), ["type"]);
      if (itemType && itemType !== "commandExecution") {
        return null;
      }
      return {
        kind: "tool_call",
        backend: this.detectMonitoringBackend(row.eventType, row.source, threadId, sessionIndex),
        ...base
      };
    }
    if (row.eventType === "thread/tokenUsage/updated") {
      const usage = extractTokenUsage(payload);
      return {
        kind: "token_update",
        backend: "codex",
        ...base,
        tokenInput: usage?.input ?? null,
        tokenOutput: usage?.output ?? null,
        tokenTotal: usage?.total ?? null
      };
    }

    const directKind = MONITORING_TIMELINE_DIRECT_KINDS[row.eventType];
    const opencodeQuestionKind =
      row.eventType === "backend.opencode.event"
        ? payloadType === "question.asked"
          ? "waiting_input"
          : payloadType === "question.replied"
            ? "waiting_resolved"
            : null
        : null;
    const rawStatus = pickString(nestedTurn, ["status"]) ?? pickString(payload, ["status"]);
    const kind = directKind === "turn_completed" && (rawStatus === "interrupted" || rawStatus === "cancelled")
      ? "turn_interrupted" : directKind === "turn_completed" && rawStatus === "failed"
        ? "turn_failed" : directKind ?? opencodeQuestionKind;
    if (!kind) {
      return null;
    }
    const backend =
      row.eventType === "backend.opencode.event" && payloadType === "session.idle"
        ? "opencode"
        : this.detectMonitoringBackend(row.eventType, row.source, threadId, sessionIndex);
    return { kind, backend, ...base };
  }

  private detectMonitoringBackend(
    eventType: string,
    source: string,
    threadId: string | null,
    sessionIndex: Map<string, { workspaceId: string; conversationId: string; backend: MonitoringBackend }>
  ): MonitoringBackend | null {
    if (source === "codex_backend") {
      return "codex";
    }
    if (source === "opencode_backend") {
      return "opencode";
    }
    if (source === "antigravity_backend" || eventType.startsWith("backend.antigravity.")) return "antigravity";
    if (source === "claude_backend") {
      return "claude";
    }
    if (eventType.startsWith("backend.opencode.")) {
      return "opencode";
    }
    if (eventType.startsWith("backend.claude.")) {
      return "claude";
    }
    if (source === "app-server" || eventType.includes("/") || eventType.startsWith("codex/")) {
      return "codex";
    }
    if (!threadId) {
      return null;
    }
    return BACKEND_KINDS.find((backend) => sessionIndex.has(`${backend}:${threadId}`)) ?? null;
  }

  private mapIncidentCanonicalType(eventType: string): string | null {
    if (eventType === "backend.turn_failed" || eventType === "backend.claude.turn_failed") {
      return "backend.turn_failed";
    }
    if (eventType === "app_server.exited" || eventType === "opencode.exited" || eventType === "claude.exited" || eventType === "backend.exited") {
      return "backend.exited";
    }
    if (eventType === "approval.context_lost" || eventType === "inbound.rejected" || eventType === "system.restart_drain_failed") {
      return eventType;
    }
    return null;
  }

  private mapIncidentBackend(eventType: string, payload: Record<string, unknown> | null): MonitoringBackend | null {
    if (eventType.startsWith("backend.opencode.") || eventType === "opencode.exited") {
      return "opencode";
    }
    if (eventType.startsWith("backend.claude.") || eventType === "claude.exited") {
      return "claude";
    }
    if (eventType === "app_server.exited") {
      return "codex";
    }
    const backend = pickString(payload, ["backend", "backendKind"]);
    if (backend === "codex" || backend === "opencode" || backend === "claude" || backend === "antigravity") {
      return backend;
    }
    return null;
  }

  private findInboundAt(
    inboundIndex: Map<string, string[]>,
    workspaceId: string,
    backend: MonitoringBackend,
    threadId: string,
    startedAt: string
  ): string | null {
    const startedMs = parseSqliteTimestampMs(startedAt);
    if (startedMs === null) {
      return null;
    }
    const values = inboundIndex.get(JSON.stringify([workspaceId,backend,threadId])) ?? [];
    let low = 0;
    let high = values.length - 1;
    let latest: string | null = null;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const candidate = values[mid] ?? null;
      const candidateMs = parseSqliteTimestampMs(candidate);
      if (candidateMs === null) {
        low = mid + 1;
        continue;
      }
      if (candidateMs <= startedMs) {
        latest = candidate;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    return latest;
  }

  private monitoringTurnIdentity(timeline: MonitoringTimelineEvent | null): string | null {
    if (!timeline?.backend || !timeline.threadId || !timeline.turnId) {
      return null;
    }
    return `${timeline.backend}:${timeline.threadId}:${timeline.turnId}`;
  }

  private monitoringTimelineSortOrder(eventType: string): number {
    if (eventType === "turn/started" || eventType === "codex/event/task_started" || eventType === "backend.opencode.turn_started" || eventType === "backend.claude.turn_started") {
      return 0;
    }
    if (eventType === "item/tool/requestUserInput" || eventType === "serverRequest/resolved" || eventType === "item/started" || eventType === "thread/tokenUsage/updated" || eventType === "backend.opencode.event") {
      return 1;
    }
    if (eventType === "turn/completed" || eventType === "codex/event/task_complete" || eventType === "codex/event/turn_aborted" || eventType === "backend.claude.turn_completed" || eventType === "backend.claude.turn_failed") {
      return 2;
    }
    return 9;
  }
}
