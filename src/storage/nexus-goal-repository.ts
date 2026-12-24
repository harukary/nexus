import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import {captureExecutionSource} from "./automation-provenance.js";
import {runtimeInputReadySql} from "./conversation-work.js";

import type { NexusGoalEntry, NexusGoalStatus, NexusGoalTaskAttachmentEntry } from "./types.js";

// Exclude unresolved native interactions before LIMIT, but allow settlement
// of an already accepted receipt without dispatching another native turn.
function approvalReadySql(workspace:string,conversation:string,request:string):string {
  return `(EXISTS(SELECT 1 FROM conversation_send_requests r
    WHERE r.workspace_id=${workspace} AND r.conversation_id=${conversation}
      AND r.actor_id='legacy:goal' AND r.request_id=${request} AND r.status='accepted')
    OR NOT EXISTS(SELECT 1 FROM pending_approvals a JOIN conversation_turns t
      ON t.workspace_id=a.workspace_id AND t.backend_kind=a.backend_kind
        AND t.backend_session_id=a.thread_id AND t.turn_id=a.turn_id
      JOIN conversations c ON c.workspace_id=t.workspace_id AND c.conversation_id=t.conversation_id
      WHERE t.workspace_id=${workspace} AND t.conversation_id=${conversation}
        AND t.generation=c.generation AND a.status IN ('pending','timing_out','forwarding','uncertain') AND NOT (a.status='uncertain' AND t.status IN ('completed','failed','interrupted'))))`;
}

function mapNexusGoalRow(row: Record<string, unknown>): NexusGoalEntry {
  return {
    id: String(row.id),
    workspaceId: String(row.workspaceId),
    conversationId: String(row.conversationId),
    generation: Number(row.generation),
    objective: String(row.objective),
    status: String(row.status) as NexusGoalStatus,
    createdBy: String(row.createdBy) as NexusGoalEntry["createdBy"],
    ...(typeof row.usageResetAt === "number" ? { usageResetAt: row.usageResetAt } : {}),
    ...(typeof row.usageLimitId === "string" ? { usageLimitId: row.usageLimitId } : {}),
    ...(typeof row.minUsageRemainingPercent === "number"
      ? { minUsageRemainingPercent: Number(row.minUsageRemainingPercent) }
      : {}),
    ...(typeof row.blockedReason === "string" ? { blockedReason: String(row.blockedReason) } : {}),
    idleContinuationCount:Number(row.idleContinuationCount??0),
    ...(typeof row.continuationRequestedAt === "string" ? { continuationRequestedAt: String(row.continuationRequestedAt) } : {}),
    ...(typeof row.continuationRequestId === "string" ? { continuationRequestId: String(row.continuationRequestId) } : {}),
    ...(typeof row.continuationReason === "string" ? { continuationReason: String(row.continuationReason) } : {}),
    ...(typeof row.continuationSentAt === "string" ? { continuationSentAt: String(row.continuationSentAt) } : {}),
    ...(typeof row.continuationLastError === "string" ? { continuationLastError: String(row.continuationLastError) } : {}),
    createdAt: String(row.createdAt),
    updatedAt: String(row.updatedAt),
    ...(typeof row.completedAt === "string" ? { completedAt: String(row.completedAt) } : {}),
    ...(typeof row.cancelledAt === "string" ? { cancelledAt: String(row.cancelledAt) } : {})
  };
}

function mapNexusGoalTaskAttachmentRow(row: Record<string, unknown>): NexusGoalTaskAttachmentEntry {
  return {
    goalId: String(row.goalId),
    goalGeneration: Number(row.goalGeneration),
    taskId: String(row.taskId),
    ...(typeof row.role === "string" ? { role: String(row.role) } : {}),
    attachedAt: String(row.attachedAt),
    ...(typeof row.terminalAt === "string" ? { terminalAt: String(row.terminalAt) } : {}),
    ...(typeof row.resumeSentAt === "string" ? { resumeSentAt: String(row.resumeSentAt) } : {}),
    ...(typeof row.detachedAt === "string" ? { detachedAt: String(row.detachedAt) } : {}),
    ...(typeof row.detachReason === "string" ? { detachReason: String(row.detachReason) } : {})
  };
}

