/** Nexus Bots: Host API shapes and the small projections Mobile and Desktop share. */
import type { AutomationDisabledBy, AutomationTrigger, ConversationSummary, ScheduledTaskCondition } from "./types";

/** `active` lists ordinary Threads, `bots` lists Bot-owned Threads, `all` lists both. */
export type BotFilter = "active" | "bots" | "all";

export interface Bot {
  id: string;
  workspaceId: string;
  slug: string;
  name: string;
  icon: string | null;
  isLeader: boolean;
  status: "provisioning" | "active" | "deleted";
  homeConversationId: string | null;
  /** `null` allows every Project. */
  projectIds: string[] | null;
  dailyWakeLimit: number;
  pausedAt: string | null;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface BotCounts {
  workThreads: number;
  automations: number;
  pendingAsks: number;
  pendingWakes: number;
}

export type BotSummary = Bot & { counts: BotCounts };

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
  dailyWakeLimit?: number;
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
export type BotRouteOwner = "operator" | "bot" | null;

export interface BotMessageRoute {
  from: string;
  to: string;
  enabled: boolean;
  kinds: BotMessageKind[];
  allowReply: boolean;
  disabledBy: BotRouteOwner;
  replyLocked: boolean;
}

export interface BotMessagingActor {
  type: "bot" | "operator" | "delete";
  botId?: string;
}

export interface BotMessagingDocument {
  enabled: boolean;
  disabledBy: BotRouteOwner;
  routes: BotMessageRoute[];
}

export interface BotMessagingSettings extends BotMessagingDocument {
  revision: number;
  defaultAction: "deny";
  updatedBy: BotMessagingActor | null;
  updatedAt: string | null;
}

export interface BotMessageRouteInput {
  from: string;
  to: string;
  enabled?: boolean;
  kinds: BotMessageKind[];
  allowReply?: boolean;
}

export type BotMessageRouteUpdate =
  | {
      action: "allow";
      requestId: string;
      expectedRevision: number;
      dryRun?: boolean;
      from: string;
      to: string;
      kinds: BotMessageKind[];
      allowReply?: boolean;
    }
  | {
      action: "deny";
      requestId: string;
      expectedRevision: number;
      dryRun?: boolean;
      from: string;
      to: string;
    }
  | {
      action?: "replace";
      requestId: string;
      expectedRevision: number;
      dryRun?: boolean;
      enabled?: boolean;
      defaultAction?: "deny";
      routes: BotMessageRouteInput[];
    };

export interface BotMessageRouteDiff {
  enabled: boolean;
  added: BotMessageRoute[];
  changed: BotMessageRoute[];
  removed: BotMessageRoute[];
}

export interface BotMessageRouteDryRunResult {
  revision: number;
  diff: BotMessageRouteDiff;
}

export interface BotMessageRouteCommitResult extends BotMessagingSettings {
  changeId: string;
}

export type BotMessageRouteUpdateResult = BotMessageRouteCommitResult | BotMessageRouteDryRunResult;

export interface BotMessagingConfirmation {
  expectedRevision: number;
  requestId: string;
}

export interface BotMessageRouteChange {
  changeId: string;
  previousRevision: number;
  newRevision: number;
  actorType: "bot" | "operator" | "delete";
  actorBotId: string | null;
  operatorAuthorizationId: string | null;
  sourceTurnId: string | null;
  requestId: string;
  before: BotMessagingSettings;
  after: BotMessagingSettings;
  createdAt: string;
}

export interface BotMessageProposal {
  proposalId: string;
  botId: string;
  expectedRevision: number;
  after: BotMessagingDocument;
  expiresAt: number;
}

export interface BotMessagingChangesResponse {
  changes: BotMessageRouteChange[];
  proposals: BotMessageProposal[];
}

export type BotMessagingErrorKind =
  | "unsupported"
  | "operator_required"
  | "conflict"
  | "protected"
  | "request_conflict"
  | "other";

/** Classifies Host errors for Bot messaging management across both Mobile and Desktop bridges. */
export function classifyBotMessagingError(error: unknown): BotMessagingErrorKind {
  if (!error || typeof error !== "object") return "other";
  const record = error as { kind?: unknown; code?: unknown; statusCode?: unknown };
  const code = typeof record.code === "string" ? record.code : undefined;
  const kind = typeof record.kind === "string" ? record.kind : undefined;
  const status = typeof record.statusCode === "number" ? record.statusCode : undefined;
  if (code === "device_scope_forbidden" || kind === "not_found" || kind === "unsupported" || status === 404) {
    return "unsupported";
  }
  if (code === "bot_caller_forbidden" || kind === "forbidden" || status === 403) {
    return "operator_required";
  }
  if (code === "bot_route_protected") return "protected";
  if (code === "bot_message_request_conflict") return "request_conflict";
  if (code === "bot_revision_conflict" || kind === "conflict" || status === 409) return "conflict";
  return "other";
}

export type BotMessagingDiffConflict =
  | { kind: "global_disabled" }
  | { kind: "operator_disabled" | "reply_locked"; from: string; to: string };

export interface BotMessagingDocumentDiff {
  enabledChanged: boolean;
  beforeEnabled: boolean;
  afterEnabled: boolean;
  added: BotMessageRoute[];
  changed: Array<{ before: BotMessageRoute; after: BotMessageRoute }>;
  removed: BotMessageRoute[];
  conflicts: BotMessagingDiffConflict[];
}

const routePairKey = (route: Pick<BotMessageRoute, "from" | "to">) => `${route.from}:${route.to}`;

function routeEqual(a: BotMessageRoute, b: BotMessageRoute): boolean {
  if (a.enabled !== b.enabled || a.allowReply !== b.allowReply || a.disabledBy !== b.disabledBy || a.replyLocked !== b.replyLocked) {
    return false;
  }
  const ak = [...a.kinds].sort();
  const bk = [...b.kinds].sort();
  return ak.length === bk.length && ak.every((kind, index) => kind === bk[index]);
}

/** Computes a before/after diff for proposals and audit entries, including operator protection conflicts. */
export function diffBotMessagingDocuments(
  before: Pick<BotMessagingDocument, "enabled" | "disabledBy" | "routes">,
  after: Pick<BotMessagingDocument, "enabled" | "disabledBy" | "routes">
): BotMessagingDocumentDiff {
  const prev = new Map(before.routes.map(route => [routePairKey(route), route]));
  const next = new Map(after.routes.map(route => [routePairKey(route), route]));
  const added: BotMessageRoute[] = [];
  const changed: Array<{ before: BotMessageRoute; after: BotMessageRoute }> = [];
  const removed: BotMessageRoute[] = [];
  const conflicts: BotMessagingDiffConflict[] = [];

  if (before.disabledBy === "operator" && after.enabled) {
    conflicts.push({ kind: "global_disabled" });
  }
  for (const route of after.routes) {
    const old = prev.get(routePairKey(route));
    if (!old) added.push(route);
    else if (!routeEqual(old, route)) changed.push({ before: old, after: route });
  }
  for (const old of before.routes) {
    const updated = next.get(routePairKey(old));
    if (!updated) removed.push(old);
    if (old.disabledBy === "operator" && (!updated || !routeEqual(old, updated))) {
      conflicts.push({ kind: "operator_disabled", from: old.from, to: old.to });
    }
    if (old.replyLocked && (!updated || updated.allowReply)) {
      conflicts.push({ kind: "reply_locked", from: old.from, to: old.to });
    }
  }
  return {
    enabledChanged: before.enabled !== after.enabled,
    beforeEnabled: before.enabled,
    afterEnabled: after.enabled,
    added,
    changed,
    removed,
    conflicts
  };
}

/** Strips server-generated metadata so routes can be submitted in a replace request. */
export function botMessagingReplaceRoutes(routes: readonly BotMessageRoute[]): BotMessageRouteInput[] {
  return routes.map(({ from, to, enabled, kinds, allowReply }) => ({ from, to, enabled, kinds: [...kinds], allowReply }));
}

/** Only the latest non-delete change can be reverted by the Host. */
export function isBotMessageChangeRevertible(
  change: Pick<BotMessageRouteChange, "newRevision" | "actorType">,
  currentRevision: number
): boolean {
  return change.newRevision === currentRevision && change.actorType !== "delete";
}

export function botMessagingExpiresIn(expiresAtMs: number, japanese: boolean, now = Date.now()): string {
  const remainingMs = expiresAtMs - now;
  if (remainingMs <= 0) return japanese ? "期限切れ" : "Expired";
  const minutes = Math.ceil(remainingMs / 60_000);
  if (minutes <= 1) return japanese ? "残り1分以内" : "<1m left";
  return japanese ? `残り${minutes}分` : `${minutes}m left`;
}
