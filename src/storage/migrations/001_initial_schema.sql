-- Nexus initial storage schema.
-- Create all persistent structures and required singleton defaults in one transaction.

CREATE TABLE antigravity_backend_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT NOT NULL,
  conversation_id TEXT,
  thread_id TEXT,
  turn_id TEXT,
  request_id TEXT,
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE approval_action_tokens (
  token TEXT PRIMARY KEY,
  request_key TEXT NOT NULL,
  decision TEXT NOT NULL CHECK(decision IN ('accept', 'decline')),
  expires_at TEXT NOT NULL,
  consumed_at TEXT
);

CREATE TABLE artifacts (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  original_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  sha256 TEXT NOT NULL,
  storage_key TEXT NOT NULL UNIQUE,
  uploaded_by TEXT NOT NULL,
  referenced INTEGER NOT NULL DEFAULT 0 CHECK (referenced IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE automation_settings (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  cron_enabled INTEGER NOT NULL CHECK(cron_enabled IN (0, 1)),
  cron_tick_sec INTEGER NOT NULL CHECK(cron_tick_sec >= 1 AND cron_tick_sec <= 3600),
  updated_at TEXT NOT NULL
);

CREATE TABLE channel_bindings (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK(provider IN ('discord')),
  external_conversation_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  last_turn_id TEXT,
  last_user_id TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE(provider, workspace_id, external_conversation_id)
);

CREATE TABLE channel_policies (
  provider TEXT PRIMARY KEY CHECK(provider IN ('discord')),
  enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)),
  require_mention INTEGER NOT NULL CHECK(require_mention IN (0, 1)),
  group_policy TEXT NOT NULL CHECK(group_policy IN ('restricted', 'open')),
  allowed_guilds TEXT NOT NULL,
  allowed_channels TEXT NOT NULL,
  allowed_users TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE claude_backend_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT NOT NULL,
  conversation_id TEXT,
  thread_id TEXT,
  turn_id TEXT,
  request_id TEXT,
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE codex_backend_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT NOT NULL,
  conversation_id TEXT,
  thread_id TEXT,
  turn_id TEXT,
  request_id TEXT,
  event_method TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE context_effect_evaluation_state (
  workspace_id TEXT PRIMARY KEY,
  last_review_seq INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE context_effect_observations (
  tracker_id TEXT NOT NULL REFERENCES context_effect_trackers(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL,
  review_seq INTEGER NOT NULL REFERENCES context_effect_review_sources(seq),
  outcome TEXT NOT NULL CHECK(outcome IN ('adhered', 'violated', 'uncertain')),
  evidence TEXT NOT NULL,
  PRIMARY KEY(tracker_id, conversation_id)
);

CREATE TABLE context_effect_results (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  owner TEXT NOT NULL,
  target_path TEXT NOT NULL,
  source_revision TEXT NOT NULL,
  verdict TEXT NOT NULL CHECK(verdict IN ('improved', 'no_change', 'needs_revision', 'superseded', 'withdrawn')),
  reason TEXT NOT NULL,
  reviewed_count INTEGER NOT NULL,
  applicable_count INTEGER NOT NULL,
  evidence_json TEXT NOT NULL,
  closed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE context_effect_review_sources (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  source_updated_at TEXT NOT NULL,
  backend_kind TEXT NOT NULL,
  summary TEXT NOT NULL,
  reviewed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(workspace_id, conversation_id, source_updated_at)
);

CREATE TABLE context_effect_trackers (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  owner TEXT NOT NULL CHECK(owner IN ('common', 'user', 'project')),
  target_path TEXT NOT NULL,
  source_revision TEXT NOT NULL,
  expected_behavior TEXT NOT NULL,
  applies_when TEXT NOT NULL,
  backend_kind TEXT NOT NULL CHECK(backend_kind IN ('any', 'codex', 'opencode', 'claude')),
  origin_conversation_id TEXT,
  original_evidence TEXT NOT NULL,
  effective_at TEXT NOT NULL,
  activation_review_seq INTEGER NOT NULL DEFAULT 0,
  last_inventory_review_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(workspace_id, target_path, source_revision, expected_behavior)
);

CREATE TABLE context_review_candidates (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  title TEXT NOT NULL,
  evidence TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending', 'applied', 'rejected', 'implementation_owned')),
  decision_reason TEXT,
  commit_sha TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  reviewed_at TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(workspace_id, content_hash)
);

CREATE TABLE "conversation_ai_settings" (
  workspace_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  backend_kind TEXT CHECK (backend_kind IN ('codex','opencode','claude','antigravity')),
  model TEXT,
  reasoning_effort TEXT,
  revision INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(workspace_id, conversation_id)
);

CREATE TABLE conversation_backend_sessions (
  workspace_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  backend_kind TEXT NOT NULL,
  backend_session_id TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, backend_session_directory TEXT,
  PRIMARY KEY (workspace_id, conversation_id, backend_kind)
);

CREATE TABLE conversation_cwd_requests (
  workspace_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  requested_cwd TEXT NOT NULL,
  requested_by_user_id TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (workspace_id, conversation_id)
);

CREATE TABLE conversation_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  source_key TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE conversation_fork_requests (
  workspace_id TEXT NOT NULL,
  source_conversation_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  client_request_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  child_conversation_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (workspace_id, source_conversation_id, actor_id, client_request_id)
);

CREATE TABLE conversation_host_bindings (
  workspace_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  host_id TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_by TEXT,
  note TEXT,
  PRIMARY KEY (workspace_id, conversation_id)
);

CREATE TABLE conversation_message_snapshots (
  workspace_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  message_id INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  committed_seq INTEGER NOT NULL,
  text TEXT NOT NULL,
  phase TEXT NOT NULL,
  PRIMARY KEY (workspace_id, conversation_id, message_id, revision)
);

CREATE TABLE conversation_project_bindings (
  workspace_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  working_dir TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (workspace_id, conversation_id),
  FOREIGN KEY (workspace_id, project_id)
    REFERENCES projects(workspace_id, id)
    ON DELETE CASCADE
);

CREATE TABLE conversation_question_progress (
  workspace_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  backend_kind TEXT NOT NULL,
  backend_session_id TEXT NOT NULL,
  answers_json TEXT NOT NULL DEFAULT '[]',
  prompts_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL CHECK (status IN ('open','forwarding','resolved','cancelled','uncertain')),
  revision INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(workspace_id, conversation_id, request_id)
);

CREATE TABLE conversation_review_inputs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  input_key TEXT NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN ('human', 'bot', 'cron', 'heartbeat', 'goal', 'task', 'system', 'review')),
  backend_kind TEXT,
  backend_session_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
  CHECK (origin <> 'human' OR backend_kind IS NOT NULL),
  UNIQUE (workspace_id, conversation_id, input_key)
);

CREATE TABLE "conversation_review_state" (
  workspace_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  last_source_updated_at TEXT,
  last_review_backend_kind TEXT CHECK(last_review_backend_kind IN ('codex', 'opencode', 'claude')),
  last_review_thread_id TEXT,
  review_conversation_id TEXT,
  last_review_mode TEXT CHECK(last_review_mode IN ('readonly', 'apply')),
  last_review_status TEXT CHECK(last_review_status IN ('succeeded', 'failed', 'skipped')),
  last_review_summary TEXT,
  last_review_result_json TEXT,
  last_reviewed_at TEXT,
  last_applied_at TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, review_failure_count INTEGER NOT NULL DEFAULT 0, next_retry_at TEXT, last_source_input_id INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (workspace_id, conversation_id)
);

CREATE TABLE conversation_send_requests (
  workspace_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('reserved','accepted','uncertain','rejected')),
  backend_kind TEXT,
  backend_session_id TEXT,
  turn_id TEXT,
  mode TEXT CHECK(mode IN ('start','steer')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(workspace_id, conversation_id, actor_id, request_id)
);

CREATE TABLE conversation_threads (
  workspace_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, conversation_id)
);

CREATE TABLE "conversation_turns" (
  workspace_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  backend_kind TEXT NOT NULL CHECK (backend_kind IN ('codex','opencode','claude','antigravity')),
  backend_session_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('running','completed','failed','interrupted','unknown')),
  started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(workspace_id, backend_kind, backend_session_id, turn_id)
);

