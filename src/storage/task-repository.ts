import type { DatabaseSync } from "node:sqlite";
import type { TaskEntry,AutomationEvent,AutomationExecutionSource } from "./types.js";
import {createHash} from "node:crypto";
import {captureExecutionSource,currentGoalExecutionSource,parseExecutionSource,taskExecutionSource} from "./automation-provenance.js";
import {subagentTaskProvenanceSchema} from "../context/subagent-definitions.js";
import {runtimeInputReadySql} from "./conversation-work.js";

// Automation, attached Goals and stale managed workers still need terminal
// bookkeeping even when no native input can be admitted.
const taskFinishReady = `(tasks.automation_run_id IS NOT NULL
  OR EXISTS(SELECT 1 FROM nexus_goal_task_attachments a WHERE a.task_id=tasks.id)
  OR (tasks.subagent_json IS NOT NULL AND NOT EXISTS(SELECT 1 FROM conversations parent
    WHERE parent.workspace_id=tasks.workspace_id AND parent.conversation_id=tasks.conversation_id
      AND parent.archived_at IS NULL AND parent.generation=json_extract(tasks.subagent_json,'$.parentGeneration')))
  OR ${runtimeInputReadySql("tasks.workspace_id","tasks.conversation_id","'legacy:task'","'task:'||tasks.id||':finished'")})`;

function readSubagent(value:unknown):{subagent?:NonNullable<TaskEntry["subagent"]>} {
  if(typeof value!=="string")return {};
  // A corrupt record must not be mistaken for an ordinary Task or replayed.
  return {subagent:subagentTaskProvenanceSchema.parse(JSON.parse(value))};
}

const DEFAULT_TASK_NOTIFICATION_LEASE_SEC = 5 * 60;

function normalizeTaskNotificationLeaseSec(leaseSec?: number): number {
  const value = leaseSec ?? DEFAULT_TASK_NOTIFICATION_LEASE_SEC;
  if (!Number.isFinite(value) || value < 0) {
    throw new Error("task notification leaseSec must be a finite non-negative number");
  }
  return Math.floor(value);
}

function parseStringArrayJson(candidate: unknown): string[] {
  if (typeof candidate !== "string" || candidate.trim().length === 0) {
    return [];
  }
  try {
    const parsed = JSON.parse(candidate);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((value): value is string => typeof value === "string");
  } catch {
    return [];
  }
}

export class TaskRepository {
  constructor(
    private readonly db: DatabaseSync,
    private readonly executeWithRetry: <T>(operation: () => T, operationName?: string) => T,
    private readonly enqueueAutomationEvent?:(event:AutomationEvent)=>void
  ) {}

