import { notificationTargetKind, type CloudNotification, type CloudNotificationState } from "@nexus/client/cloudNotifications";
import type { QueryClient } from "@tanstack/react-query";
import type { NexusApiClient } from "@nexus/client/client";
import { botKey } from "../tabs/botQueryKeys";
import { botsEnabled } from "../tabs/botsEnabled";

export type PushRouteDecision =
  | { kind: "bot"; serverId: string; botId: string }
  | { kind: "noop" }
  | { kind: "thread"; serverId: string; conversationId: string }
  | { kind: "notifications"; notificationId: number };

type NotificationTarget = Pick<CloudNotification, "id" | "eventType" | "serverId" | "targetId">;

/** Resolve only authenticated inbox targets. Work Threads have their own conversation route. */
export async function resolveNotificationRoute(
  cache: QueryClient,
  hosts: readonly { profile: { serverId: string; deviceId: string }; client: Pick<NexusApiClient, "listBots"> | null }[],
  notification: NotificationTarget,
  current?: { pathname: string; id?: string; serverId?: string }
): Promise<PushRouteDecision> {
  const host = hosts.find(item => item.profile.serverId === notification.serverId);
  const client = host?.client;
  if (botsEnabled && host && client && notificationTargetKind(notification.eventType) === "thread") {
    const queryKey = [...botKey(host), "list"];
    type BotList = Awaited<ReturnType<NexusApiClient["listBots"]>>;
    const match = (list?: BotList) => list?.bots.find(bot =>
      bot.homeConversationId === notification.targetId || bot.id === notification.targetId);
    let bot = match(cache.getQueryData<BotList>(queryKey));
    if (!bot) {
      // A new Bot or a reset Home may be missing even from a recent list.
      // Bound the wait without cancelling a shared query on the Bots screen.
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        bot = match(await Promise.race([
          cache.fetchQuery({ queryKey, queryFn: ({ signal }) => client.listBots(signal), retry: false, staleTime: 0 }),
          new Promise<undefined>(resolve => { timer = setTimeout(resolve, 2000); })
        ]));
      } catch {
        // Older or unreachable Hosts still support normal Thread navigation.
      } finally {
        clearTimeout(timer);
      }
    }
    if (bot) return { kind: "bot", serverId: notification.serverId, botId: bot.id };
  }
  return resolvePushRouteDecision({
    notification, hostAvailable: Boolean(client), currentPath: current?.pathname ?? "",
    currentConversationId: current?.id, currentServerId: current?.serverId
  });
}

/**
 * Decides where a tapped push notification should navigate.
 * Thread notifications open directly without pushing /notifications into the stack;
 * Task/Automation notifications and unavailable Hosts fall back to /notifications.
 */
export function resolvePushRouteDecision(input: {
  notification: NotificationTarget;
  hostAvailable: boolean;
  currentPath: string;
  currentConversationId?: string;
  currentServerId?: string;
}): PushRouteDecision {
  const { notification, hostAvailable, currentPath, currentConversationId, currentServerId } = input;
  if (notificationTargetKind(notification.eventType) === "thread" && hostAvailable) {
    const alreadyViewingSameThread =
      currentPath === `/conversation/${notification.targetId}` &&
      currentConversationId === notification.targetId &&
      currentServerId === notification.serverId;
    if (alreadyViewingSameThread) return { kind: "noop" };
    return {
      kind: "thread",
      serverId: notification.serverId,
      conversationId: notification.targetId
    };
  }
  return { kind: "notifications", notificationId: notification.id };
}

export interface PresentedManagedNotification {
  identifier: string;
  notificationId: number;
}

/**
 * Selects OS notifications to dismiss: the opened one, those already read, and
 * older repeats of the same subject. Text is not used, since notifications about
 * different Threads can read identically. Unknown states are left in place.
 */
export function pickNotificationIdsToDismiss(
  entries: PresentedManagedNotification[],
  states: CloudNotificationState[],
  openedNotificationId?: number
): string[] {
  const known = new Map(states.map(state => [state.id, state]));
  const newest = new Map<string, number>();
  for (const state of states) {
    if (!state.read) newest.set(state.subject, Math.max(state.id, newest.get(state.subject) ?? 0));
  }
  return entries.filter(entry => {
    if (entry.notificationId === openedNotificationId) return true;
    const state = known.get(entry.notificationId);
    return state !== undefined && (state.read || newest.get(state.subject) !== state.id);
  }).map(entry => entry.identifier);
}
