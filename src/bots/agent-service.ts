import { createHash, randomUUID } from "node:crypto";
import type { BackendKind } from "../backends/port.js";
import type { SessionTurnOverrides } from "../backends/contract.js";
import type { BackendLimit } from "../backends/usage-service.js";
import { BackendMessageNotSentError } from "../backends/send-error.js";
import type { ConversationService } from "../conversations/service.js";
import type { CronRuntime } from "../runtime/cron-runtime.js";
import { botDispatchActor } from "../storage/bot-repository.js";
import type { CronJobSchedule, SqliteStore } from "../storage/sqlite.js";
import { projectBotAutomation, utcTime, type BotService } from "./service.js";
import { botHomeDir } from "./paths.js";
import type { BotNoticeKind, BotNoticeRecord, BotNoticeScope, BotRecord } from "./types.js";

export const MAX_RUNNING_WORK_THREADS = 3;
const FAILURE_STREAK = 2;
const REPLY_CHARS = 600;
const HISTORY_FULL_CHARS = 20_000;
export const MAX_BOT_AUTOMATIONS = 10;
export const MIN_BOT_EVERY_SEC = 1800;
export const DISMISS_COOLDOWN_DAYS = 7;
const WATCH_TIMEOUT_SECONDS = 60;

export interface BotDispatchInput {
  threadId?: string;
  projectId?: string;
  title?: string;
  prompt: string;
  backend?: BackendKind;
  model?: string;
  reasoningEffort?: NonNullable<SessionTurnOverrides["reasoningEffort"]>;
  requestId: string;
}

export type BotAutomationInput =
  | { action: "list" }
  | { action: "create"; name: string; schedule: CronJobSchedule; prompt: string; deleteAfterRun?: boolean; watch?: string; decision?: string; revisitAtMs?: number }
  | { action: "update"; automationId: string; name?: string; schedule?: CronJobSchedule; prompt?: string; deleteAfterRun?: boolean; revisitAtMs?: number | null }
  | { action: "pause" | "resume" | "delete"; automationId: string };

/** `nexus bot` operations. The caller is always a Bot acting from its current Home. */
export class BotAgentService {
  constructor(private readonly deps: {
    store: SqliteStore;
    workspaceId: string;
    bots: BotService;
    conversations: ConversationService;
    contextHome: string;
    workDefaults?: () => { backend: BackendKind; model: string | null; configuredBackends: BackendKind[] };
    backendLimits?: () => Promise<BackendLimit[]>;
    resolveBackend?: (conversationId: string) => BackendKind;
    resolveOverrides?: (conversationId: string) => SessionTurnOverrides | undefined;
    automations?: Pick<CronRuntime, "createJob" | "updateJob" | "removeJob" | "schedulingEnabled">;
  }) {}

  get messaging() {
    return this.deps.store.bots.messaging(this.deps.workspaceId);
  }

  /** Work Threads, replaced Homes and ordinary Threads are all refused. */
  resolveCaller(conversationId: string): BotRecord {
    const { store, workspaceId } = this.deps;
    const caller = store.conversations.get(workspaceId, conversationId);
    const bot = caller?.botRole === "home" && caller.botId && !caller.archivedAt
      ? store.bots.getBot(workspaceId, caller.botId) : null;
    if (!bot || bot.status !== "active" || bot.homeConversationId !== conversationId) throw new Error("bot_caller_forbidden");
    return bot;
  }

  create(_caller: BotRecord, input: Parameters<BotService["createBot"]>[0]) {
    return this.deps.bots.publicBot(this.deps.bots.createBot(input));
  }

  /** `overview` plus the quota left per backend; a failed reading never fails the overview. */
  async overviewWithLimits(bot: BotRecord) {
    const backendLimits = await this.deps.backendLimits?.().catch(() => []) ?? [];
    return { ...this.overview(bot), backendLimits };
  }

