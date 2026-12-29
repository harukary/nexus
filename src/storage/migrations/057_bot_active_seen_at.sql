-- When the person was last actively present in a Bot's Home. Reading it (seen_at) can also
-- happen passively, e.g. a client refreshing a Home left open. NULL falls back to seen_at.
ALTER TABLE bots ADD COLUMN active_seen_at TEXT;
