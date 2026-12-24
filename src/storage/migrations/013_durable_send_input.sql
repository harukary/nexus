-- Reservation owns the original validated input until its acceptance is settled.
ALTER TABLE conversation_send_requests ADD COLUMN input_text TEXT;
ALTER TABLE conversation_send_requests ADD COLUMN input_file_refs_json TEXT CHECK(input_file_refs_json IS NULL OR json_valid(input_file_refs_json));
CREATE TABLE conversation_send_request_artifacts (
  workspace_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id),
  position INTEGER NOT NULL CHECK(position>=0),
  PRIMARY KEY(workspace_id,conversation_id,actor_id,request_id,artifact_id),
  UNIQUE(workspace_id,conversation_id,actor_id,request_id,position),
  FOREIGN KEY(workspace_id,conversation_id,actor_id,request_id)
    REFERENCES conversation_send_requests(workspace_id,conversation_id,actor_id,request_id) ON DELETE CASCADE
);
CREATE INDEX idx_send_request_artifacts_artifact ON conversation_send_request_artifacts(artifact_id);
CREATE INDEX idx_send_requests_generation_status ON conversation_send_requests(workspace_id,conversation_id,generation,status);