  overview(bot: BotRecord) {
    const { store, workspaceId } = this.deps;
    const threads = store.bots.listWorkThreads(workspaceId, bot.id);
    const projectIds = bot.projectIds ?? [...new Set(threads.flatMap(thread => thread.projectId ? [thread.projectId] : []))];
    return {
      bot: { id: bot.id, slug: bot.slug, name: bot.name, isLeader: bot.isLeader, paused: Boolean(bot.pausedAt), projectIds: bot.projectIds },
      workDefaults: this.deps.workDefaults?.(),
      workThreads: threads.slice(0, 20).map(thread => ({
        conversationId: thread.conversationId, title: thread.title, projectId: thread.projectId,
        lastTurnStatus: thread.lastTurnStatus, updatedAt: thread.updatedAt,
        latestReply: store.bots.latestReply(workspaceId, thread.conversationId)?.text.slice(0, REPLY_CHARS) ?? null
      })),
      otherRunningThreads: store.bots.listOtherRunningThreads(workspaceId, bot.id, projectIds),
      automations: store.listCronJobsForBot(workspaceId, bot.id).map(projectBotAutomation),
      attention: store.bots.attention(bot.id),
      pendingAsks: store.bots.listOpenNotices(bot.id, "ask").map(ask => ({
        id: ask.id, topicKey: ask.topicKey, text: ask.text, threadId: ask.threadId, createdAt: utcTime(ask.createdAt)
      })),
      openNotices: store.bots.listOpenNotices(bot.id, "notify").map(notice => ({
        id: notice.id, topicKey: notice.topicKey, text: notice.text, createdAt: utcTime(notice.createdAt)
      })),
      recentDismissed: store.bots.listRecentDismissed(bot.id, DISMISS_COOLDOWN_DAYS).map(notice => ({
        id: notice.id, topicKey: notice.topicKey, threadId: notice.threadId, text: notice.text, dismissedAt: utcTime(notice.updatedAt)
      })),
      limits: {
        // Autonomous wakes left today; answers and work results are not limited.
        dailyWakesRemaining: Math.max(0, bot.dailyWakeLimit - store.bots.countWakeBatchesToday(bot.id)),
        runningWorkThreads: store.bots.countRunningWorkThreads(workspaceId),
        maxRunningWorkThreads: MAX_RUNNING_WORK_THREADS
      },
      bots: store.bots.listBots(workspaceId).map(item => ({
        id: item.id, slug: item.slug, name: item.name, status: item.status, paused: Boolean(item.pausedAt),
        projectIds: item.projectIds, ...store.bots.summaryCounts(workspaceId, item.id)
      }))
    };
  }

  /** The Bot's own chat across replaced Homes: recent exchanges, a search, or one exchange in full. */
  history(bot: BotRecord, input: { query?: string; before?: number; messageId?: number; limit?: number }) {
    const { conversations } = this.deps.store;
    const { workspaceId } = this.deps;
    const home = bot.homeConversationId!;
    const limit = input.limit ?? 10;
    if (input.query !== undefined) {
      return { matches: conversations.searchMessages(workspaceId, home, input.query, limit, false).map(match => ({
        messageId: match.messageId, at: utcTime(match.createdAt), role: match.direction === "inbound" ? "user" : "assistant", snippet: match.snippet
      })) };
    }
    const page = input.messageId === undefined ? null
      : conversations.listTimeline(workspaceId, home, { around: input.messageId, limit: 1 });
    if (input.messageId !== undefined && !page) throw new Error("bot_message_not_found");
    const messages = page
      ? page.blocks.flatMap(block => block.parts.flatMap(part => part.kind === "message" ? [part.message] : []))
      : conversations.listPersonExchanges(workspaceId, home, limit, input.before);
    const max = page ? HISTORY_FULL_CHARS : REPLY_CHARS;
    return { messages: messages.map(message => ({
      messageId: message.messageId, at: utcTime(message.createdAt),
      role: message.automated ? "automatic" : message.direction === "inbound" ? "user" : "assistant",
      text: message.text.slice(0, max), ...(message.text.length > max ? { truncated: true } : {})
    })) };
  }

