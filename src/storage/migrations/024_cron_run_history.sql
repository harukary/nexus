-- A run outlives its schedule definition and target Thread. No cascading
-- foreign key: the historical outcome survives definition/Thread removal.
CREATE TABLE cron_runs (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  workspace_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  job_name TEXT NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN ('scheduled','manual')),
  target_kind TEXT NOT NULL CHECK(target_kind IN ('conversation','dedicated','new_each_run')),
  scheduled_for_ms INTEGER,
  started_at_ms INTEGER NOT NULL,
  finished_at_ms INTEGER,
  state TEXT NOT NULL CHECK(state IN ('preparing','dispatching','accepted','skipped','failed','uncertain','interrupted')),
  reason_code TEXT,
  conversation_id TEXT,
  request_key TEXT NOT NULL UNIQUE,
  generation INTEGER,
  backend_kind TEXT CHECK(backend_kind IN ('codex','claude','opencode','antigravity')),
  backend_session_id TEXT,
  turn_id TEXT,
  project_id TEXT,
  CHECK((state IN ('preparing','dispatching') AND finished_at_ms IS NULL) OR
        (state NOT IN ('preparing','dispatching') AND finished_at_ms IS NOT NULL))
);
CREATE UNIQUE INDEX idx_cron_run_active ON cron_runs(job_id) WHERE state IN ('preparing','dispatching');
CREATE INDEX idx_cron_run_workspace_seq ON cron_runs(workspace_id,seq DESC);
CREATE INDEX idx_cron_run_job_seq ON cron_runs(workspace_id,job_id,seq DESC);
CREATE INDEX idx_cron_run_pending_workspace ON cron_runs(workspace_id,seq) WHERE state IN ('preparing','dispatching');
CREATE INDEX idx_cron_run_native_turn ON cron_runs(workspace_id,backend_kind,backend_session_id,turn_id) WHERE state='accepted';
CREATE INDEX idx_cron_running_turns ON conversation_turns(workspace_id,backend_kind,backend_session_id,turn_id) WHERE status='running';
