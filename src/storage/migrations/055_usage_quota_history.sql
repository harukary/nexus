-- Persist observed provider quota window history (used_percent / resets_at time series) for Dashboard analytics.

CREATE TABLE IF NOT EXISTS usage_quota_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  backend_kind TEXT NOT NULL CHECK(backend_kind IN ('codex','claude','opencode','antigravity')),
  account_scope_id TEXT NOT NULL DEFAULT '',
  window_key TEXT NOT NULL,
  window_label TEXT NOT NULL,
  quota_group_id TEXT,
  quota_group_label TEXT,
  bucket_id TEXT,
  duration_minutes INTEGER,
  used_percent REAL NOT NULL,
  resets_at TEXT,
  observed_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_usage_quota_history_lookup
  ON usage_quota_history(backend_kind, account_scope_id, window_key, observed_at DESC);

CREATE INDEX IF NOT EXISTS idx_usage_quota_history_time
  ON usage_quota_history(observed_at DESC, backend_kind);