CREATE TABLE conversations (
  workspace_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, title TEXT, pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)), archived_at TEXT, attr_revision INTEGER NOT NULL DEFAULT 0 CHECK (attr_revision >= 0), execution_head_backend TEXT CHECK (execution_head_backend IN ('codex','opencode','claude','antigravity')), execution_head_session_id TEXT, execution_head_generation INTEGER NOT NULL DEFAULT 0 CHECK (execution_head_generation >= 0), parent_conversation_id TEXT, parent_generation INTEGER, fork_boundary_kind TEXT CHECK (fork_boundary_kind IN ('latest','beforeInput','afterMessage')), fork_boundary_message_id INTEGER, fork_boundary_revision INTEGER, fork_intent TEXT CHECK (fork_intent IN ('fork','edit','retry')), fork_mode TEXT CHECK (fork_mode IN ('native_fork','context_handoff','fresh')), handoff_meta_json TEXT,
  PRIMARY KEY (workspace_id, conversation_id)
);

CREATE TABLE "cron_jobs" (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)),
  schedule_kind TEXT NOT NULL CHECK(schedule_kind IN ('at', 'every', 'hourly', 'interval', 'daily', 'weekly')),
  schedule_at_ms INTEGER,
  schedule_every_sec INTEGER,
  schedule_timezone TEXT,
  schedule_minute INTEGER,
  schedule_hour INTEGER,
  schedule_weekday INTEGER,
  workspace_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  message TEXT NOT NULL,
  delete_after_run INTEGER NOT NULL CHECK(delete_after_run IN (0, 1)),
  running INTEGER NOT NULL CHECK(running IN (0, 1)),
  next_run_at_ms INTEGER,
  last_run_at_ms INTEGER,
  last_status TEXT CHECK(last_status IN ('ok', 'error', 'skipped')),
  last_error TEXT,
  last_duration_ms INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  target_kind TEXT NOT NULL DEFAULT 'conversation',
  target_conversation_id TEXT,
  target_guild_id TEXT,
  target_channel_id TEXT,
  thread_mode TEXT,
  thread_name TEXT,
  thread_auto_archive_duration INTEGER,
  reusable_thread_conversation_id TEXT