  async dispatch(bot: BotRecord, input: BotDispatchInput) {
    const { store, workspaceId, conversations } = this.deps;
    if (bot.pausedAt) throw new Error("bot_paused");
    const source = this.messaging.origin(bot);
    const actorId = botDispatchActor(bot.id);
    // Keep receipts created before effort selection replayable.
    const identity = [input.projectId, input.title, input.backend, input.model];
    if (input.reasoningEffort !== undefined) identity.push(input.reasoningEffort);
    const request = {
      actorId, id: input.requestId,
      hash: createHash("sha256").update(JSON.stringify(identity)).digest("hex")
    };
    let threadId = input.threadId;
    if (threadId) {
      if (input.backend || input.model || input.reasoningEffort !== undefined) throw new Error("invalid_bot_request");
      this.requireWorkThread(bot, threadId);
    } else {
      if (!input.projectId || !input.title) throw new Error("invalid_bot_request");
      if (bot.projectIds && !bot.projectIds.includes(input.projectId)) throw new Error("bot_project_not_allowed");
      const receipt = () => store.conversations.getCreationReceipt(workspaceId, actorId, request.id, request.hash) ?? undefined;
      threadId = receipt();
      if (!threadId && input.reasoningEffort !== undefined) {
        if (!input.backend || !input.model) throw new Error("invalid_bot_request");
        await this.deps.bots.validateWorkSettings({
          kind: "agent", backend: input.backend, model: input.model, reasoningEffort: input.reasoningEffort
        });
        // Catalog I/O can race a retry, a Home reset, a pause or a scope change.
        bot = this.resolveCaller(bot.homeConversationId!);
        if (bot.pausedAt) throw new Error("bot_paused");
        if (bot.projectIds && !bot.projectIds.includes(input.projectId)) throw new Error("bot_project_not_allowed");
        threadId = receipt();
      }
    }
    // Checks, creation and the send reservation run without yielding, so
    // concurrent dispatches cannot pass the same limit.
    if (!threadId || !conversations.getSendRequest(threadId, actorId, input.requestId)) {
      if (store.bots.countRunningWorkThreads(workspaceId, threadId) >= MAX_RUNNING_WORK_THREADS) throw new Error("bot_concurrency_limit");
      if (threadId) this.assertDispatchable(bot, threadId);
    }
    threadId ??= conversations.create({
      projectId: input.projectId!, title: input.title!, request, bot: { id: bot.id, role: "work" },
      ...(input.backend || input.model
        ? { aiSettings: { backendKind: input.backend ?? null, model: input.model ?? null, reasoningEffort: input.reasoningEffort ?? null } } : {})
    }).conversationId;
    // Capture before catalog I/O. A changed start cannot confer a fresh origin.
    const currentSource = this.messaging.origin(bot);
    if (!conversations.getSendRequest(threadId, actorId, input.requestId)) {
      this.messaging.inherit(bot, "work:" + threadId, currentSource?.inputId === source?.inputId ? source : null);
    }
    const backend = this.deps.resolveBackend?.(threadId);
    const overrides = this.deps.resolveOverrides?.(threadId);
    const result = await conversations.send({
      conversationId: threadId, message: input.prompt, actorId, clientRequestId: input.requestId,
      origin: "system", inputKey: `bot-dispatch:${input.requestId}`, requireStart: true,
      ...(backend ? { backend } : {}), ...(overrides ? { overrides } : {}),
      beforeDispatch: () => {
        const current = store.bots.getBot(workspaceId, bot.id);
        if (!current || current.status !== "active" || current.pausedAt || current.homeConversationId !== bot.homeConversationId) {
          throw new BackendMessageNotSentError("bot_paused");
        }
      }
    });
    return { threadId, status: result.status, ...(result.status === "accepted" ? { turnId: result.turnId } : {}) };
  }

