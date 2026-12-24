import type { DatabaseSync } from "node:sqlite";

import type { ApprovalMethod } from "../approval/types.js";
import type { BackendKind } from "../backends/port.js";
import type { PendingApprovalEntry } from "./types.js";

export class PendingApprovalRepository {
  constructor(private readonly db: DatabaseSync) {}

  addPendingApproval(params: {
    requestKey: string;
    workspaceId: string;
    threadId: string;
    turnId: string;
    backendKind: BackendKind;
    method: ApprovalMethod;
    payloadJson: string;
  }): boolean {
    const result = this.db
      .prepare(
        `INSERT INTO pending_approvals
           (
             request_key,
             workspace_id,
             thread_id,
             turn_id,
             backend_kind,
             method,
             payload_json,
             status,
             created_at,
             status_updated_at,
             attempt_count,
             last_attempted_at,
             last_error_code,
             last_error_message
           )
         VALUES
           (
             @requestKey,
             @workspaceId,
             @threadId,
             @turnId,
             @backendKind,
             @method,
             @payloadJson,
             'pending',
             CURRENT_TIMESTAMP,
             CURRENT_TIMESTAMP,
             0,
             NULL,
             NULL,
             NULL
           )
         ON CONFLICT(request_key) DO NOTHING`
      )
      .run(params);
    return result.changes > 0;
  }

  hasDeclinedApprovalInSameTurn(params: {
    workspaceId: string;
    threadId: string;
    turnId: string;
    method: ApprovalMethod;
  }): boolean {
    const row = this.db
      .prepare(
        `SELECT request_key
         FROM pending_approvals
         WHERE workspace_id = @workspaceId
           AND thread_id = @threadId
           AND turn_id = @turnId
           AND method = @method
           AND status = 'declined'
         LIMIT 1`
      )
      .get(params) as Record<string, unknown> | undefined;
    return row !== undefined;
  }

  hasPendingApproval(requestKey: string): boolean {
    const row = this.db
      .prepare(
        `SELECT request_key
         FROM pending_approvals
         WHERE request_key = ? AND status = 'pending'`
      )
      .get(requestKey) as Record<string, unknown> | undefined;
    return row !== undefined;
  }

  resolveApproval(requestKey: string, status: "accepted" | "declined" | "expired" | "orphaned"): boolean {
    const result = this.db
      .prepare(
        `UPDATE pending_approvals
         SET status = ?, status_updated_at = CURRENT_TIMESTAMP, resolved_at = CURRENT_TIMESTAMP
         WHERE request_key = ? AND status IN ('pending', 'timing_out')`
      )
      .run(status, requestKey);
    return result.changes > 0;
  }

  beginApprovalForwarding(requestKey: string, decision: "accept" | "decline"): boolean {
    return this.db.prepare(
      `UPDATE pending_approvals
       SET status = 'forwarding', attempted_decision = @decision, status_updated_at = CURRENT_TIMESTAMP
       WHERE request_key = @requestKey AND status = 'pending'`
    ).run({decision, requestKey}).changes > 0;
  }

  finishApprovalForwarding(requestKey: string, status: "accepted" | "declined" | "orphaned" | "uncertain"): boolean {
    return this.db.prepare(
      `UPDATE pending_approvals
       SET status = @status, status_updated_at = CURRENT_TIMESTAMP,
           resolved_at = CASE WHEN @status = 'uncertain' THEN NULL ELSE CURRENT_TIMESTAMP END
       WHERE request_key = @requestKey AND status = 'forwarding'
         AND (@status NOT IN ('accepted','declined') OR attempted_decision = CASE @status WHEN 'accepted' THEN 'accept' ELSE 'decline' END)`
    ).run({status, requestKey}).changes > 0;
  }

  confirmApprovalReceipt(input:{workspaceId:string;backendKind:BackendKind;threadId:string;turnId:string;requestId:string;decision:"accept"|"decline";observed?:true}):boolean {
    // Resolve only the recorded decision for the exact current-generation turn.
    return this.db.prepare(`UPDATE pending_approvals AS a
      SET status=@status,attempted_decision=@decision,status_updated_at=CURRENT_TIMESTAMP,resolved_at=CURRENT_TIMESTAMP,
        last_error_code=NULL,last_error_message=NULL
      WHERE request_key=@requestId AND workspace_id=@workspaceId AND backend_kind=@backendKind
        AND thread_id=@threadId AND turn_id=@turnId
        AND (attempted_decision=@decision AND status IN ('forwarding','uncertain','timing_out')
          OR @observed=1 AND status='pending')
        AND EXISTS(SELECT 1 FROM conversation_turns t JOIN conversations c
          ON c.workspace_id=t.workspace_id AND c.conversation_id=t.conversation_id AND c.generation=t.generation
          WHERE t.workspace_id=a.workspace_id AND t.backend_kind=a.backend_kind AND t.backend_session_id=a.thread_id AND t.turn_id=a.turn_id)`)
      .run({workspaceId:input.workspaceId,backendKind:input.backendKind,threadId:input.threadId,turnId:input.turnId,
        requestId:input.requestId,decision:input.decision,observed:input.observed?1:0,status:input.decision==="accept"?"accepted":"declined"}).changes===1;
  }

