import { BACKEND_KINDS } from "../backends/contract.js";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { BackendKind } from "../backends/port.js";
import type { ApprovalMethod } from "../approval/types.js";
import type {
  AutomationSettings,
  ClaudeBackendEventEntry,
  CodexBackendEventEntry,
  ConversationBackendSessionEntry,
  ConversationProjectBindingEntry,
  ConversationThreadEntry,
  CronJobEntry,
  CronJobClaim,
  CronRunEntry,
  CronFinishInput,
  CronFinishResult,
  EventLogEntry,
  HeartbeatSettings,
  NexusProjectEntry,
  NexusGoalEntry,
  NexusGoalStatus,
  NexusGoalTaskAttachmentEntry,
  MonitoringBackend,
  MonitoringBackendItem,
  MonitoringFilters,
  MonitoringIncidentItem,
  MonitoringModelItem,
  MonitoringOverview,
  MonitoringTurnDimensionEntry,
  MonitoringTurnItem,
  MonitoringTurnStatus,
  OpencodeBackendEventEntry,
  PendingApprovalEntry,
  ProjectRootAccess,
  ProjectRootEntry,
  RuntimeSettings,
  TaskEntry
} from "./types.js";
export * from "./types.js";
import type { BackendSessionStorePort } from "../backends/session-store-port.js";
import { BackendSessionRepository } from "./backend-session-repository.js";
import { NexusGoalRepository } from "./nexus-goal-repository.js";
import { CronRepository } from "./cron-repository.js";
import { EventLogRepository } from "./event-log-repository.js";
import { PendingApprovalRepository } from "./pending-approval-repository.js";
import { ProjectRepository } from "./project-repository.js";
import { ProjectCreationRepository } from "./project-creation-repository.js";
import { WorktreeOperationRepository } from "./worktree-operation-repository.js";
import { runRetentionCleanup, type RetentionCleanupResult } from "./retention-cleanup.js";
import { RuntimeSettingsRepository } from "./runtime-settings-repository.js";
import { RuntimeControlRepository } from "./runtime-control-repository.js";
import { ConversationRepository } from "./conversation-repository.js";
import {HostRepository} from "./host-repository.js";
import {ConversationQueueRepository} from "./conversation-queue-repository.js";
import { DeviceRepository } from "./device-repository.js";
import { ArtifactRepository } from "./artifact-repository.js";
import { TaskRepository } from "./task-repository.js";
import { MonitoringRepository } from "./monitoring-repository.js";
import {
  UsageAnalyticsRepository,
  type BotUsageAnalyticsResponse,
  type RecordUsageBackendEventInput,
  type ThreadUsageAnalyticsDetailResponse,
  type ThreadUsageAnalyticsListResponse,
  type ThreadUsageAnalyticsQuery,
  type UsageAnalyticsQuery,
  type UsageAnalyticsSummaryResponse
} from "./usage-analytics-repository.js";
import { UsageSkillRepository } from "./usage-skill-repository.js";
import { CloudOutboxRepository } from "./cloud-outbox-repository.js";
import { BotRepository } from "./bot-repository.js";
export type { ConversationRecord, ConversationMessage, ConversationTurn, ConversationEvent, ConversationAiOverride, ConversationSendRequest } from "./conversation-repository.js";
export type {
  BotThreadUsageSummary,
  BotUsageAnalyticsItem,
  BotUsageAnalyticsResponse,
  RecordUsageBackendEventInput,
  ThreadUsageAnalyticsDetailResponse,
  ThreadUsageAnalyticsItem,
  ThreadUsageAnalyticsListResponse,
  ThreadUsageAnalyticsQuery,
  ThreadUsageTurnItem,
  UsageAnalyticsInsight,
  UsageAnalyticsQuery,
  UsageAnalyticsRange,
  UsageAnalyticsSummaryResponse,
  UsageAnalyticsThreadSort,
  UsageAnalyticsWindow,
  UsageBackendBreakdown,
  UsageCacheGapBucket,
  UsageCacheGapBucketKey,
  UsageDailyPoint,
  UsageInsightSeverity,
  UsageMetricsTotals,
  UsageOriginBreakdown,
  UsageProjectBreakdown,
  UsageTokenMetricsKind
} from "./usage-analytics-repository.js";

export type SqliteRetryOptions = {
  maxAttempts?: number;
};

export function isSqliteDatabaseLockedError(error: unknown): boolean {
  const candidate = error as { message?: string; code?: string; errcode?: number; errno?: number };
  const hasLockedMessage = typeof candidate.message === "string" && /database is locked/i.test(candidate.message);
  return hasLockedMessage || candidate.errcode === 5 || candidate.errno === 5;
}

export class SqliteStore implements BackendSessionStorePort {
  private readonly db: DatabaseSync;
  private readonly backendSessions: BackendSessionRepository;
  private readonly cronJobs: CronRepository;
  private readonly eventLogs: EventLogRepository;
  private readonly pendingApprovals: PendingApprovalRepository;
  private readonly projects: ProjectRepository;
  readonly projectCreations: ProjectCreationRepository;
  readonly worktreeOperations: WorktreeOperationRepository;
  private readonly runtimeControl: RuntimeControlRepository;
  private readonly runtimeSettings: RuntimeSettingsRepository;
  readonly conversations: ConversationRepository;
  readonly host:HostRepository;
  readonly conversationQueue:ConversationQueueRepository;
  readonly devices: DeviceRepository;
  readonly cloudOutbox: CloudOutboxRepository;
  readonly artifacts: ArtifactRepository;
  readonly bots: BotRepository;
  private readonly nexusGoals: NexusGoalRepository;
  private readonly tasks: TaskRepository;
  private readonly monitoring: MonitoringRepository;
  readonly usageAnalytics: UsageAnalyticsRepository;
  readonly usageSkills: UsageSkillRepository;
  private readonly busyTimeoutMs: number;

