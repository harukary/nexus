/** Nexus Bots: Host API shapes and the small projections Mobile and Desktop share. */
import type { AutomationDisabledBy, AutomationTrigger, ConversationMessage, ConversationSummary, ScheduledTaskCondition } from "./types";

/** `active` lists ordinary Threads, `bots` lists Bot-owned Threads, `all` lists both. */
export type BotFilter = "active" | "bots" | "all";

export type BotHomeToolProfilePreset = "standard" | "orchestrator";

export interface BotToolFilter {
  allow?: string[];
  deny?: string[];
}

export interface BotHomeToolProfile {
  profile: BotHomeToolProfilePreset;
  mcp?: BotToolFilter;
  skills?: BotToolFilter;
}

export type BotHomeMcpControlLevel = "full" | "per_server" | "shared_only" | "partial" | "unsupported";
export type BotHomeSkillControlLevel = "full" | "partial" | "disable_all" | "unsupported";
export type BotHomeToolBackend = "codex" | "claude" | "opencode" | "antigravity";

export interface BotHomeToolBackendCapability {
  backend: BotHomeToolBackend;
  mcpControl: BotHomeMcpControlLevel;
  skillControl: BotHomeSkillControlLevel;
  appliesOn: "next_turn" | "next_session";
  note: string;
}

export interface BotHomeToolCapabilities {
  homeBackend: BotHomeToolBackend | null;
  backends: Record<BotHomeToolBackend, BotHomeToolBackendCapability>;
}

export function botHomeToolProfilePreset(bot: Pick<Bot, "homeToolProfile">): BotHomeToolProfilePreset {
  return bot.homeToolProfile?.profile ?? "standard";
}

export function botHomeToolControlLabel(
  level: BotHomeMcpControlLevel | BotHomeSkillControlLevel,
  japanese = false
): string {
  switch (level) {
    case "full": return japanese ? "完全制御" : "full";
    case "per_server": return japanese ? "サーバー単位" : "per-server";
    case "shared_only": return japanese ? "共有MCPのみ" : "shared MCP only";
    case "disable_all": return japanese ? "全無効化のみ" : "disable all only";
    case "partial": return japanese ? "一部のみ" : "partial";
    case "unsupported": return japanese ? "未対応" : "unsupported";
  }
}

