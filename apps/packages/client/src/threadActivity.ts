import type { NavigationConversation } from "./types";

export type ThreadActivity = "attention" | "unread" | "running";
type ActivityRow = Pick<NavigationConversation, "activityBucket" | "pendingApprovalCount" | "pendingQuestionCount" | "hasFailedTurn">;

/** The host owns the single bucket. Only the device knows which replies it has read. */
export function classifyThreadActivity(row: ActivityRow, unread: boolean): ThreadActivity | null {
  switch (row.activityBucket) {
    case "needs_attention": return "attention";
    case "unread": return unread ? "unread" : null;
    case "running": return "running";
    default: return null;
  }
}

/** Capture the shown reply sequences, never a global cursor or a future thread snapshot.
 * Pass only the unread rows of one confirmed host, after applying local read markers. */
export function replyReadSnapshot(replies: readonly NavigationConversation[]): ReadonlyMap<string, number> {
  const snapshot = new Map<string, number>();
  for (const row of replies) {
    const {conversationId, latestSeq = 0} = row;
    if (!conversationId || row.archivedAt || conversationId.startsWith("system:") ||
        row.activityBucket !== "unread" || !Number.isSafeInteger(latestSeq) ||
        latestSeq <= (snapshot.get(conversationId) ?? 0)) continue;
    snapshot.set(conversationId, latestSeq);
  }
  return snapshot;
}

export function threadAttentionReason(row: ActivityRow): "approval" | "question" | "failed" | null {
  if (row.activityBucket !== "needs_attention") return null;
  if (row.pendingApprovalCount) return "approval";
  if (row.pendingQuestionCount) return "question";
  return row.hasFailedTurn ? "failed" : null;
}
