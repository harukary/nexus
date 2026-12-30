-- Bots report in ordinary Home replies. Pin, mute and the read position belong to
-- the person reading, so changing them never bumps a Bot's revision.
ALTER TABLE bots ADD COLUMN pinned_at TEXT;
ALTER TABLE bots ADD COLUMN muted_at TEXT;
-- Newest Home timeline message the person has read. NULL falls back to seen_at.
ALTER TABLE bots ADD COLUMN last_read_message_id INTEGER;
-- A <no_reply/> in a Bot Home: kept in history, but not unread, previewed or pushed.
ALTER TABLE conversation_messages ADD COLUMN silent INTEGER NOT NULL DEFAULT 0 CHECK(silent IN (0,1));

-- A completed Home turn that only a wake started is now pushed when it replied,
-- unless it also raised a question, which carries its own push. Silent turns and
-- muted Bots push nothing.
DROP TRIGGER cloud_notification_turn;
CREATE TRIGGER cloud_notification_turn AFTER UPDATE OF status ON conversation_turns
WHEN OLD.status IN ('running','unknown') AND NEW.status IN ('completed','failed')
  AND EXISTS(SELECT 1 FROM cloud_notification_state)
  AND NOT (NEW.status='completed' AND EXISTS(SELECT 1 FROM conversations b
    WHERE b.workspace_id=NEW.workspace_id AND b.conversation_id=NEW.conversation_id AND b.bot_role='work'))
  AND NOT EXISTS(SELECT 1 FROM conversations c JOIN bots o ON o.id=c.bot_id AND o.workspace_id=c.workspace_id
    WHERE c.workspace_id=NEW.workspace_id AND c.conversation_id=NEW.conversation_id AND c.bot_role='home'
      AND o.muted_at IS NOT NULL)
  AND NOT (NEW.status='completed'
    AND EXISTS(SELECT 1 FROM conversation_messages m WHERE m.workspace_id=NEW.workspace_id
      AND m.conversation_id=NEW.conversation_id AND m.turn_id=NEW.turn_id AND m.backend_kind=NEW.backend_kind
      AND m.backend_session_id=NEW.backend_session_id AND m.silent=1)
    AND NOT EXISTS(SELECT 1 FROM conversation_messages m WHERE m.workspace_id=NEW.workspace_id
      AND m.conversation_id=NEW.conversation_id AND m.turn_id=NEW.turn_id AND m.backend_kind=NEW.backend_kind
      AND m.backend_session_id=NEW.backend_session_id AND m.direction='outbound' AND m.kind='assistant'
      AND m.phase='final' AND m.silent=0))
  AND NOT (NEW.status='completed' AND EXISTS(SELECT 1 FROM conversations b
    JOIN conversation_send_requests q ON q.workspace_id=b.workspace_id AND q.conversation_id=b.conversation_id
    WHERE b.workspace_id=NEW.workspace_id AND b.conversation_id=NEW.conversation_id AND b.bot_role='home'
      AND q.backend_kind=NEW.backend_kind AND q.backend_session_id=NEW.backend_session_id AND q.turn_id=NEW.turn_id
    GROUP BY b.conversation_id HAVING MIN(q.actor_id='bot-wake:' || b.bot_id)=1
      AND (NOT EXISTS(SELECT 1 FROM conversation_messages m WHERE m.workspace_id=NEW.workspace_id
          AND m.conversation_id=NEW.conversation_id AND m.turn_id=NEW.turn_id AND m.backend_kind=NEW.backend_kind
          AND m.backend_session_id=NEW.backend_session_id AND m.direction='outbound' AND m.kind='assistant'
          AND m.phase='final' AND m.silent=0)
        OR EXISTS(SELECT 1 FROM bot_notices n WHERE n.bot_id=b.bot_id AND n.kind='ask' AND n.turn_id=NEW.turn_id))))
BEGIN
  INSERT OR IGNORE INTO cloud_notification_outbox(event_identity,event_type,target_id,occurred_at,project_name,thread_name,automation_name)
  SELECT json_array('turn',NEW.workspace_id,NEW.backend_kind,NEW.backend_session_id,NEW.turn_id),
    CASE WHEN r.id IS NULL THEN 'turn.' ELSE 'automation.' END || NEW.status,
    -- A wake reply targets the Bot itself, which survives a Home reset.
    COALESCE(r.id,
      CASE WHEN NEW.status='completed' AND c.bot_role='home' AND (SELECT MIN(s.actor_id='bot-wake:' || c.bot_id)
        FROM conversation_send_requests s WHERE s.workspace_id=NEW.workspace_id AND s.conversation_id=NEW.conversation_id
          AND s.backend_kind=NEW.backend_kind AND s.backend_session_id=NEW.backend_session_id AND s.turn_id=NEW.turn_id)=1
      THEN c.bot_id END,
      NEW.conversation_id),
    CAST(unixepoch('subsec')*1000 AS INTEGER),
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

DROP TRIGGER cloud_notification_turn_interrupted;
CREATE TRIGGER cloud_notification_turn_interrupted AFTER UPDATE OF status ON conversation_turns
WHEN OLD.status IN ('running','unknown') AND NEW.status='interrupted' AND EXISTS(SELECT 1 FROM cloud_notification_state)
  AND NOT EXISTS(SELECT 1 FROM user_turn_aborts a WHERE a.workspace_id=NEW.workspace_id AND a.backend_kind=NEW.backend_kind
    AND a.backend_session_id=NEW.backend_session_id AND a.turn_id=NEW.turn_id)
  AND NOT EXISTS(SELECT 1 FROM conversations c JOIN bots o ON o.id=c.bot_id AND o.workspace_id=c.workspace_id
    WHERE c.workspace_id=NEW.workspace_id AND c.conversation_id=NEW.conversation_id AND c.bot_role='home'
      AND o.muted_at IS NOT NULL)
BEGIN
  INSERT OR IGNORE INTO cloud_notification_outbox(event_identity,event_type,target_id,occurred_at,project_name,thread_name)
  SELECT json_array('turn-interrupted',NEW.workspace_id,NEW.backend_kind,NEW.backend_session_id,NEW.turn_id),'turn.interrupted',c.conversation_id,CAST(unixepoch('subsec')*1000 AS INTEGER),
    CASE WHEN (SELECT include_context FROM cloud_notification_state WHERE singleton=1)=1 THEN substr((SELECT p.name FROM projects p WHERE p.workspace_id=c.workspace_id AND p.id=(SELECT b.project_id FROM conversation_project_bindings b WHERE b.workspace_id=c.workspace_id AND b.conversation_id=c.conversation_id)),1,512) END,
    CASE WHEN (SELECT include_context FROM cloud_notification_state WHERE singleton=1)=1 THEN substr(c.title,1,512) END
  FROM conversations c WHERE c.workspace_id=NEW.workspace_id AND c.conversation_id=NEW.conversation_id AND c.generation=NEW.generation AND c.execution_closed_at IS NULL;
END;
