CREATE TABLE bot_messaging_settings (
  workspace_id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL CHECK(revision>0),
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  disabled_by TEXT CHECK(disabled_by IN ('operator','bot')),
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE bot_message_routes (
  workspace_id TEXT NOT NULL,
  sender_bot_id TEXT NOT NULL REFERENCES bots(id),
  recipient_bot_id TEXT NOT NULL REFERENCES bots(id),
  kinds TEXT NOT NULL CHECK(json_array_length(kinds)>0),
  allow_reply INTEGER NOT NULL CHECK(allow_reply IN (0,1)),
  reply_locked INTEGER NOT NULL CHECK(reply_locked IN (0,1)),
  disabled_by TEXT CHECK(disabled_by IN ('operator','bot')),
  PRIMARY KEY(workspace_id,sender_bot_id,recipient_bot_id),
  CHECK(sender_bot_id <> recipient_bot_id)
);

CREATE TABLE bot_message_route_changes (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  previous_revision INTEGER NOT NULL,
  new_revision INTEGER NOT NULL,
  actor_type TEXT NOT NULL,
  actor_bot_id TEXT,
  operator_authorization_id TEXT,
  source_turn_id TEXT,
  request_id TEXT NOT NULL,
  before_json TEXT NOT NULL,
  after_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(workspace_id,new_revision),
  CHECK(new_revision=previous_revision+1)
);

CREATE TABLE bot_message_proposals (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  bot_id TEXT NOT NULL REFERENCES bots(id),
  bot_revision INTEGER NOT NULL,
  home_id TEXT NOT NULL,
  input_id INTEGER NOT NULL,
  turn_id TEXT NOT NULL,
  expected_revision INTEGER NOT NULL,
  request_id TEXT NOT NULL,
  document TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  approved_change_id TEXT REFERENCES bot_message_route_changes(id)
);

CREATE TABLE bot_message_route_receipts (
  workspace_id TEXT NOT NULL,
  actor TEXT NOT NULL,
  request_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  result TEXT NOT NULL,
  PRIMARY KEY(workspace_id,actor,request_id)
);

CREATE TABLE bot_messages (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  sender_bot_id TEXT NOT NULL REFERENCES bots(id),
  recipient_bot_id TEXT NOT NULL REFERENCES bots(id),
  request_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('info','question','handoff')),
  subject TEXT,
  text TEXT,
  correlation_id TEXT NOT NULL,
  in_reply_to TEXT UNIQUE REFERENCES bot_messages(id),
  hop INTEGER NOT NULL CHECK((hop=0 AND in_reply_to IS NULL AND correlation_id=id)
                         OR (hop=1 AND in_reply_to IS NOT NULL AND correlation_id=in_reply_to)),
  sender_turn_id TEXT NOT NULL,
  sender_input_id INTEGER NOT NULL,
  wake_id TEXT NOT NULL UNIQUE REFERENCES bot_wakes(id),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  terminal_at INTEGER,
  redacted_at INTEGER,
  revoked TEXT CHECK(revoked IN ('recipient_deleted','sender_deleted','permission_revoked','message_expired')),
  CHECK(text IS NOT NULL OR redacted_at IS NOT NULL),
  CHECK(sender_bot_id <> recipient_bot_id),
  UNIQUE(workspace_id,sender_bot_id,request_id)
);
CREATE INDEX bot_messages_sender ON bot_messages(sender_bot_id,created_at);
CREATE INDEX bot_messages_recipient ON bot_messages(recipient_bot_id,terminal_at);
CREATE INDEX bot_messages_redaction ON bot_messages(workspace_id,terminal_at) WHERE redacted_at IS NULL;
CREATE INDEX bot_message_wake_request ON bot_wakes(bot_id,send_request_id) WHERE send_request_id IS NOT NULL;
CREATE INDEX bot_messages_pending ON bot_messages(workspace_id,expires_at) WHERE terminal_at IS NULL;

-- A work Thread can be reused. Once it carries peer data, keep its descendants restricted.
CREATE TABLE bot_message_sources (
  bot_id TEXT NOT NULL REFERENCES bots(id),
  source TEXT NOT NULL,
  correlations TEXT NOT NULL,
  PRIMARY KEY(bot_id,source)
);
