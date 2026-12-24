-- Messages own attachment references, not the Thread that originally uploaded the bytes.
CREATE TABLE conversation_message_artifacts (
  message_id INTEGER NOT NULL REFERENCES session_messages(id) ON DELETE CASCADE,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id),
  position INTEGER NOT NULL CHECK(position >= 0),
  PRIMARY KEY (message_id, artifact_id),
  UNIQUE (message_id, position)
);
CREATE INDEX idx_message_artifacts_artifact ON conversation_message_artifacts(artifact_id);

INSERT OR IGNORE INTO conversation_message_artifacts(message_id, artifact_id, position)
  SELECT m.id, a.id, CAST(j.key AS INTEGER)
  FROM session_messages m
  JOIN json_each(CASE WHEN json_valid(m.artifact_ids_json) THEN
    CASE WHEN json_type(m.artifact_ids_json) = 'array' THEN m.artifact_ids_json ELSE '[]' END ELSE '[]' END) j
  JOIN artifacts a ON a.id = j.value AND a.workspace_id = m.workspace_id
  WHERE j.type = 'text';

DROP VIEW session_message_history;
ALTER TABLE session_messages DROP COLUMN artifact_ids_json;
ALTER TABLE artifacts DROP COLUMN referenced;

CREATE VIEW session_message_history AS
  SELECT m.id, m.workspace_id, m.thread_id, m.provider, m.direction,
    COALESCE(b.text, m.text) AS text, m.external_conversation_id, m.created_at,
    m.conversation_id, m.generation, m.turn_id, m.item_key, m.kind, m.phase,
    m.revision, m.updated_at, m.source_conversation_id, m.source_message_id,
    m.source_work_target_json, m.committed_seq, m.file_refs_json,
    (SELECT json_group_array(artifact_id) FROM (
      SELECT artifact_id FROM conversation_message_artifacts
      WHERE message_id = m.id ORDER BY position
    )) AS artifact_ids_json, m.input_boundary_seq, m.body_id
  FROM session_messages m LEFT JOIN conversation_message_bodies b ON b.id = m.body_id;

-- A deleted opaque identity is never implicitly recreated by a late retry or stale runtime binding.
CREATE TABLE deleted_conversations (
  workspace_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  PRIMARY KEY(workspace_id, conversation_id)
);
CREATE TRIGGER conversations_no_resurrection BEFORE INSERT ON conversations
WHEN EXISTS (SELECT 1 FROM deleted_conversations d
  WHERE d.workspace_id = NEW.workspace_id AND d.conversation_id = NEW.conversation_id)
BEGIN SELECT RAISE(ABORT, 'conversation_not_found'); END;

-- Reservations belong to the execution generation in which they were accepted locally.
ALTER TABLE conversation_send_requests ADD COLUMN generation INTEGER NOT NULL DEFAULT 0 CHECK(generation >= 0);
UPDATE conversation_send_requests AS r SET generation = COALESCE(
  (SELECT t.generation FROM conversation_turns t WHERE t.workspace_id = r.workspace_id
    AND t.backend_kind = r.backend_kind AND t.backend_session_id = r.backend_session_id AND t.turn_id = r.turn_id),
  (SELECT c.generation FROM conversations c WHERE c.workspace_id = r.workspace_id AND c.conversation_id = r.conversation_id), 0);

CREATE TRIGGER backend_binding_no_resurrection BEFORE INSERT ON conversation_backend_sessions
WHEN EXISTS (SELECT 1 FROM deleted_conversations d
  WHERE d.workspace_id = NEW.workspace_id AND d.conversation_id = NEW.conversation_id)
BEGIN SELECT RAISE(ABORT, 'conversation_not_found'); END;

CREATE TRIGGER project_binding_no_resurrection BEFORE INSERT ON conversation_project_bindings
WHEN EXISTS (SELECT 1 FROM deleted_conversations d
  WHERE d.workspace_id = NEW.workspace_id AND d.conversation_id = NEW.conversation_id)
BEGIN SELECT RAISE(ABORT, 'conversation_not_found'); END;
