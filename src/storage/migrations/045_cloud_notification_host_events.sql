-- Host, goal, queue and interruption notifications, captured in the same
-- transaction as their source state, plus local bookkeeping for usage alerts.

-- Turns the user stopped on purpose are not reported as interruptions.
CREATE TABLE user_turn_aborts (
  workspace_id TEXT NOT NULL,
  backend_kind TEXT NOT NULL,
  backend_session_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(workspace_id,backend_kind,backend_session_id,turn_id)
);

CREATE TABLE usage_alert_state (
  backend_kind TEXT PRIMARY KEY,
  level TEXT NOT NULL CHECK(level IN ('ok','low','exhausted'))
);

CREATE TRIGGER cloud_notification_turn_interrupted AFTER UPDATE OF status ON conversation_turns
WHEN OLD.status IN ('running','unknown') AND NEW.status='interrupted' AND EXISTS(SELECT 1 FROM cloud_notification_state)
  AND NOT EXISTS(SELECT 1 FROM user_turn_aborts a WHERE a.workspace_id=NEW.workspace_id AND a.backend_kind=NEW.backend_kind
    AND a.backend_session_id=NEW.backend_session_id AND a.turn_id=NEW.turn_id)
BEGIN
  INSERT OR IGNORE INTO cloud_notification_outbox(event_identity,event_type,target_id,occurred_at,project_name,thread_name)
  SELECT json_array('turn-interrupted',NEW.workspace_id,NEW.backend_kind,NEW.backend_session_id,NEW.turn_id),'turn.interrupted',c.conversation_id,CAST(unixepoch('subsec')*1000 AS INTEGER),
    CASE WHEN (SELECT include_context FROM cloud_notification_state WHERE singleton=1)=1 THEN substr((SELECT p.name FROM projects p WHERE p.workspace_id=c.workspace_id AND p.id=(SELECT b.project_id FROM conversation_project_bindings b WHERE b.workspace_id=c.workspace_id AND b.conversation_id=c.conversation_id)),1,512) END,
    CASE WHEN (SELECT include_context FROM cloud_notification_state WHERE singleton=1)=1 THEN substr(c.title,1,512) END
  FROM conversations c WHERE c.workspace_id=NEW.workspace_id AND c.conversation_id=NEW.conversation_id AND c.generation=NEW.generation AND c.execution_closed_at IS NULL;
END;

CREATE TRIGGER cloud_notification_queue_paused AFTER UPDATE OF paused ON conversation_queues
WHEN OLD.paused=0 AND NEW.paused=1 AND EXISTS(SELECT 1 FROM cloud_notification_state)
  AND COALESCE(NEW.pause_reason,'') NOT IN ('user','conversation_execution_closed')
  AND EXISTS(SELECT 1 FROM conversation_queue_items i WHERE i.workspace_id=NEW.workspace_id AND i.conversation_id=NEW.conversation_id AND i.status IN ('queued','failed','uncertain'))
  AND NOT (NEW.pause_reason='turn_interrupted' AND EXISTS(
    SELECT 1 FROM (SELECT backend_kind,backend_session_id,turn_id FROM conversation_turns t
      WHERE t.workspace_id=NEW.workspace_id AND t.conversation_id=NEW.conversation_id ORDER BY t.rowid DESC LIMIT 1) latest
    JOIN user_turn_aborts a ON a.workspace_id=NEW.workspace_id AND a.backend_kind=latest.backend_kind
      AND a.backend_session_id=latest.backend_session_id AND a.turn_id=latest.turn_id))
BEGIN
  INSERT OR IGNORE INTO cloud_notification_outbox(event_identity,event_type,target_id,occurred_at,project_name,thread_name)
  SELECT json_array('queue',NEW.workspace_id,NEW.conversation_id,unixepoch('subsec')),'queue.paused',c.conversation_id,CAST(unixepoch('subsec')*1000 AS INTEGER),
    CASE WHEN (SELECT include_context FROM cloud_notification_state WHERE singleton=1)=1 THEN substr((SELECT p.name FROM projects p WHERE p.workspace_id=c.workspace_id AND p.id=(SELECT b.project_id FROM conversation_project_bindings b WHERE b.workspace_id=c.workspace_id AND b.conversation_id=c.conversation_id)),1,512) END,
    CASE WHEN (SELECT include_context FROM cloud_notification_state WHERE singleton=1)=1 THEN substr(c.title,1,512) END
  FROM conversations c WHERE c.workspace_id=NEW.workspace_id AND c.conversation_id=NEW.conversation_id;
END;