export interface Bot {
  id: string;
  workspaceId: string;
  slug: string;
  name: string;
  icon: string | null;
  isLeader: boolean;
  status: "provisioning" | "active" | "deleted";
  homeConversationId: string | null;
  /** Recent archived Home Thread IDs (newest first). Absent on older Hosts. */
  previousHomeConversationIds?: string[];
  /** Absent on older Hosts; defaults to `{ profile: "standard" }`. */
  homeToolProfile?: BotHomeToolProfile;
  /** `null` allows every Project. */
  projectIds: string[] | null;
  pausedAt: string | null;
  /** The reader's own settings and read position. Absent on older Hosts. */
  pinned?: boolean;
  muted?: boolean;
  lastReadMessageId?: number | null;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

/** Where the unread replies start and how many there are. */
export interface BotUnreadFrom {
  messageId: number;
  count: number;
}

export interface BotPreferences {
  pinned?: boolean;
  muted?: boolean;
}

export function botUnreadLabel(count: number): string {
  return count === 1 ? "1 unread message" : count + " unread messages";
}

export const BOT_NO_REPLY = "<no_reply/>";

/** A wake the Bot had nothing to say about, including one still streaming in.
 * Only meaningful for messages of a Bot Home. */
export function botSilentReply(message: Pick<ConversationMessage, "direction" | "kind" | "text" | "silent">): boolean {
  if (message.direction !== "outbound" || message.kind !== "assistant") return false;
  const text = message.text.trim();
  return text === BOT_NO_REPLY ? message.silent === true : text.length > 2 && BOT_NO_REPLY.startsWith(text);
}

export interface BotCounts {
  workThreads: number;
  automations: number;
  pendingAsks: number;
  pendingWakes: number;
}

export type BotSummary = Bot & {
  counts: BotCounts;
  /** Older Hosts omit activity and read state. */
  seenAt?: string;
  unreadCount?: number;
  unreadFrom?: BotUnreadFrom | null;
  pendingAskCount?: number;
  running?: boolean;
  lastActivity?: { kind: "ask" | "notify" | "assistant" | "user"; text: string; at: string } | null;
};

export interface BotAutomation {
  id: string;
  name: string;
  enabled: boolean;
  disabledBy: AutomationDisabledBy | null;
  revision: string;
  trigger: AutomationTrigger;
  prompt: string;
  hasProbe: boolean;
  /** The command whose changed output wakes the Bot. Absent on older Hosts. */
  watch?: string | null;
  condition: ScheduledTaskCondition | null;
  revisitAtMs?: number | null;
  running: boolean;
  nextRunAtMs: number | null;
  lastRunAtMs: number | null;
  lastStatus: "ok" | "error" | "skipped" | null;
  lastError: string | null;
}

export interface BotAsk {
  id: string;
  botId: string;
  threadId: string | null;
  topicKey?: string | null;
  text: string;
  optionsJson: string | null;
  scope: "once" | "rule_candidate";
  state: string;
  createdAt: string;
}

/** A report the Bot raised that the person has not closed. */
export interface BotNotice {
  id: string;
  botId: string;
  topicKey: string;
  text: string;
  createdAt: string;
}

/** Nexus writes its own notices in English; the apps localize the ones they know. */
export function botNoticeText(notice: Pick<BotNotice, "topicKey" | "text">, japanese: boolean): string {
  if (notice.topicKey.startsWith("system:quiet:")) {
    return japanese ? "報告が読まれていなかったため、定期実行を休んでいました。開いたので再開します。" : notice.text;
  }
  return notice.text;
}

export interface BotWorkThread {
  conversationId: string;
  title: string | null;
  updatedAt: string;
}

export interface BotDetail {
  bot: Bot;
  /** Honest backend capability report for Home tool profiles. Absent on older Hosts. */
  homeToolCapabilities?: BotHomeToolCapabilities;
  agentsMd: string | null;
  memoryMd: string | null;
  /** The latest MEMORY.md edit by the Bot, while it can still be undone. Absent on older Hosts. */
  memoryUndo?: { canUndo: boolean; changedAt: string; afterHash: string } | null;
  workThreads: BotWorkThread[];
  automations: BotAutomation[];
  pendingAsks: BotAsk[];
  /** Absent on older Hosts. */
  notices?: BotNotice[];
  attention?: { seenAt: string; unseen: number; quiet: boolean };
  counts: BotCounts;
  /** Whether the Host is running scheduled Automations. Absent on older Hosts. */
  cronEnabled?: boolean;
}

export interface BotPatch {
  expectedRevision?: number;
  name?: string;
  icon?: string | null;
  projectIds?: string[] | null;
  homeToolProfile?: BotHomeToolProfile | null;
  paused?: boolean;
  agentsMd?: string;
  memoryMd?: string;
}

export interface BotStopResult {
  interrupted: string[];
  cancelledTasks: string[];
  failed: string[];
}

export type BotDeleteResult = BotStopResult & { archiveFailed: string[] };

export interface BotAskAnswer {
  ask: { id: string; state: string; answeredAt: string | null; deliveredToHomeAt: string | null };
}

export type BotNeedsYouKind = "approval" | "question" | "bot_ask" | "uncertain";

interface NeedsYouBase {
  id: string;
  botId: string;
  botName: string;
  createdAt: string;
}
type NeedsYouThread = NeedsYouBase & { threadId: string; threadRole: "home" | "work"; title: string | null };

export type BotNeedsYouItem =
  | (NeedsYouThread & { kind: "approval"; method: string })
  | (NeedsYouThread & { kind: "question"; prompts: import("./types").QuestionPrompt[] })
  | (NeedsYouBase & { kind: "bot_ask"; threadId: string | null; text: string; options: string[]; scope: "once" | "rule_candidate" })
  | (NeedsYouBase & { kind: "uncertain"; source: "wake" | "thread"; threadId: string | null });

export function botNeedsYouText(item: BotNeedsYouItem): string {
  switch (item.kind) {
    case "bot_ask": return item.text;
    case "approval": return [item.title, item.method].filter(Boolean).join(" · ");
    case "question": return item.prompts[0]?.question || item.title || "A question is waiting";
    case "uncertain": return item.source === "wake"
      ? "A Bot start could not be confirmed. It is not retried automatically."
      : "Delivery to a thread could not be confirmed.";
  }
}

export interface BotNeedsYou {
  totalCount: number;
  items: BotNeedsYouItem[];
}

export const BOT_NEEDS_YOU_LABELS: Record<BotNeedsYouKind, string> = {
  approval: "Approval",
  question: "Question",
  bot_ask: "Bot asks",
  uncertain: "Unconfirmed"
};

/** Matches a Cloud notification target against a Bot's ID, current Home, or recent archived Homes. */
export function botMatchesNotificationTarget(
  bot: Pick<Bot, "id" | "homeConversationId" | "previousHomeConversationIds">,
  targetId: string
): boolean {
  return (
    bot.id === targetId ||
    bot.homeConversationId === targetId ||
    (bot.previousHomeConversationIds?.includes(targetId) ?? false)
  );
}

/** The Leader comes first; the rest keep the Host order. */
export function orderBots<T extends Pick<Bot, "isLeader">>(bots: readonly T[]): T[] {
  return [...bots.filter(bot => bot.isLeader), ...bots.filter(bot => !bot.isLeader)];
}

/** Falls back to the Leader when nothing, or a Bot that no longer exists, is selected. */
export function selectedBot<T extends Pick<Bot, "id" | "isLeader">>(bots: readonly T[], selectedId: string | null): T | null {
  return bots.find(bot => bot.id === selectedId) ?? bots.find(bot => bot.isLeader) ?? bots[0] ?? null;
}

export interface BotWorkRow {
  conversationId: string;
  title: string | null;
  projectName: string | null;
  updatedAt: string;
  state: "attention" | "running" | "failed" | "done" | "unknown";
}

/** `GET /api/bots/:id/work-threads`: the Bot's work Threads in Thread list order, at most 200. */
export interface BotWorkThreadsResponse {
  threads: BotWorkRow[];
}

/**
 * Splits a Bot's work Threads into unfinished and finished ones. A Thread missing from the
 * conversation page has an unknown state and is never reported as finished.
 */
export function botWorkRows(
  threads: readonly BotWorkThread[],
  conversations: readonly ConversationSummary[]
): { active: BotWorkRow[]; completed: BotWorkRow[] } {
  const byId = new Map(conversations.map(row => [row.conversationId, row]));
  const rows = threads.map((thread): BotWorkRow => {
    const row = byId.get(thread.conversationId);
    const state = !row ? "unknown"
      : row.pendingApprovalCount > 0 || row.pendingQuestionCount > 0 ? "attention"
      : row.activeTurn?.status === "running" ? "running"
      : row.hasFailedTurn ? "failed"
      : row.activeTurn?.status === "unknown" ? "unknown"
      : "done";
    return {
      conversationId: thread.conversationId,
      title: row?.title || thread.title || row?.firstUserMessagePreview || null,
      projectName: row?.project?.name ?? null,
      updatedAt: thread.updatedAt,
      state
    };
  });
  return { active: rows.filter(row => row.state !== "done"), completed: rows.filter(row => row.state === "done").slice(0, 10) };
}

/** Host timestamps are UTC, with or without an explicit zone. */
function timestamp(value: string): number {
  return Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(value) ? value : value.replace(" ", "T") + "Z");
}

