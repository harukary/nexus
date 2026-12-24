-- Creation receipts survive Thread deletion and share the create transaction.
CREATE TABLE conversation_create_requests (
  workspace_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  PRIMARY KEY(workspace_id,actor_id,request_id)
);
