import type { DatabaseSync } from "node:sqlite";

import type { EventLogEntry } from "./types.js";

export class EventLogRepository {
  constructor(
    private readonly db: DatabaseSync,
    private readonly executeWithRetry: <T>(operation: () => T, operationName?: string) => T
  ) {}

  addEventLog(entry: Omit<EventLogEntry, "id" | "createdAt">): number {
    return this.executeWithRetry(() => {
      const result = this.db
        .prepare(
          `INSERT INTO event_log (workspace_id, source, event_type, payload_json, created_at)
           VALUES (@workspaceId, @source, @eventType, @payloadJson, CURRENT_TIMESTAMP)`
        )
        .run(entry);

      return Number(result.lastInsertRowid);
    }, "addEventLog");
  }

  listEventLogs(
    input:
      | number
      | {
          limit: number;
          source?: EventLogEntry["source"];
          eventType?: string;
          createdFrom?: string;
          createdTo?: string;
        }
  ): EventLogEntry[] {
    const opts = typeof input === "number" ? { limit: input } : input;
    const whereParts: string[] = [];
    const params: Array<string | number> = [];
    if (opts.source) {
      whereParts.push("source = ?");
      params.push(opts.source);
    }
    if (opts.eventType && opts.eventType.trim().length > 0) {
      whereParts.push("event_type = ?");
      params.push(opts.eventType.trim());
    }
    if (opts.createdFrom && opts.createdFrom.trim().length > 0) {
      whereParts.push("created_at >= ?");
      params.push(opts.createdFrom.trim());
    }
    if (opts.createdTo && opts.createdTo.trim().length > 0) {
      whereParts.push("created_at <= ?");
      params.push(opts.createdTo.trim());
    }
    const whereClause = whereParts.length > 0 ? `WHERE ${whereParts.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT id,
                workspace_id AS workspaceId,
                source,
                event_type AS eventType,
                payload_json AS payloadJson,
                created_at AS createdAt
         FROM event_log
         ${whereClause}
         ORDER BY id DESC
         LIMIT ?`
      )
      .all(...params, opts.limit) as Array<Record<string, unknown>>;

    return rows.map((row) => ({
      id: Number(row.id),
      workspaceId: String(row.workspaceId),
      source: row.source as EventLogEntry["source"],
      eventType: String(row.eventType),
      payloadJson: String(row.payloadJson),
      createdAt: String(row.createdAt)
    }));
  }

  listEventLogsByTypes(input: {
    eventTypes: string[];
    limit: number;
    workspaceId?: string;
    beforeId?: number;
    createdFrom?: string;
    createdTo?: string;
  }): EventLogEntry[] {
    const eventTypes = input.eventTypes.map((value) => value.trim()).filter((value) => value.length > 0);
    if (eventTypes.length === 0) {
      return [];
    }
    const params: Array<string | number> = [];
    const whereParts = [`event_type IN (${eventTypes.map(() => "?").join(", ")})`];
    params.push(...eventTypes);
    if (input.workspaceId) { whereParts.push("workspace_id = ?"); params.push(input.workspaceId); }
    if (input.beforeId !== undefined) { whereParts.push("id < ?"); params.push(input.beforeId); }
    if (input.createdFrom && input.createdFrom.trim().length > 0) {
      whereParts.push("created_at >= ?");
      params.push(input.createdFrom.trim());
    }
    if (input.createdTo && input.createdTo.trim().length > 0) {
      whereParts.push("created_at <= ?");
      params.push(input.createdTo.trim());
    }
    const rows = this.db
      .prepare(
        `SELECT id,
                workspace_id AS workspaceId,
                source,
                event_type AS eventType,
                payload_json AS payloadJson,
                created_at AS createdAt
         FROM event_log
         WHERE ${whereParts.join(" AND ")}
         ORDER BY id DESC
         LIMIT ?`
      )
      .all(...params, input.limit) as Array<Record<string, unknown>>;

    return rows.map((row) => ({
      id: Number(row.id),
      workspaceId: String(row.workspaceId),
      source: row.source as EventLogEntry["source"],
      eventType: String(row.eventType),
      payloadJson: String(row.payloadJson),
      createdAt: String(row.createdAt)
    }));
  }
}
