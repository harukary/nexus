import type { DatabaseSync } from "node:sqlite";
import type {
  CodexBackendEventEntry,
  OpencodeBackendEventEntry,
  ClaudeBackendEventEntry,
  MonitoringBackend
} from "./types.js";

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
}
