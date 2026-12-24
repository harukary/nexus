-- Preserve unconfirmed approval outcomes rather than returning them to the pending queue.
DROP TRIGGER approval_history_insert;
DROP TRIGGER approval_history_status;
DROP TRIGGER approval_history_turn;

ALTER TABLE pending_approvals RENAME TO pending_approvals_previous;
CREATE TABLE pending_approvals (
  request_key TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  backend_kind TEXT CHECK(backend_kind IN ('codex', 'opencode', 'claude', 'antigravity')),
  method TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending', 'timing_out', 'forwarding', 'accepted', 'declined', 'expired', 'orphaned', 'uncertain')),
  created_at TEXT NOT NULL,
  status_updated_at TEXT NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  last_attempted_at TEXT,
  last_error_code TEXT,
  last_error_message TEXT,
  resolved_at TEXT,
  attempted_decision TEXT CHECK(attempted_decision IN ('accept','decline'))
);
INSERT INTO pending_approvals (
  request_key,workspace_id,thread_id,turn_id,backend_kind,method,payload_json,status,
  created_at,status_updated_at,attempt_count,last_attempted_at,last_error_code,last_error_message,resolved_at,attempted_decision
)
SELECT request_key,workspace_id,thread_id,turn_id,backend_kind,method,payload_json,
  CASE WHEN status='pending' AND attempt_count>0 THEN 'uncertain' ELSE status END,
  created_at,status_updated_at,attempt_count,last_attempted_at,last_error_code,last_error_message,resolved_at,
  CASE WHEN status='timing_out' OR (status='pending' AND attempt_count>0) THEN 'decline' ELSE NULL END
FROM pending_approvals_previous;
DROP TABLE pending_approvals_previous;
CREATE INDEX idx_pending_approvals_status_resolved_request_key ON pending_approvals(status,resolved_at,request_key);
CREATE INDEX idx_pending_approvals_timeout_claim ON pending_approvals(status,created_at,last_attempted_at,request_key);
CREATE INDEX idx_approvals_native_turn ON pending_approvals(workspace_id,backend_kind,thread_id,turn_id);

CREATE TRIGGER approval_history_insert AFTER INSERT ON pending_approvals
BEGIN
  -- An approval arriving after a reset or after deletion cannot authorize old native work.
  UPDATE pending_approvals SET status='orphaned',status_updated_at=CURRENT_TIMESTAMP,resolved_at=CURRENT_TIMESTAMP
  WHERE request_key=NEW.request_key AND status='pending' AND EXISTS(
    SELECT 1 FROM conversation_turns t LEFT JOIN conversations c ON c.workspace_id=t.workspace_id AND c.conversation_id=t.conversation_id
    WHERE t.workspace_id=NEW.workspace_id AND t.backend_kind=NEW.backend_kind AND t.backend_session_id=NEW.thread_id AND t.turn_id=NEW.turn_id
      AND (c.conversation_id IS NULL OR c.generation<>t.generation));
  INSERT INTO conversation_events(workspace_id,conversation_id,event_type,payload_json)
  SELECT t.workspace_id,t.conversation_id,'interaction.opened',json_object('requestId',NEW.request_key,'kind','approval','status',NEW.status,'turnId',t.turn_id)
  FROM conversation_turns t JOIN conversations c ON c.workspace_id=t.workspace_id AND c.conversation_id=t.conversation_id
  WHERE t.workspace_id=NEW.workspace_id AND t.backend_kind=NEW.backend_kind AND t.backend_session_id=NEW.thread_id AND t.turn_id=NEW.turn_id AND t.generation=c.generation;
END;
CREATE TRIGGER approval_history_status AFTER UPDATE OF status ON pending_approvals WHEN OLD.status<>NEW.status
BEGIN
  INSERT INTO conversation_events(workspace_id,conversation_id,event_type,payload_json)
  SELECT t.workspace_id,t.conversation_id,'interaction.updated',json_object('requestId',NEW.request_key,'kind','approval','status',NEW.status,'turnId',t.turn_id)
  FROM conversation_turns t JOIN conversations c ON c.workspace_id=t.workspace_id AND c.conversation_id=t.conversation_id
  WHERE t.workspace_id=NEW.workspace_id AND t.backend_kind=NEW.backend_kind AND t.backend_session_id=NEW.thread_id AND t.turn_id=NEW.turn_id AND t.generation=c.generation;
END;
CREATE TRIGGER approval_history_turn AFTER INSERT ON conversation_turns
BEGIN
  INSERT INTO conversation_events(workspace_id,conversation_id,event_type,payload_json)
  SELECT NEW.workspace_id,NEW.conversation_id,'interaction.opened',json_object('requestId',a.request_key,'kind','approval','status',a.status,'turnId',NEW.turn_id)
  FROM pending_approvals a JOIN conversations c ON c.workspace_id=NEW.workspace_id AND c.conversation_id=NEW.conversation_id
  WHERE a.workspace_id=NEW.workspace_id AND a.backend_kind=NEW.backend_kind AND a.thread_id=NEW.backend_session_id AND a.turn_id=NEW.turn_id AND NEW.generation=c.generation;
END;
