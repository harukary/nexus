CREATE INDEX idx_approvals_native_turn ON pending_approvals(workspace_id,backend_kind,thread_id,turn_id);
ALTER TABLE conversation_question_progress ADD COLUMN generation INTEGER CHECK(generation IS NULL OR generation>=0);
ALTER TABLE conversation_question_progress ADD COLUMN created_at TEXT;
UPDATE conversation_question_progress AS q SET created_at=q.updated_at,generation=(
  SELECT CASE WHEN COUNT(DISTINCT t.generation)=1 THEN MIN(t.generation) END FROM conversation_turns t
    WHERE t.workspace_id=q.workspace_id AND t.conversation_id=q.conversation_id AND t.backend_kind=q.backend_kind AND t.backend_session_id=q.backend_session_id
);
UPDATE conversation_question_progress AS q SET generation=(
  SELECT c.generation FROM conversations c JOIN conversation_backend_sessions s ON s.workspace_id=c.workspace_id AND s.conversation_id=c.conversation_id
    WHERE c.workspace_id=q.workspace_id AND c.conversation_id=q.conversation_id AND s.backend_kind=q.backend_kind AND s.backend_session_id=q.backend_session_id
)
WHERE q.generation IS NULL AND NOT EXISTS(SELECT 1 FROM conversation_turns t WHERE t.workspace_id=q.workspace_id AND t.backend_kind=q.backend_kind AND t.backend_session_id=q.backend_session_id);
CREATE INDEX idx_questions_history ON conversation_question_progress(workspace_id,conversation_id,created_at DESC,request_id DESC);
CREATE INDEX idx_questions_current ON conversation_question_progress(workspace_id,conversation_id,generation,status);

-- Invalidation belongs to the same transaction as the approval. A request can arrive
-- before the turn/start response, so also publish when the exact turn is recorded.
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
