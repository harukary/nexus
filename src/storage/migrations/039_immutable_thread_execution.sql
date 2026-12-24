-- Freeze pre-existing execution identities without rewriting history.
ALTER TABLE conversations ADD COLUMN execution_closed_at TEXT;
ALTER TABLE tasks ADD COLUMN finish_notification_abandoned_at TEXT;
ALTER TABLE tasks ADD COLUMN finish_notification_abandon_reason TEXT;

CREATE TRIGGER conversation_execution_generation_immutable
BEFORE UPDATE OF generation ON conversations WHEN NEW.generation<>OLD.generation
BEGIN
  SELECT RAISE(ABORT,'conversation_execution_generation_immutable');
END;

-- Execution closure is irreversible even if the Thread is unarchived.
CREATE TRIGGER conversation_execution_closed_immutable
BEFORE UPDATE OF execution_closed_at ON conversations
WHEN OLD.execution_closed_at IS NOT NULL AND NEW.execution_closed_at IS NOT OLD.execution_closed_at
BEGIN
  SELECT RAISE(ABORT,'conversation_execution_closed');
END;

-- Retire pending entries of historical execution contexts. Their input,
-- artifacts, request identity and any native receipt remain stored.
UPDATE conversation_queues AS q SET paused=1,pause_reason='historical_context_retired',revision=revision+1
WHERE EXISTS(SELECT 1 FROM conversation_queue_items i JOIN conversations c USING(workspace_id,conversation_id)
  WHERE i.workspace_id=q.workspace_id AND i.conversation_id=q.conversation_id
    AND i.generation<>c.generation AND i.status IN ('queued','dispatching','failed','uncertain'));
UPDATE conversation_queue_items AS i SET status='removed',error_code='historical_context_retired',
  revision=revision+1,updated_at=CURRENT_TIMESTAMP
WHERE status IN ('queued','dispatching','failed','uncertain')
  AND EXISTS(SELECT 1 FROM conversations c WHERE c.workspace_id=i.workspace_id AND c.conversation_id=i.conversation_id
    AND c.generation<>i.generation);

-- Late native requests retain evidence but cannot acquire new forwarding
-- authority after irreversible execution closure.
CREATE TRIGGER approval_closed_thread_insert AFTER INSERT ON pending_approvals
WHEN NEW.status='pending'
BEGIN
  UPDATE pending_approvals SET status='orphaned',resolved_at=CURRENT_TIMESTAMP,status_updated_at=CURRENT_TIMESTAMP
  WHERE request_key=NEW.request_key AND EXISTS(
    SELECT 1 FROM conversations c WHERE c.workspace_id=NEW.workspace_id AND c.execution_closed_at IS NOT NULL
      AND (EXISTS(SELECT 1 FROM conversation_turns t WHERE t.workspace_id=c.workspace_id AND t.conversation_id=c.conversation_id
        AND t.backend_kind=NEW.backend_kind AND t.backend_session_id=NEW.thread_id AND t.turn_id=NEW.turn_id)
      OR EXISTS(SELECT 1 FROM conversation_backend_sessions b WHERE b.workspace_id=c.workspace_id AND b.conversation_id=c.conversation_id
        AND b.backend_kind=NEW.backend_kind AND b.backend_session_id=NEW.thread_id)));
END;

CREATE TRIGGER approval_closed_thread_forward BEFORE UPDATE OF status ON pending_approvals
WHEN NEW.status IN ('forwarding','timing_out') AND OLD.status='pending'
 AND EXISTS(SELECT 1 FROM conversations c WHERE c.workspace_id=NEW.workspace_id AND c.execution_closed_at IS NOT NULL
   AND (EXISTS(SELECT 1 FROM conversation_turns t WHERE t.workspace_id=c.workspace_id AND t.conversation_id=c.conversation_id
     AND t.backend_kind=NEW.backend_kind AND t.backend_session_id=NEW.thread_id AND t.turn_id=NEW.turn_id)
   OR EXISTS(SELECT 1 FROM conversation_backend_sessions b WHERE b.workspace_id=c.workspace_id AND b.conversation_id=c.conversation_id
     AND b.backend_kind=NEW.backend_kind AND b.backend_session_id=NEW.thread_id)))
BEGIN
  SELECT RAISE(IGNORE);
END;

-- A previous Reset could leave an obsolete uncertain Task receipt retrying forever.
UPDATE tasks AS t
SET finish_notification_abandoned_at=CURRENT_TIMESTAMP,
    finish_notification_abandon_reason='historical_context_retired',
    notified_finished_at=NULL,finished_notification_claimed_at=NULL,
    updated_at=CURRENT_TIMESTAMP
WHERE t.status IN ('succeeded','failed')
  AND (t.notified_finished_at IS NULL OR t.finished_notification_claimed_at IS NOT NULL)
  AND EXISTS(
    SELECT 1 FROM conversation_send_requests r JOIN conversations c
      ON c.workspace_id=r.workspace_id AND c.conversation_id=r.conversation_id
    WHERE r.workspace_id=t.workspace_id AND r.conversation_id=t.conversation_id
      AND r.actor_id='legacy:task' AND r.request_id='task:'||t.id||':finished'
      AND r.status='uncertain' AND r.generation<>c.generation
  );

-- Old Reset could remove the last worker capable of continuing a waiting Goal.
UPDATE nexus_goals AS g
SET status='paused',blocked_reason='historical_context_retired',updated_at=CURRENT_TIMESTAMP
WHERE g.status='waiting'
  AND EXISTS(SELECT 1 FROM nexus_goal_task_attachments a
    WHERE a.goal_id=g.id AND a.goal_generation=g.generation
      AND a.detached_at IS NOT NULL AND a.detach_reason='parent_generation_changed')
  AND NOT EXISTS(SELECT 1 FROM nexus_goal_task_attachments a JOIN tasks t ON t.id=a.task_id
    WHERE a.goal_id=g.id AND a.goal_generation=g.generation AND a.detached_at IS NULL
      AND (t.status IN ('queued','running') OR a.terminal_at IS NULL OR a.resume_sent_at IS NULL OR a.resume_claimed_at IS NOT NULL));
