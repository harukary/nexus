import { DatabaseSync } from "node:sqlite";
import { workerData, parentPort } from "node:worker_threads";

interface WorkerInput {
  dbPath: string;
  eventLogDays: number;
  backendEventDays: number;
  eventLogMaxRows: number;
  codexBackendEventMaxRows: number;
  opencodeBackendEventMaxRows: number;
  claudeBackendEventMaxRows: number;
  busyTimeoutMs: number;
  deleteBatchSize: number;
  batchPauseMs: number;
  autoVacuumMinDeletedRows: number;
  autoVacuumMinIntervalMinutes: number;
}

interface WorkerResult {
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
}

const rawInput = workerData as Partial<WorkerInput> & Pick<WorkerInput, "dbPath">;
const positiveIntegerOr = (value: unknown, fallback: number): number => {
  return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value > 0 ? value : fallback;
};
const nonNegativeIntegerOr = (value: unknown, fallback: number): number => {
  return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value >= 0 ? value : fallback;
};
const input: WorkerInput = {
  dbPath: rawInput.dbPath,
  eventLogDays: positiveIntegerOr(rawInput.eventLogDays, 30),
  backendEventDays: positiveIntegerOr(rawInput.backendEventDays, 30),
  eventLogMaxRows: positiveIntegerOr(rawInput.eventLogMaxRows, 200_000),
  codexBackendEventMaxRows: positiveIntegerOr(rawInput.codexBackendEventMaxRows, 500_000),
  opencodeBackendEventMaxRows: positiveIntegerOr(rawInput.opencodeBackendEventMaxRows, 250_000),
  claudeBackendEventMaxRows: positiveIntegerOr(rawInput.claudeBackendEventMaxRows, 250_000),
  busyTimeoutMs: positiveIntegerOr(rawInput.busyTimeoutMs, 30_000),
  deleteBatchSize: positiveIntegerOr(rawInput.deleteBatchSize, 100),
  batchPauseMs: nonNegativeIntegerOr(rawInput.batchPauseMs, 0),
  autoVacuumMinDeletedRows: nonNegativeIntegerOr(rawInput.autoVacuumMinDeletedRows, 25_000),
  autoVacuumMinIntervalMinutes: positiveIntegerOr(rawInput.autoVacuumMinIntervalMinutes, 720)
};
const { dbPath } = input;

const db = new DatabaseSync(dbPath);
db.exec("PRAGMA journal_mode = WAL");
db.exec(`PRAGMA busy_timeout = ${input.busyTimeoutMs}`);

const sleep = (ms: number): void => {
  if (ms <= 0) {
    return;
  }
  const buffer = new SharedArrayBuffer(4);
  const view = new Int32Array(buffer);
  Atomics.wait(view, 0, 0, ms);
};

const cleanupModuleUrl = new URL(import.meta.url);
cleanupModuleUrl.pathname = cleanupModuleUrl.pathname.replace(/retention-worker\.(ts|js)$/, "retention-cleanup.$1");
const { runRetentionCleanup } = (await import(cleanupModuleUrl.href)) as typeof import("./retention-cleanup.js");
const cleanup = runRetentionCleanup(db, input, {
  deleteBatchSize: input.deleteBatchSize,
  afterBatch: () => sleep(input.batchPauseMs)
});

const deletedTotal =
  cleanup.eventLogs +
  cleanup.codexBackendEvents +
  cleanup.opencodeBackendEvents +
  cleanup.claudeBackendEvents +
  cleanup.antigravityBackendEvents +
  cleanup.pendingApprovals;

const vacuumAttempted = false;
const vacuumCompleted = false;
const vacuumSkippedReason = deletedTotal > 0 ? "explicit_compact_required" : "no_retention_delete";

db.close();

parentPort!.postMessage({
  ...cleanup,
  vacuumAttempted,
  vacuumCompleted,
  ...(vacuumSkippedReason ? { vacuumSkippedReason } : {})
} satisfies WorkerResult);
