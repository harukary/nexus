import type { BotSummary } from "@nexus/client/bots";
import { CLOUD_EVENT_TYPES, type CloudEventType, type CloudNotification } from "@nexus/client/cloudNotifications";
import type { ProjectSummary } from "@nexus/client/types";
import { describe, expect, it } from "vitest";
import {
  groupSectionNotifications,
  isActionNotification,
  notificationSeverity,
  projectMonogram,
  resolveNotificationPresentation
} from "../src/features/notifications/notificationPresentation";

const labels = Object.fromEntries(CLOUD_EVENT_TYPES.map((type) => [type, type])) as Record<CloudEventType, string>;
const backendLabels = { claude: "Claude", codex: "Codex", opencode: "OpenCode", antigravity: "Antigravity" };
const tagLabels = { bot: "Bot", host: "Host", usage: "Usage", backend: "Backend" };

const baseItem = (overrides: Partial<CloudNotification>): CloudNotification => ({
  id: 1,
  serverId: "srv_1",
  eventType: "turn.completed",
  targetId: "conv_1",
  occurredAt: 1_700_000_000_000,
  receivedAt: 1_700_000_000_000,
  readAt: null,
  ...overrides
});

const sampleProject: ProjectSummary = {
  id: "proj_youtube",
  name: "youtube",
  iconPath: "assets/icon.png",
  gitBranch: "main",
  dirtyCount: 0,
  path: "/work/youtube",
  conversationCount: 3,
  roots: [{ rootId: "root_1", label: "youtube", access: "read_write", isPrimary: true }],
  updatedAt: "2026-12-27T00:00:00Z"
};

const sampleBot = {
  id: "bot_1",
  workspaceId: "default",
  slug: "ops",
  name: "Nexus Ops",
  icon: null,
  isLeader: false,
  status: "active",
  homeConversationId: "conv_bot_home",
  projectIds: null,
  dailyWakeLimit: 12,
  pausedAt: null,
  revision: 1,
  createdAt: "2026-12-27T00:00:00Z",
  updatedAt: "2026-12-27T00:00:00Z",
  counts: { workThreads: 1, automations: 2, pendingAsks: 0, pendingWakes: 0 }
} as BotSummary;

describe("notificationSeverity & action filter", () => {
  it("classifies all cloud event types consistently", () => {
    expect(notificationSeverity("approval.requested")).toBe("action");
    expect(notificationSeverity("question.requested")).toBe("action");
    expect(notificationSeverity("usage.low")).toBe("attention");
    expect(notificationSeverity("turn.interrupted")).toBe("attention");
    expect(notificationSeverity("automation.failed")).toBe("danger");
    expect(notificationSeverity("usage.exhausted")).toBe("danger");
    expect(notificationSeverity("turn.completed")).toBe("normal");
    expect(notificationSeverity("host.started")).toBe("normal");
    expect(isActionNotification("turn.completed")).toBe(false);
    expect(isActionNotification("approval.requested")).toBe(true);
    expect(isActionNotification("automation.failed")).toBe(true);
  });
});

