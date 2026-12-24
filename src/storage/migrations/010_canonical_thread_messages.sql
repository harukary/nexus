-- Canonical Thread message membership. Preserve IDs, committed revision order and artifacts.
-- Only explicitly attributed history is imported; unowned transport records are retired.
CREATE TEMP TABLE old_message_identity AS
  SELECT m.*,c.conversation_id AS owner_id,
    NULLIF(COALESCE(o.thread_id,m.thread_id),'') AS native_session,
    COALESCE(o.turn_id,m.turn_id) AS native_turn,
    COALESCE(o.conversation_id,m.conversation_id,c.conversation_id) AS execution_owner,
    COALESCE(o.generation,m.generation,0) AS execution_generation
  FROM session_messages m
  JOIN conversations c ON c.workspace_id=m.workspace_id AND c.conversation_id=COALESCE(m.conversation_id,m.external_conversation_id)
  LEFT JOIN session_messages o ON o.id=m.source_message_id AND o.workspace_id=m.workspace_id AND o.conversation_id=m.source_conversation_id;

CREATE TEMP TABLE old_message_sequence AS SELECT seq FROM sqlite_sequence WHERE name='session_messages';
CREATE TEMP TABLE old_artifact_membership AS SELECT * FROM conversation_message_artifacts;
CREATE TEMP TABLE old_message_revisions AS SELECT * FROM conversation_message_snapshots;
DROP TABLE conversation_message_artifacts;
DROP TABLE conversation_message_snapshots;
DROP VIEW session_message_history;

ALTER TABLE conversation_message_bodies ADD COLUMN media_urls_json TEXT NOT NULL DEFAULT '[]';

CREATE TABLE conversation_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK(generation>=0),
  backend_kind TEXT CHECK(backend_kind IN ('codex','claude','opencode','antigravity')),
  backend_session_id TEXT,
  turn_id TEXT,
  native_item_id TEXT,
  item_key TEXT NOT NULL,
  direction TEXT NOT NULL CHECK(direction IN ('inbound','outbound')),
  kind TEXT NOT NULL,
  phase TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>=1),
  draft_text TEXT NOT NULL DEFAULT '',
  draft_media_urls_json TEXT NOT NULL DEFAULT '[]',
  body_id INTEGER REFERENCES conversation_message_bodies(id),
  source_conversation_id TEXT,
  source_message_id INTEGER,
  source_work_target_json TEXT,
  file_refs_json TEXT,
  committed_seq INTEGER,
  input_boundary_seq INTEGER,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(workspace_id,conversation_id,id),
  UNIQUE(workspace_id,conversation_id,generation,item_key),
  CHECK(body_id IS NULL OR (draft_text='' AND draft_media_urls_json='[]')),
  FOREIGN KEY(workspace_id,conversation_id) REFERENCES conversations(workspace_id,conversation_id) ON DELETE CASCADE
);

INSERT INTO conversation_messages(id,workspace_id,conversation_id,generation,backend_kind,backend_session_id,turn_id,
  item_key,direction,kind,phase,revision,draft_text,body_id,source_conversation_id,source_message_id,source_work_target_json,
  file_refs_json,committed_seq,input_boundary_seq,created_at,updated_at)
SELECT m.id,m.workspace_id,m.owner_id,COALESCE(m.generation,0),
  COALESCE(
    (SELECT CASE WHEN COUNT(DISTINCT t.backend_kind)=1 THEN MIN(t.backend_kind) END
     FROM conversation_turns t WHERE t.workspace_id=m.workspace_id AND t.conversation_id=m.execution_owner
       AND t.generation=m.execution_generation AND t.backend_session_id=m.native_session AND t.turn_id=m.native_turn),
    (SELECT CASE WHEN COUNT(DISTINCT s.backend_kind)=1 THEN MIN(s.backend_kind) END
     FROM conversation_backend_sessions s WHERE s.workspace_id=m.workspace_id AND s.conversation_id=m.execution_owner
       AND s.backend_session_id=m.native_session AND s.backend_kind IN ('codex','claude','opencode','antigravity'))
  ),
  m.native_session,m.native_turn,COALESCE(m.item_key,'imported:'||m.id),m.direction,
  COALESCE(m.kind,CASE m.direction WHEN 'inbound' THEN 'user' ELSE 'assistant' END),
  COALESCE(m.phase,'final'),MAX(1,m.revision),CASE WHEN m.body_id IS NULL THEN m.text ELSE '' END,m.body_id,
  m.source_conversation_id,m.source_message_id,m.source_work_target_json,m.file_refs_json,m.committed_seq,m.input_boundary_seq,
  m.created_at,COALESCE(m.updated_at,m.created_at)
FROM old_message_identity m;

-- Existing committed messages without a body (e.g. messages predating the shared-body migration).
CREATE TEMP TABLE imported_message_bodies AS
  SELECT id AS message_id,(SELECT COALESCE(MAX(id),0) FROM conversation_message_bodies)+ROW_NUMBER() OVER(ORDER BY id) AS body_id,
         draft_text AS text FROM conversation_messages
  WHERE body_id IS NULL AND phase NOT IN ('delta','streaming','partial');
