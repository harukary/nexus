import { notificationTargetKind, type CloudNotification, type CloudNotificationState } from "@nexus/client/cloudNotifications";

export type PushRouteDecision =
  | { kind: "noop" }
  | { kind: "thread"; serverId: string; conversationId: string }
  | { kind: "notifications"; notificationId: number };

/**
 * Decides where a tapped push notification should navigate.
 * Thread notifications open directly without pushing /notifications into the stack;
 * Task/Automation notifications and unavailable Hosts fall back to /notifications.
 */
export function resolvePushRouteDecision(input: {
  notification: Pick<CloudNotification, "id" | "eventType" | "serverId" | "targetId">;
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
