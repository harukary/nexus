import type {
  ConversationMessage,
  ConversationQueue,
  ConversationSnapshot,
  ConversationSyncResponse,
  ConversationTurn
} from "./types";

export const RECENT_MESSAGE_CACHE_LIMIT = 100;
export const RECENT_TURN_CACHE_LIMIT = 100;

function mergeByKey<T>(current: T[], changed: T[], keyOf: (value: T) => string | number): T[] {
  const values = new Map(current.map((value) => [keyOf(value), value] as const));
  for (const value of changed) values.set(keyOf(value), value);
  return [...values.values()];
}

export function mergeMessages(
  ...lists: ConversationMessage[][]
): ConversationMessage[] {
  return mergeByKey(lists[0] ?? [], lists.slice(1).flat(), (message) => message.messageId)
    .sort((a, b) => a.messageId - b.messageId);
}

export function mergeTurns(...lists: ConversationTurn[][]): ConversationTurn[] {
  return mergeByKey(lists[0] ?? [], lists.slice(1).flat(), (turn) =>
    `${turn.backendKind}:${turn.backendSessionId}:${turn.turnId}`
  ).sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
}



/** Mutations and cursor deltas can arrive in reverse order. Do not regress a
 * confirmed queue revision or optimistically invent one.
 */
export function mergeQueue(current:ConversationQueue|undefined,incoming:ConversationQueue|undefined){
  if(!incoming)return current;
  return !current||incoming.revision>=current.revision?incoming:current;
}

/** Snapshot and delta responses may complete out of order. Preserve the
 * current cursor and the independently revisioned Queue.
 * A cursor reset is handled explicitly by the owning synchronization loop.
 */
export function mergeConversationSnapshot(current:ConversationSnapshot|undefined,incoming:ConversationSnapshot):ConversationSnapshot{
  if(!current)return incoming;
  if(current.conversation.conversationId!==incoming.conversation.conversationId)return current;
  if(incoming.latestSeq<current.latestSeq){
    return {...current,queue:mergeQueue(current.queue,incoming.queue)};
  }
  return {...incoming,queue:mergeQueue(current.queue,incoming.queue)};
}

/** Applies a cursor delta only to the bounded live cache. Historical pages remain separately owned. */
export function applyConversationSync(
  current: ConversationSnapshot,
  sync: Extract<ConversationSyncResponse, { resetRequired: false }>
): ConversationSnapshot {
  if(sync.conversation.conversationId!==current.conversation.conversationId)return current;
  if(sync.cursor<current.latestSeq)return {...current,queue:mergeQueue(current.queue,sync.queue)};
  const messages = mergeMessages(current.messages, sync.messages).slice(-RECENT_MESSAGE_CACHE_LIMIT);
  const turns = mergeTurns(current.turns, sync.turns).slice(-RECENT_TURN_CACHE_LIMIT);
  return {
    ...current,
    conversation: sync.conversation,
    messages,
    turns,
    latestSeq: sync.cursor,
    aiSettings: sync.aiSettings,
    executionContext: sync.executionContext ?? null,
    project: sync.project,
    interactions: sync.interactions,
    ...(sync.recoveryRequired!==undefined?{recoveryRequired:sync.recoveryRequired}:{}),
    queue:mergeQueue(current.queue,sync.queue),
    turnSteer:sync.turnSteer??current.turnSteer,
    workTarget: sync.workTarget,
    goal: sync.goal
  };
}
