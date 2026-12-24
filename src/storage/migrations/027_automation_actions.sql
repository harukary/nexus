-- Keep existing schedule and receipt identities. The action options are
-- independent of the legacy prompt/script body and target columns.
ALTER TABLE cron_jobs ADD COLUMN action_options_json TEXT;
ALTER TABLE cron_runs ADD COLUMN action_kind TEXT NOT NULL DEFAULT 'agent' CHECK(action_kind IN ('agent','command'));
ALTER TABLE cron_runs ADD COLUMN task_id TEXT;
CREATE UNIQUE INDEX idx_cron_run_task ON cron_runs(workspace_id,task_id) WHERE task_id IS NOT NULL;
ALTER TABLE tasks ADD COLUMN automation_run_id TEXT;
