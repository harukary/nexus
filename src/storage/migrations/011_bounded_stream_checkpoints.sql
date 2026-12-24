-- Live draft invalidations are a bounded synchronization cache, not message history.
ALTER TABLE conversations ADD COLUMN sync_floor_seq INTEGER NOT NULL DEFAULT 0 CHECK(sync_floor_seq >= 0);
ALTER TABLE conversation_events ADD COLUMN transient INTEGER NOT NULL DEFAULT 0 CHECK(transient IN (0,1));

UPDATE conversation_events SET transient=1
WHERE event_type='message.upserted' AND json_valid(payload_json)
  AND json_extract(payload_json,'$.phase') IN ('streaming','delta');

CREATE INDEX idx_conversation_transient_events ON conversation_events(workspace_id,conversation_id,seq DESC) WHERE transient=1;

WITH ranked AS (
  SELECT workspace_id,conversation_id,seq,
    ROW_NUMBER() OVER(PARTITION BY workspace_id,conversation_id ORDER BY seq DESC) AS rank
  FROM conversation_events WHERE transient=1
), floors AS (
  SELECT workspace_id,conversation_id,MAX(seq) AS floor FROM ranked WHERE rank>512 GROUP BY workspace_id,conversation_id
)
UPDATE conversations AS c SET sync_floor_seq=f.floor
FROM floors f WHERE c.workspace_id=f.workspace_id AND c.conversation_id=f.conversation_id;

DELETE FROM conversation_events AS e WHERE transient=1 AND EXISTS (
  SELECT 1 FROM conversations c WHERE c.workspace_id=e.workspace_id AND c.conversation_id=e.conversation_id AND e.seq<=c.sync_floor_seq
);
