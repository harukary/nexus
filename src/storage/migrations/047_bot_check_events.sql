-- Finally evaluated Bot events, so a repeated source never repeats a side effect.
CREATE TABLE bot_events (
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  source_key TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(bot_id,source_key)
);

-- Lightweight Decision calls, for the daily limit and the failure streak.
CREATE TABLE bot_decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  ok INTEGER CHECK(ok IS NULL OR ok IN (0,1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_bot_decisions_bot ON bot_decisions(bot_id,id);
