import { Worker } from "node:worker_threads";

import type { Env } from "../config/env.js";
import type { EventBus } from "../core/event-bus.js";
import { cleanOperationalFiles } from "../storage/operational-file-retention.js";
import type { SqliteStore } from "../storage/sqlite.js";

/** Executes the storage and operational-file retention policy; scheduling stays in bootstrap. */
export async function runLogRetentionSweep(
  phase: "startup" | "interval",
  deps: { env: Env; store: SqliteStore; eventBus: EventBus }
): Promise<void> {
  const { env, store, eventBus } = deps;
  const startedAt = Date.now();
  const deleteBatchSize =
    phase === "startup" ? env.LOG_RETENTION_STARTUP_DELETE_BATCH_SIZE : env.LOG_RETENTION_DELETE_BATCH_SIZE;
  const batchPauseMs = phase === "startup" ? env.LOG_RETENTION_STARTUP_BATCH_PAUSE_MS : env.LOG_RETENTION_BATCH_PAUSE_MS;
  console.warn(JSON.stringify({ tag: "nexus.retention_sweep_started", phase, deleteBatchSize, batchPauseMs }));
  const deleted = await new Promise<{
    eventLogs: number;
    codexBackendEvents: number;
    opencodeBackendEvents: number;
    claudeBackendEvents: number;
    antigravityBackendEvents: number;
    pendingApprovals: number;
    vacuumAttempted: boolean;
    vacuumCompleted: boolean;
    vacuumSkippedReason?: string;
    vacuumError?: string;
    vacuumBytesBefore?: number;
    vacuumBytesAfter?: number;
  }>((resolve, reject) => {
    const worker = new Worker(new URL("../storage/retention-worker.js", import.meta.url), {
      workerData: {
        dbPath: env.SQLITE_PATH,
        eventLogDays: env.EVENT_LOG_RETENTION_DAYS,
        backendEventDays: env.BACKEND_EVENT_RETENTION_DAYS,
        eventLogMaxRows: env.EVENT_LOG_MAX_ROWS,
        codexBackendEventMaxRows: env.CODEX_BACKEND_EVENT_MAX_ROWS,
        opencodeBackendEventMaxRows: env.OPENCODE_BACKEND_EVENT_MAX_ROWS,
        claudeBackendEventMaxRows: env.CLAUDE_BACKEND_EVENT_MAX_ROWS,
        busyTimeoutMs: env.SQLITE_BUSY_TIMEOUT_MS,
        deleteBatchSize,
        batchPauseMs,
        autoVacuumMinDeletedRows: env.SQLITE_AUTO_VACUUM_MIN_DELETED_ROWS,
        autoVacuumMinIntervalMinutes: env.SQLITE_AUTO_VACUUM_MIN_INTERVAL_MINUTES
      }
    });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", (code) => {
      if (code !== 0) reject(new Error(`retention worker exited with code ${code}`));
    });
  });
  const operationalFiles = await cleanOperationalFiles({ store, nexusHome: env.NEXUS_HOME, retentionDays: env.EVENT_LOG_RETENTION_DAYS });
  const deletedTotal =
    operationalFiles.tasks + operationalFiles.cronRuns +
    deleted.eventLogs +
    deleted.codexBackendEvents +
    deleted.opencodeBackendEvents +
    deleted.claudeBackendEvents +
    deleted.antigravityBackendEvents +
    deleted.pendingApprovals;
  const elapsedMs = Date.now() - startedAt;
  console.warn(
    JSON.stringify({
      tag: "nexus.retention_sweep_completed",
      phase,
      deleteBatchSize,
      batchPauseMs,
      elapsedMs,
      deletedTotal,
      operationalFiles,
      deleted,
      vacuumAttempted: deleted.vacuumAttempted,
      vacuumCompleted: deleted.vacuumCompleted
    })
  );
  if (deletedTotal > 0) {
    store.addEventLog({
      workspaceId: "default",
      source: "system",
      eventType: "logs.retention_deleted",
      payloadJson: JSON.stringify({
        retentionDays: env.EVENT_LOG_RETENTION_DAYS,
        backendEventRetentionDays: env.BACKEND_EVENT_RETENTION_DAYS,
        deletedTotal,
        operationalFiles,
        deleted,
        phase,
        deleteBatchSize,
        batchPauseMs
      })
    });
    eventBus.publish({ type: "logs_changed", payload: { source: "system", action: "logs_retention_deleted" } });
  }
  if (deleted.vacuumCompleted) {
    store.addEventLog({
      workspaceId: "default",
      source: "system",
      eventType: "logs.retention_vacuum_completed",
      payloadJson: JSON.stringify({
        deletedTotal,
        phase,
        deleteBatchSize,
        batchPauseMs,
        bytesBefore: deleted.vacuumBytesBefore,
        bytesAfter: deleted.vacuumBytesAfter,
        autoVacuumMinDeletedRows: env.SQLITE_AUTO_VACUUM_MIN_DELETED_ROWS,
        autoVacuumMinIntervalMinutes: env.SQLITE_AUTO_VACUUM_MIN_INTERVAL_MINUTES
      })
    });
    eventBus.publish({ type: "logs_changed", payload: { source: "system", action: "logs_retention_vacuum_completed" } });
  } else if (deleted.vacuumAttempted && deleted.vacuumError) {
    store.addEventLog({
      workspaceId: "default",
      source: "system",
      eventType: "logs.retention_vacuum_failed",
      payloadJson: JSON.stringify({
        deletedTotal,
        phase,
        message: deleted.vacuumError
      })
    });
    eventBus.publish({ type: "logs_changed", payload: { source: "system", action: "logs_retention_vacuum_failed" } });
  }
}
