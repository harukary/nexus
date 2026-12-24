-- Opt-in is tied to the existing enrollment scope. Capture names at event time.
ALTER TABLE cloud_notification_state ADD COLUMN include_context INTEGER NOT NULL DEFAULT 0 CHECK(include_context IN (0,1));
ALTER TABLE cloud_notification_outbox ADD COLUMN project_name TEXT;
ALTER TABLE cloud_notification_outbox ADD COLUMN thread_name TEXT;
ALTER TABLE cloud_notification_outbox ADD COLUMN automation_name TEXT;

DROP TRIGGER cloud_notification_turn;
DROP TRIGGER cloud_notification_question;
DROP TRIGGER cloud_notification_approval;
DROP TRIGGER cloud_notification_task;
DROP TRIGGER cloud_notification_automation_dispatch;

CREATE TRIGGER cloud_notification_turn AFTER UPDATE OF status ON conversation_turns
WHEN OLD.status IN ('running','unknown') AND NEW.status IN ('completed','failed')
  AND EXISTS(SELECT 1 FROM cloud_notification_state)
BEGIN
  INSERT OR IGNORE INTO cloud_notification_outbox(event_identity,event_type,target_id,occurred_at,project_name,thread_name,automation_name)
  SELECT json_array('turn',NEW.workspace_id,NEW.backend_kind,NEW.backend_session_id,NEW.turn_id),
    CASE WHEN r.id IS NULL THEN 'turn.' ELSE 'automation.' END || NEW.status,
    COALESCE(r.id,NEW.conversation_id),CAST(unixepoch('subsec')*1000 AS INTEGER),
    CASE WHEN (SELECT include_context FROM cloud_notification_state WHERE singleton=1)=1 THEN substr((SELECT p.name FROM projects p WHERE p.workspace_id=NEW.workspace_id AND p.id=CASE WHEN r.id IS NOT NULL THEN r.project_id ELSE (SELECT b.project_id FROM conversation_project_bindings b WHERE b.workspace_id=NEW.workspace_id AND b.conversation_id=NEW.conversation_id) END),1,512) END,
    CASE WHEN (SELECT include_context FROM cloud_notification_state WHERE singleton=1)=1 THEN substr(c.title,1,512) END,
    CASE WHEN (SELECT include_context FROM cloud_notification_state WHERE singleton=1)=1 THEN substr(r.job_name,1,512) END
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
  INSERT OR IGNORE INTO cloud_notification_outbox(event_identity,event_type,target_id,occurred_at,project_name,thread_name,automation_name)
  SELECT json_array('question',NEW.workspace_id,NEW.conversation_id,NEW.backend_kind,NEW.backend_session_id,NEW.request_id),
    'question.requested',NEW.conversation_id,CAST(unixepoch('subsec')*1000 AS INTEGER),
    CASE WHEN (SELECT include_context FROM cloud_notification_state WHERE singleton=1)=1 THEN substr((SELECT p.name FROM projects p WHERE p.workspace_id=NEW.workspace_id AND p.id=(SELECT b.project_id FROM conversation_project_bindings b WHERE b.workspace_id=NEW.workspace_id AND b.conversation_id=NEW.conversation_id)),1,512) END,
    CASE WHEN (SELECT include_context FROM cloud_notification_state WHERE singleton=1)=1 THEN substr(c.title,1,512) END,
    NULL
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
  INSERT OR IGNORE INTO cloud_notification_outbox(event_identity,event_type,target_id,occurred_at,project_name,thread_name,automation_name)
  SELECT json_array('approval',a.request_key),'approval.requested',NEW.conversation_id,
    CAST(unixepoch(a.created_at)*1000 AS INTEGER),
    CASE WHEN (SELECT include_context FROM cloud_notification_state WHERE singleton=1)=1 THEN substr((SELECT p.name FROM projects p WHERE p.workspace_id=NEW.workspace_id AND p.id=(SELECT b.project_id FROM conversation_project_bindings b WHERE b.workspace_id=NEW.workspace_id AND b.conversation_id=NEW.conversation_id)),1,512) END,
    CASE WHEN (SELECT include_context FROM cloud_notification_state WHERE singleton=1)=1 THEN substr(c.title,1,512) END,
    NULL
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
  INSERT OR IGNORE INTO cloud_notification_outbox(event_identity,event_type,target_id,occurred_at,project_name,thread_name,automation_name)
  SELECT json_array('task',NEW.id),
    CASE WHEN r.id IS NULL THEN 'task.' ELSE 'automation.' END ||
      CASE NEW.status WHEN 'succeeded' THEN 'completed' ELSE 'failed' END,
    COALESCE(r.id,NEW.id),CAST(unixepoch('subsec')*1000 AS INTEGER),
    CASE WHEN (SELECT include_context FROM cloud_notification_state WHERE singleton=1)=1 THEN substr((SELECT p.name FROM projects p WHERE p.workspace_id=NEW.workspace_id AND p.id=CASE WHEN r.id IS NOT NULL THEN r.project_id WHEN NEW.execution_source_json IS NOT NULL THEN json_extract(NEW.execution_source_json,'$.workTarget.projectId') ELSE (SELECT b.project_id FROM conversation_project_bindings b WHERE b.workspace_id=NEW.workspace_id AND b.conversation_id=NEW.conversation_id) END),1,512) END,
    CASE WHEN (SELECT include_context FROM cloud_notification_state WHERE singleton=1)=1 THEN substr((SELECT c.title FROM conversations c WHERE c.workspace_id=NEW.workspace_id AND c.conversation_id=CASE WHEN r.id IS NOT NULL THEN r.conversation_id ELSE NEW.conversation_id END),1,512) END,
    CASE WHEN (SELECT include_context FROM cloud_notification_state WHERE singleton=1)=1 THEN substr(r.job_name,1,512) END
  FROM (SELECT 1) x LEFT JOIN cron_runs r ON r.id=NEW.automation_run_id AND r.workspace_id=NEW.workspace_id AND r.action_kind='command';
END;


CREATE TRIGGER cloud_notification_automation_dispatch AFTER UPDATE OF state ON cron_runs
WHEN OLD.state IN ('queued','preparing','dispatching') AND NEW.state='failed'
  AND NEW.turn_id IS NULL AND NEW.task_id IS NULL
  AND EXISTS(SELECT 1 FROM cloud_notification_state)
BEGIN
  INSERT OR IGNORE INTO cloud_notification_outbox(event_identity,event_type,target_id,occurred_at,project_name,thread_name,automation_name)
  VALUES(json_array('automation-dispatch',NEW.id),'automation.failed',NEW.id,CAST(unixepoch('subsec')*1000 AS INTEGER),
    CASE WHEN (SELECT include_context FROM cloud_notification_state WHERE singleton=1)=1 THEN substr((SELECT p.name FROM projects p WHERE p.workspace_id=NEW.workspace_id AND p.id=NEW.project_id),1,512) END,
    CASE WHEN (SELECT include_context FROM cloud_notification_state WHERE singleton=1)=1 THEN substr((SELECT c.title FROM conversations c WHERE c.workspace_id=NEW.workspace_id AND c.conversation_id=NEW.conversation_id),1,512) END,
    CASE WHEN (SELECT include_context FROM cloud_notification_state WHERE singleton=1)=1 THEN substr(NEW.job_name,1,512) END);
END;
