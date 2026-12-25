import type {DatabaseSync} from "node:sqlite";

/** SQL expressions are internal column names or bound parameters, never user input.
 * Keep the recovery fence shared by canonical sends and retry selectors. */
export function recoveryRequiredSql(workspace:string,conversation:string):string {
  return `EXISTS(SELECT 1 FROM conversations c WHERE c.workspace_id=${workspace} AND c.conversation_id=${conversation} AND (
    c.execution_closed_at IS NOT NULL OR c.native_session_unavailable=1 OR EXISTS(SELECT 1 FROM conversation_send_requests r WHERE r.workspace_id=c.workspace_id AND r.conversation_id=c.conversation_id
      AND r.generation=c.generation AND r.status='uncertain')
    OR EXISTS(SELECT 1 FROM conversation_turns t WHERE t.workspace_id=c.workspace_id AND t.conversation_id=c.conversation_id
      AND t.generation=c.generation AND t.status='unknown')
    OR EXISTS(SELECT 1 FROM conversation_question_progress q WHERE q.workspace_id=c.workspace_id AND q.conversation_id=c.conversation_id
      AND q.generation=c.generation AND q.status='uncertain')
    OR EXISTS(SELECT 1 FROM pending_approvals a JOIN conversation_turns t ON t.workspace_id=a.workspace_id
      AND t.backend_kind=a.backend_kind AND t.backend_session_id=a.thread_id AND t.turn_id=a.turn_id
      WHERE t.workspace_id=c.workspace_id AND t.conversation_id=c.conversation_id AND t.generation=c.generation AND a.status='uncertain' AND t.status NOT IN ('completed','failed','interrupted'))))`;
}

/** A Bot Thread stays in Activity only while it needs the operator: an open or
 * unconfirmed interaction, or an unsettled recovery state. `thread` is the outer
 * conversations alias and must not be r, t, q or a. */
export function botThreadAttentionSql(thread:string):string {
  const owns=(row:string)=>`${row}.workspace_id=${thread}.workspace_id AND ${row}.conversation_id=${thread}.conversation_id AND ${row}.generation=${thread}.generation`;
  return `(${thread}.execution_closed_at IS NULL AND (${thread}.native_session_unavailable=1
    OR EXISTS(SELECT 1 FROM conversation_send_requests r WHERE ${owns("r")} AND r.status='uncertain')
    OR EXISTS(SELECT 1 FROM conversation_turns t WHERE ${owns("t")} AND t.status='unknown')
    OR EXISTS(SELECT 1 FROM conversation_question_progress q WHERE ${owns("q")} AND q.status IN ('open','uncertain'))
    OR EXISTS(SELECT 1 FROM pending_approvals a JOIN conversation_turns t ON t.workspace_id=a.workspace_id
      AND t.backend_kind=a.backend_kind AND t.backend_session_id=a.thread_id AND t.turn_id=a.turn_id
      WHERE ${owns("t")} AND a.status IN ('pending','uncertain'))))`;
}

/** An accepted receipt may be settled without native admission, even during recovery. */
export function runtimeInputReadySql(workspace:string,conversation:string,actor:string,request:string):string {
  return `(NOT ${recoveryRequiredSql(workspace,conversation)}
    OR EXISTS(SELECT 1 FROM conversation_send_requests receipt
      WHERE receipt.workspace_id=${workspace} AND receipt.conversation_id=${conversation}
        AND receipt.actor_id=${actor} AND receipt.request_id=${request} AND receipt.status='accepted'
        AND receipt.backend_kind IS NOT NULL AND receipt.backend_session_id IS NOT NULL
        AND receipt.turn_id IS NOT NULL AND receipt.mode IS NOT NULL))`;
}

/** Durable work that prevents a Thread from becoming quiescent or archivable.
 * This is not a provider observation: callers requiring native idle must
 * additionally observe the actual backend sessions. */
export function hasPendingThreadWork(db:DatabaseSync,workspaceId:string,conversationId:string):boolean{
  return Boolean(db.prepare(`
      SELECT 1 FROM conversation_send_requests r JOIN conversations c
        ON c.workspace_id = r.workspace_id AND c.conversation_id = r.conversation_id
        WHERE r.workspace_id = @workspaceId AND r.conversation_id = @conversationId
          AND (r.status = 'reserved' OR (r.status = 'uncertain' AND r.generation = c.generation AND c.execution_closed_at IS NULL))
      UNION ALL
      SELECT 1 FROM conversation_turns t JOIN conversations c
        ON c.workspace_id = t.workspace_id AND c.conversation_id = t.conversation_id
        WHERE t.workspace_id = @workspaceId AND t.conversation_id = @conversationId
          AND (t.status = 'running' OR (t.status = 'unknown' AND t.generation = c.generation AND c.execution_closed_at IS NULL))
      UNION ALL
      SELECT 1 FROM conversation_question_progress q JOIN conversations c
        ON c.workspace_id=q.workspace_id AND c.conversation_id=q.conversation_id
        WHERE q.workspace_id=@workspaceId AND q.conversation_id=@conversationId AND q.generation=c.generation
          AND (q.status='forwarding' OR (c.execution_closed_at IS NULL AND q.status IN ('open','uncertain')))
      UNION ALL
      SELECT 1 FROM pending_approvals a JOIN conversation_turns t ON t.workspace_id=a.workspace_id AND t.backend_kind=a.backend_kind AND t.backend_session_id=a.thread_id AND t.turn_id=a.turn_id
        JOIN conversations c ON c.workspace_id=t.workspace_id AND c.conversation_id=t.conversation_id
        WHERE t.workspace_id=@workspaceId AND t.conversation_id=@conversationId AND t.generation=c.generation AND (a.status IN ('timing_out','forwarding') OR (c.execution_closed_at IS NULL AND a.status IN ('pending','uncertain') AND NOT (a.status='uncertain' AND t.status IN ('completed','failed','interrupted'))))
      UNION ALL
      SELECT 1 FROM conversation_queue_items
        WHERE workspace_id=@workspaceId AND conversation_id=@conversationId AND status IN ('queued','dispatching','failed','uncertain')
      UNION ALL
      SELECT 1 FROM nexus_goals
        WHERE workspace_id = @workspaceId AND conversation_id = @conversationId
          AND status NOT IN ('complete', 'cancelled')
      UNION ALL
      SELECT 1 FROM tasks
        WHERE workspace_id = @workspaceId AND conversation_id = @conversationId
          AND (status IN ('queued', 'running') OR (notified_finished_at IS NULL AND finish_notification_abandoned_at IS NULL)
            OR finished_notification_claimed_at IS NOT NULL
            OR (started_at IS NOT NULL AND notified_started_at IS NULL)
            OR started_notification_claimed_at IS NOT NULL)
      LIMIT 1
    `).get({workspaceId,conversationId}));
}
