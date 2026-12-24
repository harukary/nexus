-- Preserve the caller snapshot for delayed dispatch and receipt replay.
ALTER TABLE conversations ADD COLUMN creation_agent_source_json TEXT CHECK(creation_agent_source_json IS NULL OR json_valid(creation_agent_source_json));
ALTER TABLE conversation_send_requests ADD COLUMN agent_source_json TEXT CHECK(agent_source_json IS NULL OR json_valid(agent_source_json));
ALTER TABLE conversation_queue_items ADD COLUMN agent_source_json TEXT CHECK(agent_source_json IS NULL OR json_valid(agent_source_json));
