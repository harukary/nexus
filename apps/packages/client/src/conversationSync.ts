import type {
  ConversationExtrasBasis,
  ConversationMessage,
  ConversationQueue,
  ConversationSnapshot,
  ConversationSyncResponse,
  ConversationSyncUnchanged,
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

function extrasBasisOf(sync:Extract<ConversationSyncResponse,{resetRequired:false}>):ConversationExtrasBasis|undefined{
  if(!sync.extrasRevision)return undefined;
  const {aiSettings,executionContext,recoveryRequired,queue,turnSteer,project,interactions,workTarget,goal}=sync;
  return {conversationId:sync.conversation.conversationId,extrasRevision:sync.extrasRevision,
    extras:{aiSettings,executionContext,recoveryRequired,queue,turnSteer,project,interactions,workTarget,goal}};
}

/** Reads a cursor delta, restoring omitted extras from the basis held now. The basis
 * lives in the cache of one Host, device and Thread. If it was replaced while the
 * request was in flight, the delta is read once more without a revision.
 */
export async function readConversationSync(
  conversationId:string,
  basis:()=>ConversationExtrasBasis|undefined,
  read:(extrasRevision?:string)=>Promise<ConversationSyncResponse|ConversationSyncUnchanged>
):Promise<ConversationSyncResponse>{
  const held=()=>{const value=basis();return value?.conversationId===conversationId?value:undefined;};
  const unchanged=(value:ConversationSyncResponse|ConversationSyncUnchanged):value is ConversationSyncUnchanged=>
    !value.resetRequired&&value.extrasRevision!==undefined&&!("aiSettings" in value);
  const response=await read(held()?.extrasRevision);
  if(!unchanged(response))return response;
  const current=held();
  if(current?.extrasRevision===response.extrasRevision)return {...response,...current.extras};
  const full=await read();
  if(unchanged(full))throw new Error("The host omitted conversation state that was not held");
  return full;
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
    goal: sync.goal,
    extrasBasis: extrasBasisOf(sync)
  };
}
