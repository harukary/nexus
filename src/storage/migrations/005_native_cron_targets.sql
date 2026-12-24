-- Explicit conversation targets survive this pre-release schema cutover.
-- Legacy transport targets must be recreated deliberately. Other tables are untouched.
CREATE TABLE cron_jobs_native (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)),
  schedule_kind TEXT NOT NULL CHECK(schedule_kind IN ('at', 'every', 'hourly', 'interval', 'daily', 'weekly')),
  schedule_at_ms INTEGER,
  schedule_every_sec INTEGER,
  schedule_timezone TEXT,
  schedule_minute INTEGER,
  schedule_hour INTEGER,
  schedule_weekday INTEGER,
  workspace_id TEXT NOT NULL,
  conversation_id TEXT,
  target_kind TEXT NOT NULL CHECK(target_kind IN ('conversation', 'dedicated', 'new_each_run')),
  message TEXT NOT NULL,
  delete_after_run INTEGER NOT NULL CHECK(delete_after_run IN (0, 1)),
  running INTEGER NOT NULL CHECK(running IN (0, 1)),
  next_run_at_ms INTEGER,
  last_run_at_ms INTEGER,
  last_status TEXT CHECK(last_status IN ('ok', 'error', 'skipped')),
  last_error TEXT,
  last_duration_ms INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  probe_json TEXT,
  condition_json TEXT,
  CHECK ((target_kind = 'new_each_run' AND conversation_id IS NULL)
    OR (target_kind IN ('conversation', 'dedicated') AND conversation_id IS NOT NULL AND length(conversation_id) > 0))
);

INSERT INTO cron_jobs_native (
  id, name, enabled, schedule_kind, schedule_at_ms, schedule_every_sec,
  schedule_timezone, schedule_minute, schedule_hour, schedule_weekday,
  workspace_id, conversation_id, target_kind, message, delete_after_run,
  running, next_run_at_ms, last_run_at_ms, last_status, last_error,
  last_duration_ms, created_at, updated_at, probe_json, condition_json
)
SELECT id, name, enabled, schedule_kind, schedule_at_ms, schedule_every_sec,
  schedule_timezone, schedule_minute, schedule_hour, schedule_weekday,
  workspace_id, COALESCE(NULLIF(target_conversation_id, ''), conversation_id),
  'conversation', message, delete_after_run, running, next_run_at_ms,
  last_run_at_ms, last_status, last_error, last_duration_ms,
  created_at, updated_at, probe_json, condition_json
FROM cron_jobs
WHERE target_kind = 'conversation';

DROP TABLE cron_jobs;
ALTER TABLE cron_jobs_native RENAME TO cron_jobs;
CREATE INDEX cron_jobs_conversation ON cron_jobs(workspace_id, conversation_id);
