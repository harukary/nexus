import {
  notificationTargetKind,
  type CloudEventType,
  type CloudNotification,
  type InboxFilter
} from "@nexus/client/cloudNotifications";
import { botMatchesNotificationTarget, type BotSummary } from "@nexus/client/bots";
import type { ProjectSummary } from "@nexus/client/types";

export type NotificationSeverity = "action" | "attention" | "danger" | "normal";
export type NotificationInboxFilter = InboxFilter | "action";

export type CachedConversationInfo = {
  title?: string | null;
  project?: { id: string; name: string } | null;
};

export type NotificationSource =
  | { kind: "project"; project: ProjectSummary | null; projectName: string }
  | { kind: "bot"; bot: BotSummary | null; botName: string }
  | { kind: "backend"; backend: string }
  | { kind: "host" }
  | { kind: "automation" }
  | { kind: "task" }
  | { kind: "goal" }
  | { kind: "thread" };

export interface NotificationPresentation {
  severity: NotificationSeverity;
  source: NotificationSource;
  title: string;
  statusLabel: string;
  projectName: string | null;
  kindTag: string | null;
  hostLabel: string | null;
}

export interface GroupedNotification {
  head: CloudNotification;
  repeats: CloudNotification[];
}

export function notificationSeverity(eventType: CloudEventType): NotificationSeverity {
  if (eventType === "approval.requested" || eventType === "question.requested") return "action";
  if (
    eventType === "turn.interrupted" ||
    eventType === "queue.paused" ||
    eventType === "automation.stopped" ||
    eventType === "goal.stopped" ||
    eventType === "usage.low"
  ) {
    return "attention";
  }
  if (
    eventType === "turn.failed" ||
    eventType === "automation.failed" ||
    eventType === "task.failed" ||
    eventType === "host.restart_failed" ||
    eventType === "host.update_failed" ||
    eventType === "backend.unavailable" ||
    eventType === "usage.exhausted"
  ) {
    return "danger";
  }
  return "normal";
}

export function isActionNotification(eventType: CloudEventType): boolean {
  return notificationSeverity(eventType) !== "normal";
}

export function projectMonogram(name: string): string {
  const first = [...name.trim()][0];
  if (!first) return "P";
  return /[a-z]/i.test(first) ? first.toUpperCase() : first;
}

export function monogramToneIndex(name: string, toneCount: number): number {
  if (toneCount <= 1) return 0;
  let hash = 2166136261;
  for (const char of name) {
    hash ^= char.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % toneCount;
}

function resolveProject(
  projectId: string | null | undefined,
  projectName: string | null | undefined,
  projects: readonly ProjectSummary[]
): ProjectSummary | null {
  if (projectId) {
    return projects.find((p) => p.id === projectId) ?? null;
  }
  if (projectName) {
    const matches = projects.filter((p) => p.name === projectName);
    return matches.length === 1 ? matches[0]! : null;
  }
  return null;
}

export function resolveNotificationPresentation(input: {
  item: CloudNotification;
  hostName: string | null;
  showHostLabel: boolean;
  projects: readonly ProjectSummary[];
  bots: readonly BotSummary[];
  conversations: ReadonlyMap<string, CachedConversationInfo>;
  labels: Record<CloudEventType, string>;
  botLabels?: Partial<Record<CloudEventType, string>>;
  unpairedHostLabel: string;
  backendLabels: Record<string, string>;
  tagLabels: { bot: string; host: string; usage: string; backend: string };
}): NotificationPresentation {
  const {
    item,
    hostName,
    showHostLabel,
    projects,
    bots,
    conversations,
    labels,
    botLabels,
    unpairedHostLabel,
    backendLabels,
    tagLabels
  } = input;
  const severity = notificationSeverity(item.eventType);
  const statusLabel = labels[item.eventType];
  const resolvedHost = hostName ?? unpairedHostLabel;
  const hostLabel = showHostLabel ? resolvedHost : null;

  if (/^(backend|usage)\./.test(item.eventType)) {
    const backend = item.targetId;
    return {
      severity,
      source: { kind: "backend", backend },
      title: backendLabels[backend] ?? backend,
      statusLabel,
      projectName: null,
      kindTag: item.eventType.startsWith("usage.") ? tagLabels.usage : tagLabels.backend,
      hostLabel
    };
  }

  if (item.eventType.startsWith("host.")) {
    return {
      severity,
      source: { kind: "host" },
      title: resolvedHost,
      statusLabel,
      projectName: null,
      kindTag: tagLabels.host,
      hostLabel: null
    };
  }

  const targetKind = notificationTargetKind(item.eventType);
  if (targetKind === "thread" || item.eventType.startsWith("goal.")) {
    const bot = bots.find((b) => botMatchesNotificationTarget(b, item.targetId)) ?? null;
    if (bot) {
      const singleProjectId = bot.projectIds?.length === 1 ? bot.projectIds[0] : null;
      const project = resolveProject(singleProjectId, item.context?.projectName, projects);
      const projectName = item.context?.projectName ?? project?.name ?? null;
      const botStatusLabel = botLabels?.[item.eventType] ?? statusLabel;
      const botName = bot.name.trim() || item.context?.threadName || botStatusLabel;
      return {
        severity,
        source: { kind: "bot", bot, botName },
        title: botName,
        statusLabel: botStatusLabel,
        projectName,
        kindTag: tagLabels.bot,
        hostLabel
      };
    }
  }

  if (item.eventType.startsWith("automation.") || item.eventType.startsWith("task.")) {
    const project = resolveProject(null, item.context?.projectName, projects);
    const projectName = item.context?.projectName ?? project?.name ?? null;
    const subject = item.context?.automationName ?? item.context?.threadName ?? null;
    const title = subject ?? projectName ?? statusLabel;
    const source: NotificationSource = projectName
      ? { kind: "project", project, projectName }
      : { kind: item.eventType.startsWith("automation.") ? "automation" : "task" };
    return {
      severity,
      source,
      title,
      statusLabel,
      projectName: title === projectName ? null : projectName,
      kindTag: null,
      hostLabel
    };
  }

  const conv = conversations.get(item.targetId);
  const project = resolveProject(
    conv?.project?.id,
    item.context?.projectName ?? conv?.project?.name,
    projects
  );
  const projectName = item.context?.projectName ?? project?.name ?? conv?.project?.name ?? null;
  const threadName = item.context?.threadName ?? (conv?.title?.trim() || null);
  const title = threadName ?? projectName ?? statusLabel;
  const source: NotificationSource = projectName
    ? { kind: "project", project, projectName }
    : item.eventType.startsWith("goal.")
      ? { kind: "goal" }
      : { kind: "thread" };
  return {
    severity,
    source,
    title,
    statusLabel,
    projectName: title === projectName ? null : projectName,
    kindTag: null,
    hostLabel
  };
}

/**
 * Collapses consecutive normal completions for the same target within a section,
 * without ever hiding an unread item inside a read head.
 */
export function groupSectionNotifications(items: readonly CloudNotification[]): GroupedNotification[] {
  const groups: GroupedNotification[] = [];
  for (const item of items) {
    const last = groups.at(-1);
    if (
      last &&
      notificationSeverity(last.head.eventType) === "normal" &&
      last.head.serverId === item.serverId &&
      last.head.eventType === item.eventType &&
      last.head.targetId === item.targetId &&
      (item.readAt !== null || last.head.readAt === null)
    ) {
      last.repeats.push(item);
    } else {
      groups.push({ head: item, repeats: [] });
    }
  }
  return groups;
}
