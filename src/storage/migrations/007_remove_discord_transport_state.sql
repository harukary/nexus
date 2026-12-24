-- Native conversations, backend-session mappings, message history, and provider credentials
-- are independent from the obsolete transport tables. Do not reset them.
DROP TABLE IF EXISTS channel_bindings;
DROP TABLE IF EXISTS channel_policies;
DROP TABLE IF EXISTS discord_channel_controls;
DROP TABLE IF EXISTS discord_channel_profiles;
DROP TABLE IF EXISTS discord_question_answers;
DROP TABLE IF EXISTS discord_question_selection_drafts;
DROP TABLE IF EXISTS discord_thread_whoami_notices;
DROP TABLE IF EXISTS outbound_queue;
DROP TABLE IF EXISTS setting_change_requests;
DROP TABLE IF EXISTS approval_action_tokens;

ALTER TABLE runtime_settings DROP COLUMN discord_reply_mode_codex;
ALTER TABLE runtime_settings DROP COLUMN discord_reply_mode_opencode;
ALTER TABLE runtime_settings DROP COLUMN discord_reply_mode_claude;
