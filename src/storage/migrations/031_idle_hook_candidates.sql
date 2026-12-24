-- A pending idle observation is not an execution. Admit it to the common
-- run queue only after a stable, positively observed quiet interval.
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
CREATE INDEX idx_idle_hook_due ON automation_idle_candidates(workspace_id,next_check_at_ms,job_id,conversation_id);
CREATE INDEX idx_conversation_inputs_latest ON conversation_inputs(workspace_id,conversation_id,generation,id DESC);
