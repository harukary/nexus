CREATE TABLE conversation_message_bodies (
  id INTEGER PRIMARY KEY,
  text TEXT NOT NULL
);

ALTER TABLE session_messages ADD COLUMN body_id INTEGER REFERENCES conversation_message_bodies(id);

-- Import each existing payload once. The temporary index supports migration lookups;
-- the runtime uses revision references rather than indexing or copying message text.
INSERT INTO conversation_message_bodies(text)
  SELECT text FROM conversation_message_snapshots
  UNION
  SELECT text FROM session_messages
    WHERE conversation_id IS NOT NULL AND COALESCE(phase, 'final') NOT IN ('delta', 'streaming', 'partial');
CREATE UNIQUE INDEX migration_message_body_text ON conversation_message_bodies(text);

UPDATE session_messages
  SET body_id = (SELECT b.id FROM conversation_message_bodies b WHERE b.text = session_messages.text),
      text = ''
  WHERE conversation_id IS NOT NULL AND COALESCE(phase, 'final') NOT IN ('delta', 'streaming', 'partial');

ALTER TABLE conversation_message_snapshots RENAME TO old_conversation_message_snapshots;
CREATE TABLE conversation_message_snapshots (
  workspace_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  message_id INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  committed_seq INTEGER NOT NULL,
  body_id INTEGER NOT NULL REFERENCES conversation_message_bodies(id),
  phase TEXT NOT NULL,
  PRIMARY KEY (workspace_id, conversation_id, message_id, revision)
);
INSERT INTO conversation_message_snapshots(workspace_id, conversation_id, message_id, revision, committed_seq, body_id, phase)
  SELECT s.workspace_id, s.conversation_id, s.message_id, s.revision, s.committed_seq, b.id, s.phase
  FROM old_conversation_message_snapshots s JOIN conversation_message_bodies b ON b.text = s.text;
DROP TABLE old_conversation_message_snapshots;
CREATE INDEX idx_conversation_message_snapshots_seq ON conversation_message_snapshots(workspace_id, conversation_id, committed_seq);
DROP INDEX migration_message_body_text;

CREATE VIEW session_message_history AS
  SELECT m.id, m.workspace_id, m.thread_id, m.provider, m.direction,
    COALESCE(b.text, m.text) AS text, m.external_conversation_id, m.created_at,
    m.conversation_id, m.generation, m.turn_id, m.item_key, m.kind, m.phase,
    m.revision, m.updated_at, m.source_conversation_id, m.source_message_id,
    m.source_work_target_json, m.committed_seq, m.file_refs_json,
    m.artifact_ids_json, m.input_boundary_seq, m.body_id
  FROM session_messages m LEFT JOIN conversation_message_bodies b ON b.id = m.body_id;

CREATE INDEX idx_session_messages_body ON session_messages(body_id) WHERE body_id IS NOT NULL;
CREATE INDEX idx_conversation_snapshots_body ON conversation_message_snapshots(body_id);