  markInterruptedApprovalSubmissionsUncertain(workspaceId: string): number {
    // Called only during startup, before accepting requests. Age alone cannot prove a send stopped.
    return Number(this.db.prepare(
      `UPDATE pending_approvals SET status = 'uncertain', status_updated_at = CURRENT_TIMESTAMP,
        last_error_code = 'approval_submission_interrupted'
       WHERE workspace_id = ? AND status IN ('forwarding','timing_out')`
    ).run(workspaceId).changes);
  }

  getApprovalByRequestKey(requestKey: string): PendingApprovalEntry | null {
    const row = this.db
      .prepare(
        `SELECT request_key AS requestKey,
                workspace_id AS workspaceId,
                thread_id AS threadId,
                turn_id AS turnId,
                backend_kind AS backendKind,
                method,
                payload_json AS payloadJson,
                status,
                attempted_decision AS attemptedDecision,
                created_at AS createdAt,
                status_updated_at AS statusUpdatedAt,
                attempt_count AS attemptCount,
                last_attempted_at AS lastAttemptedAt,
                last_error_code AS lastErrorCode,
                last_error_message AS lastErrorMessage,
                resolved_at AS resolvedAt
         FROM pending_approvals
         WHERE request_key = ?`
      )
      .get(requestKey) as Record<string, unknown> | undefined;
    return row ? this.mapPendingApproval(row) : null;
  }

  listPendingApprovals(limit: number): PendingApprovalEntry[] {
    const rows = this.db
      .prepare(
        `SELECT request_key AS requestKey,
                workspace_id AS workspaceId,
                thread_id AS threadId,
                turn_id AS turnId,
                backend_kind AS backendKind,
                method,
                payload_json AS payloadJson,
                status,
                attempted_decision AS attemptedDecision,
                created_at AS createdAt,
                status_updated_at AS statusUpdatedAt,
                attempt_count AS attemptCount,
                last_attempted_at AS lastAttemptedAt,
                last_error_code AS lastErrorCode,
                last_error_message AS lastErrorMessage,
                resolved_at AS resolvedAt
         FROM pending_approvals
         WHERE status = 'pending'
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .all(limit) as Array<Record<string, unknown>>;

    return rows.map((row) => this.mapPendingApproval(row));
  }

  hasActivePendingApprovalForThread(input: {
    threadId: string;
    backendKind?: BackendKind;
  }): boolean {
    const whereParts = [
      "thread_id = @threadId",
      "status IN ('pending', 'timing_out', 'forwarding', 'uncertain')"
    ];
    if (input.backendKind) {
      whereParts.push("backend_kind = @backendKind");
    }
    const row = this.db
      .prepare(
        `SELECT request_key
         FROM pending_approvals
         WHERE ${whereParts.join(" AND ")}
         LIMIT 1`
      )
      .get({
        threadId: input.threadId,
        backendKind: input.backendKind ?? null
      }) as Record<string, unknown> | undefined;
    return row !== undefined;
  }

  countPendingApprovalsByStatus(status: PendingApprovalEntry["status"]): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM pending_approvals
         WHERE status = ?`
      )
      .get(status) as Record<string, unknown> | undefined;
    return row ? Number(row.cnt) : 0;
  }

  private mapPendingApproval(row: Record<string, unknown>): PendingApprovalEntry {
    return {
      requestKey: String(row.requestKey),
      workspaceId: String(row.workspaceId),
      threadId: String(row.threadId),
      turnId: String(row.turnId),
      backendKind: String(row.backendKind) as BackendKind,
      method: row.method as PendingApprovalEntry["method"],
      payloadJson: String(row.payloadJson),
      status: row.status as PendingApprovalEntry["status"],
      ...(row.attemptedDecision === "accept" || row.attemptedDecision === "decline" ? { attemptedDecision: row.attemptedDecision } : {}),
      createdAt: String(row.createdAt),
      statusUpdatedAt: String(row.statusUpdatedAt),
      attemptCount: Number(row.attemptCount ?? 0),
      ...(row.lastAttemptedAt ? { lastAttemptedAt: String(row.lastAttemptedAt) } : {}),
      ...(row.lastErrorCode ? { lastErrorCode: String(row.lastErrorCode) } : {}),
      ...(row.lastErrorMessage ? { lastErrorMessage: String(row.lastErrorMessage) } : {}),
      ...(row.resolvedAt ? { resolvedAt: String(row.resolvedAt) } : {})
    };
  }
}
