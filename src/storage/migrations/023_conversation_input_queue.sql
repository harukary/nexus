-- The queue holds future inputs; accepted inputs belong to the existing logical history.
CREATE TABLE conversation_queues (
  workspace_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  paused INTEGER NOT NULL DEFAULT 0 CHECK(paused IN (0,1)),
  pause_reason TEXT,
  acknowledged_turn TEXT,
  PRIMARY KEY(workspace_id,conversation_id),
  FOREIGN KEY(workspace_id,conversation_id) REFERENCES conversations(workspace_id,conversation_id) ON DELETE CASCADE
);
CREATE TABLE conversation_queue_items (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  generation INTEGER NOT NULL,
  position INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK(status IN ('queued','dispatching','accepted','failed','uncertain','removed')),
  input_json TEXT CHECK(input_json IS NULL OR json_valid(input_json)),
  settings_json TEXT NOT NULL CHECK(json_valid(settings_json)),
  target_json TEXT CHECK(target_json IS NULL OR json_valid(target_json)),
  error_code TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(workspace_id,conversation_id,actor_id,request_id),
  FOREIGN KEY(workspace_id,conversation_id) REFERENCES conversations(workspace_id,conversation_id) ON DELETE CASCADE
);
CREATE INDEX idx_conversation_queue_order ON conversation_queue_items(workspace_id,conversation_id,status,position);
CREATE TABLE conversation_queue_artifacts (
  item_id TEXT NOT NULL REFERENCES conversation_queue_items(id) ON DELETE CASCADE,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id),
  PRIMARY KEY(item_id,artifact_id)
);
CREATE INDEX idx_conversation_queue_artifact ON conversation_queue_artifacts(artifact_id);
