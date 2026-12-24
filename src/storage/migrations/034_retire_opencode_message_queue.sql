-- Never replay or silently discard an old adapter-owned input.
-- The migration transaction rolls back completely if any rows remain.
CREATE TEMP TABLE opencode_queue_retirement_guard (
  pending_count INTEGER CONSTRAINT legacy_opencode_queue_nonempty_recover_on_previous_release CHECK (pending_count = 0)
);
INSERT INTO opencode_queue_retirement_guard SELECT COUNT(*) FROM opencode_message_queue;
DROP TABLE opencode_queue_retirement_guard;
DROP TABLE opencode_message_queue;