  private requireWorkThread(bot: BotRecord, threadId: string) {
    const thread = this.deps.store.conversations.get(this.deps.workspaceId, threadId);
    if (!thread || thread.botId !== bot.id || thread.botRole !== "work") throw new Error("bot_thread_not_found");
    return thread;
  }

  private assertDispatchable(bot: BotRecord, threadId: string): void {
    const { store, workspaceId } = this.deps;
    if (this.requireWorkThread(bot, threadId).archivedAt) throw new Error("conversation_archived");
    if (store.bots.isThreadExecuting(workspaceId, threadId)) throw new Error("bot_thread_busy");
    const recent = store.bots.recentTurnStatuses(workspaceId, threadId, FAILURE_STREAK);
    if (recent.length === FAILURE_STREAK && recent.every(status => status === "failed")) throw new Error("bot_thread_repeated_failure");
    if (store.bots.isLatestDispatchDeclined(workspaceId, bot.id, threadId)) throw new Error("bot_approval_declined");
  }

  async organize(bot: BotRecord, input: { threadId: string; rename?: string; archive?: boolean; resume?: boolean }) {
    const thread = this.requireWorkThread(bot, input.threadId);
    const updated = await this.deps.conversations.patchAttributes(input.threadId, {
      expectedRevision: thread.attrRevision,
      ...(input.rename !== undefined ? { title: input.rename } : {}),
      ...(input.archive ? { archived: true } : {}),
      ...(input.resume ? { archived: false } : {})
    });
    return { threadId: updated.conversationId, title: updated.title, archived: Boolean(updated.archivedAt) };
  }

