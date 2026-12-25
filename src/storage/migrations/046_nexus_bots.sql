-- Nexus Bots: persistent agents with a Home Thread, checks, wakes and asks.
CREATE TABLE bots (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  icon TEXT,
  is_leader INTEGER NOT NULL DEFAULT 0 CHECK(is_leader IN (0,1)),
  status TEXT NOT NULL CHECK(status IN ('provisioning','active','deleted')),
  create_request_id TEXT,
  home_conversation_id TEXT,
  -- Context carried from a replaced Home into the first input of the new one.
  home_seed_json TEXT CHECK(home_seed_json IS NULL OR json_valid(home_seed_json)),
  project_ids_json TEXT CHECK(project_ids_json IS NULL OR json_valid(project_ids_json)),
  daily_wake_limit INTEGER NOT NULL DEFAULT 12 CHECK(daily_wake_limit>=0),
  paused_at TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX idx_bots_leader ON bots(workspace_id) WHERE is_leader=1 AND status<>'deleted';
CREATE UNIQUE INDEX idx_bots_slug ON bots(workspace_id,slug) WHERE status<>'deleted';
CREATE UNIQUE INDEX idx_bots_create_request ON bots(workspace_id,create_request_id) WHERE create_request_id IS NOT NULL;

ALTER TABLE conversations ADD COLUMN bot_id TEXT;
ALTER TABLE conversations ADD COLUMN bot_role TEXT CHECK(bot_role IS NULL OR bot_role IN ('home','work'));
CREATE INDEX idx_conversations_bot ON conversations(workspace_id,bot_id,bot_role);

CREATE TABLE bot_checks (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  automation_id TEXT,
  name TEXT NOT NULL,
  mechanical_rule_json TEXT CHECK(mechanical_rule_json IS NULL OR json_valid(mechanical_rule_json)),
  decision_rules TEXT,
  last_observation_hash TEXT,
  last_observation_text TEXT,
  last_checked_at TEXT,
  last_status TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_bot_checks_bot ON bot_checks(bot_id);

CREATE TABLE bot_wakes (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  reason TEXT NOT NULL,
  source_key TEXT NOT NULL,
  payload_json TEXT CHECK(payload_json IS NULL OR json_valid(payload_json)),
  batch_id TEXT,
  batch_prompt TEXT,
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','claimed','dispatching','accepted','uncertain','cancelled')),
  send_request_id TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(bot_id,source_key)
);
CREATE INDEX idx_bot_wakes_state ON bot_wakes(bot_id,state,created_at);

CREATE TABLE bot_asks (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  thread_id TEXT,
  text TEXT NOT NULL,
  options_json TEXT CHECK(options_json IS NULL OR json_valid(options_json)),
  scope TEXT NOT NULL CHECK(scope IN ('once','rule_candidate')),
  answer_json TEXT CHECK(answer_json IS NULL OR json_valid(answer_json)),
  answered_at TEXT,
  delivered_to_home_at TEXT,
  expires_at TEXT,
  state TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_bot_asks_state ON bot_asks(bot_id,state,created_at);

-- Routine completions of Bot work Threads are not pushed. Failures, approvals
-- and questions still notify.
DROP TRIGGER cloud_notification_turn;
CREATE TRIGGER cloud_notification_turn AFTER UPDATE OF status ON conversation_turns
WHEN OLD.status IN ('running','unknown') AND NEW.status IN ('completed','failed')
  AND EXISTS(SELECT 1 FROM cloud_notification_state)
  AND NOT (NEW.status='completed' AND EXISTS(SELECT 1 FROM conversations b
    WHERE b.workspace_id=NEW.workspace_id AND b.conversation_id=NEW.conversation_id AND b.bot_role='work'))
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
