-- Historical rows have unknown launch provenance; do not backfill it from a
-- Thread's current binding or newest input.
ALTER TABLE tasks ADD COLUMN execution_source_json TEXT CHECK(execution_source_json IS NULL OR json_valid(execution_source_json));
ALTER TABLE nexus_goals ADD COLUMN execution_source_json TEXT CHECK(execution_source_json IS NULL OR json_valid(execution_source_json));
ALTER TABLE conversation_inputs ADD COLUMN causal_origin TEXT;
UPDATE conversation_inputs SET causal_origin=origin WHERE origin IN ('human','bot','cron');