  private transaction<T>(operation:()=>T,name:string):T{
    return this.executeWithRetry(()=>{
      this.db.exec("BEGIN IMMEDIATE");
      try{const value=operation();this.db.exec("COMMIT");return value;}
      catch(error){this.db.exec("ROLLBACK");throw error;}
    },name);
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
    this.transaction(() => {
      const parent=captureExecutionSource(this.db,input);
      const goal=input.attachToGoal?currentGoalExecutionSource(this.db,input):null;
      const causal=parent?.automationRunId?parent:goal?.automationRunId?goal:parent;
      const direct:AutomationExecutionSource|null=input.automationRunId?{
        workspaceId:input.workspaceId,conversationId:input.conversationId,generation:0,backend:null,backendSessionId:null,turnId:null,
        inputMessageId:null,boundarySeq:0,origin:"cron",automationRunId:input.automationRunId,
        model:null,requestedModel:null,reasoningEffort:null,workTarget:null
      }:null;
      const source=taskExecutionSource(direct??causal,input.cwd);
      this.db
        .prepare(
          `INSERT INTO tasks
            (id, workspace_id, conversation_id, command_json, command_display, subagent_json, automation_run_id, execution_source_json, request_hash, cwd, status, pid, log_path, result_path, created_at, updated_at)
           VALUES
            (@id, @workspaceId, @conversationId, @commandJson, @commandDisplay, @subagentJson, @automationRunId, @sourceJson, @requestHash, @cwd, @status, @pid, @logPath, @resultPath, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
        )
        .run({
          id: input.id,
          workspaceId: input.workspaceId,
          conversationId: input.conversationId,
          commandJson: JSON.stringify(input.command),
          commandDisplay: input.commandDisplay,
          subagentJson:input.subagent?JSON.stringify(subagentTaskProvenanceSchema.parse(input.subagent)):null,
          automationRunId:input.automationRunId??null,
          sourceJson:source?JSON.stringify(source):null,
          requestHash:input.requestHash??null,
          cwd: input.cwd,
          status: input.status ?? "queued",
          pid: input.pid ?? null,
          logPath: input.logPath,
          resultPath: input.resultPath
        });
    }, "createTask");
  }

  getTaskRequestHash(id:string):string|null {
    const row=this.db.prepare("SELECT request_hash AS hash FROM tasks WHERE id=?").get(id) as {hash:string|null}|undefined;
    return row?.hash??null;
  }

  getTask(id: string): TaskEntry | null {
    const row = this.db
      .prepare(
        `SELECT id,
                workspace_id AS workspaceId,
                conversation_id AS conversationId,
                command_json AS commandJson,
                command_display AS commandDisplay,
                subagent_json AS subagentJson,
                automation_run_id AS automationRunId,
                cwd,
                status,
                pid,
                exit_code AS exitCode,
                log_path AS logPath,
                result_path AS resultPath,
                started_at AS startedAt,
                finished_at AS finishedAt,
                CASE
                  WHEN started_notification_claimed_at IS NULL THEN notified_started_at
                  ELSE NULL
                END AS notifiedStartedAt,
                CASE
                  WHEN finished_notification_claimed_at IS NULL THEN notified_finished_at
                  ELSE NULL
                END AS notifiedFinishedAt,
                finish_notification_abandoned_at AS finishNotificationAbandonedAt,
                finish_notification_abandon_reason AS finishNotificationAbandonReason,
                last_error AS lastError,
                created_at AS createdAt,
                updated_at AS updatedAt
           FROM tasks
          WHERE id = ?`
      )
      .get(id) as Record<string, unknown> | undefined;
    if (!row) {
      return null;
    }
    return {
      id: String(row.id),
      workspaceId: String(row.workspaceId),
      conversationId: String(row.conversationId),
      command: parseStringArrayJson(row.commandJson),
      commandDisplay: String(row.commandDisplay),
      ...readSubagent(row.subagentJson),
      ...(typeof row.automationRunId==="string"?{automationRunId:row.automationRunId}:{}),
      cwd: String(row.cwd),
      status: String(row.status) as TaskEntry["status"],
      ...(typeof row.pid === "number" ? { pid: Number(row.pid) } : {}),
      ...(typeof row.exitCode === "number" ? { exitCode: Number(row.exitCode) } : {}),
      logPath: String(row.logPath),
      resultPath: String(row.resultPath),
      ...(typeof row.startedAt === "string" ? { startedAt: String(row.startedAt) } : {}),
      ...(typeof row.finishedAt === "string" ? { finishedAt: String(row.finishedAt) } : {}),
      ...(typeof row.notifiedStartedAt === "string" ? { notifiedStartedAt: String(row.notifiedStartedAt) } : {}),
      ...(typeof row.notifiedFinishedAt === "string" ? { notifiedFinishedAt: String(row.notifiedFinishedAt) } : {}),
      ...(typeof row.finishNotificationAbandonedAt==="string"?{finishNotificationAbandonedAt:row.finishNotificationAbandonedAt}:{}),
      ...(typeof row.finishNotificationAbandonReason==="string"?{finishNotificationAbandonReason:row.finishNotificationAbandonReason}:{}),
      ...(typeof row.lastError === "string" ? { lastError: String(row.lastError) } : {}),
      createdAt: String(row.createdAt),
      updatedAt: String(row.updatedAt)
    };
  }

  listTasksByStatus(input?: { statuses?: TaskEntry["status"][]; limit?: number; workspaceId?: string; before?:{createdAt:string;id:string} }): TaskEntry[] {
    const statuses = (input?.statuses ?? []).filter((value) => value.length > 0);
    const limit = Math.max(1, input?.limit ?? 100);
    const filters = [
      ...(input?.workspaceId ? ["workspace_id = ?"] : []),
      ...(statuses.length > 0 ? [`status IN (${statuses.map(() => "?").join(", ")})`] : []),
      ...(input?.before?["(created_at,id)<(?,?)"]:[])
    ];
    const whereClause = filters.length ? "WHERE " + filters.join(" AND ") : "";
    const rows = this.db
      .prepare(
        `SELECT id,
                workspace_id AS workspaceId,
                conversation_id AS conversationId,
                command_json AS commandJson,
                command_display AS commandDisplay,
                subagent_json AS subagentJson,
                automation_run_id AS automationRunId,
                cwd,
                status,
                pid,
                exit_code AS exitCode,
                log_path AS logPath,
                result_path AS resultPath,
                started_at AS startedAt,
                finished_at AS finishedAt,
                CASE
                  WHEN started_notification_claimed_at IS NULL THEN notified_started_at
                  ELSE NULL
                END AS notifiedStartedAt,
                CASE
                  WHEN finished_notification_claimed_at IS NULL THEN notified_finished_at
                  ELSE NULL
                END AS notifiedFinishedAt,
                finish_notification_abandoned_at AS finishNotificationAbandonedAt,
                finish_notification_abandon_reason AS finishNotificationAbandonReason,
                last_error AS lastError,
                created_at AS createdAt,
                updated_at AS updatedAt
           FROM tasks
           ${whereClause}
          ORDER BY created_at DESC,id DESC
          LIMIT ?`
      )
      .all(...(input?.workspaceId ? [input.workspaceId] : []), ...statuses,...(input?.before?[input.before.createdAt,input.before.id]:[]), limit) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      workspaceId: String(row.workspaceId),
      conversationId: String(row.conversationId),
      command: parseStringArrayJson(row.commandJson),
      commandDisplay: String(row.commandDisplay),
      ...readSubagent(row.subagentJson),
      ...(typeof row.automationRunId==="string"?{automationRunId:row.automationRunId}:{}),
      cwd: String(row.cwd),
      status: String(row.status) as TaskEntry["status"],
      ...(typeof row.pid === "number" ? { pid: Number(row.pid) } : {}),
      ...(typeof row.exitCode === "number" ? { exitCode: Number(row.exitCode) } : {}),
      logPath: String(row.logPath),
      resultPath: String(row.resultPath),
      ...(typeof row.startedAt === "string" ? { startedAt: String(row.startedAt) } : {}),
      ...(typeof row.finishedAt === "string" ? { finishedAt: String(row.finishedAt) } : {}),
      ...(typeof row.notifiedStartedAt === "string" ? { notifiedStartedAt: String(row.notifiedStartedAt) } : {}),
      ...(typeof row.notifiedFinishedAt === "string" ? { notifiedFinishedAt: String(row.notifiedFinishedAt) } : {}),
      ...(typeof row.finishNotificationAbandonedAt==="string"?{finishNotificationAbandonedAt:row.finishNotificationAbandonedAt}:{}),
      ...(typeof row.finishNotificationAbandonReason==="string"?{finishNotificationAbandonReason:row.finishNotificationAbandonReason}:{}),
      ...(typeof row.lastError === "string" ? { lastError: String(row.lastError) } : {}),
      createdAt: String(row.createdAt),
      updatedAt: String(row.updatedAt)
    }));
  }

  listExpiredTasks(cutoff: string, limit: number): TaskEntry[] {
    const rows = this.db.prepare(`SELECT id FROM tasks
      WHERE status IN ('succeeded', 'failed') AND finished_at < ? AND (notified_finished_at IS NOT NULL OR finish_notification_abandoned_at IS NOT NULL)
        AND finished_notification_claimed_at IS NULL AND started_notification_claimed_at IS NULL
        AND (started_at IS NULL OR notified_started_at IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM nexus_goal_task_attachments a JOIN nexus_goals g ON g.id = a.goal_id
          WHERE a.task_id = tasks.id AND a.detached_at IS NULL AND g.status NOT IN ('complete', 'cancelled'))
      ORDER BY finished_at LIMIT ?`).all(cutoff, limit) as Array<{ id: string }>;
    return rows.flatMap(({ id }) => { const task = this.getTask(id); return task ? [task] : []; });
  }

  deleteExpiredTask(id: string, cutoff: string): boolean {
    return Number(this.db.prepare("DELETE FROM tasks WHERE id = ? AND status IN ('succeeded', 'failed') AND finished_at < ?").run(id, cutoff).changes) === 1;
  }

  listTasksNeedingReconciliation(input: { limit: number; afterId?: string }): TaskEntry[] {
    const rows = this.db.prepare(`SELECT id FROM tasks
      WHERE (status IN ('queued', 'running')
         OR (status IN ('succeeded', 'failed') AND
             (((notified_finished_at IS NULL AND finish_notification_abandoned_at IS NULL OR finished_notification_claimed_at IS NOT NULL)
                 AND ${taskFinishReady})
              OR (started_at IS NOT NULL AND notified_started_at IS NULL) OR started_notification_claimed_at IS NOT NULL)))
        AND (@afterId IS NULL OR id > @afterId)
      ORDER BY id ASC LIMIT @limit`).all({ afterId: input.afterId ?? null, limit: Math.max(1, input.limit) }) as Array<{ id: string }>;
    return rows.flatMap(({ id }) => { const task = this.getTask(id); return task ? [task] : []; });
  }

  canReconcileTaskFinish(id:string):boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM tasks WHERE id=? AND ${taskFinishReady}`).get(id));
  }

  markTaskStarted(input: { id: string; pid?: number; startedAt?: string }): boolean {
    return this.executeWithRetry(() => {
      const result = this.db
        .prepare(
          `UPDATE tasks
              SET status = 'running',
                  pid = @pid,
                  started_at = COALESCE(@startedAt, CURRENT_TIMESTAMP),
                  updated_at = CURRENT_TIMESTAMP
            WHERE id = @id
              AND status = 'queued'`
        )
        .run({
          id: input.id,
          pid: input.pid ?? null,
          startedAt: input.startedAt ?? null
        });
      return Number(result.changes) > 0;
    }, "markTaskStarted");
  }

  markTaskFinished(input: {
    id: string;
    status: Extract<TaskEntry["status"], "succeeded" | "failed">;
    exitCode?: number;
    finishedAt?: string;
    lastError?: string | null;
  }): boolean {
    return this.transaction(() => {
      const result = this.db
        .prepare(
          `UPDATE tasks
              SET status = @status,
                  exit_code = @exitCode,
                  finished_at = COALESCE(@finishedAt, CURRENT_TIMESTAMP),
                  last_error = @lastError,
                  updated_at = CURRENT_TIMESTAMP
            WHERE id = @id
              AND status IN ('queued', 'running')`
        )
        .run({
          id: input.id,
          status: input.status,
          exitCode: input.exitCode ?? null,
          finishedAt: input.finishedAt ?? null,
          lastError: input.lastError ?? null
        });
      const changed=Number(result.changes)>0;
      if(changed&&input.status==="succeeded"&&input.exitCode===0&&this.enqueueAutomationEvent){
        const row=this.db.prepare("SELECT execution_source_json AS source FROM tasks WHERE id=?").get(input.id);
        const source=parseExecutionSource(row?.source);
        if(source&&!source.automationRunId&&["human","bot"].includes(source.origin)){
          this.enqueueAutomationEvent({...source,id:createHash("sha256").update(JSON.stringify([source.workspaceId,"task.completed",input.id])).digest("hex"),
            type:"task.completed",taskId:input.id,occurredAtMs:Date.now()});
        }
      }
      return changed;
    }, "markTaskFinished");
  }

  markTaskStartNotified(id: string): boolean {
    return this.executeWithRetry(() => {
      const result = this.db
        .prepare(
          `UPDATE tasks
              SET notified_started_at = COALESCE(notified_started_at, CURRENT_TIMESTAMP),
                  updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
              AND started_notification_claimed_at IS NULL`
        )
        .run(id);
      return Number(result.changes) > 0;
    }, "markTaskStartNotified");
  }

  markTaskFinishNotified(id: string): boolean {
    return this.executeWithRetry(() => {
      const result = this.db
        .prepare(
          `UPDATE tasks
              SET notified_finished_at = COALESCE(notified_finished_at, CURRENT_TIMESTAMP),
                  updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
              AND finished_notification_claimed_at IS NULL`
        )
        .run(id);
      return Number(result.changes) > 0;
    }, "markTaskFinishNotified");
  }

  claimTaskStartNotification(input: { id: string; token: string; leaseSec?: number }): boolean {
    return this.executeWithRetry(() => {
      const leaseSec = normalizeTaskNotificationLeaseSec(input.leaseSec);
      const result = this.db
        .prepare(
          `UPDATE tasks
              SET notified_started_at = @token,
                  started_notification_claimed_at = CURRENT_TIMESTAMP,
                  updated_at = CURRENT_TIMESTAMP
            WHERE id = @id
              AND (
                notified_started_at IS NULL
                OR TRIM(notified_started_at) = ''
                OR (
                  started_notification_claimed_at IS NOT NULL
                  AND started_notification_claimed_at <= datetime('now', '-' || @leaseSec || ' seconds')
                )
              )`
        )
        .run({ ...input, leaseSec });
      return Number(result.changes) > 0;
    }, "claimTaskStartNotification");
  }

  completeTaskStartNotification(input: { id: string; token: string }): boolean {
    return this.executeWithRetry(() => {
      const result = this.db
        .prepare(
          `UPDATE tasks
              SET notified_started_at = CURRENT_TIMESTAMP,
                  started_notification_claimed_at = NULL,
                  updated_at = CURRENT_TIMESTAMP
            WHERE id = @id
              AND notified_started_at = @token
              AND started_notification_claimed_at IS NOT NULL`
        )
        .run(input);
      return Number(result.changes) > 0;
    }, "completeTaskStartNotification");
  }

  releaseTaskStartNotification(input: { id: string; token: string }): boolean {
    return this.executeWithRetry(() => {
      const result = this.db
        .prepare(
          `UPDATE tasks
              SET notified_started_at = NULL,
                  started_notification_claimed_at = NULL,
                  updated_at = CURRENT_TIMESTAMP
            WHERE id = @id
              AND notified_started_at = @token
              AND started_notification_claimed_at IS NOT NULL`
        )
        .run(input);
      return Number(result.changes) > 0;
    }, "releaseTaskStartNotification");
  }

  claimTaskFinishNotification(input: { id: string; token: string; leaseSec?: number }): boolean {
    return this.executeWithRetry(() => {
      const leaseSec = normalizeTaskNotificationLeaseSec(input.leaseSec);
      const result = this.db
        .prepare(
          `UPDATE tasks
              SET notified_finished_at = @token,
                  finished_notification_claimed_at = CURRENT_TIMESTAMP,
                  updated_at = CURRENT_TIMESTAMP
            WHERE id = @id
              AND finish_notification_abandoned_at IS NULL
              AND (
                notified_finished_at IS NULL
                OR TRIM(notified_finished_at) = ''
                OR (
                  finished_notification_claimed_at IS NOT NULL
                  AND finished_notification_claimed_at <= datetime('now', '-' || @leaseSec || ' seconds')
                )
              )`
        )
        .run({ ...input, leaseSec });
      return Number(result.changes) > 0;
    }, "claimTaskFinishNotification");
  }

  completeTaskFinishNotification(input: { id: string; token: string }): boolean {
    return this.executeWithRetry(() => {
      const result = this.db
        .prepare(
          `UPDATE tasks
              SET notified_finished_at = CURRENT_TIMESTAMP,
                  finished_notification_claimed_at = NULL,
                  updated_at = CURRENT_TIMESTAMP
            WHERE id = @id
              AND notified_finished_at = @token
              AND finished_notification_claimed_at IS NOT NULL`
        )
        .run(input);
      return Number(result.changes) > 0;
    }, "completeTaskFinishNotification");
  }

  releaseTaskFinishNotification(input: { id: string; token: string }): boolean {
    return this.executeWithRetry(() => {
      const result = this.db
        .prepare(
          `UPDATE tasks
              SET notified_finished_at = NULL,
                  finished_notification_claimed_at = NULL,
                  updated_at = CURRENT_TIMESTAMP
            WHERE id = @id
              AND notified_finished_at = @token
              AND finished_notification_claimed_at IS NOT NULL`
        )
        .run(input);
      return Number(result.changes) > 0;
    }, "releaseTaskFinishNotification");
  }
}
