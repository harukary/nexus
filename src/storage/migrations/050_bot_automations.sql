-- Unify Nexus Bots onto the canonical Automation engine.
-- Remove legacy bot_checks / bot_events / bot_decisions tables and action.kind='bot' jobs,
-- add target_kind='bot', probe change hash, unresponsive tracking, disabled_by, and ask topic_key.

DROP TABLE IF EXISTS bot_checks;
DROP TABLE IF EXISTS bot_events;
DROP TABLE IF EXISTS bot_decisions;

CREATE TEMP TABLE automation_idle_before_bot AS
  SELECT * FROM automation_idle_candidates
  WHERE job_id IN (
    SELECT id FROM cron_jobs WHERE COALESCE(json_extract(action_options_json,'$.kind'),'agent') <> 'bot'
  );
DROP TABLE automation_idle_candidates;

CREATE TABLE cron_jobs_new (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  trigger_json TEXT NOT NULL CHECK(json_valid(trigger_json) AND json_extract(trigger_json,'$.kind') IN ('schedule','event')),
  workspace_id TEXT NOT NULL,
  conversation_id TEXT,
  bot_id TEXT,
  target_kind TEXT NOT NULL CHECK(target_kind IN ('conversation','dedicated','new_each_run','bot')),
  message TEXT NOT NULL,
  delete_after_run INTEGER NOT NULL CHECK(delete_after_run IN (0,1)),
  running INTEGER NOT NULL CHECK(running IN (0,1)),
  next_run_at_ms INTEGER,
  last_run_at_ms INTEGER,
  last_status TEXT CHECK(last_status IN ('ok','error','skipped')),
  last_error TEXT,
  last_duration_ms INTEGER,
  last_probe_hash TEXT,
  unanswered_runs INTEGER NOT NULL DEFAULT 0 CHECK(unanswered_runs >= 0),
  disabled_by TEXT CHECK(disabled_by IS NULL OR disabled_by IN ('operator','bot','unresponsive')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  probe_json TEXT,
  condition_json TEXT,
  action_options_json TEXT,
  CHECK (
    (target_kind='new_each_run' AND conversation_id IS NULL AND bot_id IS NULL)
    OR (target_kind IN ('conversation','dedicated') AND conversation_id IS NOT NULL AND length(conversation_id)>0 AND bot_id IS NULL)
    OR (target_kind='bot' AND conversation_id IS NULL AND bot_id IS NOT NULL AND length(bot_id)>0)
  ),
  CHECK(json_extract(trigger_json,'$.kind')!='event' OR (next_run_at_ms IS NULL AND delete_after_run=0))
);
INSERT INTO cron_jobs_new(
  id,name,enabled,trigger_json,workspace_id,conversation_id,bot_id,target_kind,message,delete_after_run,
  running,next_run_at_ms,last_run_at_ms,last_status,last_error,last_duration_ms,
  last_probe_hash,unanswered_runs,disabled_by,created_at,updated_at,probe_json,condition_json,action_options_json
)
SELECT id,name,enabled,trigger_json,workspace_id,conversation_id,NULL,target_kind,message,delete_after_run,
  running,next_run_at_ms,last_run_at_ms,last_status,last_error,last_duration_ms,
  NULL,0,NULL,created_at,updated_at,probe_json,condition_json,action_options_json
FROM cron_jobs
WHERE COALESCE(json_extract(action_options_json,'$.kind'),'agent') <> 'bot';
DROP TABLE cron_jobs;
ALTER TABLE cron_jobs_new RENAME TO cron_jobs;
CREATE INDEX cron_jobs_conversation ON cron_jobs(workspace_id,conversation_id);
CREATE INDEX cron_jobs_bot ON cron_jobs(workspace_id,bot_id) WHERE bot_id IS NOT NULL;
CREATE INDEX idx_automation_events ON cron_jobs(workspace_id,json_extract(trigger_json,'$.event'))
  WHERE enabled=1 AND json_extract(trigger_json,'$.kind')='event';

DROP TRIGGER cloud_notification_turn;
DROP TRIGGER cloud_notification_task;
DROP TRIGGER cloud_notification_automation_dispatch;
DROP TRIGGER cloud_notification_automation_stopped;

CREATE TEMP TABLE old_cron_run_sequence AS SELECT seq FROM sqlite_sequence WHERE name='cron_runs';
CREATE TABLE cron_runs_new (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  workspace_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  job_name TEXT NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN ('scheduled','manual','event')),
  target_kind TEXT NOT NULL CHECK(target_kind IN ('conversation','dedicated','new_each_run','bot')),
  scheduled_for_ms INTEGER,
  started_at_ms INTEGER NOT NULL,
  finished_at_ms INTEGER,
  state TEXT NOT NULL CHECK(state IN ('queued','preparing','dispatching','accepted','skipped','failed','uncertain','interrupted')),
  reason_code TEXT,
  conversation_id TEXT,
  request_key TEXT NOT NULL UNIQUE,
  generation INTEGER,
  backend_kind TEXT CHECK(backend_kind IN ('codex','claude','opencode','antigravity')),
  backend_session_id TEXT,
  turn_id TEXT,
  project_id TEXT,
  action_kind TEXT NOT NULL DEFAULT 'agent' CHECK(action_kind IN ('agent','command')),
  task_id TEXT,
  definition_revision TEXT,
  definition_json TEXT,
  trigger_identity TEXT,
  queued_at_ms INTEGER,
  event_json TEXT CHECK(event_json IS NULL OR json_valid(event_json)),
  manual_request_hash TEXT,
  CHECK((state IN ('queued','preparing','dispatching') AND finished_at_ms IS NULL) OR
        (state NOT IN ('queued','preparing','dispatching') AND finished_at_ms IS NOT NULL))
);
INSERT INTO cron_runs_new(seq,id,workspace_id,job_id,job_name,mode,target_kind,scheduled_for_ms,started_at_ms,finished_at_ms,state,
  reason_code,conversation_id,request_key,generation,backend_kind,backend_session_id,turn_id,project_id,action_kind,task_id,
  definition_revision,definition_json,trigger_identity,queued_at_ms,event_json,manual_request_hash)
