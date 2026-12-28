import { createHash, randomUUID } from "node:crypto";
import type { BackendKind } from "../backends/port.js";
import type { SessionTurnOverrides } from "../backends/contract.js";
import { BackendMessageNotSentError } from "../backends/send-error.js";
import type { ConversationService } from "../conversations/service.js";
import type { CronRuntime } from "../runtime/cron-runtime.js";
import { botDispatchActor } from "../storage/bot-repository.js";
import type { CronJobSchedule, SqliteStore } from "../storage/sqlite.js";
import { projectBotAutomation, utcTime, type BotService } from "./service.js";
import type { BotAskScope, BotRecord } from "./types.js";

export const MAX_DAILY_DISPATCHES = 15;
export const MAX_RUNNING_WORK_THREADS = 3;
const FAILURE_STREAK = 2;
const REPLY_CHARS = 600;
const HISTORY_FULL_CHARS = 20_000;
export const MAX_BOT_AUTOMATIONS = 10;
export const MIN_BOT_EVERY_SEC = 1800;
export const ASK_DISMISS_COOLDOWN_DAYS = 7;

export interface BotDispatchInput {
  threadId?: string;
  projectId?: string;
  title?: string;
  prompt: string;
  backend?: BackendKind;
  model?: string;
  requestId: string;
}

export type BotAutomationInput =
  | { action: "list" }
  | { action: "create"; name: string; schedule: CronJobSchedule; prompt: string; deleteAfterRun?: boolean }
  | { action: "update"; automationId: string; name?: string; schedule?: CronJobSchedule; prompt?: string; deleteAfterRun?: boolean }
  | { action: "pause" | "resume" | "delete"; automationId: string };

/** `nexus bot` operations. The caller is always a Bot acting from its current Home. */
export class BotAgentService {
  constructor(private readonly deps: {
    store: SqliteStore;
    workspaceId: string;
    bots: BotService;
    conversations: ConversationService;
    workDefaults?: () => { backend: BackendKind; model: string | null; configuredBackends: BackendKind[] };
    resolveBackend?: (conversationId: string) => BackendKind;
    resolveOverrides?: (conversationId: string) => SessionTurnOverrides | undefined;
    automations?: Pick<CronRuntime, "createJob" | "updateJob" | "removeJob" | "schedulingEnabled">;
  }) {}

  /** Work Threads, replaced Homes and ordinary Threads are all refused. */
  resolveCaller(conversationId: string): BotRecord {
    const { store, workspaceId } = this.deps;
    const caller = store.conversations.get(workspaceId, conversationId);
    const bot = caller?.botRole === "home" && caller.botId && !caller.archivedAt
      ? store.bots.getBot(workspaceId, caller.botId) : null;
    if (!bot || bot.status !== "active" || bot.homeConversationId !== conversationId) throw new Error("bot_caller_forbidden");
    return bot;
  }

