-- One definition owns exactly one typed trigger. Existing schedule columns
-- become the schedule payload; preserve timing, identity and all receipts.
CREATE TABLE cron_jobs_new (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  trigger_json TEXT NOT NULL CHECK(json_valid(trigger_json) AND json_extract(trigger_json,'$.kind') IN ('schedule','hook')),
  workspace_id TEXT NOT NULL,
  conversation_id TEXT,
  target_kind TEXT NOT NULL CHECK(target_kind IN ('conversation','dedicated','new_each_run')),
  message TEXT NOT NULL,
  delete_after_run INTEGER NOT NULL CHECK(delete_after_run IN (0,1)),
  running INTEGER NOT NULL CHECK(running IN (0,1)),
  next_run_at_ms INTEGER,
  last_run_at_ms INTEGER,
  last_status TEXT CHECK(last_status IN ('ok','error','skipped')),
  last_error TEXT,
  last_duration_ms INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  probe_json TEXT,
  condition_json TEXT,
  action_options_json TEXT,
  CHECK ((target_kind='new_each_run' AND conversation_id IS NULL)
    OR (target_kind IN ('conversation','dedicated') AND conversation_id IS NOT NULL AND length(conversation_id)>0)),
  CHECK(json_extract(trigger_json,'$.kind')!='hook' OR (next_run_at_ms IS NULL AND delete_after_run=0))
);
INSERT INTO cron_jobs_new(id,name,enabled,trigger_json,workspace_id,conversation_id,target_kind,message,delete_after_run,
  running,next_run_at_ms,last_run_at_ms,last_status,last_error,last_duration_ms,created_at,updated_at,probe_json,condition_json,action_options_json)
SELECT id,name,enabled,json_object('kind','schedule','schedule',json(CASE schedule_kind
  WHEN 'at' THEN json_object('kind','at','atMs',schedule_at_ms)
  WHEN 'every' THEN json_object('kind','every','everySec',schedule_every_sec)
  WHEN 'interval' THEN json_object('kind','interval','everySec',schedule_every_sec,'hour',schedule_hour,'minute',schedule_minute,'timeZone',schedule_timezone)
  WHEN 'hourly' THEN json_object('kind','hourly','minute',schedule_minute,'timeZone',schedule_timezone)
  WHEN 'daily' THEN json_object('kind','daily','hour',schedule_hour,'minute',schedule_minute,'timeZone',schedule_timezone)
  ELSE json_object('kind','weekly','weekday',schedule_weekday,'hour',schedule_hour,'minute',schedule_minute,'timeZone',schedule_timezone) END)),
  workspace_id,conversation_id,target_kind,message,delete_after_run,running,next_run_at_ms,last_run_at_ms,last_status,last_error,last_duration_ms,
  created_at,updated_at,probe_json,condition_json,action_options_json FROM cron_jobs;
DROP TABLE cron_jobs;
ALTER TABLE cron_jobs_new RENAME TO cron_jobs;
CREATE INDEX cron_jobs_conversation ON cron_jobs(workspace_id,conversation_id);
CREATE INDEX idx_automation_hooks ON cron_jobs(workspace_id,json_extract(trigger_json,'$.event')) WHERE enabled=1 AND json_extract(trigger_json,'$.kind')='hook';

CREATE TEMP TABLE old_cron_run_sequence AS SELECT seq FROM sqlite_sequence WHERE name='cron_runs';
CREATE TABLE cron_runs_new (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  workspace_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  job_name TEXT NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN ('scheduled','manual','hook')),
  target_kind TEXT NOT NULL CHECK(target_kind IN ('conversation','dedicated','new_each_run')),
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
  CHECK((state IN ('queued','preparing','dispatching') AND finished_at_ms IS NULL) OR
        (state NOT IN ('queued','preparing','dispatching') AND finished_at_ms IS NOT NULL))
);
INSERT INTO cron_runs_new(seq,id,workspace_id,job_id,job_name,mode,target_kind,scheduled_for_ms,started_at_ms,finished_at_ms,state,
  reason_code,conversation_id,request_key,generation,backend_kind,backend_session_id,turn_id,project_id,action_kind,task_id,
  definition_revision,definition_json,trigger_identity)
SELECT seq,id,workspace_id,job_id,job_name,mode,target_kind,scheduled_for_ms,started_at_ms,finished_at_ms,state,
  reason_code,conversation_id,request_key,generation,backend_kind,backend_session_id,turn_id,project_id,action_kind,task_id,
  definition_revision,definition_json,trigger_identity FROM cron_runs;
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
CREATE UNIQUE INDEX idx_automation_hook_identity ON cron_runs(workspace_id,job_id,trigger_identity) WHERE mode='hook';
CREATE INDEX idx_automation_hook_queue ON cron_runs(workspace_id,job_id,seq) WHERE state='queued';

-- Generic input provenance belongs to the canonical accepted input, not to Review.
ALTER TABLE conversation_review_inputs RENAME TO conversation_inputs;
ALTER TABLE conversation_inputs ADD COLUMN generation INTEGER;
ALTER TABLE conversation_inputs ADD COLUMN mode TEXT CHECK(mode IN ('start','steer'));
ALTER TABLE conversation_inputs ADD COLUMN message_id INTEGER;
ALTER TABLE conversation_inputs ADD COLUMN automation_run_id TEXT;
CREATE INDEX idx_conversation_inputs_turn ON conversation_inputs(workspace_id,conversation_id,generation,backend_kind,backend_session_id,turn_id,id);
