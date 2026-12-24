import type { NavigationConversation, NavigationPage } from "@nexus/client/types";
import { classifyThreadActivity, threadAttentionReason, type ThreadActivity } from "@nexus/client/threadActivity";
import type { HostConnection } from "../state/authStore";
import type { ConversationTarget } from "./conversationNavigation";

// Projects and Activity must use the same host/device cache, not two independent polls.
export function activityQuery(host: HostConnection, visible: boolean) {
  return {
    queryKey: ["conversations", host.profile.serverId, host.profile.deviceId, "activity-index"],
    enabled: Boolean(host.client && visible),
    queryFn: ({signal}: {signal: AbortSignal}) => host.client!.listNavigation({activity: true, signal}),
    staleTime: 10_000, retry: false, refetchInterval: visible ? 30_000 : false as const
  };
}

export type ThreadSections = Record<ThreadActivity, NavigationConversation[]>;

/** A failed refresh (even with cached rows) is not a confirmed empty host. */
export function threadSections(serverId: string, paired: boolean,
  query: {isSuccess: boolean; fetchStatus?: string; data?: NavigationPage},
  readSeq: (serverId: string, id: string) => number): ThreadSections | null {
  if (!paired || !query.isSuccess || query.fetchStatus === "paused" || !query.data) return null;
  const sections: ThreadSections = {attention: [], unread: [], running: []};
  for (const row of query.data.conversations) {
    if (row.archivedAt || row.conversationId.startsWith("system:")) continue;
    const kind = classifyThreadActivity(row, (row.latestSeq ?? 0) > readSeq(serverId, row.conversationId));
    if (kind) sections[kind].push(row);
  }
  return sections;
}

/** Rendering may retain a paired host's previous data; counts/action authority remain unconfirmed. */
export function threadSectionsForDisplay(serverId:string,paired:boolean,query:{data?:NavigationPage;error?:unknown},readSeq:(serverId:string,id:string)=>number):ThreadSections|null{
  if(query.error&&(!(query.error instanceof Error)||!("kind" in query.error)||query.error.kind!=="network"))return null;
  return threadSections(serverId,paired,{isSuccess:true,data:query.data},readSeq);
}

export function activityCount(confirmed: number, partial: boolean): string {
  if (!partial) return String(confirmed);
  return confirmed ? confirmed + "+" : "—";
}

export function activityTarget(serverId: string, row: NavigationConversation): ConversationTarget {
  const reason = threadAttentionReason(row);
  return {
    serverId, conversationId: row.conversationId,
    focus: reason === "approval" || reason === "question" ? "interaction" : "latest"
  };
}
