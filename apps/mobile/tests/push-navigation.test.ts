import { describe, expect, it } from "vitest";
import { pickNotificationIdsToDismiss, resolvePushRouteDecision } from "../src/features/notifications/pushNavigation";

describe("resolvePushRouteDecision", () => {
  const threadNotification = {
    id: 42,
    eventType: "turn.completed" as const,
    serverId: "srv_1",
    targetId: "conv_abc"
  };

  it("opens thread notifications directly without pushing /notifications", () => {
    expect(
      resolvePushRouteDecision({
        notification: threadNotification,
        hostAvailable: true,
        currentPath: "/"
      })
    ).toEqual({
      kind: "thread",
      serverId: "srv_1",
      conversationId: "conv_abc"
    });
  });

  it("avoids pushing a duplicate screen when already viewing the same thread", () => {
    expect(
      resolvePushRouteDecision({
        notification: threadNotification,
        hostAvailable: true,
        currentPath: "/conversation/conv_abc",
        currentConversationId: "conv_abc",
        currentServerId: "srv_1"
      })
    ).toEqual({ kind: "noop" });
  });

  it("still pushes when the active thread has a different host or conversation ID", () => {
    expect(
      resolvePushRouteDecision({
        notification: threadNotification,
        hostAvailable: true,
        currentPath: "/conversation/conv_abc",
        currentConversationId: "conv_abc",
        currentServerId: "srv_other"
      })
    ).toEqual({
      kind: "thread",
      serverId: "srv_1",
      conversationId: "conv_abc"
    });
  });

  it("falls back to /notifications for task/automation events or offline hosts", () => {
    expect(
      resolvePushRouteDecision({
        notification: { ...threadNotification, eventType: "task.completed", targetId: "task_1" },
        hostAvailable: true,
        currentPath: "/"
      })
    ).toEqual({ kind: "notifications", notificationId: 42 });

    expect(
      resolvePushRouteDecision({
        notification: { ...threadNotification, eventType: "automation.failed", targetId: "run_1" },
        hostAvailable: true,
        currentPath: "/"
      })
    ).toEqual({ kind: "notifications", notificationId: 42 });

    expect(
      resolvePushRouteDecision({
        notification: threadNotification,
        hostAvailable: false,
        currentPath: "/"
      })
    ).toEqual({ kind: "notifications", notificationId: 42 });
  });
});

describe("pickNotificationIdsToDismiss", () => {
  const entries = [10, 15, 12, 20].map(notificationId => ({ identifier: "n" + notificationId, notificationId }));
  const state = (id: number, read: boolean, subject: string) => ({ id, read, subject });

  it("dismisses read notifications and older repeats of the same subject only", () => {
    expect(pickNotificationIdsToDismiss(entries, [
      state(10, false, "h/thread-a/turn.completed"),
      state(15, false, "h/thread-a/turn.completed"),
      state(12, false, "h/thread-b/turn.completed"),
      state(20, true, "h/thread-c/approval.requested")
    ])).toEqual(["n10", "n20"]);
  });

  it("dismisses the opened one and keeps those with unknown state", () => {
    expect(pickNotificationIdsToDismiss(entries, [], 15)).toEqual(["n15"]);
  });
});
