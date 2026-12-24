import type { DatabaseSync } from "node:sqlite";

export type RetentionCleanupInput = {
  eventLogDays: number;
  backendEventDays: number;
  eventLogMaxRows: number;
  codexBackendEventMaxRows: number;
  opencodeBackendEventMaxRows: number;
  claudeBackendEventMaxRows: number;
};

export type RetentionCleanupResult = {
  eventLogs: number;
  codexBackendEvents: number;
  opencodeBackendEvents: number;
  claudeBackendEvents: number;
  antigravityBackendEvents: number;
  pendingApprovals: number;
};

export type RetentionCleanupOptions = {
  deleteBatchSize?: number;
  afterBatch?: () => void;
};

function deleteByPredicateInBatches(
  db: DatabaseSync,
  tableName: string,
  keyColumn: string,
  predicateSql: string,
  predicateParams: ReadonlyArray<number | string>,
  options: RetentionCleanupOptions = {}
): number {
  const batchSize = options.deleteBatchSize ?? 100;
  const statement = db.prepare(
    `DELETE FROM ${tableName}
     WHERE ${keyColumn} IN (
       SELECT ${keyColumn}
       FROM ${tableName}
       WHERE ${predicateSql}
       ORDER BY ${keyColumn} ASC
       LIMIT ?
     )`
  );
  let deleted = 0;
  while (true) {
    const result = statement.run(...predicateParams, batchSize);
    const changes = Number(result.changes);
    deleted += changes;
    if (changes > 0) {
      options.afterBatch?.();
    }
    if (changes < batchSize) {
      return deleted;
    }
  }
}

function deleteOverflowRows(
  db: DatabaseSync,
  tableName: string,
  maxRows: number,
  options: RetentionCleanupOptions = {}
): number {
  const row = db.prepare(`SELECT COUNT(*) AS count FROM ${tableName}`).get() as { count?: number } | undefined;
  const totalRows = Number(row?.count ?? 0);
  const overflow = totalRows - maxRows;
  if (overflow <= 0) {
    return 0;
  }
  const statement = db.prepare(
    `DELETE FROM ${tableName}
     WHERE id IN (
       SELECT id
       FROM ${tableName}
       ORDER BY id ASC
       LIMIT ?
     )`
  );
  let deleted = 0;
  let remaining = overflow;
  while (remaining > 0) {
    const batchSize = Math.min(remaining, options.deleteBatchSize ?? 100);
    const changes = Number(statement.run(batchSize).changes);
    deleted += changes;
    remaining -= changes;
    if (changes > 0) {
      options.afterBatch?.();
    }
    if (changes < batchSize) {
      break;
    }
  }
  return deleted;
}

export function runRetentionCleanup(
  db: DatabaseSync,
  input: RetentionCleanupInput,
  options: RetentionCleanupOptions = {}
): RetentionCleanupResult {
  const legacyMonitoringEventLogs = deleteByPredicateInBatches(
    db,
    "event_log",
    "id",
    `event_type IN (
      'item/completed',
      'item/agentMessage/completed',
      'item/tool/requestUserInput',
      'item/started',
      'serverRequest/resolved',
      'turn/started',
      'turn/completed',
      'thread/tokenUsage/updated',
      'backend.opencode.event',
      'backend.opencode.process_output',
      'backend.claude.turn_started',
      'backend.claude.turn_completed',
      'backend.claude.turn_failed'
    )`,
    [],
    options
  );
  const retainedEventLogs = deleteByPredicateInBatches(
    db,
    "event_log",
    "id",
    "created_at < datetime('now', '-' || ? || ' days')",
    [input.eventLogDays],
    options
  );
  const eventLogs =
    legacyMonitoringEventLogs + retainedEventLogs + deleteOverflowRows(db, "event_log", input.eventLogMaxRows, options);
  // Session messages are durable user history, not diagnostic events.
  const codexBackendEvents =
    deleteByPredicateInBatches(
      db,
      "codex_backend_events",
      "id",
      "created_at < datetime('now', '-' || ? || ' days')",
      [input.backendEventDays],
      options
    ) + deleteOverflowRows(db, "codex_backend_events", input.codexBackendEventMaxRows, options);
  const opencodeBackendEvents =
    deleteByPredicateInBatches(
      db,
      "opencode_backend_events",
      "id",
      "created_at < datetime('now', '-' || ? || ' days')",
      [input.backendEventDays],
      options
    ) + deleteOverflowRows(db, "opencode_backend_events", input.opencodeBackendEventMaxRows, options);
  const claudeBackendEvents =
    deleteByPredicateInBatches(
      db,
      "claude_backend_events",
      "id",
      "created_at < datetime('now', '-' || ? || ' days')",
      [input.backendEventDays],
      options
    ) + deleteOverflowRows(db, "claude_backend_events", input.claudeBackendEventMaxRows, options);
  const antigravityBackendEvents =
    deleteByPredicateInBatches(
      db,
      "antigravity_backend_events",
      "id",
      "created_at < datetime('now', '-' || ? || ' days')",
      [input.backendEventDays],
      options
    ) + deleteOverflowRows(db, "antigravity_backend_events", 250000, options);
  const pendingApprovals = deleteByPredicateInBatches(
    db,
    "pending_approvals",
    "request_key",
    "status IN ('accepted', 'declined', 'expired', 'orphaned') AND resolved_at IS NOT NULL AND resolved_at < datetime('now', '-' || ? || ' days') AND NOT EXISTS (SELECT 1 FROM conversation_turns t WHERE t.workspace_id=pending_approvals.workspace_id AND t.backend_kind=pending_approvals.backend_kind AND t.backend_session_id=pending_approvals.thread_id AND t.turn_id=pending_approvals.turn_id)",
    [input.eventLogDays],
    options
  );
  return {
    eventLogs,
    codexBackendEvents,
    opencodeBackendEvents,
    claudeBackendEvents,
    antigravityBackendEvents,
    pendingApprovals,
  };
}