  /** Manage this Bot's own canonical Automations: a schedule, a prompt and an optional change check, with
   * its optional Decision filter, set at creation. Other probes and Event triggers stay operator-only, and the Bot cannot override operator pauses. */
  automation(bot: BotRecord, input: BotAutomationInput) {
    const { store, workspaceId } = this.deps;
    const scheduled = this.deps.automations?.schedulingEnabled ?? false;
    if (input.action === "list") {
      return { automations: store.listCronJobsForBot(workspaceId, bot.id).map(projectBotAutomation), scheduled };
    }
    const validateSchedule = (schedule: CronJobSchedule) => {
      if (schedule.kind === "every" && schedule.everySec < MIN_BOT_EVERY_SEC) throw new Error("bot_automation_interval_too_short");
      if (schedule.kind === "at" && schedule.atMs <= Date.now()) throw new Error("scheduled_time_must_be_future");
    };
    const validateRevisitAt = (revisitAtMs: number | null | undefined) => {
      if (revisitAtMs === undefined || revisitAtMs === null) return;
      if (!Number.isSafeInteger(revisitAtMs) || revisitAtMs <= Date.now()) throw new Error("scheduled_time_must_be_future");
    };
    if (input.action === "create") {
      validateSchedule(input.schedule);
      validateRevisitAt(input.revisitAtMs);
      if (store.listCronJobsForBot(workspaceId, bot.id).length >= MAX_BOT_AUTOMATIONS) throw new Error("bot_automation_limit");
      // The filter judges a change the probe found, so there is nothing to judge without one.
      if (input.decision !== undefined && input.watch === undefined) throw new Error("bot_automation_decision_requires_watch");
      const job = this.automations().createJob({
        ...(input.decision !== undefined ? { decision: { enabled: true, prompt: input.decision } } : {}),
        // The only condition a Bot may register: wake when a command's output changes.
        ...(input.watch !== undefined ? {
          probe: {
            kind: "command" as const, command: input.watch, cwd: botHomeDir(this.deps.contextHome, bot.slug),
            timeoutSec: WATCH_TIMEOUT_SECONDS
          },
          condition: { kind: "stdout_changed" as const }
        } : {}),
        name: input.name,
        enabled: true,
        schedule: input.schedule,
        deleteAfterRun: input.deleteAfterRun ?? false,
        target: { kind: "bot", botId: bot.id },
        message: input.prompt,
        actionOptions: { kind: "agent" }
      }, input.revisitAtMs !== undefined ? { revisitAtMs: input.revisitAtMs } : undefined);
      this.messaging.inherit(bot, "job:" + job.id, this.messaging.origin(bot));
      return { automation: projectBotAutomation(job), scheduled };
    }

    const existing = store.getCronJob(input.automationId);
    if (!existing || existing.workspaceId !== workspaceId || existing.target.kind !== "bot" || existing.target.botId !== bot.id) {
      throw new Error("bot_automation_not_found");
    }
    const operatorPaused = !existing.enabled && existing.disabledBy === "operator";

    if (input.action === "delete") {
      if (operatorPaused) throw new Error("bot_automation_operator_paused");
      if (this.automations().removeJob(existing.id) !== "removed") throw new Error("bot_automation_running");
      return { deleted: existing.id, scheduled };
    }
    if (input.action === "pause") {
      if (!existing.enabled) return { automation: projectBotAutomation(existing), scheduled };
      const res = this.automations().updateJob(existing.id, { ...existing, enabled: false }, undefined, { disabledBy: "bot" });
      if (res.status !== "updated") throw new Error("bot_automation_running");
      return { automation: projectBotAutomation(res.job), scheduled };
    }
    if (input.action === "resume") {
      if (operatorPaused) throw new Error("bot_automation_operator_paused");
      if (existing.enabled) return { automation: projectBotAutomation(existing), scheduled };
      if (existing.schedule?.kind === "at" && existing.schedule.atMs <= Date.now()) throw new Error("scheduled_time_must_be_future");
      this.messaging.inherit(bot, "job:" + existing.id, this.messaging.origin(bot));
      const res = this.automations().updateJob(existing.id, { ...existing, enabled: true }, undefined, { disabledBy: null });
      if (res.status !== "updated") throw new Error("bot_automation_running");
      return { automation: projectBotAutomation(res.job), scheduled };
    }
    if (input.action === "update") {
      if (operatorPaused) throw new Error("bot_automation_operator_paused");
      if ((input.schedule || input.revisitAtMs !== undefined) && existing.eventTrigger) throw new Error("bot_automation_invalid");
      if (input.schedule) validateSchedule(input.schedule);
      validateRevisitAt(input.revisitAtMs);
      const timing = existing.eventTrigger
        ? { eventTrigger: existing.eventTrigger }
        : { schedule: input.schedule ?? existing.schedule! };
      this.messaging.inherit(bot, "job:" + existing.id, this.messaging.origin(bot));
      const res = this.automations().updateJob(existing.id, {
        name: input.name ?? existing.name,
        enabled: existing.enabled,
        ...timing,
        target: existing.target,
        message: input.prompt ?? existing.message,
        deleteAfterRun: input.deleteAfterRun ?? existing.deleteAfterRun,
        ...(existing.probe !== undefined ? { probe: existing.probe } : {}),
        ...(existing.condition !== undefined ? { condition: existing.condition } : {}),
        ...(existing.decision !== undefined ? { decision: existing.decision } : {}),
        ...(existing.actionOptions !== undefined ? { actionOptions: existing.actionOptions } : {})
      }, undefined, {
        ...(input.revisitAtMs !== undefined ? { revisitAtMs: input.revisitAtMs } : {}),
        preserveNextRun: !input.schedule
      });
      if (res.status !== "updated") throw new Error("bot_automation_running");
      return { automation: projectBotAutomation(res.job), scheduled };
    }
    throw new Error("bot_automation_invalid_action");
  }

  private automations() {
    if (!this.deps.automations) throw new Error("automation_unavailable");
    return this.deps.automations;
  }

