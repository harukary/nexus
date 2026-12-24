-- A fork that edits/retries an input may need its explicit attachments before a
-- new message is accepted. Preserve those exact memberships, not the parent's uploads.
CREATE TABLE conversation_fork_input_artifacts (
  workspace_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id),
  PRIMARY KEY(workspace_id,conversation_id,artifact_id),
  FOREIGN KEY(workspace_id,conversation_id) REFERENCES conversations(workspace_id,conversation_id) ON DELETE CASCADE
);
CREATE INDEX idx_fork_input_artifacts_artifact ON conversation_fork_input_artifacts(artifact_id);
ALTER TABLE conversation_send_requests ADD COLUMN input_work_target_json TEXT
  CHECK(input_work_target_json IS NULL OR json_valid(input_work_target_json));
