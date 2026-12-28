-- Threads & Bots Usage Analytics ledger, cumulative session watermarks, and backfill marker.

CREATE TABLE usage_turn_ledger (
  workspace_id TEXT NOT NULL,
  backend_kind TEXT NOT NULL CHECK(backend_kind IN ('codex','claude','opencode','antigravity')),
  backend_session_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  conversation_id TEXT,
  project_id TEXT,
  bot_id TEXT,
  bot_role TEXT CHECK(bot_role IS NULL OR bot_role IN ('home','work')),
  input_origin TEXT,
  causal_origin TEXT,
  model TEXT,
  reasoning_effort TEXT,
  started_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  prev_turn_gap_sec INTEGER,
  token_metrics_kind TEXT NOT NULL CHECK(token_metrics_kind IN ('exact','context_only')),
  uncached_input_tokens INTEGER,
  cache_read_tokens INTEGER,
  cache_write_5m_tokens INTEGER,
  cache_write_1h_tokens INTEGER,
  cache_write_other_tokens INTEGER,
  output_tokens INTEGER,
  reasoning_tokens INTEGER,
  weighted_tokens INTEGER,
  step_count INTEGER NOT NULL DEFAULT 0,
  peak_context_used INTEGER,
  context_window INTEGER,
  sum_step_context INTEGER NOT NULL DEFAULT 0,
  tool_calls INTEGER NOT NULL DEFAULT 0,
  has_cumulative_usage INTEGER NOT NULL DEFAULT 0 CHECK(has_cumulative_usage IN (0,1)),
  PRIMARY KEY (workspace_id, backend_kind, backend_session_id, turn_id)
);

CREATE INDEX idx_usage_turn_ledger_workspace_updated
  ON usage_turn_ledger(workspace_id, updated_at);

CREATE INDEX idx_usage_turn_ledger_conversation_started
  ON usage_turn_ledger(workspace_id, conversation_id, started_at);

CREATE INDEX idx_usage_turn_ledger_bot_updated
  ON usage_turn_ledger(workspace_id, bot_id, updated_at);

CREATE TABLE usage_session_watermarks (
  workspace_id TEXT NOT NULL,
  backend_kind TEXT NOT NULL CHECK(backend_kind IN ('codex','claude','opencode','antigravity')),
  backend_session_id TEXT NOT NULL,
  current_turn_id TEXT,
  baseline_input_tokens INTEGER NOT NULL DEFAULT 0,
  baseline_cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  baseline_cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  baseline_output_tokens INTEGER NOT NULL DEFAULT 0,
  baseline_reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  latest_input_tokens INTEGER NOT NULL DEFAULT 0,
  latest_cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  latest_cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  latest_output_tokens INTEGER NOT NULL DEFAULT 0,
  latest_reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, backend_kind, backend_session_id)
);

CREATE TABLE usage_analytics_backfill_state (
  version INTEGER PRIMARY KEY,
  completed_at TEXT NOT NULL,
  processed_events INTEGER NOT NULL DEFAULT 0
);
