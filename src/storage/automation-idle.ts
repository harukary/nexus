import type {DatabaseSync} from "node:sqlite";
import type {AutomationEvent} from "./types.js";
import type {TurnMetadata} from "../conversations/turn-metadata.js";
import {hasPendingThreadWork} from "./conversation-work.js";

export type IdleEventCandidate={
  jobId:string;revision:string;event:AutomationEvent;nextCheckAtMs:number;
  quietSinceMs:number|null;boundarySeq:number|null;
};
export type IdleEventState={status:"stale"|"busy"}|{status:"ready";boundarySeq:number;metadata:TurnMetadata|null};

/** The candidate must still be the latest accepted input of this generation.
 * A terminal turn alone is not enough: reservations, queue, interactions,
 * tasks and Goals can all precede additional work. */
export function readIdleEventState(db:DatabaseSync,event:AutomationEvent):IdleEventState{
  const args=[event.workspaceId,event.conversationId,event.generation] as const;
  const thread=db.prepare("SELECT generation,archived_at AS archivedAt FROM conversations WHERE workspace_id=? AND conversation_id=?")
    .get(event.workspaceId,event.conversationId);
  if(!thread||thread.archivedAt!==null||thread.generation!==event.generation)return {status:"stale"};
  const latest=db.prepare("SELECT message_id AS messageId FROM conversation_inputs WHERE workspace_id=? AND conversation_id=? AND generation=? ORDER BY id DESC LIMIT 1")
    .get(...args);
  if(!latest||event.inputMessageId===null||latest.messageId!==event.inputMessageId)return {status:"stale"};
  const turn=db.prepare(`SELECT status,metadata_json AS metadata FROM conversation_turns
    WHERE workspace_id=? AND conversation_id=? AND generation=? AND backend_kind=? AND backend_session_id=? AND turn_id=?`)
    .get(...args,event.backend,event.backendSessionId,event.turnId);
  if(!turn||!["completed","failed","interrupted"].includes(String(turn.status))||
    hasPendingThreadWork(db,event.workspaceId,event.conversationId))return {status:"busy"};
  const row=db.prepare("SELECT MAX(seq) AS seq FROM conversation_events WHERE workspace_id=? AND conversation_id=?")
    .get(event.workspaceId,event.conversationId);
  return {status:"ready",boundarySeq:Number(row?.seq??0),metadata:typeof turn.metadata==="string"?JSON.parse(turn.metadata) as TurnMetadata:null};
}
