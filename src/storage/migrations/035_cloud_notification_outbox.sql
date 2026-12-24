-- Only an explicitly enrolled Host captures new events. The same SQLite
-- transaction commits the source state and its bounded notification outbox.
CREATE TABLE cloud_notification_state (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  scope_hash TEXT NOT NULL
);
CREATE TABLE cloud_notification_outbox (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_identity TEXT NOT NULL UNIQUE,
  event_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  occurred_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0
);
CREATE TRIGGER cloud_outbox_bound AFTER INSERT ON cloud_notification_outbox
BEGIN
  DELETE FROM cloud_notification_outbox WHERE seq <= NEW.seq - 1000;
END;

CREATE TRIGGER cloud_notification_turn AFTER UPDATE OF status ON conversation_turns
WHEN OLD.status IN ('running','unknown') AND NEW.status IN ('completed','failed')
  AND EXISTS(SELECT 1 FROM cloud_notification_state)
BEGIN
  INSERT OR IGNORE INTO cloud_notification_outbox(event_identity,event_type,target_id,occurred_at)
  SELECT json_array('turn',NEW.workspace_id,NEW.backend_kind,NEW.backend_session_id,NEW.turn_id),
    CASE WHEN r.id IS NULL THEN 'turn.' ELSE 'automation.' END || NEW.status,
    COALESCE(r.id,NEW.conversation_id),CAST(unixepoch('subsec')*1000 AS INTEGER)
  FROM conversations c
  LEFT JOIN cron_runs r ON r.id=(
    SELECT i.automation_run_id FROM conversation_inputs i
    WHERE i.workspace_id=NEW.workspace_id AND i.conversation_id=NEW.conversation_id
      AND i.generation=NEW.generation AND i.backend_kind=NEW.backend_kind
      AND i.backend_session_id=NEW.backend_session_id AND i.turn_id=NEW.turn_id
      AND i.origin='cron' AND i.mode='start' AND i.automation_run_id IS NOT NULL
    ORDER BY i.id LIMIT 1
  ) AND r.workspace_id=NEW.workspace_id
  WHERE c.workspace_id=NEW.workspace_id AND c.conversation_id=NEW.conversation_id AND c.generation=NEW.generation;
END;

CREATE TRIGGER cloud_notification_question AFTER INSERT ON conversation_question_progress
WHEN NEW.status='open' AND EXISTS(SELECT 1 FROM cloud_notification_state)
BEGIN
  INSERT OR IGNORE INTO cloud_notification_outbox(event_identity,event_type,target_id,occurred_at)
  SELECT json_array('question',NEW.workspace_id,NEW.conversation_id,NEW.backend_kind,NEW.backend_session_id,NEW.request_id),
    'question.requested',NEW.conversation_id,CAST(unixepoch('subsec')*1000 AS INTEGER)
  FROM conversations c
  WHERE c.workspace_id=NEW.workspace_id AND c.conversation_id=NEW.conversation_id AND c.generation=NEW.generation;
END;

-- Reuse the canonical approval-history projection: this also covers an
-- approval arriving before the native turn is known, without guessing ownership.
CREATE TRIGGER cloud_notification_approval AFTER INSERT ON conversation_events
WHEN NEW.event_type='interaction.opened' AND EXISTS(SELECT 1 FROM cloud_notification_state)
  AND json_extract(NEW.payload_json,'$.kind')='approval'
  AND json_extract(NEW.payload_json,'$.status')='pending'
BEGIN
  INSERT OR IGNORE INTO cloud_notification_outbox(event_identity,event_type,target_id,occurred_at)
  SELECT json_array('approval',a.request_key),'approval.requested',NEW.conversation_id,
    CAST(unixepoch(a.created_at)*1000 AS INTEGER)
  FROM pending_approvals a JOIN conversation_turns t
    ON t.workspace_id=a.workspace_id AND t.backend_kind=a.backend_kind
    AND t.backend_session_id=a.thread_id AND t.turn_id=a.turn_id
  JOIN conversations c ON c.workspace_id=t.workspace_id AND c.conversation_id=t.conversation_id AND c.generation=t.generation
  WHERE a.request_key=json_extract(NEW.payload_json,'$.requestId') AND a.status='pending'
    AND t.workspace_id=NEW.workspace_id AND t.conversation_id=NEW.conversation_id;
END;

CREATE TRIGGER cloud_notification_task AFTER UPDATE OF status ON tasks
WHEN OLD.status IN ('queued','running') AND NEW.status IN ('succeeded','failed')
  AND EXISTS(SELECT 1 FROM cloud_notification_state)
BEGIN
  INSERT OR IGNORE INTO cloud_notification_outbox(event_identity,event_type,target_id,occurred_at)
  SELECT json_array('task',NEW.id),
    CASE WHEN r.id IS NULL THEN 'task.' ELSE 'automation.' END ||
      CASE NEW.status WHEN 'succeeded' THEN 'completed' ELSE 'failed' END,
    COALESCE(r.id,NEW.id),CAST(unixepoch('subsec')*1000 AS INTEGER)
  FROM (SELECT 1) x LEFT JOIN cron_runs r ON r.id=NEW.automation_run_id AND r.workspace_id=NEW.workspace_id AND r.action_kind='command';
END;

CREATE TRIGGER cloud_notification_automation_dispatch AFTER UPDATE OF state ON cron_runs
WHEN OLD.state IN ('queued','preparing','dispatching') AND NEW.state='failed'
  AND NEW.turn_id IS NULL AND NEW.task_id IS NULL
  AND EXISTS(SELECT 1 FROM cloud_notification_state)
BEGIN
  INSERT OR IGNORE INTO cloud_notification_outbox(event_identity,event_type,target_id,occurred_at)
  VALUES(json_array('automation-dispatch',NEW.id),'automation.failed',NEW.id,CAST(unixepoch('subsec')*1000 AS INTEGER));
END;