SELECT seq,id,workspace_id,job_id,job_name,mode,target_kind,scheduled_for_ms,started_at_ms,finished_at_ms,state,
  reason_code,conversation_id,request_key,generation,backend_kind,backend_session_id,turn_id,project_id,action_kind,task_id,
  definition_revision,definition_json,trigger_identity,queued_at_ms,event_json,manual_request_hash
FROM cron_runs;
DROP TABLE cron_runs;
ALTER TABLE cron_runs_new RENAME TO cron_runs;
INSERT INTO sqlite_sequence(name,seq) SELECT 'cron_runs',seq FROM old_cron_run_sequence WHERE NOT EXISTS(SELECT 1 FROM sqlite_sequence WHERE name='cron_runs');
UPDATE sqlite_sequence SET seq=MAX(seq,COALESCE((SELECT seq FROM old_cron_run_sequence),0)) WHERE name='cron_runs';
DROP TABLE old_cron_run_sequence;
CREATE UNIQUE INDEX idx_cron_run_active ON cron_runs(job_id) WHERE state IN ('preparing','dispatching');
CREATE INDEX idx_cron_run_workspace_seq ON cron_runs(workspace_id,seq DESC);
CREATE INDEX idx_cron_run_job_seq ON cron_runs(workspace_id,job_id,seq DESC);
CREATE INDEX idx_cron_run_pending_workspace ON cron_runs(workspace_id,seq) WHERE state IN ('preparing','dispatching','queued');
CREATE INDEX idx_cron_run_native_turn ON cron_runs(workspace_id,backend_kind,backend_session_id,turn_id) WHERE state='accepted';
CREATE INDEX idx_cron_run_retention ON cron_runs(finished_at_ms) WHERE finished_at_ms IS NOT NULL;
CREATE UNIQUE INDEX idx_cron_run_task ON cron_runs(workspace_id,task_id) WHERE task_id IS NOT NULL;
CREATE UNIQUE INDEX idx_automation_event_identity ON cron_runs(workspace_id,job_id,trigger_identity) WHERE mode='event';
CREATE INDEX idx_automation_event_queue ON cron_runs(workspace_id,job_id,seq) WHERE state='queued';

CREATE TABLE automation_idle_candidates (
  workspace_id TEXT NOT NULL,
  job_id TEXT NOT NULL REFERENCES cron_jobs(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL,
  definition_revision TEXT NOT NULL,
  input_event_id TEXT NOT NULL,
  event_json TEXT NOT NULL CHECK(json_valid(event_json)),
  next_check_at_ms INTEGER NOT NULL,
  quiet_since_ms INTEGER,
  boundary_seq INTEGER,
  PRIMARY KEY(workspace_id,job_id,conversation_id),
  FOREIGN KEY(workspace_id,conversation_id) REFERENCES conversations(workspace_id,conversation_id) ON DELETE CASCADE,
  CHECK((quiet_since_ms IS NULL)=(boundary_seq IS NULL))
);
CREATE INDEX idx_idle_event_due ON automation_idle_candidates(workspace_id,next_check_at_ms,job_id,conversation_id);
INSERT INTO automation_idle_candidates SELECT * FROM automation_idle_before_bot;
DROP TABLE automation_idle_before_bot;

-- Restore the current notification triggers (including 048_bot_notifications suppression).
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

CREATE TRIGGER cloud_notification_automation_stopped AFTER UPDATE OF state ON cron_runs
WHEN OLD.state IN ('preparing','dispatching') AND NEW.state IN ('interrupted','uncertain') AND EXISTS(SELECT 1 FROM cloud_notification_state)
BEGIN
  INSERT OR IGNORE INTO cloud_notification_outbox(event_identity,event_type,target_id,occurred_at,project_name,automation_name)
  VALUES(json_array('automation-stopped',NEW.id),'automation.stopped',NEW.id,CAST(unixepoch('subsec')*1000 AS INTEGER),
    CASE WHEN (SELECT include_context FROM cloud_notification_state WHERE singleton=1)=1 THEN substr((SELECT p.name FROM projects p WHERE p.workspace_id=NEW.workspace_id AND p.id=NEW.project_id),1,512) END,
    CASE WHEN (SELECT include_context FROM cloud_notification_state WHERE singleton=1)=1 THEN substr(NEW.job_name,1,512) END);
END;

ALTER TABLE bot_asks ADD COLUMN topic_key TEXT;
CREATE INDEX idx_bot_asks_topic ON bot_asks(bot_id,topic_key,state,updated_at) WHERE topic_key IS NOT NULL;