, probe_json TEXT, condition_json TEXT);

CREATE TABLE devices (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  platform TEXT CHECK (platform IS NULL OR platform IN ('ios', 'android', 'other')),
  token_hash TEXT NOT NULL UNIQUE,
  scope TEXT NOT NULL DEFAULT 'mobile_operator' CHECK (scope IN ('mobile_operator')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_used_at TEXT,
  revoked_at TEXT
);

CREATE TABLE discord_channel_controls (
  channel_id TEXT PRIMARY KEY,
  paused INTEGER NOT NULL CHECK(paused IN (0, 1)),
  updated_at TEXT NOT NULL
);

CREATE TABLE "discord_channel_profiles" (
  workspace_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  cwd_override TEXT NOT NULL,
  backend_kind_override TEXT CHECK(backend_kind_override IN ('codex', 'opencode', 'claude', 'antigravity')),
  model_override TEXT,
  reasoning_effort_override TEXT CHECK(reasoning_effort_override IN ('none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra')),
  send_policy_override TEXT CHECK(send_policy_override IN ('allow', 'deny')),
  group_activation_override TEXT CHECK(group_activation_override IN ('mention', 'always')),
  updated_at TEXT NOT NULL,
  reply_mode_codex_override TEXT CHECK(reply_mode_codex_override IN ('concise', 'full')),
  reply_mode_opencode_override TEXT CHECK(reply_mode_opencode_override IN ('concise', 'full')), reply_mode_claude_override TEXT CHECK (reply_mode_claude_override IN ('concise', 'full')),
  PRIMARY KEY (workspace_id, channel_id)
);

CREATE TABLE discord_question_answers (
  request_id TEXT PRIMARY KEY,
  answers_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE discord_question_selection_drafts (
  request_id TEXT NOT NULL,
  question_index INTEGER NOT NULL,
  user_id TEXT NOT NULL,
  selected_indexes_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (request_id, question_index, user_id)
);

CREATE TABLE discord_thread_lifecycle (
  workspace_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  guild_id TEXT NOT NULL,
  parent_channel_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('closed_pending_cleanup', 'deleted_pending_cleanup', 'cleanup_completed', 'cleanup_cancelled')),
  reason TEXT NOT NULL CHECK(reason IN ('archived', 'deleted')),
  closed_at TEXT NOT NULL,
  cleanup_after TEXT NOT NULL,
  cleanup_completed_at TEXT,
  cleanup_cancelled_at TEXT,
  cleanup_error TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, conversation_id)
);

