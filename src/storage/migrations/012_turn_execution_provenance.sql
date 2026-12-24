-- The Thread owns execution provenance and its last reported measurement.
-- Older diagnostic records are not reinterpreted as confirmed execution settings.
ALTER TABLE conversation_turns ADD COLUMN requested_model TEXT;
ALTER TABLE conversation_turns ADD COLUMN requested_effort TEXT;
ALTER TABLE conversation_turns ADD COLUMN metadata_json TEXT CHECK(metadata_json IS NULL OR json_valid(metadata_json));
ALTER TABLE conversation_turns ADD COLUMN work_target_json TEXT CHECK(work_target_json IS NULL OR json_valid(work_target_json));
ALTER TABLE conversation_turns ADD COLUMN handoff_json TEXT CHECK(handoff_json IS NULL OR json_valid(handoff_json));
CREATE INDEX idx_conversation_messages_native_execution ON conversation_messages(workspace_id,backend_kind,backend_session_id,turn_id);
