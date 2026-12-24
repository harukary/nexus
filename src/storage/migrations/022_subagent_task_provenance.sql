-- Worker execution provenance belongs to its existing Task, never to the mutable definition.
ALTER TABLE tasks ADD COLUMN subagent_json TEXT
  CHECK(subagent_json IS NULL OR json_valid(subagent_json));