CREATE TRIGGER cloud_notification_goal AFTER UPDATE OF status ON nexus_goals
WHEN OLD.status<>NEW.status AND NEW.status IN ('complete','blocked','usage_limited') AND EXISTS(SELECT 1 FROM cloud_notification_state)
BEGIN
  INSERT OR IGNORE INTO cloud_notification_outbox(event_identity,event_type,target_id,occurred_at,project_name,thread_name)
  SELECT json_array('goal',NEW.id,NEW.status,unixepoch('subsec')),CASE NEW.status WHEN 'complete' THEN 'goal.completed' ELSE 'goal.stopped' END,c.conversation_id,CAST(unixepoch('subsec')*1000 AS INTEGER),
    CASE WHEN (SELECT include_context FROM cloud_notification_state WHERE singleton=1)=1 THEN substr((SELECT p.name FROM projects p WHERE p.workspace_id=c.workspace_id AND p.id=(SELECT b.project_id FROM conversation_project_bindings b WHERE b.workspace_id=c.workspace_id AND b.conversation_id=c.conversation_id)),1,512) END,
    CASE WHEN (SELECT include_context FROM cloud_notification_state WHERE singleton=1)=1 THEN substr(c.title,1,512) END
  FROM conversations c WHERE c.workspace_id=NEW.workspace_id AND c.conversation_id=NEW.conversation_id;
END;

-- An interrupted or unconfirmed run also disables its Automation.
CREATE TRIGGER cloud_notification_automation_stopped AFTER UPDATE OF state ON cron_runs
WHEN OLD.state IN ('preparing','dispatching') AND NEW.state IN ('interrupted','uncertain') AND EXISTS(SELECT 1 FROM cloud_notification_state)
BEGIN
  INSERT OR IGNORE INTO cloud_notification_outbox(event_identity,event_type,target_id,occurred_at,project_name,automation_name)
  VALUES(json_array('automation-stopped',NEW.id),'automation.stopped',NEW.id,CAST(unixepoch('subsec')*1000 AS INTEGER),
    CASE WHEN (SELECT include_context FROM cloud_notification_state WHERE singleton=1)=1 THEN substr((SELECT p.name FROM projects p WHERE p.workspace_id=NEW.workspace_id AND p.id=NEW.project_id),1,512) END,
    CASE WHEN (SELECT include_context FROM cloud_notification_state WHERE singleton=1)=1 THEN substr(NEW.job_name,1,512) END);
END;

CREATE TRIGGER cloud_notification_host AFTER INSERT ON event_log
WHEN NEW.source='system' AND NEW.event_type IN ('system.started','system.restart_mobile_failed','system.update_failed','system.restart_runtime_expired')
  AND EXISTS(SELECT 1 FROM cloud_notification_state)
BEGIN
  INSERT OR IGNORE INTO cloud_notification_outbox(event_identity,event_type,target_id,occurred_at)
  SELECT json_array('host',COALESCE(json_extract(NEW.payload_json,'$.requestId'),NEW.id),event_type),event_type,'host',CAST(unixepoch('subsec')*1000 AS INTEGER)
  FROM (SELECT CASE
      WHEN NEW.event_type='system.restart_mobile_failed' THEN 'host.restart_failed'
      WHEN NEW.event_type='system.update_failed' THEN 'host.update_failed'
      WHEN NEW.event_type='system.restart_runtime_expired' THEN CASE WHEN json_extract(NEW.payload_json,'$.operationKind')='update' THEN 'host.update_failed' ELSE 'host.restart_failed' END
      WHEN json_extract(NEW.payload_json,'$.outcome')='completed' THEN CASE WHEN json_extract(NEW.payload_json,'$.operationKind')='update' THEN 'host.update_completed' ELSE 'host.restart_completed' END
      WHEN json_extract(NEW.payload_json,'$.outcome')='interrupted' THEN CASE WHEN json_extract(NEW.payload_json,'$.operationKind')='update' THEN 'host.update_failed' ELSE 'host.restart_failed' END
      ELSE 'host.started' END AS event_type);
END;

CREATE TRIGGER cloud_notification_backend_start AFTER INSERT ON event_log
WHEN NEW.source='system' AND NEW.event_type='app_server.start_failed' AND EXISTS(SELECT 1 FROM cloud_notification_state)
BEGIN
  INSERT OR IGNORE INTO cloud_notification_outbox(event_identity,event_type,target_id,occurred_at)
  VALUES(json_array('backend-start',NEW.id),'backend.unavailable','codex',CAST(unixepoch('subsec')*1000 AS INTEGER));
END;