describe("resolveNotificationPresentation", () => {
  it("resolves project icon & thread subject for project threads and omits single-host label", () => {
    const result = resolveNotificationPresentation({
      item: baseItem({
        eventType: "turn.completed",
        targetId: "conv_1",
        context: { projectName: "youtube", threadName: "analysis" }
      }),
      hostName: "air",
      showHostLabel: false,
      projects: [sampleProject],
      bots: [],
      conversations: new Map(),
      labels,
      unpairedHostLabel: "Unpaired Host",
      backendLabels,
      tagLabels
    });
    expect(result.title).toBe("analysis");
    expect(result.projectName).toBe("youtube");
    expect(result.hostLabel).toBeNull();
    expect(result.source).toEqual({
      kind: "project",
      project: sampleProject,
      projectName: "youtube"
    });
  });

  it("avoids picking the wrong project when two projects share the same name without a conversation match", () => {
    const duplicateProjects = [
      sampleProject,
      { ...sampleProject, id: "proj_youtube_2", iconPath: "other.png" }
    ];
    const result = resolveNotificationPresentation({
      item: baseItem({
        eventType: "turn.completed",
        targetId: "conv_unknown",
        context: { projectName: "youtube", threadName: "analysis" }
      }),
      hostName: "air",
      showHostLabel: false,
      projects: duplicateProjects,
      bots: [],
      conversations: new Map(),
      labels,
      unpairedHostLabel: "Unpaired Host",
      backendLabels,
      tagLabels
    });
    expect(result.source).toEqual({
      kind: "project",
      project: null,
      projectName: "youtube"
    });
  });

  it("falls back to local conversation cache when cloud context is omitted", () => {
    const result = resolveNotificationPresentation({
      item: baseItem({ eventType: "approval.requested", targetId: "conv_1" }),
      hostName: "air",
      showHostLabel: true,
      projects: [sampleProject],
      bots: [],
      conversations: new Map([
        ["conv_1", { title: "Local title", project: { id: "proj_youtube", name: "youtube" } }]
      ]),
      labels,
      unpairedHostLabel: "Unpaired Host",
      backendLabels,
      tagLabels
    });
    expect(result.title).toBe("Local title");
    expect(result.projectName).toBe("youtube");
    expect(result.hostLabel).toBe("air");
    expect(result.source).toEqual({
      kind: "project",
      project: sampleProject,
      projectName: "youtube"
    });
  });

  it("resolves Bot notifications by homeConversationId, archived previousHomeConversationIds, or botId and uses Bot labels when provided", () => {
    const botLabels: Partial<Record<CloudEventType, string>> = {
      "turn.completed": "Update from Bot",
      "question.requested": "Question from Bot"
    };
    const botWithHistory: BotSummary = {
      ...sampleBot,
      previousHomeConversationIds: ["conv_bot_home_old"]
    };
    const result = resolveNotificationPresentation({
      item: baseItem({ eventType: "question.requested", targetId: "conv_bot_home" }),
      hostName: "air",
      showHostLabel: false,
      projects: [sampleProject],
      bots: [botWithHistory],
      conversations: new Map(),
      labels,
      botLabels,
      unpairedHostLabel: "Unpaired Host",
      backendLabels,
      tagLabels
    });
    expect(result.title).toBe("Nexus Ops");
    expect(result.statusLabel).toBe("Question from Bot");
    expect(result.kindTag).toBe("Bot");
    expect(result.severity).toBe("action");
    expect(result.source).toEqual({
      kind: "bot",
      bot: botWithHistory,
      botName: "Nexus Ops"
    });

    const notice = resolveNotificationPresentation({
      item: baseItem({ eventType: "turn.completed", targetId: "conv_bot_home" }),
      hostName: "air",
      showHostLabel: false,
      projects: [sampleProject],
      bots: [botWithHistory],
      conversations: new Map(),
      labels,
      botLabels,
      unpairedHostLabel: "Unpaired Host",
      backendLabels,
      tagLabels
    });
    expect(notice.statusLabel).toBe("Update from Bot");
    expect(notice.source.kind).toBe("bot");

    const archivedHomeNotice = resolveNotificationPresentation({
      item: baseItem({ eventType: "turn.completed", targetId: "conv_bot_home_old" }),
      hostName: "air",
      showHostLabel: false,
      projects: [sampleProject],
      bots: [botWithHistory],
      conversations: new Map(),
      labels,
      botLabels,
      unpairedHostLabel: "Unpaired Host",
      backendLabels,
      tagLabels
    });
    expect(archivedHomeNotice.title).toBe("Nexus Ops");
    expect(archivedHomeNotice.statusLabel).toBe("Update from Bot");
    expect(archivedHomeNotice.kindTag).toBe("Bot");
    expect(archivedHomeNotice.source.kind).toBe("bot");

    const fallback = resolveNotificationPresentation({
      item: baseItem({ eventType: "turn.completed", targetId: "bot_1" }),
      hostName: "air",
      showHostLabel: false,
      projects: [sampleProject],
      bots: [botWithHistory],
      conversations: new Map(),
      labels,
      unpairedHostLabel: "Unpaired Host",
      backendLabels,
      tagLabels
    });
    expect(fallback.statusLabel).toBe("turn.completed");
    expect(fallback.source.kind).toBe("bot");
  });

  it("resolves backend usage and host system notifications", () => {
    const usage = resolveNotificationPresentation({
      item: baseItem({ eventType: "usage.low", targetId: "claude" }),
      hostName: "air",
      showHostLabel: false,
      projects: [],
      bots: [],
      conversations: new Map(),
      labels,
      unpairedHostLabel: "Unpaired Host",
      backendLabels,
      tagLabels
    });
    expect(usage.title).toBe("Claude");
    expect(usage.kindTag).toBe("Usage");
    expect(usage.source).toEqual({ kind: "backend", backend: "claude" });

    const host = resolveNotificationPresentation({
      item: baseItem({ eventType: "host.restart_completed", targetId: "srv_1" }),
      hostName: "air",
      showHostLabel: true,
      projects: [],
      bots: [],
      conversations: new Map(),
      labels,
      unpairedHostLabel: "Unpaired Host",
      backendLabels,
      tagLabels
    });
    expect(host.title).toBe("air");
    expect(host.kindTag).toBe("Host");
    expect(host.hostLabel).toBeNull();
    expect(host.source).toEqual({ kind: "host" });
  });

  it("extracts project monograms safely", () => {
    expect(projectMonogram("youtube")).toBe("Y");
    expect(projectMonogram(" nexus")).toBe("N");
    expect(projectMonogram("日本語")).toBe("日");
    expect(projectMonogram("")).toBe("P");
  });
});

describe("groupSectionNotifications", () => {
  it("groups consecutive normal completions for the same target without hiding unread items under a read head", () => {
    const items = [
      baseItem({ id: 10, eventType: "turn.completed", targetId: "conv_1", readAt: 100 }),
      baseItem({ id: 9, eventType: "turn.completed", targetId: "conv_1", readAt: 90 }),
      baseItem({ id: 8, eventType: "turn.completed", targetId: "conv_2", readAt: 80 }),
      baseItem({ id: 7, eventType: "approval.requested", targetId: "conv_2", readAt: null }),
      baseItem({ id: 6, eventType: "approval.requested", targetId: "conv_2", readAt: null })
    ];
    const grouped = groupSectionNotifications(items);
    expect(grouped.map((g) => ({ headId: g.head.id, repeatIds: g.repeats.map((r) => r.id) }))).toEqual([
      { headId: 10, repeatIds: [9] },
      { headId: 8, repeatIds: [] },
      { headId: 7, repeatIds: [] },
      { headId: 6, repeatIds: [] }
    ]);

    const readHeadBeforeUnread = groupSectionNotifications([
      baseItem({ id: 5, eventType: "turn.completed", targetId: "conv_1", readAt: 100 }),
      baseItem({ id: 4, eventType: "turn.completed", targetId: "conv_1", readAt: null })
    ]);
    expect(readHeadBeforeUnread).toHaveLength(2);
  });
});
