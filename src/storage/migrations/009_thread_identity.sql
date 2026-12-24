-- Register the surviving logical Threads once, from authoritative persisted state.
-- The old Codex-only table is not an execution binding; do not invent Threads from it.
INSERT OR IGNORE INTO conversations(workspace_id,conversation_id,generation,created_at,updated_at)
SELECT source.workspace_id,source.conversation_id,MAX(source.generation),MIN(source.at),MAX(source.at)
FROM (
  SELECT workspace_id,conversation_id,0 AS generation,updated_at AS at FROM conversation_backend_sessions
  UNION ALL
  SELECT workspace_id,conversation_id,0,updated_at FROM conversation_project_bindings
  UNION ALL
  SELECT workspace_id,conversation_id,COALESCE(generation,0),created_at FROM session_messages WHERE conversation_id IS NOT NULL
  UNION ALL
  SELECT workspace_id,conversation_id,generation,started_at FROM conversation_turns
) AS source
WHERE NOT EXISTS (
  SELECT 1 FROM deleted_conversations d
  WHERE d.workspace_id=source.workspace_id AND d.conversation_id=source.conversation_id
)
GROUP BY source.workspace_id,source.conversation_id;

CREATE TABLE canonical_backend_sessions (
  workspace_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  backend_kind TEXT NOT NULL,
  backend_session_id TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  backend_session_directory TEXT,
  PRIMARY KEY(workspace_id,conversation_id,backend_kind),
  FOREIGN KEY(workspace_id,conversation_id) REFERENCES conversations(workspace_id,conversation_id) ON DELETE CASCADE
);
INSERT INTO canonical_backend_sessions
  SELECT b.workspace_id,b.conversation_id,b.backend_kind,b.backend_session_id,b.updated_at,b.backend_session_directory
  FROM conversation_backend_sessions b JOIN conversations c USING(workspace_id,conversation_id);
DROP TABLE conversation_backend_sessions;
ALTER TABLE canonical_backend_sessions RENAME TO conversation_backend_sessions;
CREATE INDEX idx_conversation_backend_sessions_by_backend_session
  ON conversation_backend_sessions(workspace_id,backend_kind,backend_session_id);
CREATE INDEX idx_conversation_backend_sessions_by_backend_session_directory
  ON conversation_backend_sessions(workspace_id,backend_kind,backend_session_directory);

CREATE TABLE canonical_project_bindings (
  workspace_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  working_dir TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(workspace_id,conversation_id),
  FOREIGN KEY(workspace_id,conversation_id) REFERENCES conversations(workspace_id,conversation_id) ON DELETE CASCADE,
  FOREIGN KEY(workspace_id,project_id) REFERENCES projects(workspace_id,id) ON DELETE CASCADE
);
INSERT INTO canonical_project_bindings
  SELECT b.workspace_id,b.conversation_id,b.project_id,b.working_dir,b.updated_at
  FROM conversation_project_bindings b JOIN conversations c USING(workspace_id,conversation_id);
DROP TABLE conversation_project_bindings;
ALTER TABLE canonical_project_bindings RENAME TO conversation_project_bindings;
CREATE INDEX idx_conversation_project_bindings_project
  ON conversation_project_bindings(workspace_id,project_id,updated_at DESC);

DROP TABLE conversation_threads;
DROP TABLE conversation_cwd_requests;