INSERT INTO conversation_message_bodies(id,text) SELECT body_id,text FROM imported_message_bodies;
UPDATE conversation_messages SET body_id=(SELECT body_id FROM imported_message_bodies WHERE message_id=conversation_messages.id),draft_text=''
  WHERE id IN (SELECT message_id FROM imported_message_bodies);

-- Decode the retired outbound storage envelope once, retaining only valid HTTPS media references.
WITH envelopes AS (
  SELECT id,CASE WHEN substr(text,1,length('__RA_OUTBOUND_V1__'))='__RA_OUTBOUND_V1__'
      AND json_valid(substr(text,length('__RA_OUTBOUND_V1__')+1))
    THEN substr(text,length('__RA_OUTBOUND_V1__')+1) END AS payload FROM conversation_message_bodies
)
UPDATE conversation_message_bodies AS target SET text=json_extract(e.payload,'$.text'),
  media_urls_json=(SELECT json_group_array(url) FROM (
    SELECT trim(value) AS url FROM json_each(e.payload,'$.mediaUrls')
    WHERE type='text' AND lower(trim(value)) LIKE 'https://%' GROUP BY trim(value) ORDER BY MIN(CAST(key AS INTEGER))
  ))
FROM envelopes e WHERE target.id=e.id AND json_type(e.payload,'$.text')='text' AND json_type(e.payload,'$.mediaUrls')='array';

WITH envelopes AS (
  SELECT id,CASE WHEN substr(draft_text,1,length('__RA_OUTBOUND_V1__'))='__RA_OUTBOUND_V1__'
      AND json_valid(substr(draft_text,length('__RA_OUTBOUND_V1__')+1))
    THEN substr(draft_text,length('__RA_OUTBOUND_V1__')+1) END AS payload FROM conversation_messages
)
UPDATE conversation_messages AS target SET draft_text=json_extract(e.payload,'$.text'),
  draft_media_urls_json=(SELECT json_group_array(url) FROM (
    SELECT trim(value) AS url FROM json_each(e.payload,'$.mediaUrls')
    WHERE type='text' AND lower(trim(value)) LIKE 'https://%' GROUP BY trim(value) ORDER BY MIN(CAST(key AS INTEGER))
  ))
FROM envelopes e WHERE target.id=e.id AND json_type(e.payload,'$.text')='text' AND json_type(e.payload,'$.mediaUrls')='array';

CREATE TABLE conversation_message_snapshots (
  workspace_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  message_id INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  committed_seq INTEGER NOT NULL,
  body_id INTEGER NOT NULL REFERENCES conversation_message_bodies(id),
  phase TEXT NOT NULL,
  PRIMARY KEY(workspace_id,conversation_id,message_id,revision),
  FOREIGN KEY(workspace_id,conversation_id,message_id) REFERENCES conversation_messages(workspace_id,conversation_id,id) ON DELETE CASCADE
);
INSERT INTO conversation_message_snapshots
  SELECT s.* FROM old_message_revisions s JOIN conversation_messages m
    ON m.id=s.message_id AND m.workspace_id=s.workspace_id AND m.conversation_id=s.conversation_id;
CREATE INDEX idx_conversation_message_snapshots_seq ON conversation_message_snapshots(workspace_id,conversation_id,committed_seq);
CREATE INDEX idx_conversation_snapshots_body ON conversation_message_snapshots(body_id);

CREATE TABLE conversation_message_artifacts (
  message_id INTEGER NOT NULL REFERENCES conversation_messages(id) ON DELETE CASCADE,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id),
  position INTEGER NOT NULL CHECK(position>=0),
  PRIMARY KEY(message_id,artifact_id),UNIQUE(message_id,position)
);
INSERT INTO conversation_message_artifacts
  SELECT a.* FROM old_artifact_membership a JOIN conversation_messages m ON m.id=a.message_id;
CREATE INDEX idx_message_artifacts_artifact ON conversation_message_artifacts(artifact_id);

DROP TABLE session_messages;
INSERT INTO sqlite_sequence(name,seq) SELECT 'conversation_messages',seq FROM old_message_sequence
  WHERE NOT EXISTS(SELECT 1 FROM sqlite_sequence WHERE name='conversation_messages');
UPDATE sqlite_sequence SET seq=MAX(seq,COALESCE((SELECT seq FROM old_message_sequence),0)) WHERE name='conversation_messages';

CREATE INDEX idx_conversation_messages_history ON conversation_messages(workspace_id,conversation_id,id DESC);
CREATE INDEX idx_conversation_messages_generation ON conversation_messages(workspace_id,conversation_id,generation,id);
CREATE INDEX idx_conversation_messages_body ON conversation_messages(body_id) WHERE body_id IS NOT NULL;
CREATE INDEX idx_conversation_messages_inbound_session ON conversation_messages(workspace_id,backend_kind,backend_session_id,created_at)
  WHERE direction='inbound' AND source_conversation_id IS NULL;
DELETE FROM conversation_message_bodies AS b WHERE NOT EXISTS(SELECT 1 FROM conversation_messages m WHERE m.body_id=b.id)
  AND NOT EXISTS(SELECT 1 FROM conversation_message_snapshots s WHERE s.body_id=b.id);
DROP TABLE old_message_identity;
DROP TABLE old_message_sequence;
DROP TABLE old_artifact_membership;
DROP TABLE old_message_revisions;
DROP TABLE imported_message_bodies;