  create(caller: BotRecord, input: Parameters<BotService["createBot"]>[0]) {
    if (!caller.isLeader) throw new Error("bot_leader_required");
    return this.deps.bots.publicBot(this.deps.bots.createBot(input));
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
        latestReply: store.bots.latestReply(workspaceId, thread.conversationId)?.slice(0, REPLY_CHARS) ?? null
      })),
      otherRunningThreads: store.bots.listOtherRunningThreads(workspaceId, bot.id, projectIds),
      automations: store.listCronJobsForBot(workspaceId, bot.id).map(projectBotAutomation),
      pendingAsks: store.bots.listPendingAsks(bot.id).map(ask => ({
        id: ask.id, topicKey: ask.topicKey, text: ask.text, threadId: ask.threadId, createdAt: ask.createdAt
      })),
      recentDismissedAsks: store.bots.listRecentDismissedAsks(bot.id, ASK_DISMISS_COOLDOWN_DAYS, 10).map(ask => ({
        id: ask.id, topicKey: ask.topicKey, threadId: ask.threadId, text: ask.text, dismissedAt: utcTime(ask.updatedAt)
      })),
      limits: {
        dailyWakesRemaining: Math.max(0, bot.dailyWakeLimit - store.bots.countWakeBatchesToday(bot.id)),
        dailyDispatchesRemaining: Math.max(0, MAX_DAILY_DISPATCHES - store.bots.countDispatchesToday(workspaceId, bot.id)),
        runningWorkThreads: store.bots.countRunningWorkThreads(workspaceId),
        maxRunningWorkThreads: MAX_RUNNING_WORK_THREADS
      },
      ...(bot.isLeader ? {
        bots: store.bots.listBots(workspaceId).map(item => ({
          id: item.id, slug: item.slug, name: item.name, status: item.status, paused: Boolean(item.pausedAt),
          projectIds: item.projectIds, ...store.bots.summaryCounts(workspaceId, item.id)
        }))
      } : {})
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
    const actorId = botDispatchActor(bot.id);
    const request = {
      actorId, id: input.requestId,
      hash: createHash("sha256").update(JSON.stringify([input.projectId, input.title, input.backend, input.model])).digest("hex")
    };
    let threadId = input.threadId;
    if (threadId) {
      if (input.backend || input.model) throw new Error("invalid_bot_request");
      this.requireWorkThread(bot, threadId);
    } else {
      if (!input.projectId || !input.title) throw new Error("invalid_bot_request");
      if (bot.projectIds && !bot.projectIds.includes(input.projectId)) throw new Error("bot_project_not_allowed");
      threadId = store.conversations.getCreationReceipt(workspaceId, actorId, request.id, request.hash) ?? undefined;
    }
    // Checks, creation and the send reservation run without yielding, so
    // concurrent dispatches cannot pass the same limit.
    if (!threadId || !conversations.getSendRequest(threadId, actorId, input.requestId)) {
      if (store.bots.countDispatchesToday(workspaceId, bot.id) >= MAX_DAILY_DISPATCHES) throw new Error("bot_dispatch_limit");
      if (store.bots.countRunningWorkThreads(workspaceId, threadId) >= MAX_RUNNING_WORK_THREADS) throw new Error("bot_concurrency_limit");
      if (threadId) this.assertDispatchable(bot, threadId);
    }
    threadId ??= conversations.create({
      projectId: input.projectId!, title: input.title!, request, bot: { id: bot.id, role: "work" },
      ...(input.backend || input.model
        ? { aiSettings: { backendKind: input.backend ?? null, model: input.model ?? null, reasoningEffort: null } } : {})
    }).conversationId;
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

  /** Manage this Bot's own canonical Automations (schedule + prompt only; probes/events stay operator-only).
   * Operator pauses and unresponsive auto-pauses cannot be overridden by the Bot. */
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
    if (input.action === "create") {
      validateSchedule(input.schedule);
      if (store.listCronJobsForBot(workspaceId, bot.id).length >= MAX_BOT_AUTOMATIONS) throw new Error("bot_automation_limit");
      const job = this.automations().createJob({
        name: input.name,
        enabled: true,
        schedule: input.schedule,
        deleteAfterRun: input.deleteAfterRun ?? false,
        target: { kind: "bot", botId: bot.id },
        message: input.prompt,
        actionOptions: { kind: "agent" }
      });
      return { automation: projectBotAutomation(job), scheduled };
    }

    const existing = store.getCronJob(input.automationId);
    if (!existing || existing.workspaceId !== workspaceId || existing.target.kind !== "bot" || existing.target.botId !== bot.id) {
      throw new Error("bot_automation_not_found");
    }
    const operatorPaused = !existing.enabled && existing.disabledBy === "operator";
    const unresponsivePaused = !existing.enabled && existing.disabledBy === "unresponsive";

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
      if (unresponsivePaused) throw new Error("bot_automation_unresponsive_paused");
      if (existing.enabled) return { automation: projectBotAutomation(existing), scheduled };
      if (existing.schedule?.kind === "at" && existing.schedule.atMs <= Date.now()) throw new Error("scheduled_time_must_be_future");
      const res = this.automations().updateJob(existing.id, { ...existing, enabled: true }, undefined, { disabledBy: null, resetUnansweredRuns: true });
      if (res.status !== "updated") throw new Error("bot_automation_running");
      return { automation: projectBotAutomation(res.job), scheduled };
    }
    if (input.action === "update") {
      if (operatorPaused) throw new Error("bot_automation_operator_paused");
      if (input.schedule && existing.eventTrigger) throw new Error("bot_automation_invalid");
      if (input.schedule) validateSchedule(input.schedule);
      const timing = existing.eventTrigger
        ? { eventTrigger: existing.eventTrigger }
        : { schedule: input.schedule ?? existing.schedule! };
      const res = this.automations().updateJob(existing.id, {
        name: input.name ?? existing.name,
        enabled: existing.enabled,
        ...timing,
        target: existing.target,
        message: input.prompt ?? existing.message,
        deleteAfterRun: input.deleteAfterRun ?? existing.deleteAfterRun,
        ...(existing.probe !== undefined ? { probe: existing.probe } : {}),
        ...(existing.condition !== undefined ? { condition: existing.condition } : {}),
        ...(existing.actionOptions !== undefined ? { actionOptions: existing.actionOptions } : {})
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

  notify(bot: BotRecord, message: string, requestId: string) {
    const queued = this.deps.store.bots.enqueueNotification(
      JSON.stringify(["bot-notify", bot.id, requestId]), bot.homeConversationId!);
    return { queued, message };
  }

  ask(bot: BotRecord, input: { text: string; options: string[]; threadId?: string; topicKey?: string; scope: BotAskScope }) {
    if (input.threadId) this.requireWorkThread(bot, input.threadId);
    const topicKey = input.topicKey?.trim() || (input.threadId ? `thread:${input.threadId}` : null);
    if (topicKey) {
      if (this.deps.store.bots.hasPendingAskForTopic(bot.id, topicKey)) throw new Error("bot_ask_duplicate");
      if (this.deps.store.bots.hasRecentDismissedAskForTopic(bot.id, topicKey, ASK_DISMISS_COOLDOWN_DAYS)) {
        throw new Error("bot_ask_dismissed_cooldown");
      }
    }
    const ask = this.deps.store.bots.createAsk({
      id: "ask_" + randomUUID(), botId: bot.id, text: input.text, scope: input.scope,
      threadId: input.threadId ?? null, topicKey, optionsJson: JSON.stringify(input.options)
    });
    return { askId: ask.id, state: ask.state, ...(topicKey ? { topicKey } : {}) };
  }

  withdrawAsk(bot: BotRecord, askId: string) {
    const ask = this.deps.bots.closeAsk(bot.id, askId, "withdrawn");
    return { askId: ask.id, state: ask.state };
  }

  profile(bot: BotRecord, input: { name: string; icon?: string }) {
    const updated = this.deps.store.bots.updateBot({
      workspaceId: this.deps.workspaceId, id: bot.id, name: input.name,
      ...(input.icon !== undefined ? { icon: input.icon } : {})
    });
    return this.deps.bots.publicBot(updated);
  }
}
