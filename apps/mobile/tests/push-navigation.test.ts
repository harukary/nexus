import { QueryClient } from "@tanstack/react-query";
import type { BotSummary } from "@nexus/client/bots";
import { describe, expect, it, vi } from "vitest";
import { pickNotificationIdsToDismiss, resolveNotificationRoute, resolvePushRouteDecision } from "../src/features/notifications/pushNavigation";

// Importing expo-constants pulls React Native into the test runtime.
vi.mock("expo-constants", () => ({ default: { expoConfig: null } }));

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

describe("Bot notification routes for push and inbox", () => {
  const notification = { id: 42, eventType: "turn.completed" as const, serverId: "s", targetId: "home" };
  const bot = { id: "bot_2", homeConversationId: "home", previousHomeConversationIds: ["archived-home"] } as BotSummary;
  const expected = { kind: "bot", serverId: "s", botId: "bot_2" };
  function setup(options?: { bots?: BotSummary[]; snapshot?: { botId?: string | null; botRole?: "home" | "work" | null } }) {
    const cache = new QueryClient();
    const listBots = vi.fn(async () => ({ bots: options?.bots ?? [bot] }));
    const getSnapshot = vi.fn(async (id: string) => ({
      conversation: {
        conversationId: id,
        botId: options?.snapshot?.botId ?? null,
        botRole: options?.snapshot?.botRole ?? null
      }
    }));
    const hosts = [{ profile: { serverId: "s", deviceId: "d" }, client: { listBots, getSnapshot: getSnapshot as never } }];
    return { cache, listBots, getSnapshot, hosts };
  }

  it("loads the correct Home on cold start and reuses it for a direct Bot target", async () => {
    const { cache, hosts, listBots } = setup();
    await expect(resolveNotificationRoute(cache, hosts, notification)).resolves.toEqual(expected);
    await expect(resolveNotificationRoute(cache, hosts, { ...notification, targetId: bot.id })).resolves.toEqual(expected);
    expect(listBots).toHaveBeenCalledTimes(1);
  });

  it("uses only the originating Host and device, even when already viewing Home as a regular Thread", async () => {
    const { cache, hosts, listBots } = setup();
    const wrong = { bots: [{ ...bot, id: "wrong" }] };
    cache.setQueryData(["bots", "other", "d", "list"], wrong);
    cache.setQueryData(["bots", "s", "previous", "list"], wrong);
    cache.setQueryData(["bots", "s", "d", "list"], { bots: [bot] });
    const current = { pathname: "/conversation/home", id: "home", serverId: "s" };
    await expect(resolveNotificationRoute(cache, hosts, notification, current)).resolves.toEqual(expected);
    expect(listBots).not.toHaveBeenCalled();
  });

  it("refreshes a cached list after a Home reset", async () => {
    const { cache, hosts, listBots } = setup();
    cache.setQueryData(["bots", "s", "d", "list"], { bots: [{ ...bot, homeConversationId: "old", previousHomeConversationIds: [] }] });
    await expect(resolveNotificationRoute(cache, hosts, notification)).resolves.toEqual(expected);
    expect(listBots).toHaveBeenCalledOnce();
  });

  it("routes notifications pointing to an archived Home to the Bot tab via previousHomeConversationIds", async () => {
    const { cache, hosts, getSnapshot } = setup();
    await expect(resolveNotificationRoute(cache, hosts, { ...notification, targetId: "archived-home" }))
      .resolves.toEqual(expected);
    expect(getSnapshot).not.toHaveBeenCalled();
  });

  it("falls back to conversation snapshot on older Hosts without previousHomeConversationIds", async () => {
    const legacyBot = { id: "bot_2", homeConversationId: "home" } as BotSummary;
    const { cache, hosts, getSnapshot } = setup({
      bots: [legacyBot],
      snapshot: { botId: "bot_2", botRole: "home" }
    });
    await expect(resolveNotificationRoute(cache, hosts, { ...notification, targetId: "archived-home" }))
      .resolves.toEqual(expected);
    expect(getSnapshot).toHaveBeenCalledTimes(1);
  });

  it("keeps deleted Bot archived Homes and Bot work Threads on the conversation route", async () => {
    const legacyBot = { id: "bot_2", homeConversationId: "home" } as BotSummary;
    const deleted = setup({ bots: [legacyBot], snapshot: { botId: "bot_deleted", botRole: "home" } });
    await expect(resolveNotificationRoute(deleted.cache, deleted.hosts, { ...notification, targetId: "deleted-home" }))
      .resolves.toEqual({ kind: "thread", serverId: "s", conversationId: "deleted-home" });

    const work = setup({ bots: [legacyBot], snapshot: { botId: "bot_2", botRole: "work" } });
    await expect(resolveNotificationRoute(work.cache, work.hosts, { ...notification, targetId: "work-thread" }))
      .resolves.toEqual({ kind: "thread", serverId: "s", conversationId: "work-thread" });
  });

  it.each(["ordinary", "work"])("keeps %s Threads on the conversation route without extra snapshot reads on current Hosts", async targetId => {
    const { cache, hosts, getSnapshot } = setup();
    await expect(resolveNotificationRoute(cache, hosts, { ...notification, targetId })).resolves.toEqual({
      kind: "thread", serverId: "s", conversationId: targetId
    });
    expect(getSnapshot).not.toHaveBeenCalled();
  });

  it("does not block a normal Thread on a stalled Bot lookup", async () => {
    vi.useFakeTimers();
    const { cache, hosts, listBots } = setup();
    try {
      listBots.mockImplementationOnce(() => new Promise(() => {}));
      const pending = resolveNotificationRoute(cache, hosts, { ...notification, targetId: "ordinary" });
      await vi.advanceTimersByTimeAsync(2000);
      await expect(pending).resolves.toEqual({ kind: "thread", serverId: "s", conversationId: "ordinary" });
    } finally {
      cache.clear();
      vi.useRealTimers();
    }
  });

  it("preserves Thread navigation on a Host without Bots and skips lookup for other targets", async () => {
    const { cache, hosts, listBots } = setup();
    listBots.mockRejectedValueOnce(new Error("unsupported"));
    await expect(resolveNotificationRoute(cache, hosts, notification)).resolves.toEqual({
      kind: "thread", serverId: "s", conversationId: "home"
    });
    const inbox = { kind: "notifications", notificationId: 42 };
    await expect(resolveNotificationRoute(cache, hosts, { ...notification, eventType: "task.completed" })).resolves.toEqual(inbox);
    await expect(resolveNotificationRoute(cache, [], notification)).resolves.toEqual(inbox);
    expect(listBots).toHaveBeenCalledOnce();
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
