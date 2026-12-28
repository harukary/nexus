-- Everything a Bot tells the person is a notice (a notification or a question).
-- Whether scheduled work rests is derived from notices and when the person last
-- looked, so no per-Automation "ignored" counter is stored.

ALTER TABLE bots ADD COLUMN seen_at TEXT;
UPDATE bots SET seen_at=strftime('%Y-%m-%d %H:%M:%f','now');

CREATE TABLE bot_notices (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('notify','ask')),
  topic_key TEXT NOT NULL,
  thread_id TEXT,
  text TEXT NOT NULL,
  options_json TEXT CHECK(options_json IS NULL OR json_valid(options_json)),
  scope TEXT NOT NULL DEFAULT 'once' CHECK(scope IN ('once','rule_candidate')),
  -- The Home turn that raised it, so an Automation run can show what it reported.
  turn_id TEXT,
  answer_json TEXT CHECK(answer_json IS NULL OR json_valid(answer_json)),
  answered_at TEXT,
  delivered_to_home_at TEXT,
  state TEXT NOT NULL DEFAULT 'open' CHECK(state IN ('open','answered','dismissed','withdrawn','cancelled')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
INSERT INTO bot_notices(id,bot_id,kind,topic_key,thread_id,text,options_json,scope,answer_json,answered_at,
  delivered_to_home_at,state,created_at,updated_at)
SELECT id,bot_id,'ask',COALESCE(topic_key,id),thread_id,text,options_json,scope,answer_json,answered_at,
  delivered_to_home_at,CASE state WHEN 'pending' THEN 'open' ELSE state END,created_at,updated_at
FROM bot_asks;
DROP TABLE bot_asks;
CREATE INDEX idx_bot_notices_state ON bot_notices(bot_id,state,created_at);
CREATE INDEX idx_bot_notices_topic ON bot_notices(bot_id,topic_key,state,updated_at);

UPDATE cron_jobs SET disabled_by='operator' WHERE disabled_by='unresponsive';
ALTER TABLE cron_jobs DROP COLUMN unanswered_runs;