  constructor(dbPath: string, options: { busyTimeoutMs?: number } = {}) {
    this.busyTimeoutMs = options.busyTimeoutMs ?? 1000;
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath === ":memory:" ? dbPath : path.resolve(dbPath));
    this.configureConnection();

    const executeWithRetry = this.executeWithRetry.bind(this);
    this.backendSessions = new BackendSessionRepository(this.db, executeWithRetry);
    this.cronJobs = new CronRepository(this.db, executeWithRetry);
    this.eventLogs = new EventLogRepository(this.db, executeWithRetry);
    this.pendingApprovals = new PendingApprovalRepository(this.db);
    this.projects = new ProjectRepository(this.db, executeWithRetry);
    this.projectCreations = new ProjectCreationRepository(this.db, executeWithRetry);
    this.worktreeOperations = new WorktreeOperationRepository(this.db);
    this.runtimeControl = new RuntimeControlRepository(this.db);
    this.runtimeSettings = new RuntimeSettingsRepository(this.db);
    this.conversations = new ConversationRepository(this.db,event=>this.cronJobs.enqueueAutomationEvent(event));
    this.host=new HostRepository(this.db);
    this.devices = new DeviceRepository(this.db);
    this.cloudOutbox = new CloudOutboxRepository(this.db);
    this.artifacts = new ArtifactRepository(this.db);
    this.bots = new BotRepository(this.db);
    this.conversationQueue=new ConversationQueueRepository(this.db,this.conversations,this.artifacts);
    this.nexusGoals = new NexusGoalRepository(this.db, executeWithRetry);
    this.tasks = new TaskRepository(this.db, executeWithRetry,event=>this.cronJobs.enqueueAutomationEvent(event));
    this.monitoring = new MonitoringRepository(this.db, executeWithRetry);
    this.usageAnalytics = new UsageAnalyticsRepository(this.db, executeWithRetry);
    this.usageSkills = new UsageSkillRepository(this.db, executeWithRetry);
  }

  private configureConnection(): void {
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA synchronous = NORMAL");
    this.db.exec("PRAGMA foreign_keys = ON");
    this.db.exec(`PRAGMA busy_timeout = ${this.busyTimeoutMs}`);
  }

  migrate(sql: string): void {
    this.db.exec(sql);
  }

  /** Make a verified SQLite snapshot before changing an existing schema.
   * VACUUM INTO includes committed WAL data, unlike copying the database file.
   * A failed snapshot must prevent migrations; restoration is an offline operation.
   */
  protectMigrations(migrations: Array<{name:string;sql:string}>, recoveryRoot:string): string|null {
    const hasSchema=Boolean(this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' LIMIT 1").get());
    if(!hasSchema)return null;
    const hasHistory=Boolean(this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='schema_migrations'").get());
    const applied=hasHistory?this.listAppliedMigrationNames():new Set<string>();
    if(migrations.every(migration=>applied.has(migration.name)))return null;
    const root=path.resolve(recoveryRoot);
    fs.mkdirSync(root,{recursive:true,mode:0o700});
    if(fs.realpathSync(root)!==root)throw new Error("invalid_migration_recovery_directory");
    fs.chmodSync(root,0o700);
    const dir=fs.mkdtempSync(path.join(root,"schema-"));
    const snapshot=path.join(dir,"database.sqlite3");
    try{
      this.db.prepare("VACUUM INTO ?").run(snapshot);
      fs.chmodSync(snapshot,0o600);
      const copy=new DatabaseSync(snapshot,{readOnly:true});
      try{
        const rows=copy.prepare("PRAGMA quick_check").all();
        if(rows.length!==1||Object.values(rows[0]!)[0]!=="ok")throw new Error("migration_snapshot_integrity_failed");
      }finally{copy.close();}
      const fd=fs.openSync(snapshot,"r");
      try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
      return snapshot;
    }catch(error){
      fs.rmSync(dir,{recursive:true,force:true});
      throw error;
    }
  }

  applyMigrations(migrations: Array<{ name: string; sql: string }>): { applied: string[]; skipped: string[] } {
    this.ensureSchemaMigrationsTable();
    const applied = this.listAppliedMigrationNames();

    const appliedNow: string[] = [];
    const skipped: string[] = [];
    for (const migration of migrations) {
      if (applied.has(migration.name)) {
        skipped.push(migration.name);
        continue;
      }

      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.db.exec(migration.sql);
        this.db
          .prepare(`INSERT INTO schema_migrations (name, applied_at) VALUES (?, CURRENT_TIMESTAMP)`)
          .run(migration.name);
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
      appliedNow.push(migration.name);
      applied.add(migration.name);
    }

    return { applied: appliedNow, skipped };
  }

  private ensureSchemaMigrationsTable(): void {
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
        name TEXT PRIMARY KEY,
        applied_at TEXT NOT NULL
      );`
    );
  }

  private listAppliedMigrationNames(): Set<string> {
    const rows = this.db
      .prepare(`SELECT name FROM schema_migrations ORDER BY applied_at ASC`)
      .all() as Array<Record<string, unknown>>;
    return new Set(rows.map((row) => String(row.name)));
  }

  /** Explicit binding writes register their logical Thread atomically. Reads never synthesize Threads. */
  private withRegisteredThread<T>(
    input: { workspaceId: string; conversationId: string }, operation: () => T
  ): T {
    return this.executeWithRetry(() => {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.conversations.ensure(input.workspaceId, input.conversationId);
        const result = operation();
        this.db.exec("COMMIT");
        return result;
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    }, "registerThreadBinding");
  }

  getSettings(): RuntimeSettings {
    return this.runtimeSettings.getSettings();
  }

  updateSettings(
    settings: Pick<
      RuntimeSettings,
      "model" | "approvalPolicy" | "webSearchMode" | "cwdPolicy"
    >
  ): RuntimeSettings {
    return this.runtimeSettings.updateSettings(settings);
  }

  addEventLog(entry: Omit<EventLogEntry, "id" | "createdAt">): number {
    return this.eventLogs.addEventLog(entry);
  }

  private executeWithRetry<T>(operation: () => T, operationName = "sqlite_operation", options: SqliteRetryOptions = {}): T {
    const startedAt = Date.now();
    const maxAttempts = Math.max(1, options.maxAttempts ?? 3);
    let attempt = 0;
    while (true) {
      attempt += 1;
      try {
        const result = operation();
        const elapsedMs = Date.now() - startedAt;
        if (attempt > 1 || elapsedMs >= 250) {
          console.warn(
            JSON.stringify({
              tag: "nexus.sqlite_operation",
              operationName,
              attempt,
              elapsedMs,
              totalSpinWaitMs: 0
            })
          );
        }
        return result;
      } catch (error) {
        if (!isSqliteDatabaseLockedError(error) || attempt >= maxAttempts) {
          const elapsedMs = Date.now() - startedAt;
          console.warn(
            JSON.stringify({
              tag: "nexus.sqlite_operation_failed",
              operationName,
              attempt,
              elapsedMs,
              totalSpinWaitMs: 0,
              message: error instanceof Error ? error.message : "unknown error"
            })
          );
          throw error;
        }
        const elapsedMs = Date.now() - startedAt;
        if (attempt <= 3 || elapsedMs >= 1_000) {
          console.warn(
            JSON.stringify({
              tag: "nexus.sqlite_locked_retry",
              operationName,
              attempt,
              elapsedMs,
              sleepMs: 0,
              totalSpinWaitMs: 0,
              message: error instanceof Error ? error.message : "database is locked"
            })
          );
        }
      }
    }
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
    return this.eventLogs.listEventLogs(input);
  }

  listEventLogsByTypes(input: {
    eventTypes: string[];
    limit: number;
    workspaceId?: string;
    beforeId?: number;
    createdFrom?: string;
    createdTo?: string;
  }): EventLogEntry[] {
    return this.eventLogs.listEventLogsByTypes(input);
  }

  getBackendSession(input: {
    workspaceId: string;
    conversationId: string;
    backendKind: BackendKind;
  }): { backendSessionId: string; backendSessionDirectory?: string } | null {
    return this.backendSessions.getBackendSession(input);
  }

  getPreferredBackendSession(input: {
    workspaceId: string;
    conversationId: string;
  }): { backendKind: BackendKind; backendSessionId: string; backendSessionDirectory?: string; updatedAt: string } | null {
    return this.backendSessions.getPreferredBackendSession(input);
  }

  upsertBackendSession(input: {
    workspaceId: string;
    conversationId: string;
    backendKind: BackendKind;
    backendSessionId: string;
    backendSessionDirectory?: string | null;
  }): void {
    this.withRegisteredThread(input, () => this.backendSessions.upsertBackendSession(input));
  }

  deleteBackendSession(input: {
    workspaceId: string;
    conversationId: string;
    backendKind: BackendKind;
  }): void {
    this.backendSessions.deleteBackendSession(input);
  }

  getConversationThread(input: { workspaceId: string; conversationId: string }): { threadId: string } | null {
    const row = this.getBackendSession({
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
      backendKind: "codex"
    });
    if (!row) {
      return null;
    }
    return { threadId: row.backendSessionId };
  }

  upsertConversationThread(input: { conversationId: string; workspaceId: string; threadId: string }): void {
    this.upsertBackendSession({
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
      backendKind: "codex",
      backendSessionId: input.threadId
    });
  }

  deleteConversationThread(input: { workspaceId: string; conversationId: string }): void {
    this.deleteBackendSession({
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
      backendKind: "codex"
    });
  }

  listConversationThreads(input?: { workspaceId?: string; limit?: number }): ConversationThreadEntry[] {
    return this.backendSessions.listConversationThreads(input);
  }

  listBackendSessions(input?: { workspaceId?: string; limit?: number }): ConversationBackendSessionEntry[] {
    return this.backendSessions.listBackendSessions(input);
  }

  listConversationThreadsByThreadId(input: { workspaceId: string; threadId: string }): ConversationThreadEntry[] {
    const seen = new Set<string>();
    const rows = BACKEND_KINDS
      .flatMap((backendKind) =>
        this.listBackendSessionsBySessionId({
          workspaceId: input.workspaceId,
          backendKind,
          backendSessionId: input.threadId
        })
      )
      .filter((row) => {
        const key = `${row.workspaceId}:${row.conversationId}:${row.backendSessionId}`;
        if (seen.has(key)) {
          return false;
        }
        seen.add(key);
        return true;
      });
    return rows.map((row) => ({
      conversationId: row.conversationId,
      workspaceId: row.workspaceId,
      threadId: row.backendSessionId,
      updatedAt: row.updatedAt
    }));
  }

  listBackendSessionsBySessionId(input: {
    workspaceId?: string;
    backendKind: BackendKind;
    backendSessionId: string;
  }): Array<{
    conversationId: string;
    workspaceId: string;
    backendSessionId: string;
    backendSessionDirectory?: string;
    updatedAt: string;
  }> {
    return this.backendSessions.listBackendSessionsBySessionId(input);
  }

  deleteConversationThreadsByThreadId(input: { workspaceId: string; threadId: string }): number {
    return BACKEND_KINDS.reduce(
      (count, backendKind) =>
        count +
        this.deleteBackendSessionsBySessionId({
          workspaceId: input.workspaceId,
          backendKind,
          backendSessionId: input.threadId
        }),
      0
    );
  }

  deleteBackendSessionsBySessionId(input: {
    workspaceId: string;
    backendKind: BackendKind;
    backendSessionId: string;
  }): number {
    return this.backendSessions.deleteBackendSessionsBySessionId(input);
  }

  recordConversationInput(input: {
    workspaceId: string;
    conversationId: string;
    inputKey: string;
    origin: "human" | "bot" | "cron" | "heartbeat" | "goal" | "task" | "system";
    backendKind: BackendKind | null;
    backendSessionId: string;
    turnId: string;
  }): number {
    return this.executeWithRetry(() => {
      const row = this.db.prepare(`INSERT INTO conversation_inputs
        (workspace_id, conversation_id, input_key, origin, backend_kind, backend_session_id, turn_id)
        VALUES (@workspaceId, @conversationId, @inputKey, @origin, @backendKind, @backendSessionId, @turnId)
        ON CONFLICT(workspace_id, conversation_id, input_key) DO UPDATE SET input_key=excluded.input_key
        RETURNING id`).get(input) as {id:number};
      return Number(row.id);
    }, "recordConversationInput");
  }

  getLatestHumanConversationInput(workspaceId: string, conversationId: string): number {
    const row=this.db.prepare("SELECT MAX(id) AS id FROM conversation_inputs WHERE workspace_id=? AND conversation_id=? AND origin='human'").get(workspaceId,conversationId) as {id:number|null};
    return Number(row.id??0);
  }

  addPendingApproval(params: {
    requestKey: string;
    workspaceId: string;
    threadId: string;
    turnId: string;
    backendKind: BackendKind;
    method: ApprovalMethod;
    payloadJson: string;
  }): boolean {
    return this.pendingApprovals.addPendingApproval(params);
  }

  hasDeclinedApprovalInSameTurn(params: {
    workspaceId: string;
    threadId: string;
    turnId: string;
    method: ApprovalMethod;
  }): boolean {
    return this.pendingApprovals.hasDeclinedApprovalInSameTurn(params);
  }

  hasPendingApproval(requestKey: string): boolean {
    return this.pendingApprovals.hasPendingApproval(requestKey);
  }

  resolveApproval(requestKey: string, status: "accepted" | "declined" | "expired" | "orphaned"): boolean {
    return this.pendingApprovals.resolveApproval(requestKey, status);
  }

  beginApprovalForwarding(requestKey: string, decision: "accept" | "decline"): boolean {
    return this.pendingApprovals.beginApprovalForwarding(requestKey, decision);
  }

  finishApprovalForwarding(requestKey: string, status: "accepted" | "declined" | "orphaned" | "uncertain"): boolean {
    return this.pendingApprovals.finishApprovalForwarding(requestKey, status);
  }

  confirmApprovalReceipt(input:Parameters<PendingApprovalRepository["confirmApprovalReceipt"]>[0]):boolean {
    return this.pendingApprovals.confirmApprovalReceipt(input);
  }

  markInterruptedApprovalSubmissionsUncertain(workspaceId: string): number {
    return this.pendingApprovals.markInterruptedApprovalSubmissionsUncertain(workspaceId);
  }

  getApprovalByRequestKey(requestKey: string): PendingApprovalEntry | null {
    return this.pendingApprovals.getApprovalByRequestKey(requestKey);
  }

  listPendingApprovals(limit: number): PendingApprovalEntry[] {
    return this.pendingApprovals.listPendingApprovals(limit);
  }

  hasActivePendingApprovalForThread(input: {
    threadId: string;
    backendKind?: BackendKind;
  }): boolean {
    return this.pendingApprovals.hasActivePendingApprovalForThread(input);
  }

  countPendingApprovalsByStatus(status: PendingApprovalEntry["status"]): number {
    return this.pendingApprovals.countPendingApprovalsByStatus(status);
  }

  deleteExpiredData(input: number | {
    eventLogDays: number;
    backendEventDays?: number;
    eventLogMaxRows?: number;
    codexBackendEventMaxRows?: number;
    opencodeBackendEventMaxRows?: number;
    claudeBackendEventMaxRows?: number;
  }): RetentionCleanupResult {
    const eventLogDays = typeof input === "number" ? input : input.eventLogDays;
    const backendEventDays = typeof input === "number" ? input : input.backendEventDays ?? input.eventLogDays;
    const eventLogMaxRows = typeof input === "number" ? 200000 : input.eventLogMaxRows ?? 200000;
    const codexBackendEventMaxRows = typeof input === "number" ? 500000 : input.codexBackendEventMaxRows ?? 500000;
    const opencodeBackendEventMaxRows = typeof input === "number" ? 250000 : input.opencodeBackendEventMaxRows ?? 250000;
    const claudeBackendEventMaxRows = typeof input === "number" ? 250000 : input.claudeBackendEventMaxRows ?? 250000;
    return runRetentionCleanup(this.db, {
      eventLogDays,
      backendEventDays,
      eventLogMaxRows,
      codexBackendEventMaxRows,
      opencodeBackendEventMaxRows,
      claudeBackendEventMaxRows,
    });
  }

  private recordUsageAnalyticsSafely(input: RecordUsageBackendEventInput): void {
    try {
      this.usageAnalytics.recordBackendEvent(input);
    } catch {
      // Never allow usage analytics recording to break backend event persistence.
    }
    try {
      this.usageSkills.record(input);
    } catch {
      // Same rule for Skill usage.
    }
  }

  private ensureUsageAnalyticsBackfilledSafely(): void {
    try {
      this.usageAnalytics.ensureBackfilled();
    } catch {
      // Never allow backfill checks to break backend event persistence.
    }
  }

  addCodexBackendEvent(input: Omit<CodexBackendEventEntry, "id" | "createdAt">): number {
    this.ensureUsageAnalyticsBackfilledSafely();
    const id = this.monitoring.addCodexBackendEvent(input);
    this.recordUsageAnalyticsSafely({
      backend: "codex",
      workspaceId: input.workspaceId,
      conversationId: input.conversationId ?? null,
      threadId: input.threadId ?? null,
      turnId: input.turnId ?? null,
      eventType: input.eventMethod,
      payloadJson: input.payloadJson,
      createdAt: new Date().toISOString()
    });
    return id;
  }

  getUsageTriggerPurpose(workspaceId: string, threadId: string, turnId: string | null): string {
    return this.monitoring.getUsageTriggerPurpose(workspaceId, threadId, turnId);
  }

  listCodexBackendEvents(input: {
    workspaceId?: string;
    threadId?: string;
    turnId?: string;
    eventMethod?: string;
    limit?: number;
  }): CodexBackendEventEntry[] {
    return this.monitoring.listCodexBackendEvents(input);
  }

  addOpencodeBackendEvent(input: Omit<OpencodeBackendEventEntry, "id" | "createdAt">): number {
    this.ensureUsageAnalyticsBackfilledSafely();
    const id = this.monitoring.addOpencodeBackendEvent(input);
    this.recordUsageAnalyticsSafely({
      backend: "opencode",
      workspaceId: input.workspaceId,
      conversationId: input.conversationId ?? null,
      threadId: input.threadId ?? null,
      turnId: input.turnId ?? null,
      eventType: input.eventType,
      payloadJson: input.payloadJson,
      createdAt: new Date().toISOString()
    });
    return id;
  }

  listOpencodeBackendEvents(input: {
    workspaceId?: string;
    threadId?: string;
    turnId?: string;
    eventType?: string;
    limit?: number;
  }): OpencodeBackendEventEntry[] {
    return this.monitoring.listOpencodeBackendEvents(input);
  }

  addClaudeBackendEvent(input: Omit<ClaudeBackendEventEntry, "id" | "createdAt">): number {
    this.ensureUsageAnalyticsBackfilledSafely();
    const id = this.monitoring.addStructuredBackendEvent("claude", input);
    this.recordUsageAnalyticsSafely({
      backend: "claude",
      workspaceId: input.workspaceId,
      conversationId: input.conversationId ?? null,
      threadId: input.threadId ?? null,
      turnId: input.turnId ?? null,
      eventType: input.eventType,
      payloadJson: input.payloadJson,
      createdAt: new Date().toISOString()
    });
    return id;
  }

  listClaudeBackendEvents(input: Parameters<MonitoringRepository["listStructuredBackendEvents"]>[1]): ClaudeBackendEventEntry[] {
    return this.monitoring.listStructuredBackendEvents("claude", input);
  }

  addAntigravityBackendEvent(input: Omit<ClaudeBackendEventEntry, "id" | "createdAt">): number {
    this.ensureUsageAnalyticsBackfilledSafely();
    const id = this.monitoring.addStructuredBackendEvent("antigravity", input);
    this.recordUsageAnalyticsSafely({
      backend: "antigravity",
      workspaceId: input.workspaceId,
      conversationId: input.conversationId ?? null,
      threadId: input.threadId ?? null,
      turnId: input.turnId ?? null,
      eventType: input.eventType,
      payloadJson: input.payloadJson,
      createdAt: new Date().toISOString()
    });
    return id;
  }

  ensureUsageAnalyticsBackfilled(): { ran: boolean; processedEvents: number } {
    return this.usageAnalytics.ensureBackfilled();
  }

  getUsageAnalyticsSummary(query: UsageAnalyticsQuery = {}): UsageAnalyticsSummaryResponse {
    return this.usageAnalytics.getSummary(query);
  }

  listBotUsageAnalytics(query: UsageAnalyticsQuery = {}): BotUsageAnalyticsResponse {
    return this.usageAnalytics.listBots(query);
  }

  listThreadUsageAnalytics(query: ThreadUsageAnalyticsQuery = {}): ThreadUsageAnalyticsListResponse {
    return this.usageAnalytics.listThreads(query);
  }

  getThreadUsageAnalytics(
    conversationId: string,
    query: UsageAnalyticsQuery = {}
  ): ThreadUsageAnalyticsDetailResponse {
    return this.usageAnalytics.getThreadDetail(conversationId, query);
  }

  latestPeakContext(workspaceId: string, conversationId: string): number | null {
    return this.usageAnalytics.latestPeakContext(workspaceId, conversationId);
  }

  latestTurnLoad(workspaceId: string, conversationId: string) {
    return this.usageAnalytics.latestTurnLoad(workspaceId, conversationId);
  }

  listAntigravityBackendEvents(input: Parameters<MonitoringRepository["listStructuredBackendEvents"]>[1]): ClaudeBackendEventEntry[] {
    return this.monitoring.listStructuredBackendEvents("antigravity", input);
  }

  listBackendEventsForTurn(input: {backend: BackendKind; workspaceId: string; threadId: string; turnId: string; limit: number}): Array<{method: string; payloadJson: string}> {
    if (input.backend === "codex") return this.listCodexBackendEvents(input).map(row => ({method:row.eventMethod,payloadJson:row.payloadJson}));
    const rows = input.backend === "opencode" ? this.listOpencodeBackendEvents(input)
      : this.monitoring.listStructuredBackendEvents(input.backend,input);
    return rows.map(row => ({method:row.eventType,payloadJson:row.payloadJson}));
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
    return this.monitoring.upsertMonitoringTurnDimension(input);
  }

  listMonitoringTurnDimensions(input: {
    workspaceId?: string;
    backend?: MonitoringBackend;
    model?: string;
    threadId?: string;
    turnId?: string;
    limit?: number;
  }): MonitoringTurnDimensionEntry[] {
    return this.monitoring.listMonitoringTurnDimensions(input);
  }

  listMonitoringTurns(input: MonitoringFilters & {
    status?: MonitoringTurnStatus;
    limit?: number;
    cursor?: string;
  }): { items: MonitoringTurnItem[]; nextCursor: string | null } {
    return this.monitoring.listMonitoringTurns(input);
  }

  listMonitoringIncidents(input: MonitoringFilters): MonitoringIncidentItem[] {
    return this.monitoring.listMonitoringIncidents(input);
  }

  listMonitoringBackends(input: MonitoringFilters): MonitoringBackendItem[] {
    return this.monitoring.listMonitoringBackends(input);
  }

  listMonitoringModels(input: MonitoringFilters): MonitoringModelItem[] {
    return this.monitoring.listMonitoringModels(input);
  }

  getMonitoringOverview(input: MonitoringFilters): MonitoringOverview {
    return this.monitoring.getMonitoringOverview(input);
  }

  createProject(input: {
    workspaceId: string;
    id: string;
    name: string;
    primaryRoot: string;
  }): NexusProjectEntry {
    return this.projects.createProject(input);
  }

  getProject(input: { workspaceId: string; projectId: string }): NexusProjectEntry | null {
    return this.projects.getProject(input);
  }

  getProjectByPrimaryRoot(input: { workspaceId: string; primaryRoot: string }): NexusProjectEntry | null {
    return this.projects.getProjectByPrimaryRoot(input);
  }

  listProjects(input: { workspaceId: string; limit?: number }): NexusProjectEntry[] {
    return this.projects.listProjects(input);
  }

  updateProject(input: { workspaceId: string; projectId: string; name: string; primaryRoot: string; iconPath?: string | null }): NexusProjectEntry {
    return this.projects.updateProject(input);
  }

  setProjectPinned(input: { workspaceId: string; projectId: string; pinned: boolean }): void {
    this.projects.setProjectPinned(input);
  }

  deleteProject(input: { workspaceId: string; projectId: string }): boolean {
    return this.projects.deleteProject(input);
  }

  countProjectConversations(input: { workspaceId: string; projectId: string }): number {
    return this.projects.countProjectConversations(input);
  }

  countActiveProjectConversations(input: { workspaceId: string; projectId: string }): number {
    return this.projects.countActiveProjectConversations(input);
  }

  upsertProjectRoot(input: {
    workspaceId: string;
    projectId: string;
    path: string;
    access: ProjectRootAccess;
    position?: number;
  }): ProjectRootEntry {
    return this.projects.upsertProjectRoot(input);
  }

  listProjectRoots(input: { workspaceId: string; projectId: string }): ProjectRootEntry[] {
    return this.projects.listProjectRoots(input);
  }

  listReferencedWorkPaths():string[] {
    return this.projects.listReferencedWorkPaths();
  }

  bindConversationProject(input: {
    workspaceId: string;
    conversationId: string;
    projectId: string;
    workingDir: string;
    checkoutRoot?: string;
  }): ConversationProjectBindingEntry {
    return this.withRegisteredThread(input, () => this.projects.bindConversation(input));
  }

  getConversationProjectBinding(input: {
    workspaceId: string;
    conversationId: string;
  }): ConversationProjectBindingEntry | null {
    return this.projects.getConversationBinding(input);
  }

  deleteConversationProjectBinding(input: { workspaceId: string; conversationId: string }): number {
    return this.projects.deleteConversationBinding(input);
  }

  getAutomationSettings(): AutomationSettings {
    return this.runtimeControl.getAutomationSettings();
  }

  updateAutomationSettings(input: { cronEnabled: boolean; cronTickSec: number }): AutomationSettings {
    return this.runtimeControl.updateAutomationSettings(input);
  }

  getHeartbeatSettings(): HeartbeatSettings {
    return this.runtimeControl.getHeartbeatSettings();
  }

  updateHeartbeatSettings(input: {
    enabled: boolean;
    intervalHour: number;
    scheduleKind?: "interval" | "daily";
    dailyHour?: number;
    dailyMinute?: number;
    timeZone?: string;
    workspaceId: string;
    conversationId: string;
    runOnStartup: boolean;
  }): HeartbeatSettings {
    return this.runtimeControl.updateHeartbeatSettings(input);
  }

  addCronJob(input:Parameters<CronRepository["addCronJob"]>[0]): void {
    this.cronJobs.addCronJob(input);
  }

  getCronJob(id: string): CronJobEntry | null {
    return this.cronJobs.getCronJob(id);
  }

  listCronJobs(input?: { includeDisabled?: boolean; limit?: number; botId?: string }): CronJobEntry[] {
    return this.cronJobs.listCronJobs(input);
  }

  listCronJobsForBot(workspaceId: string, botId: string): CronJobEntry[] {
    return this.cronJobs.listForBot(workspaceId, botId);
  }

  countCronJobsForConversation(workspaceId: string, conversationId: string): number {
    return this.cronJobs.countForConversation(workspaceId, conversationId);
  }

  updateCronJob(input:Parameters<CronRepository["updateCronJob"]>[0]): boolean {
    return this.cronJobs.updateCronJob(input);
  }

  removeCronJob(id: string): "removed" | "not_found" | "already_running" {
    return this.cronJobs.removeCronJob(id);
  }

  removeCronJobsForBot(workspaceId: string, botId: string): void {
    this.cronJobs.removeForBot(workspaceId, botId);
  }

  claimDueCronJobs(nowMs:number,limit:number,workspaceId?:string):CronJobClaim[]{
    return this.cronJobs.claimDueCronJobs(nowMs,limit,workspaceId);
  }
  claimQueuedEvents(nowMs:number,limit:number,workspaceId:string):CronJobClaim[]{
    return this.cronJobs.claimQueuedEvents(nowMs,limit,workspaceId);
  }
  listDueIdleEvents(workspaceId:string,nowMs:number,limit:number){
    return this.cronJobs.listDueIdleEvents(workspaceId,nowMs,limit);
  }
  getIdleEventState(event:Parameters<CronRepository["getIdleEventState"]>[0]){
    return this.cronJobs.getIdleEventState(event);
  }
  advanceIdleEvent(...args:Parameters<CronRepository["advanceIdleEvent"]>):void{
    this.cronJobs.advanceIdleEvent(...args);
  }
  getManualRunReceipt(workspaceId:string,identity:{id:string;hash:string}):string|null{
    return this.cronJobs.getManualRunReceipt(workspaceId,identity);
  }
  claimCronJobForManualRun(...args:Parameters<CronRepository["claimCronJobForManualRun"]>):CronJobClaim|null{
    return this.cronJobs.claimCronJobForManualRun(...args);
  }
  claimCronJobForProbe(id:string,workspaceId:string):boolean{
    return this.cronJobs.claimCronJobForProbe(id,workspaceId);
  }
  releaseCronJobClaim(id:string):void{
    this.cronJobs.releaseCronJobClaim(id);
  }
  getCronRun(workspaceId:string,id:string):CronRunEntry|null{
    return this.cronJobs.getCronRun(workspaceId,id);
  }
  getCronRunDefinition(workspaceId:string,id:string):unknown|null{
    return this.cronJobs.getCronRunDefinition(workspaceId,id);
  }
  hasBotAutomationBurst(...args:Parameters<CronRepository["hasBotAutomationBurst"]>):boolean{
    return this.cronJobs.hasBotAutomationBurst(...args);
  }
  listCronRuns(input:Parameters<CronRepository["listCronRuns"]>[0]):CronRunEntry[]{
    return this.cronJobs.listCronRuns(input);
  }
  pruneCronRuns(cutoffMs:number,limit:number):number{
    return this.cronJobs.pruneCronRuns(cutoffMs,limit);
  }
  beginCronDispatch(workspaceId:string,runId:string,conversationId:string):void{
    this.cronJobs.beginCronDispatch(workspaceId,runId,conversationId);
  }
  hasRecentDecisionError(...input:Parameters<CronRepository["hasRecentDecisionError"]>):boolean{
    return this.cronJobs.hasRecentDecisionError(...input);
  }

  recordCronDecision(...input:Parameters<CronRepository["recordCronDecision"]>):void{
    this.cronJobs.recordCronDecision(...input);
  }

  beginCronBotDispatch(workspaceId:string,runId:string):void{
    this.cronJobs.beginCronBotDispatch(workspaceId,runId);
  }
  beginCronTaskDispatch(workspaceId:string,runId:string,projectId:string):void{
    this.cronJobs.beginCronTaskDispatch(workspaceId,runId,projectId);
  }
  recoverStaleRunningCronJobs(olderThanSec:number,activeIds:string[]=[],workspaceId?:string):string[]{
    return this.cronJobs.recoverStaleRunningCronJobs(olderThanSec,activeIds,workspaceId);
  }
  finishCronJob(input:CronFinishInput, onSkipped?: () => void):CronFinishResult{
    return this.cronJobs.finishCronJob(input, onSkipped);
  }

  createTask(input: {
    id: string;
    workspaceId: string;
    conversationId: string;
    command: string[];
    commandDisplay: string;
    subagent?:TaskEntry["subagent"];
    automationRunId?:string;
    requestHash?:string;
    parentTaskId?:string;
    attachToGoal?:boolean;
    cwd: string;
    status?: TaskEntry["status"];
    pid?: number;
    logPath: string;
    resultPath: string;
  }): void {
    return this.tasks.createTask(input);
  }

  getTaskRequestHash(id:string):string|null {
    return this.tasks.getTaskRequestHash(id);
  }

  getTask(id: string): TaskEntry | null {
    return this.tasks.getTask(id);
  }

  listTasksByStatus(input?:Parameters<TaskRepository["listTasksByStatus"]>[0]): TaskEntry[] {
    return this.tasks.listTasksByStatus(input);
  }

  listExpiredTasks(cutoff: string, limit: number): TaskEntry[] {
    return this.tasks.listExpiredTasks(cutoff, limit);
  }

  deleteExpiredTask(id: string, cutoff: string): boolean {
    return this.tasks.deleteExpiredTask(id, cutoff);
  }

  listTasksNeedingReconciliation(input: { limit: number; afterId?: string }): TaskEntry[] {
    return this.tasks.listTasksNeedingReconciliation(input);
  }

  canReconcileTaskFinish(id:string):boolean {
    return this.tasks.canReconcileTaskFinish(id);
  }

  markTaskStarted(input: { id: string; pid?: number; startedAt?: string }): boolean {
    return this.tasks.markTaskStarted(input);
  }

  markTaskFinished(input: {
    id: string;
    status: Extract<TaskEntry["status"], "succeeded" | "failed">;
    exitCode?: number;
    finishedAt?: string;
    lastError?: string | null;
  }): boolean {
    return this.tasks.markTaskFinished(input);
  }

  markTaskStartNotified(id: string): boolean {
    return this.tasks.markTaskStartNotified(id);
  }

  markTaskFinishNotified(id: string): boolean {
    return this.tasks.markTaskFinishNotified(id);
  }

  claimTaskStartNotification(input: { id: string; token: string; leaseSec?: number }): boolean {
    return this.tasks.claimTaskStartNotification(input);
  }

  completeTaskStartNotification(input: { id: string; token: string }): boolean {
    return this.tasks.completeTaskStartNotification(input);
  }

  releaseTaskStartNotification(input: { id: string; token: string }): boolean {
    return this.tasks.releaseTaskStartNotification(input);
  }

  claimTaskFinishNotification(input: { id: string; token: string; leaseSec?: number }): boolean {
    return this.tasks.claimTaskFinishNotification(input);
  }

  completeTaskFinishNotification(input: { id: string; token: string }): boolean {
    return this.tasks.completeTaskFinishNotification(input);
  }

  releaseTaskFinishNotification(input: { id: string; token: string }): boolean {
    return this.tasks.releaseTaskFinishNotification(input);
  }

  createNexusGoal(input: {
    id: string;
    workspaceId: string;
    conversationId: string;
    objective: string;
    createdBy: NexusGoalEntry["createdBy"];
    parentTaskId?:string;
    minUsageRemainingPercent?: number | null;
  }): NexusGoalEntry {
    return this.nexusGoals.createNexusGoal(input);
  }

  setNexusGoalUsageBoundary(input: { id: string; resetAt: number | null; limitId: string | null; minimumRemainingPercent?: number }): void {
    return this.nexusGoals.setNexusGoalUsageBoundary(input);
  }

  getNexusGoalById(id: string): NexusGoalEntry | null {
    return this.nexusGoals.getNexusGoalById(id);
  }

  getCurrentNexusGoal(input: { workspaceId: string; conversationId: string }): NexusGoalEntry | null {
    return this.nexusGoals.getCurrentNexusGoal(input);
  }

  listUnpausedGoalConversationIds(workspaceId: string): string[] {
    return this.nexusGoals.listUnpausedGoalConversationIds(workspaceId);
  }

  updateNexusGoalStatus(input: {
    id: string;
    status: NexusGoalStatus;
    blockedReason?: string | null;
    resetIdleBudget?:boolean;
  }): NexusGoalEntry | null {
    return this.nexusGoals.updateNexusGoalStatus(input);
  }

  markNexusGoalContinuationRequested(input: {
    id: string;
    reason: string;
  }): NexusGoalEntry | null {
    return this.nexusGoals.markNexusGoalContinuationRequested(input);
  }

  claimNexusGoalContinuation(input: { id: string; requestId: string; token: string }): boolean {
    return this.nexusGoals.claimNexusGoalContinuation(input);
  }

  completeNexusGoalContinuation(input: { id: string; token: string }): boolean {
    return this.nexusGoals.completeNexusGoalContinuation(input);
  }

  releaseNexusGoalContinuation(input: { id: string; token: string; error?: string | null }): boolean {
    return this.nexusGoals.releaseNexusGoalContinuation(input);
  }

  listNexusGoalsWithPendingContinuation(input: { limit?: number; offset?: number } = {}): NexusGoalEntry[] {
    return this.nexusGoals.listNexusGoalsWithPendingContinuation(input);
  }

  attachTaskToCurrentNexusGoal(input: {
    workspaceId: string;
    conversationId: string;
    taskId: string;
    role?: string | null;
  }): NexusGoalTaskAttachmentEntry | null {
    return this.nexusGoals.attachTaskToCurrentNexusGoal(input);
  }

  getNexusGoalTaskAttachment(taskId: string): NexusGoalTaskAttachmentEntry | null {
    return this.nexusGoals.getNexusGoalTaskAttachment(taskId);
  }

  markNexusGoalTaskTerminal(taskId: string): NexusGoalTaskAttachmentEntry | null {
    return this.nexusGoals.markNexusGoalTaskTerminal(taskId);
  }

  countUnfinishedNexusGoalTasks(input: { goalId: string; goalGeneration: number }): number {
    return this.nexusGoals.countUnfinishedNexusGoalTasks(input);
  }

  claimNexusGoalTaskResume(input: { taskId: string; token: string }): boolean {
    return this.nexusGoals.claimNexusGoalTaskResume(input);
  }

  completeNexusGoalTaskResume(input: { taskId: string; token: string }): boolean {
    return this.nexusGoals.completeNexusGoalTaskResume(input);
  }

  releaseNexusGoalTaskResume(input: { taskId: string; token: string }): boolean {
    return this.nexusGoals.releaseNexusGoalTaskResume(input);
  }

  listNexusGoalTaskAttachmentsMissingTerminalMark(input: { limit?: number; offset?: number } = {}): NexusGoalTaskAttachmentEntry[] {
    return this.nexusGoals.listNexusGoalTaskAttachmentsMissingTerminalMark(input);
  }

  listNexusGoalTaskAttachments(input: {
    goalId: string;
    limit?: number;
  }): NexusGoalTaskAttachmentEntry[] {
    return this.nexusGoals.listNexusGoalTaskAttachments(input);
  }

  getOldestUnsentTerminalNexusGoalTask(input: { goalId: string }): NexusGoalTaskAttachmentEntry | null {
    return this.nexusGoals.getOldestUnsentTerminalNexusGoalTask(input);
  }

  listNexusGoalTaskContinuationsReady(input: { limit?: number; offset?: number } = {}): NexusGoalTaskAttachmentEntry[] {
    return this.nexusGoals.listNexusGoalTaskContinuationsReady(input);
  }

  deleteEventLogsByType(eventTypes: string[]): number {
    const normalized = [...new Set(eventTypes.map((value) => value.trim()).filter((value) => value.length > 0))];
    if (normalized.length === 0) {
      return 0;
    }
    const placeholders = normalized.map(() => "?").join(", ");
    return Number(
      this.db
        .prepare(
          `DELETE FROM event_log
           WHERE event_type IN (${placeholders})`
        )
        .run(...normalized).changes
    );
  }

  close(): void {
    this.db.close();
  }
}