/** A reset can reach either independently refreshed query first. */
export function currentBotSummary(summary: BotSummary, detail?: Pick<BotDetail, "bot" | "counts">): BotSummary {
  return detail?.bot.id === summary.id && detail.bot.revision >= summary.revision
    ? { ...summary, ...detail.bot, counts: detail.counts } : summary;
}

export function botListTime(value: string, now = new Date()): string {
  const date = new Date(timestamp(value));
  if (!Number.isFinite(date.getTime())) return "";
  if (Math.abs(now.getTime() - date.getTime()) < 60_000) return "Now";
  const pad = (n: number) => String(n).padStart(2, "0");
  if (date.toDateString() === now.toDateString()) return pad(date.getHours()) + ":" + pad(date.getMinutes());
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  return date.toDateString() === yesterday.toDateString() ? "Yesterday" : (date.getMonth() + 1) + "/" + date.getDate();
}

/** Join only within a host. Needs you also contains recovery warnings, which are
 * still available in its own panel but aren't unread messages or decisions. */
export function botListRows(bots: readonly BotSummary[], needs?: readonly BotNeedsYouItem[]) {
  return bots.map(bot => {
    const pending = needs?.filter(item => item.botId === bot.id && item.kind !== "uncertain") ?? [];
    const decision = pending.find(item => item.kind === "approval") ?? pending[0];
    const threadRequests = pending.filter(item => item.kind !== "bot_ask").length;
    const asks = threadRequests + Math.max(pending.length - threadRequests, bot.pendingAskCount ?? bot.counts.pendingAsks);
    const unread = bot.unreadCount ?? 0;
    const paused = Boolean(bot.pausedAt);
    const pinned = Boolean(bot.pinned), muted = Boolean(bot.muted);
    const tag = decision?.kind === "approval" ? "Approval" : asks ? "Ask" : "";
    const activity = bot.lastActivity;
    const fallback = asks ? "Waiting for you" : paused ? "Paused" : bot.running ? "Running"
      : activity === undefined ? "Online" : "No messages yet";
    const preview = (decision ? botNeedsYouText(decision) : activity?.text)
      ?.replace(/<\/?bot_(wake|message)\b[\s\S]*/gi, "").replace(/\s+/g, " ").trim()
      || fallback;
    const at = decision?.createdAt ?? activity?.at ?? bot.updatedAt;
    const priority = paused || muted ? 0 : asks ? 2 : unread ? 1 : 0;
    return { bot, asks, unread, paused, pinned, muted, tag, preview, at, priority };
  }).sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.priority - a.priority || timestamp(b.at) - timestamp(a.at) || a.bot.id.localeCompare(b.bot.id));
}

