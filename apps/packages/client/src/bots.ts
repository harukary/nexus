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

export type BotHomeItemKind = "instructions" | "skill" | "mcp";
export type BotHomeItemSource = "shared" | "bot" | "project" | "builtin" | "external";
export type BotHomeItemLock =
  | "instructions" | "bot_skill" | "plugin" | "project" | "unfilterable"
  | "host_disabled" | "codex_apps" | "name_unsupported" | "shadowed" | "unobserved";
export type BotHomeItemNote = "first_input" | "connectors_not_listable" | "definitions_may_remain";
export type BotHomeApplies = "next_turn" | "next_session";
export type BotHomeToolBackend = "codex" | "claude" | "opencode" | "antigravity";

export interface BotHomeItem {
  kind: BotHomeItemKind;
  /** Null stands for a group the Host cannot enumerate. */
  name: string | null;
  source: BotHomeItemSource;
  /** Null when the Host cannot tell whether it is loaded. */
  enabled: boolean | null;
  canTurnOff: boolean;
  lock?: BotHomeItemLock;
  note?: BotHomeItemNote;
}

/** What the Bot's Home loads on its current backend. */
export interface BotHomeContents {
  homeBackend: BotHomeToolBackend | null;
  appliesOn: { skill: BotHomeApplies; mcp: BotHomeApplies } | null;
  /** False while an allowlist is in effect: items added later start off. */
  newItemsEnabled: { skill: boolean; mcp: boolean };
  items: BotHomeItem[];
}

export interface BotHomeItemPatch {
  expectedRevision: number;
  kind: "skill" | "mcp";
  name: string;
  enabled: boolean;
}

/** Desktop and Mobile render the same sections, rows and wording. */
export function botHomeSections(contents: BotHomeContents, japanese = false) {
  const titles: Record<BotHomeItemKind, string> = japanese
    ? { instructions: "指示", skill: "Skill", mcp: "MCP サーバー" }
    : { instructions: "Instructions", skill: "Skills", mcp: "MCP servers" };
  return (["instructions", "skill", "mcp"] as const).map(kind => {
    const applies = kind === "instructions" ? undefined : contents.appliesOn?.[kind];
    return {
      kind,
      title: titles[kind],
      applies: applies === "next_turn"
        ? japanese ? "変更は次のターンから反映されます。" : "Changes apply from the next turn."
        : applies === "next_session"
          ? japanese ? "変更は次の新しいセッションから反映されます（すぐ反映するには Refresh）。" : "Changes apply to the next new session (Refresh to apply now)."
          : null,
      newItemsOff: kind !== "instructions" && !contents.newItemsEnabled[kind]
        ? japanese ? "今後追加される項目はオフで始まります。" : "Items added later start off."
        : null,
      rows: contents.items.filter(item => item.kind === kind).map(item => ({
        item,
        key: `${item.kind}:${item.source}:${item.name ?? ""}`,
        title: botHomeItemTitle(item, japanese),
        detail: botHomeItemDetail(item, japanese)
      }))
    };
  });
}

const HOME_SOURCES: Record<BotHomeItemSource, [string, string]> = {
  shared: ["共有", "Shared"], bot: ["Bot", "Bot"], project: ["プロジェクト", "Project"],
  builtin: ["組み込み", "Built-in"], external: ["外部", "External"]
};

const HOME_LOCKS: Record<BotHomeItemLock, [string, string]> = {
  instructions: ["オフにできません", "Cannot be turned off"],
  bot_skill: ["Bot 自身の Skill はオフにできません", "A Bot's own Skill cannot be turned off"],
  plugin: ["プラグインの Skill はオフにできません", "Plugin Skills cannot be turned off"],
  project: ["ここからは切り替えられません", "Cannot be changed here"],
  unfilterable: ["オフにできません", "Cannot be turned off"],
  host_disabled: ["Host の設定で無効です", "Disabled in Host settings"],
  codex_apps: ["オフにできません", "Cannot be turned off"],
  name_unsupported: ["この名前は切り替えられません", "This name cannot be switched"],
  shadowed: ["同名の共有 Skill が優先されます", "A shared Skill with the same name takes precedence"],
  unobserved: ["Host から一覧を確認できません", "The Host cannot list these"]
};

const HOME_NOTES: Record<BotHomeItemNote, [string, string]> = {
  first_input: ["新しいセッションの最初の入力で渡します", "Sent with the first input of a new session"],
  connectors_not_listable: ["接続中のコネクタは一覧できません", "Connected connectors cannot be listed"],
  definitions_may_remain: ["オフでも定義がコンテキストに残る場合があります", "Definitions may stay in context when off"]
};

export function botHomeItemTitle(item: BotHomeItem, japanese = false): string {
  if (item.name === null) return japanese ? "一覧できない項目" : "Unlisted items";
  return item.kind === "mcp" && item.note === "connectors_not_listable"
    ? japanese ? "claude.ai コネクタ" : "claude.ai connectors"
    : item.name;
}

export function botHomeItemDetail(item: BotHomeItem, japanese = false): string {
  const index = japanese ? 0 : 1;
  return [
    HOME_SOURCES[item.source][index],
    item.enabled === null ? japanese ? "状態は不明" : "State unknown" : item.enabled ? japanese ? "オン" : "On" : japanese ? "オフ" : "Off",
    ...(item.lock ? [HOME_LOCKS[item.lock][index]] : []),
    ...(item.note ? [HOME_NOTES[item.note][index]] : [])
  ].join(" · ");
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
