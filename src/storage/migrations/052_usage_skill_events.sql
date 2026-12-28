-- One row per Skill load observed in a tool event. Explicit invocations stay in conversation_messages.
CREATE TABLE usage_skill_events (
  workspace_id TEXT NOT NULL,
  backend_kind TEXT NOT NULL CHECK(backend_kind IN ('codex','claude','opencode','antigravity')),
  conversation_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  skill_name TEXT NOT NULL,
  reference_path TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, backend_kind, conversation_id, item_id, skill_name, reference_path)
);

CREATE INDEX idx_usage_skill_events_created
  ON usage_skill_events(workspace_id, created_at);
