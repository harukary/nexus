-- A Home Thread carries its Bot's name, which notifications show.
UPDATE conversations SET attr_revision=attr_revision+1,
  title=(SELECT b.name FROM bots b WHERE b.workspace_id=conversations.workspace_id AND b.home_conversation_id=conversations.conversation_id)
WHERE bot_role='home' AND EXISTS(SELECT 1 FROM bots b WHERE b.workspace_id=conversations.workspace_id
  AND b.home_conversation_id=conversations.conversation_id AND b.name IS NOT conversations.title);

-- A completed Home turn that only a wake started is not pushed: the Bot reports
-- what matters with an explicit notice. Turns the operator joined still notify.
DROP TRIGGER cloud_notification_turn;
CREATE TRIGGER cloud_notification_turn AFTER UPDATE OF status ON conversation_turns
WHEN OLD.status IN ('running','unknown') AND NEW.status IN ('completed','failed')
  AND EXISTS(SELECT 1 FROM cloud_notification_state)
  AND NOT (NEW.status='completed' AND EXISTS(SELECT 1 FROM conversations b
    WHERE b.workspace_id=NEW.workspace_id AND b.conversation_id=NEW.conversation_id AND b.bot_role='work'))
  AND NOT (NEW.status='completed' AND EXISTS(SELECT 1 FROM conversations b
    JOIN conversation_send_requests q ON q.workspace_id=b.workspace_id AND q.conversation_id=b.conversation_id
    WHERE b.workspace_id=NEW.workspace_id AND b.conversation_id=NEW.conversation_id AND b.bot_role='home'
      AND q.backend_kind=NEW.backend_kind AND q.backend_session_id=NEW.backend_session_id AND q.turn_id=NEW.turn_id
    GROUP BY b.conversation_id HAVING MIN(q.actor_id='bot-wake:' || b.bot_id)=1))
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
