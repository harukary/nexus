-- Retain the selected source identity and revision, not duplicated definition bodies.
ALTER TABLE conversation_messages ADD COLUMN invocations_json TEXT
  CHECK(invocations_json IS NULL OR json_valid(invocations_json));
ALTER TABLE conversation_send_requests ADD COLUMN input_invocations_json TEXT
  CHECK(input_invocations_json IS NULL OR json_valid(input_invocations_json));
