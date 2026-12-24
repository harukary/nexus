-- An operation receipt records an attempted side effect, not a second checkout registry.
CREATE TABLE worktree_operations (
  workspace_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('create','remove')),
  status TEXT NOT NULL CHECK(status IN ('running','succeeded','failed','interrupted')),
  http_status INTEGER,
  body_json TEXT,
  PRIMARY KEY(workspace_id,actor_id,project_id,request_id)
);
CREATE INDEX idx_worktree_operations_running ON worktree_operations(workspace_id,project_id) WHERE status='running';
