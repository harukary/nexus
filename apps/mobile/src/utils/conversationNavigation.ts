/** A Thread link keeps the exact host and optional durable message anchor. */
export type ConversationTarget = { serverId: string; conversationId: string; anchorMessageId?: number; focus?: "interaction" | "latest" };

export function conversationRouteParams({serverId,conversationId,anchorMessageId,focus}:ConversationTarget) {
  return {id:conversationId,serverId,...(anchorMessageId!==undefined?{anchor:String(anchorMessageId)}:focus?{focus}:{})};
}