CREATE TABLE discord_thread_whoami_notices (
  workspace_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, notice_text TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (workspace_id, conversation_id)
);

CREATE TABLE discord_turn_presentation (
  workspace_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  status_message_id TEXT,
  last_message_id TEXT,
  last_message_text TEXT,
  state TEXT NOT NULL DEFAULT 'running' CHECK(state IN ('running', 'completed', 'failed', 'interrupted')),
  pending_finish_state TEXT CHECK(pending_finish_state IN ('completed', 'failed', 'interrupted')),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, metadata_json TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (workspace_id, thread_id, turn_id)
);

CREATE TABLE event_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK(source IN ('discord', 'ui', 'app-server', 'system')),
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE heartbeat_settings (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)),
  interval_sec INTEGER NOT NULL CHECK(interval_sec >= 3600 AND interval_sec <= 604800),
  workspace_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  run_on_startup INTEGER NOT NULL CHECK(run_on_startup IN (0, 1)),
  updated_at TEXT NOT NULL
, schedule_kind TEXT NOT NULL DEFAULT 'interval' CHECK(schedule_kind IN ('interval', 'daily')), schedule_timezone TEXT, schedule_hour INTEGER, schedule_minute INTEGER);

CREATE TABLE host_artifacts (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  source_host_id TEXT NOT NULL,
  stored_rel_path TEXT NOT NULL,
  file_name TEXT NOT NULL,
  content_type TEXT,
  size_bytes INTEGER,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE monitoring_turn_dimensions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  backend_kind TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  model TEXT,
  provider TEXT,
  reasoning_effort TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(workspace_id, backend_kind, thread_id, turn_id)
);

CREATE TABLE "nexus_goal_task_attachments" (
  goal_id TEXT NOT NULL,
  goal_generation INTEGER NOT NULL,
  task_id TEXT NOT NULL,
  role TEXT,
  attached_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  terminal_at TEXT,
  resume_sent_at TEXT,
  detached_at TEXT,
  detach_reason TEXT, resume_claimed_at TEXT,
  PRIMARY KEY(goal_id, task_id),
  FOREIGN KEY(goal_id) REFERENCES "nexus_goals"(id) ON DELETE CASCADE,
  FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE
);

CREATE TABLE "nexus_goals" (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 1,
  objective TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'waiting', 'paused', 'blocked', 'usage_limited', 'complete', 'cancelled')),
  created_by TEXT NOT NULL CHECK (created_by IN ('user', 'agent', 'system')),
  min_usage_remaining_percent INTEGER CHECK (min_usage_remaining_percent BETWEEN 0 AND 100),
  blocked_reason TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  completed_at TEXT,
  cancelled_at TEXT,
  continuation_requested_at TEXT,
  continuation_reason TEXT,
  continuation_sent_at TEXT,
  continuation_last_error TEXT