export type BotListRow = ReturnType<typeof botListRows>[number];

export function botListBadge(rows: readonly BotListRow[]) {
  let total = 0, asks = 0;
  for (const row of rows) {
    if (row.paused || row.muted) continue;
    total += row.unread + row.asks;
    asks += row.asks;
  }
  return { total, asks };
}

export function botAgo(value: string, now = Date.now()): string {
  const at = timestamp(value);
  if (!Number.isFinite(at)) return value;
  const minutes = Math.max(0, Math.floor((now - at) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return minutes + "m ago";
  if (minutes < 1440) return Math.floor(minutes / 60) + "h ago";
  return Math.floor(minutes / 1440) + "d ago";
}

export interface BotAutomationLiveness {
  tone: "ok" | "error" | "paused" | "idle";
  text: string;
}

export function botAutomationLiveness(
  automation: Pick<BotAutomation, "enabled" | "disabledBy" | "lastStatus" | "lastRunAtMs" | "lastError">,
  botPaused: boolean,
  now = Date.now()
): BotAutomationLiveness {
  const ago = automation.lastRunAtMs ? botAgo(new Date(automation.lastRunAtMs).toISOString(), now) : null;
  if (botPaused || !automation.enabled) {
    return { tone: "paused", text: ago ? "Paused · last run " + ago : "Paused" };
  }
  if (!ago) return { tone: "idle", text: "Not run yet" };
  if (automation.lastStatus === "error") {
    return { tone: "error", text: "✕ " + (automation.lastError ?? "error") + " · " + ago };
  }
  if (automation.lastStatus === "skipped") {
    return { tone: "ok", text: "✓ Ran " + ago + " · skipped" };
  }
  return { tone: "ok", text: "✓ Ran " + ago };
}

/** Sent to the Leader Bot, which creates specialist Bots itself. */
export function botCreationPrompt(description: string): string {
  return "Create a new specialist Bot for the following role. Ask me if anything important is unclear.\n\n" + description.trim();
}

export type BotMessageKind = "info" | "question" | "handoff";
