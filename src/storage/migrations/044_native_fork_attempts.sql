CREATE TABLE conversation_native_fork_attempts (
  workspace_id TEXT NOT NULL,
  source_conversation_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  client_request_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  PRIMARY KEY (workspace_id, source_conversation_id, actor_id, client_request_id)
);