, usage_reset_at INTEGER, usage_limit_id TEXT, continuation_claimed_at TEXT, continuation_request_id TEXT);

CREATE TABLE opencode_backend_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT NOT NULL,
  conversation_id TEXT,
  thread_id TEXT,
  turn_id TEXT,
  request_id TEXT,
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE opencode_message_queue (
  turn_id TEXT PRIMARY KEY,
  payload TEXT NOT NULL
);

CREATE TABLE outbound_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL CHECK(provider IN ('discord')),
  workspace_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  external_conversation_id TEXT NOT NULL,
  method TEXT NOT NULL,
  text TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending', 'sent', 'failed', 'dead')),
  attempts INTEGER NOT NULL,
  next_retry_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
, dedupe_key TEXT, delivery_progress_json TEXT NOT NULL DEFAULT '[]');

CREATE TABLE pairing_requests (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  server_id TEXT NOT NULL,
  origin TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE "pending_approvals" (
  request_key TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  backend_kind TEXT CHECK(backend_kind IN ('codex', 'opencode', 'claude', 'antigravity')),
  method TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending', 'timing_out', 'forwarding', 'accepted', 'declined', 'expired', 'orphaned')),
  created_at TEXT NOT NULL,
  status_updated_at TEXT NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  last_attempted_at TEXT,
  last_error_code TEXT,
  last_error_message TEXT,
  resolved_at TEXT
);

CREATE TABLE project_roots (
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  path TEXT NOT NULL,
  access TEXT NOT NULL CHECK(access IN ('read_write', 'read_only')),
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (workspace_id, project_id, path),
  FOREIGN KEY (workspace_id, project_id)
    REFERENCES projects(workspace_id, id)
    ON DELETE CASCADE
);

CREATE TABLE projects (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  primary_root TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, primary_root)
);

CREATE TABLE restart_runtime_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  generation INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL CHECK(state IN ('idle', 'draining', 'restarting', 'failed')),
  request_id TEXT,
  owner_pid INTEGER,
  owner_started_at TEXT,
  started_at TEXT,
  deadline_at TEXT,
  failure_reason TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE runtime_settings (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  model TEXT NOT NULL,
  approval_policy TEXT NOT NULL,
  web_search_mode TEXT NOT NULL CHECK(web_search_mode IN ('disabled', 'cached', 'live')),
  updated_at TEXT NOT NULL
, cwd_policy TEXT NOT NULL
CHECK(cwd_policy IN ('restricted', 'unrestricted'))
DEFAULT 'unrestricted', discord_reply_mode_codex TEXT NOT NULL
CHECK(discord_reply_mode_codex IN ('concise', 'full'))
DEFAULT 'concise', discord_reply_mode_opencode TEXT NOT NULL
CHECK(discord_reply_mode_opencode IN ('concise', 'full'))
DEFAULT 'concise', discord_reply_mode_claude TEXT NOT NULL CHECK (discord_reply_mode_claude IN ('concise', 'full')) DEFAULT 'concise');

CREATE TABLE server_identity (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  server_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE session_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK(provider IN ('discord', 'ui', 'app-server')),
  direction TEXT NOT NULL CHECK(direction IN ('inbound', 'outbound')),
  text TEXT NOT NULL,
  external_conversation_id TEXT,
  created_at TEXT NOT NULL
, conversation_id TEXT, generation INTEGER, turn_id TEXT, item_key TEXT, kind TEXT, phase TEXT, revision INTEGER NOT NULL DEFAULT 1, updated_at TEXT, source_conversation_id TEXT, source_message_id INTEGER, source_work_target_json TEXT, committed_seq INTEGER, file_refs_json TEXT, artifact_ids_json TEXT, input_boundary_seq INTEGER);