export class NexusGoalRepository {
  constructor(
    private readonly db: DatabaseSync,
    private readonly executeWithRetry: <T>(
      operation: () => T,
      operationName?: string,
      options?: { maxAttempts?: number }
    ) => T
  ) {}

  createNexusGoal(input: {
    id: string;
    workspaceId: string;
    conversationId: string;
    objective: string;
    createdBy: NexusGoalEntry["createdBy"];
    parentTaskId?:string;
    minUsageRemainingPercent?: number | null;
  }): NexusGoalEntry {
    return this.executeWithRetry(() => {
      const source=captureExecutionSource(this.db,input);
      this.db
        .prepare(
          `INSERT INTO nexus_goals
            (id, workspace_id, conversation_id, generation, objective, status, created_by, execution_source_json, min_usage_remaining_percent, created_at, updated_at)
           VALUES
            (@id, @workspaceId, @conversationId, 1, @objective, 'active', @createdBy, @sourceJson, @minUsageRemainingPercent, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
        )
        .run({
          id: input.id,
          workspaceId: input.workspaceId,
          conversationId: input.conversationId,
          objective: input.objective,
          createdBy: input.createdBy,
          sourceJson:source?JSON.stringify(source):null,
          minUsageRemainingPercent: input.minUsageRemainingPercent ?? null
        });
      const goal = this.getNexusGoalById(input.id);
      if (!goal) {
        throw new Error(`nexus goal create readback failed: ${input.id}`);
      }
      return goal;
    }, "createNexusGoal");
  }

  setNexusGoalUsageBoundary(input: { id: string; resetAt: number | null; limitId: string | null; minimumRemainingPercent?: number }): void {
    this.executeWithRetry(() => {
      const result = this.db.prepare(`UPDATE nexus_goals SET usage_reset_at = @resetAt, usage_limit_id = @limitId,
        min_usage_remaining_percent = COALESCE(@minimumRemainingPercent, min_usage_remaining_percent),
        updated_at = CURRENT_TIMESTAMP WHERE id = @id`).run({ ...input, minimumRemainingPercent: input.minimumRemainingPercent ?? null });
      if (Number(result.changes) !== 1) throw new Error("goal not found while updating quota boundary");
    }, "setNexusGoalUsageBoundary");
  }

  getNexusGoalById(id: string): NexusGoalEntry | null {
    const row = this.db
      .prepare(
        `SELECT id,
                workspace_id AS workspaceId,
                conversation_id AS conversationId,
                generation,
                objective,
                status,
                created_by AS createdBy,
                usage_reset_at AS usageResetAt,
                usage_limit_id AS usageLimitId,
                min_usage_remaining_percent AS minUsageRemainingPercent,
                blocked_reason AS blockedReason,
                idle_continuation_count AS idleContinuationCount,
                continuation_requested_at AS continuationRequestedAt,
                continuation_request_id AS continuationRequestId,
                continuation_reason AS continuationReason,
                continuation_sent_at AS continuationSentAt,
                continuation_last_error AS continuationLastError,
                created_at AS createdAt,
                updated_at AS updatedAt,
                completed_at AS completedAt,
                cancelled_at AS cancelledAt
           FROM nexus_goals
          WHERE id = ?`
      )
      .get(id) as Record<string, unknown> | undefined;
    return row ? mapNexusGoalRow(row) : null;
  }

  listUnpausedGoalConversationIds(workspaceId: string): string[] {
    const rows = this.db.prepare(
      `SELECT DISTINCT conversation_id FROM nexus_goals
       WHERE workspace_id = ? AND status IN ('active', 'waiting', 'blocked', 'usage_limited')`
    ).all(workspaceId);
    return rows.map((row) => String(row.conversation_id));
  }

  getCurrentNexusGoal(input: { workspaceId: string; conversationId: string }): NexusGoalEntry | null {
    const row = this.db
      .prepare(
        `SELECT id,
                workspace_id AS workspaceId,
                conversation_id AS conversationId,
                generation,
                objective,
                status,
                created_by AS createdBy,
                usage_reset_at AS usageResetAt,
                usage_limit_id AS usageLimitId,
                min_usage_remaining_percent AS minUsageRemainingPercent,
                blocked_reason AS blockedReason,
                idle_continuation_count AS idleContinuationCount,
                continuation_requested_at AS continuationRequestedAt,
                continuation_request_id AS continuationRequestId,
                continuation_reason AS continuationReason,
                continuation_sent_at AS continuationSentAt,
                continuation_last_error AS continuationLastError,
                created_at AS createdAt,
                updated_at AS updatedAt,
                completed_at AS completedAt,
                cancelled_at AS cancelledAt
           FROM nexus_goals
          WHERE workspace_id = @workspaceId
            AND conversation_id = @conversationId
            AND status IN ('active', 'waiting', 'paused', 'blocked', 'usage_limited')
          ORDER BY created_at DESC
          LIMIT 1`
      )
      .get(input) as Record<string, unknown> | undefined;
    return row ? mapNexusGoalRow(row) : null;
  }

  updateNexusGoalStatus(input: {
    id: string;
    status: NexusGoalStatus;
    blockedReason?: string | null;
    resetIdleBudget?:boolean;
  }): NexusGoalEntry | null {
    return this.executeWithRetry(() => {
      const result = this.db
        .prepare(
          `UPDATE nexus_goals
              SET status = @status,
                  blocked_reason = @blockedReason,
                  idle_continuation_count = CASE WHEN @resetIdleBudget THEN 0 ELSE idle_continuation_count END,
                  completed_at = CASE WHEN @status = 'complete' THEN CURRENT_TIMESTAMP ELSE completed_at END,
                  cancelled_at = CASE WHEN @status = 'cancelled' THEN CURRENT_TIMESTAMP ELSE cancelled_at END,
                  updated_at = CURRENT_TIMESTAMP
            WHERE id = @id AND (status NOT IN ('complete','cancelled') OR status=@status)
              AND (@status IN ('complete','cancelled') OR NOT EXISTS(SELECT 1 FROM conversations c
                WHERE c.workspace_id=nexus_goals.workspace_id AND c.conversation_id=nexus_goals.conversation_id
                  AND c.execution_closed_at IS NOT NULL))`
        )
        .run({
          id: input.id,
          status: input.status,
          blockedReason: input.blockedReason ?? null,
          resetIdleBudget:input.resetIdleBudget?1:0
        });
      if (Number(result.changes) === 0) {
        return null;
      }
      return this.getNexusGoalById(input.id);
    }, "updateNexusGoalStatus");
  }

  markNexusGoalContinuationRequested(input: {
    id: string;
    reason: string;
  }): NexusGoalEntry | null {
    return this.executeWithRetry(() => {
      const result = this.db
        .prepare(
          `UPDATE nexus_goals
              SET continuation_requested_at = CURRENT_TIMESTAMP,
                  continuation_request_id = @requestId,
                  continuation_reason = @reason,
                  continuation_sent_at = NULL,
                  continuation_claimed_at = NULL,
                  continuation_last_error = NULL,
                  updated_at = CURRENT_TIMESTAMP
            WHERE id = @id
              AND status = 'active'`
        )
        .run({ ...input, requestId: randomUUID() });
      if (Number(result.changes) === 0) {
        return null;
      }
      return this.getNexusGoalById(input.id);
    }, "markNexusGoalContinuationRequested");
  }

  claimNexusGoalContinuation(input: { id: string; requestId: string; token: string }): boolean {
    return this.executeWithRetry(() => {
      const result = this.db
        .prepare(
          `UPDATE nexus_goals
              SET continuation_sent_at = @token,
                  continuation_claimed_at = CURRENT_TIMESTAMP
            WHERE id = @id
              AND status = 'active'
              AND continuation_request_id = @requestId
              AND continuation_requested_at IS NOT NULL
              AND (continuation_sent_at IS NULL OR TRIM(continuation_sent_at) = ''
                   OR continuation_claimed_at <= datetime('now', '-300 seconds'))`
        )
        .run(input);
      return Number(result.changes) > 0;
    }, "claimNexusGoalContinuation", { maxAttempts: 1 });
  }

  completeNexusGoalContinuation(input: { id: string; token: string }): boolean {
    return this.executeWithRetry(() => {
      const result = this.db
        .prepare(
          `UPDATE nexus_goals
              SET continuation_sent_at = CURRENT_TIMESTAMP,
                  continuation_claimed_at = NULL,
                  continuation_last_error = NULL,
                  updated_at = CURRENT_TIMESTAMP
            WHERE id = @id
              AND continuation_sent_at = @token`
        )
        .run(input);
      return Number(result.changes) > 0;
    }, "completeNexusGoalContinuation", { maxAttempts: 1 });
  }

  releaseNexusGoalContinuation(input: { id: string; token: string; error?: string | null }): boolean {
    return this.executeWithRetry(() => {
      const result = this.db
        .prepare(
          `UPDATE nexus_goals
              SET continuation_sent_at = NULL,
                  continuation_claimed_at = NULL,
                  continuation_last_error = @error,
                  updated_at = CURRENT_TIMESTAMP
            WHERE id = @id
              AND continuation_sent_at = @token`
        )
        .run({
          id: input.id,
          token: input.token,
          error: input.error ?? null
        });
      return Number(result.changes) > 0;
    }, "releaseNexusGoalContinuation", { maxAttempts: 1 });
  }

  listNexusGoalsWithPendingContinuation(input: { limit?: number; offset?: number } = {}): NexusGoalEntry[] {
    const rows = this.db
      .prepare(
        `SELECT id,
                workspace_id AS workspaceId,
                conversation_id AS conversationId,
                generation,
                objective,
                status,
                created_by AS createdBy,
                usage_reset_at AS usageResetAt,
                usage_limit_id AS usageLimitId,
                min_usage_remaining_percent AS minUsageRemainingPercent,
                blocked_reason AS blockedReason,
                idle_continuation_count AS idleContinuationCount,
                continuation_requested_at AS continuationRequestedAt,
                continuation_request_id AS continuationRequestId,
                continuation_reason AS continuationReason,
                continuation_sent_at AS continuationSentAt,
                continuation_last_error AS continuationLastError,
                created_at AS createdAt,
                updated_at AS updatedAt,
                completed_at AS completedAt,
                cancelled_at AS cancelledAt
           FROM nexus_goals
          WHERE status = 'active'
            AND continuation_requested_at IS NOT NULL
            AND (continuation_sent_at IS NULL OR TRIM(continuation_sent_at) = ''
                 OR continuation_claimed_at <= datetime('now', '-300 seconds'))
            AND ${runtimeInputReadySql("nexus_goals.workspace_id","nexus_goals.conversation_id","'legacy:goal'","'goal:'||nexus_goals.id||':'||nexus_goals.generation||':request:'||nexus_goals.continuation_request_id")}
            AND ${approvalReadySql("nexus_goals.workspace_id","nexus_goals.conversation_id","'goal:'||nexus_goals.id||':'||nexus_goals.generation||':request:'||nexus_goals.continuation_request_id")}
          ORDER BY continuation_requested_at ASC, id ASC
          LIMIT ? OFFSET ?`
      )
      .all(Math.max(1, input.limit ?? 50), Math.max(0, input.offset ?? 0)) as Array<Record<string, unknown>>;
    return rows.map(mapNexusGoalRow);
  }

  attachTaskToCurrentNexusGoal(input: {
    workspaceId: string;
    conversationId: string;
    taskId: string;
    role?: string | null;
  }): NexusGoalTaskAttachmentEntry | null {
    return this.executeWithRetry(() => {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const goalRow = this.db
          .prepare(
            `SELECT id,
                    generation,
                    status
               FROM nexus_goals
              WHERE workspace_id = @workspaceId
                AND conversation_id = @conversationId
                AND status IN ('active', 'waiting')
              ORDER BY created_at DESC
              LIMIT 1`
          )
          .get({
            workspaceId: input.workspaceId,
            conversationId: input.conversationId
          }) as Record<string, unknown> | undefined;
        if (!goalRow) {
          this.db.exec("COMMIT");
          return null;
        }
        const attached = this.db
          .prepare(
            `INSERT OR IGNORE INTO nexus_goal_task_attachments
              (goal_id, goal_generation, task_id, role, attached_at)
             VALUES
              (@goalId, @goalGeneration, @taskId, @role, CURRENT_TIMESTAMP)`
          )
          .run({
            goalId: String(goalRow.id),
            goalGeneration: Number(goalRow.generation),
            taskId: input.taskId,
            role: input.role ?? null
          });
        if (attached.changes === 1 && goalRow.status === "active") {
          // The Task now owns the next wake-up. Retire only an unaccepted
          // automatic request, including an old poller's lease, in this
          // transaction. Explicit requests and accepted receipts survive.
          this.db.prepare(`UPDATE nexus_goals
              SET continuation_requested_at = NULL, continuation_request_id = NULL,
                  continuation_reason = NULL, continuation_sent_at = NULL,
                  continuation_claimed_at = NULL, continuation_last_error = NULL
            WHERE id = ? AND continuation_reason IN ('assistant_final','turn_completed')
              AND (continuation_sent_at IS NULL OR continuation_claimed_at IS NOT NULL)
              AND NOT EXISTS (
                SELECT 1 FROM conversation_send_requests r
                 WHERE r.workspace_id = nexus_goals.workspace_id
                   AND r.conversation_id = nexus_goals.conversation_id
                   AND r.actor_id = 'legacy:goal' AND r.status = 'accepted'
                   AND r.request_id = 'goal:' || nexus_goals.id || ':' || nexus_goals.generation
                                    || ':request:' || nexus_goals.continuation_request_id
              )`).run(String(goalRow.id));
          this.db
            .prepare(
              `UPDATE nexus_goals
                  SET status = 'waiting',
                      updated_at = CURRENT_TIMESTAMP
                WHERE id = ?`
            )
            .run(String(goalRow.id));
        }
        this.db.exec("COMMIT");
        return this.getNexusGoalTaskAttachment(input.taskId);
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    }, "attachTaskToCurrentNexusGoal");
  }

  getNexusGoalTaskAttachment(taskId: string): NexusGoalTaskAttachmentEntry | null {
    const row = this.db
      .prepare(
        `SELECT goal_id AS goalId,
                goal_generation AS goalGeneration,
                task_id AS taskId,
                role,
                attached_at AS attachedAt,
                terminal_at AS terminalAt,
                resume_sent_at AS resumeSentAt,
                detached_at AS detachedAt,
                detach_reason AS detachReason
           FROM nexus_goal_task_attachments
          WHERE task_id = ?
          ORDER BY attached_at DESC
          LIMIT 1`
      )
      .get(taskId) as Record<string, unknown> | undefined;
    return row ? mapNexusGoalTaskAttachmentRow(row) : null;
  }

  markNexusGoalTaskTerminal(taskId: string): NexusGoalTaskAttachmentEntry | null {
    return this.executeWithRetry(() => {
      this.db.exec("BEGIN IMMEDIATE");
      try{
        const changed=this.db.prepare(`UPDATE nexus_goal_task_attachments
          SET terminal_at=CURRENT_TIMESTAMP WHERE task_id=? AND terminal_at IS NULL
          AND EXISTS(SELECT 1 FROM tasks t WHERE t.id=nexus_goal_task_attachments.task_id AND t.status IN ('succeeded','failed'))`).run(taskId);
        const attachment=this.getNexusGoalTaskAttachment(taskId);
        if(changed.changes===1&&attachment&&!attachment.detachedAt){
          this.db.prepare(`UPDATE nexus_goals SET idle_continuation_count=0
            WHERE id=? AND generation=? AND status IN ('active','waiting','paused')
              AND EXISTS(SELECT 1 FROM tasks t WHERE t.id=? AND t.status IN ('succeeded','failed'))`)
            .run(attachment.goalId,attachment.goalGeneration,taskId);
        }
        this.db.exec("COMMIT");
        return attachment;
      }catch(error){this.db.exec("ROLLBACK");throw error;}
    }, "markNexusGoalTaskTerminal");
  }

  countUnfinishedNexusGoalTasks(input: { goalId: string; goalGeneration: number }): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count
           FROM nexus_goal_task_attachments AS a
           JOIN tasks AS t ON t.id = a.task_id
          WHERE a.goal_id = @goalId
            AND a.goal_generation = @goalGeneration
            AND a.detached_at IS NULL
            AND t.status IN ('queued', 'running')`
      )
      .get(input) as Record<string, unknown> | undefined;
    return Number(row?.count ?? 0);
  }

  claimNexusGoalTaskResume(input: { taskId: string; token: string }): boolean {
    return this.executeWithRetry(() => {
      const result = this.db
        .prepare(
          `UPDATE nexus_goal_task_attachments
              SET resume_sent_at = @token,
                  resume_claimed_at = CURRENT_TIMESTAMP
            WHERE task_id = @taskId
              AND terminal_at IS NOT NULL
              AND (resume_sent_at IS NULL OR TRIM(resume_sent_at) = ''
                   OR resume_claimed_at <= datetime('now', '-300 seconds'))`
        )
        .run(input);
      return Number(result.changes) > 0;
    }, "claimNexusGoalTaskResume", { maxAttempts: 1 });
  }

  completeNexusGoalTaskResume(input: { taskId: string; token: string }): boolean {
    return this.executeWithRetry(() => {
      const result = this.db
        .prepare(
          `UPDATE nexus_goal_task_attachments
              SET resume_sent_at = CURRENT_TIMESTAMP,
                  resume_claimed_at = NULL
            WHERE task_id = @taskId
              AND resume_sent_at = @token`
        )
        .run(input);
      return Number(result.changes) > 0;
    }, "completeNexusGoalTaskResume", { maxAttempts: 1 });
  }

  releaseNexusGoalTaskResume(input: { taskId: string; token: string }): boolean {
    return this.executeWithRetry(() => {
      const result = this.db
        .prepare(
          `UPDATE nexus_goal_task_attachments
              SET resume_sent_at = NULL,
                  resume_claimed_at = NULL
            WHERE task_id = @taskId
              AND resume_sent_at = @token`
        )
        .run(input);
      return Number(result.changes) > 0;
    }, "releaseNexusGoalTaskResume", { maxAttempts: 1 });
  }

  listNexusGoalTaskAttachmentsMissingTerminalMark(input: { limit?: number; offset?: number } = {}): NexusGoalTaskAttachmentEntry[] {
    const rows = this.db
      .prepare(
        `SELECT a.goal_id AS goalId,
                a.goal_generation AS goalGeneration,
                a.task_id AS taskId,
                a.role,
                a.attached_at AS attachedAt,
                a.terminal_at AS terminalAt,
                a.resume_sent_at AS resumeSentAt,
                a.detached_at AS detachedAt,
                a.detach_reason AS detachReason
           FROM nexus_goal_task_attachments AS a
           JOIN tasks AS t
             ON t.id = a.task_id
          WHERE a.terminal_at IS NULL
            AND a.detached_at IS NULL
            AND t.status IN ('succeeded', 'failed')
          ORDER BY t.updated_at ASC, a.attached_at ASC, a.task_id ASC
          LIMIT ? OFFSET ?`
      )
      .all(Math.max(1, input.limit ?? 50), Math.max(0, input.offset ?? 0)) as Array<Record<string, unknown>>;
    return rows.map(mapNexusGoalTaskAttachmentRow);
  }

  listNexusGoalTaskAttachments(input: {
    goalId: string;
    limit?: number;
  }): NexusGoalTaskAttachmentEntry[] {
    const rows = this.db
      .prepare(
        `SELECT goal_id AS goalId,
                goal_generation AS goalGeneration,
                task_id AS taskId,
                role,
                attached_at AS attachedAt,
                terminal_at AS terminalAt,
                resume_sent_at AS resumeSentAt,
                detached_at AS detachedAt,
                detach_reason AS detachReason
           FROM nexus_goal_task_attachments
          WHERE goal_id = ?
          ORDER BY attached_at ASC
          LIMIT ?`
      )
      .all(input.goalId, Math.max(1, input.limit ?? 100)) as Array<Record<string, unknown>>;
    return rows.map(mapNexusGoalTaskAttachmentRow);
  }

  getOldestUnsentTerminalNexusGoalTask(input: { goalId: string }): NexusGoalTaskAttachmentEntry | null {
    const row = this.db
      .prepare(
        `SELECT goal_id AS goalId,
                goal_generation AS goalGeneration,
                task_id AS taskId,
                role,
                attached_at AS attachedAt,
                terminal_at AS terminalAt,
                resume_sent_at AS resumeSentAt,
                detached_at AS detachedAt,
                detach_reason AS detachReason
           FROM nexus_goal_task_attachments
          WHERE goal_id = ?
            AND terminal_at IS NOT NULL
            AND (resume_sent_at IS NULL OR TRIM(resume_sent_at) = ''
                 OR resume_claimed_at <= datetime('now', '-300 seconds'))
            AND detached_at IS NULL
          ORDER BY terminal_at ASC
          LIMIT 1`
      )
      .get(input.goalId) as Record<string, unknown> | undefined;
    return row ? mapNexusGoalTaskAttachmentRow(row) : null;
  }

  listNexusGoalTaskContinuationsReady(input: { limit?: number; offset?: number } = {}): NexusGoalTaskAttachmentEntry[] {
    const rows = this.db
      .prepare(
        `SELECT a.goal_id AS goalId,
                a.goal_generation AS goalGeneration,
                a.task_id AS taskId,
                a.role,
                a.attached_at AS attachedAt,
                a.terminal_at AS terminalAt,
                a.resume_sent_at AS resumeSentAt,
                a.detached_at AS detachedAt,
                a.detach_reason AS detachReason
           FROM nexus_goal_task_attachments AS a
           JOIN nexus_goals AS g
             ON g.id = a.goal_id
            AND g.generation = a.goal_generation
          WHERE g.status = 'active'
            AND a.terminal_at IS NOT NULL
            AND (a.resume_sent_at IS NULL OR TRIM(a.resume_sent_at) = ''
                 OR a.resume_claimed_at <= datetime('now', '-300 seconds'))
            AND a.detached_at IS NULL
            AND NOT EXISTS (
              SELECT 1
                FROM nexus_goal_task_attachments AS pending
                JOIN tasks AS t ON t.id = pending.task_id
               WHERE pending.goal_id = a.goal_id
                 AND pending.goal_generation = a.goal_generation
                 AND pending.detached_at IS NULL
                 AND t.status IN ('queued', 'running')
            )
            AND ${runtimeInputReadySql("g.workspace_id","g.conversation_id","'legacy:goal'","'goal:'||g.id||':'||g.generation||':task:'||a.task_id")}
            AND ${approvalReadySql("g.workspace_id","g.conversation_id","'goal:'||g.id||':'||g.generation||':task:'||a.task_id")}
          ORDER BY a.terminal_at ASC, a.task_id ASC
          LIMIT ? OFFSET ?`
      )
      .all(Math.max(1, input.limit ?? 50), Math.max(0, input.offset ?? 0)) as Array<Record<string, unknown>>;
    return rows.map(mapNexusGoalTaskAttachmentRow);
  }
}