  /** One open notice per topic: an unread one is updated in place instead of pushed again. */
  notify(bot: BotRecord, input: { message: string; requestId: string; topicKey?: string; threadId?: string }) {
    const { store } = this.deps;
    const topicKey = this.topicFor(bot, input);
    const id = "notice_" + createHash("sha256").update(JSON.stringify([bot.id, input.requestId])).digest("hex").slice(0, 32);
    if (store.bots.getNotice(bot.id, id)) return { noticeId: id, topicKey, pushed: false };
    const open = this.assertTopicOpenForNotice(bot, topicKey);
    const turnId = this.homeTurnId(bot);
    const { seenAt } = store.bots.attention(bot.id);
    for (const notice of open) {
      if (Date.parse(utcTime(notice.createdAt)) > Date.parse(seenAt)) {
        store.bots.updateNoticeText(bot.id, notice.id, input.message, turnId);
        return { noticeId: notice.id, topicKey, pushed: false };
      }
      store.bots.closeNotice(bot.id, notice.id, "withdrawn");
    }
    const created = store.bots.createNotice({
      id, botId: bot.id, kind: "notify", topicKey, text: input.message, threadId: input.threadId ?? null, turnId
    });
    return { noticeId: id, topicKey, pushed: created.pushed };
  }

  ask(bot: BotRecord, input: { text: string; options: string[]; threadId?: string; topicKey?: string; scope: BotNoticeScope }) {
    const { store } = this.deps;
    const topicKey = this.topicFor(bot, input);
    // A question replaces whatever was only reported about the same topic.
    for (const notice of this.assertTopicOpenForNotice(bot, topicKey)) store.bots.closeNotice(bot.id, notice.id, "withdrawn");
    const { notice } = store.bots.createNotice({
      id: "ask_" + randomUUID(), botId: bot.id, kind: "ask", topicKey, text: input.text, scope: input.scope,
      threadId: input.threadId ?? null, optionsJson: JSON.stringify(input.options), turnId: this.homeTurnId(bot)
    });
    this.messaging.inherit(bot, "ask:" + notice.id, this.messaging.origin(bot));
    return { askId: notice.id, state: notice.state, topicKey };
  }

  withdraw(bot: BotRecord, noticeId: string) {
    const notice = this.deps.bots.closeNotice(bot.id, noticeId, "withdrawn");
    return { noticeId: notice.id, kind: notice.kind satisfies BotNoticeKind, state: notice.state };
  }

  private topicFor(bot: BotRecord, input: { topicKey?: string; threadId?: string }): string {
    if (input.threadId) this.requireWorkThread(bot, input.threadId);
    const topicKey = input.topicKey?.trim() || (input.threadId ? `thread:${input.threadId}` : "");
    if (!topicKey || topicKey.startsWith("system:")) throw new Error("bot_topic_required");
    return topicKey;
  }

  /** Refuses a topic the person closed, or one already waiting for them. Returns its open reports. */
  private assertTopicOpenForNotice(bot: BotRecord, topicKey: string): BotNoticeRecord[] {
    const { store } = this.deps;
    if (store.bots.isTopicDismissed(bot.id, topicKey, DISMISS_COOLDOWN_DAYS)) throw new Error("bot_topic_dismissed");
    const open = store.bots.listOpenTopicNotices(bot.id, topicKey);
    if (open.some(notice => notice.kind === "ask")) throw new Error("bot_topic_waiting");
    return open;
  }

  private homeTurnId(bot: BotRecord): string | null {
    return this.deps.store.bots.runningTurnIds(this.deps.workspaceId, bot.homeConversationId!)[0] ?? null;
  }

  profile(bot: BotRecord, input: { target?: string; name: string; icon?: string }) {
    const targetRef = input.target;
    const target = targetRef === undefined
      ? bot
      : this.deps.store.bots.getBot(this.deps.workspaceId, targetRef)
        ?? this.deps.store.bots.listBots(this.deps.workspaceId).find(item => item.slug === targetRef)
        ?? null;
    if (!target) throw new Error("bot_not_found");
    const updated = this.deps.store.bots.updateBot({
      workspaceId: this.deps.workspaceId, id: target.id, name: input.name,
      ...(input.icon !== undefined ? { icon: input.icon } : {})
    });
    return this.deps.bots.publicBot(updated);
  }
}