CREATE TABLE setting_change_requests (
  id TEXT PRIMARY KEY,
  requested_conversation_id TEXT NOT NULL,
  requested_message TEXT NOT NULL,
  changes_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending_admin', 'applying', 'applied', 'declined', 'failed')),
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  resolved_by TEXT,
  resolution_note TEXT
, status_updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);

CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  command_json TEXT NOT NULL,
  command_display TEXT NOT NULL,
  cwd TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed')),
  pid INTEGER,
  exit_code INTEGER,
  log_path TEXT NOT NULL,
  result_path TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  notified_started_at TEXT,
  notified_finished_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
, started_notification_claimed_at TEXT, finished_notification_claimed_at TEXT);

CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  abs_path TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX conversation_review_inputs_human ON conversation_review_inputs(workspace_id, conversation_id, id DESC) WHERE origin = 'human';

CREATE INDEX idx_antigravity_backend_events_created_id
  ON antigravity_backend_events(created_at, id);

CREATE INDEX idx_antigravity_backend_events_lookup
  ON antigravity_backend_events(workspace_id, thread_id, turn_id, created_at);

CREATE INDEX idx_antigravity_backend_events_type_created_id
  ON antigravity_backend_events(event_type, created_at, id);

CREATE INDEX idx_antigravity_backend_events_workspace_created_id
  ON antigravity_backend_events(workspace_id, created_at, id);

CREATE INDEX idx_approval_action_tokens_consumed_token
  ON approval_action_tokens(consumed_at, token);

CREATE INDEX idx_approval_action_tokens_expires_token
  ON approval_action_tokens(expires_at, token);

CREATE INDEX idx_artifacts_conversation ON artifacts(workspace_id, conversation_id, created_at DESC);

CREATE INDEX idx_channel_bindings_thread_id ON channel_bindings(thread_id);

CREATE INDEX idx_claude_backend_events_created_id
  ON claude_backend_events(created_at, id);

CREATE INDEX idx_claude_backend_events_lookup
  ON claude_backend_events(workspace_id, thread_id, turn_id, created_at);

CREATE INDEX idx_claude_backend_events_type_created_id
  ON claude_backend_events(event_type, created_at, id);

CREATE INDEX idx_claude_backend_events_workspace_created_id
  ON claude_backend_events(workspace_id, created_at, id);

CREATE INDEX idx_codex_backend_events_created_id
  ON codex_backend_events(created_at, id);

CREATE INDEX idx_codex_backend_events_lookup
  ON codex_backend_events(workspace_id, thread_id, turn_id, created_at);

CREATE INDEX idx_codex_backend_events_method_created_id
  ON codex_backend_events(event_method, created_at, id);

CREATE INDEX idx_codex_backend_events_workspace_created_id
  ON codex_backend_events(workspace_id, created_at, id);

CREATE INDEX idx_context_effect_observations_tracker
  ON context_effect_observations(tracker_id, outcome);

CREATE INDEX idx_context_effect_results_workspace
  ON context_effect_results(workspace_id, closed_at);

CREATE INDEX idx_context_effect_review_sources_workspace
  ON context_effect_review_sources(workspace_id, seq);

CREATE INDEX idx_context_effect_trackers_workspace ON context_effect_trackers(workspace_id, created_at);

CREATE INDEX idx_context_review_candidates_status
  ON context_review_candidates(workspace_id, status, created_at);

CREATE INDEX idx_conversation_backend_sessions_by_backend_session
  ON conversation_backend_sessions(workspace_id, backend_kind, backend_session_id);

CREATE INDEX idx_conversation_backend_sessions_by_backend_session_directory
  ON conversation_backend_sessions(workspace_id, backend_kind, backend_session_directory);

CREATE INDEX idx_conversation_events_conversation ON conversation_events(workspace_id, conversation_id, seq);

CREATE UNIQUE INDEX idx_conversation_events_source ON conversation_events(workspace_id, conversation_id, source_key)
  WHERE source_key IS NOT NULL;

