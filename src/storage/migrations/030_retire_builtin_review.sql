-- Retire only the built-in system schedule, not user-created automations.
-- Preserve completed runs and reconcile a dispatch with its accepted receipt.
CREATE TEMP TABLE retired_review_jobs AS
SELECT workspace_id,id FROM cron_jobs
WHERE name='global-context-review-daily'
  AND target_kind='conversation' AND conversation_id='system:global-context-review';

UPDATE cron_runs AS r
SET state='accepted', reason_code=NULL,
    finished_at_ms=CAST(unixepoch()*1000 AS INTEGER),
    generation=s.generation, backend_kind=s.backend_kind,
    backend_session_id=s.backend_session_id, turn_id=s.turn_id
FROM conversation_send_requests AS s
WHERE r.state='dispatching' AND s.status='accepted'
  AND s.actor_id='legacy:cron' AND s.workspace_id=r.workspace_id
  AND s.conversation_id=r.conversation_id AND s.request_id=r.request_key
  AND EXISTS (SELECT 1 FROM retired_review_jobs j WHERE j.id=r.job_id AND j.workspace_id=r.workspace_id);

UPDATE cron_runs AS r
SET state=CASE WHEN state='dispatching' THEN 'uncertain' ELSE 'interrupted' END,
    reason_code='automation_retired', finished_at_ms=CAST(unixepoch()*1000 AS INTEGER)
WHERE state IN ('queued','preparing','dispatching')
  AND EXISTS (SELECT 1 FROM retired_review_jobs j WHERE j.id=r.job_id AND j.workspace_id=r.workspace_id);

DELETE FROM cron_jobs
WHERE EXISTS (SELECT 1 FROM retired_review_jobs j WHERE j.id=cron_jobs.id AND j.workspace_id=cron_jobs.workspace_id);
DROP TABLE retired_review_jobs;

-- Generic accepted input provenance and all conversation history remain.
DROP INDEX IF EXISTS conversation_review_inputs_human;
DROP INDEX IF EXISTS idx_conversation_review_inputs_session;
CREATE INDEX idx_conversation_inputs_human ON conversation_inputs(workspace_id, conversation_id, id DESC) WHERE origin='human';
CREATE INDEX idx_conversation_inputs_session ON conversation_inputs(workspace_id, backend_kind, backend_session_id, turn_id);

DROP TABLE context_effect_observations;
DROP TABLE context_effect_evaluation_state;
DROP TABLE context_effect_results;
DROP TABLE context_effect_review_sources;
DROP TABLE context_effect_trackers;
DROP TABLE context_review_candidates;
DROP TABLE conversation_review_state;
