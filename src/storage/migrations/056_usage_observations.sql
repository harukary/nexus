-- SQLite UTC timestamps and ISO strings must share the same lexical ordering.
UPDATE usage_skill_events SET created_at = strftime('%Y-%m-%dT%H:%M:%fZ', created_at)
WHERE strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS NOT NULL
  AND created_at <> strftime('%Y-%m-%dT%H:%M:%fZ', created_at);

-- Only numeric counters and opaque result identities, never message contents.
ALTER TABLE usage_turn_ledger ADD COLUMN claude_results_json TEXT;
ALTER TABLE usage_turn_ledger ADD COLUMN usage_uncertain INTEGER NOT NULL DEFAULT 0;
-- Already aggregated values cannot establish whether earlier results were replaced.
UPDATE usage_turn_ledger SET usage_uncertain = 1
WHERE backend_kind = 'claude' AND has_cumulative_usage = 1;

CREATE INDEX idx_usage_active_or_failed ON conversation_turns(workspace_id, backend_kind, updated_at DESC)
  WHERE status IN ('running','failed');