CREATE INDEX idx_conversation_host_bindings_by_host
  ON conversation_host_bindings(host_id, updated_at DESC);

CREATE INDEX idx_conversation_message_snapshots_seq
  ON conversation_message_snapshots(workspace_id, conversation_id, committed_seq);

CREATE INDEX idx_conversation_project_bindings_project
  ON conversation_project_bindings(workspace_id, project_id, updated_at DESC);

CREATE INDEX idx_conversation_review_inputs_session ON conversation_review_inputs(workspace_id, backend_kind, backend_session_id, turn_id);

CREATE INDEX idx_conversation_review_state_reviewed_at
  ON conversation_review_state(last_reviewed_at);

CREATE INDEX idx_conversation_review_state_updated_at
  ON conversation_review_state(updated_at);

CREATE INDEX idx_conversation_threads_conversation_id ON conversation_threads(conversation_id);

CREATE INDEX idx_conversation_turns_conversation ON conversation_turns(workspace_id, conversation_id, generation, updated_at DESC);

CREATE INDEX idx_conversations_parent ON conversations(workspace_id, parent_conversation_id, created_at DESC);

CREATE INDEX idx_conversations_pinned_updated ON conversations(workspace_id, pinned DESC, updated_at DESC, conversation_id DESC);

CREATE INDEX idx_conversations_recent ON conversations(workspace_id, updated_at DESC);

CREATE INDEX idx_devices_active ON devices(revoked_at, created_at DESC);

CREATE INDEX idx_discord_thread_lifecycle_due
ON discord_thread_lifecycle(status, cleanup_after);

CREATE INDEX idx_discord_thread_lifecycle_thread
ON discord_thread_lifecycle(workspace_id, thread_id);

CREATE INDEX idx_discord_thread_whoami_notices_thread
  ON discord_thread_whoami_notices(thread_id, updated_at DESC);

CREATE INDEX idx_discord_turn_presentation_updated
  ON discord_turn_presentation(updated_at);

CREATE INDEX idx_event_log_created_id
  ON event_log(created_at, id);

CREATE INDEX idx_event_log_event_type_created_id
  ON event_log(event_type, created_at, id);

CREATE INDEX idx_event_log_source_created_id
  ON event_log(source, created_at, id);

CREATE INDEX idx_event_log_workspace_event_type_created_id
  ON event_log(workspace_id, event_type, created_at, id);

CREATE INDEX idx_host_artifacts_by_conversation
  ON host_artifacts(workspace_id, conversation_id, created_at DESC);

CREATE INDEX idx_monitoring_turn_dimensions_lookup
  ON monitoring_turn_dimensions(workspace_id, backend_kind, model, thread_id, turn_id, updated_at);

CREATE INDEX idx_nexus_goal_task_attachments_goal_terminal
  ON nexus_goal_task_attachments(goal_id, terminal_at, resume_sent_at);

CREATE INDEX idx_nexus_goal_task_attachments_task
  ON nexus_goal_task_attachments(task_id);

CREATE INDEX idx_nexus_goals_conversation_created_at
  ON nexus_goals(workspace_id, conversation_id, created_at DESC);

CREATE INDEX idx_nexus_goals_pending_continuation
  ON nexus_goals(status, continuation_requested_at, continuation_sent_at);

CREATE UNIQUE INDEX idx_nexus_goals_unfinished
  ON nexus_goals(workspace_id, conversation_id)
  WHERE status IN ('active', 'waiting', 'paused', 'blocked', 'usage_limited');

CREATE INDEX idx_opencode_backend_events_created_id
  ON opencode_backend_events(created_at, id);

CREATE INDEX idx_opencode_backend_events_lookup
  ON opencode_backend_events(workspace_id, thread_id, turn_id, created_at);

CREATE INDEX idx_opencode_backend_events_type_created_id
  ON opencode_backend_events(event_type, created_at, id);

