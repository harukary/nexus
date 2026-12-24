CREATE TABLE project_creation_operations (
  workspace_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  destination TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'interrupted')),
  stage TEXT NOT NULL CHECK (stage IN ('preparing', 'initializing', 'cloning', 'registering')),
  error_code TEXT,
  retained_directory INTEGER NOT NULL DEFAULT 0,
  project_id TEXT,
  project_name TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, actor_id, id)
);

CREATE UNIQUE INDEX project_creation_active_destination
  ON project_creation_operations (workspace_id, destination)
  WHERE status = 'running';

CREATE INDEX project_creation_retention
  ON project_creation_operations (workspace_id, updated_at)
  WHERE status <> 'running';
