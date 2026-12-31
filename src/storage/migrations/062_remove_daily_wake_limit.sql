-- The CHECK belongs to the column. Keep the table, its partial indexes and all child rows.
ALTER TABLE bots DROP COLUMN daily_wake_limit;

-- Bound the burst lookup to recent automatic runs of one Bot definition.
CREATE INDEX idx_bot_automation_starts ON cron_runs(workspace_id,job_id,started_at_ms DESC,seq DESC)
  WHERE target_kind='bot' AND mode<>'manual';