CREATE INDEX idx_opencode_backend_events_workspace_created_id
  ON opencode_backend_events(workspace_id, created_at, id);

CREATE UNIQUE INDEX idx_outbound_dedupe_key ON outbound_queue(dedupe_key);

CREATE INDEX idx_outbound_queue_conversation_cleanup
  ON outbound_queue(provider, workspace_id, external_conversation_id, id);

CREATE INDEX idx_outbound_queue_status_retry_id
  ON outbound_queue(status, next_retry_at, id);

CREATE INDEX idx_outbound_queue_status_updated_id
  ON outbound_queue(status, updated_at, id);

CREATE INDEX idx_outbound_queue_terminal_retention
  ON outbound_queue(status, id)
  WHERE status IN ('sent', 'dead');

CREATE INDEX idx_outbound_queue_thread_cleanup
  ON outbound_queue(workspace_id, thread_id, id);

CREATE INDEX idx_pairing_requests_active ON pairing_requests(consumed_at, expires_at);

CREATE INDEX idx_pending_approvals_status_resolved_request_key
  ON pending_approvals(status, resolved_at, request_key);

CREATE INDEX idx_pending_approvals_timeout_claim
  ON pending_approvals(status, created_at, last_attempted_at, request_key);

CREATE INDEX idx_projects_updated_at
  ON projects(workspace_id, updated_at DESC);

CREATE UNIQUE INDEX idx_session_messages_canonical_item ON session_messages(workspace_id, conversation_id, item_key)
  WHERE conversation_id IS NOT NULL AND item_key IS NOT NULL;

CREATE INDEX idx_session_messages_conversation ON session_messages(workspace_id, conversation_id, id DESC);

CREATE INDEX idx_session_messages_created_id
  ON session_messages(created_at, id);

CREATE INDEX idx_session_messages_thread_id_id
  ON session_messages(thread_id, id);

CREATE INDEX idx_session_messages_workspace_direction_created_id
  ON session_messages(workspace_id, direction, created_at, id);

CREATE INDEX idx_session_messages_workspace_thread_id_id
  ON session_messages(workspace_id, thread_id, id);

CREATE INDEX idx_setting_change_requests_status_resolved_id
  ON setting_change_requests(status, resolved_at, id);

CREATE INDEX idx_tasks_conversation_created_at
  ON tasks(conversation_id, created_at DESC);

CREATE INDEX idx_tasks_status_created_at
  ON tasks(status, created_at DESC);

INSERT INTO automation_settings (id, cron_enabled, cron_tick_sec, updated_at)
VALUES (1, 0, 60, CURRENT_TIMESTAMP);

INSERT INTO channel_policies (provider, enabled, require_mention, group_policy, allowed_guilds, allowed_channels, allowed_users, updated_at)
VALUES ('discord', 1, 1, 'restricted', '', '', '', CURRENT_TIMESTAMP);

INSERT INTO heartbeat_settings (id, enabled, interval_sec, workspace_id, conversation_id, run_on_startup, updated_at, schedule_kind, schedule_timezone, schedule_hour, schedule_minute)
VALUES (1, 0, 3600, 'default', 'heartbeat-main', 0, CURRENT_TIMESTAMP, 'interval', NULL, NULL, NULL);

INSERT INTO restart_runtime_state (id, generation, state, request_id, owner_pid, owner_started_at, started_at, deadline_at, failure_reason, updated_at)
VALUES (1, 0, 'idle', NULL, NULL, NULL, NULL, NULL, NULL, CURRENT_TIMESTAMP);

INSERT INTO runtime_settings (id, model, approval_policy, web_search_mode, updated_at, cwd_policy, discord_reply_mode_codex, discord_reply_mode_opencode, discord_reply_mode_claude)
VALUES (1, 'openai-codex/gpt-5.3-codex-spark', 'never', 'live', CURRENT_TIMESTAMP, 'unrestricted', 'concise', 'concise', 'concise');

