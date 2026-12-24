CREATE INDEX idx_task_history ON tasks(workspace_id,created_at DESC,id DESC);
CREATE INDEX idx_cron_run_retention ON cron_runs(finished_at_ms) WHERE finished_at_ms IS NOT NULL;
