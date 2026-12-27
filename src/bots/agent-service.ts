import { createHash, randomUUID } from "node:crypto";
import type { BackendKind } from "../backends/port.js";
import type { SessionTurnOverrides } from "../backends/contract.js";
import { BackendMessageNotSentError } from "../backends/send-error.js";
import type { ConversationService } from "../conversations/service.js";
import type { CronRuntime } from "../runtime/cron-runtime.js";
import { botDispatchActor } from "../storage/bot-repository.js";
import type { CronDefinitionInput, SqliteStore } from "../storage/sqlite.js";
import { mechanicalRuleSchema, parseCheckRule, serializeCheckRule } from "./rules.js";
import { utcTime, type BotService } from "./service.js";
import type { BotAskScope, BotCheckRecord, BotRecord } from "./types.js";

export const MAX_DAILY_DISPATCHES = 15;
export const MAX_RUNNING_WORK_THREADS = 3;
const FAILURE_STREAK = 2;
const REPLY_CHARS = 600;
const HISTORY_FULL_CHARS = 20_000;
export const MAX_SCHEDULES = 10;
export const MIN_SCHEDULE_SEC = 1800;

export interface BotDispatchInput {
  threadId?: string;
  projectId?: string;
  title?: string;
  prompt: string;
  backend?: BackendKind;
  model?: string;
  requestId: string;
}

export type BotScheduleInput =
  | { action: "list" }
  | { action: "upsert"; checkId?: string; name: string; everySec?: number; rule?: Record<string, unknown>; decisionRules?: string }
  | { action: "pause" | "delete"; checkId: string };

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
      checks: store.bots.listChecks(bot.id).map(check => this.publicCheck(check)),
      pendingAsks: store.bots.listPendingAsks(bot.id).map(ask => ({ id: ask.id, text: ask.text, threadId: ask.threadId, createdAt: ask.createdAt })),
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

  /** A check with `everySec` owns one Automation; without it, only events evaluate it.
   * A schedule the operator paused or removed is never re-enabled from here. */
  schedule(bot: BotRecord, input: BotScheduleInput) {
    const { store } = this.deps;
    const scheduled = this.deps.automations?.schedulingEnabled ?? false;
    if (input.action === "list") return { checks: store.bots.listChecks(bot.id).map(check => this.publicCheck(check)), scheduled };
    const existing = input.checkId ? store.bots.getCheck(bot.id, input.checkId) : null;
    if (input.checkId && !existing) throw new Error("bot_check_not_found");
    const job = existing?.automationId ? store.getCronJob(existing.automationId) : null;
    const current = parseCheckRule(existing?.mechanicalRuleJson ?? null);
    const operatorPaused = Boolean(job && !job.enabled && !current.botPaused);

    if (input.action === "delete") {
      // Deleting and recreating would undo the operator's pause.
      if (operatorPaused) throw new Error("bot_schedule_user_paused");
      if (job && this.automations().removeJob(job.id) !== "removed") throw new Error("bot_schedule_running");
      if (!store.bots.deleteCheck(bot.id, input.checkId)) throw new Error("bot_check_not_found");
      return { deleted: input.checkId, scheduled };
    }

    if (input.action === "pause") {
      if (!existing) throw new Error("bot_check_not_found");
      if (!operatorPaused) {
        if (job?.enabled) this.updateSchedule(job.id, { ...job, enabled: false });
        store.bots.upsertCheck({
          id: existing.id, botId: bot.id, name: existing.name, automationId: existing.automationId,
          mechanicalRuleJson: serializeCheckRule(current.rule, true), decisionRules: existing.decisionRules
        });
      }
      return { check: this.publicCheck(store.bots.getCheck(bot.id, existing.id)!), scheduled };
    }

    if (input.action !== "upsert") throw new Error("bot_schedule_invalid_action");

    const parsed = input.rule ? mechanicalRuleSchema.safeParse(input.rule) : null;
    if (parsed && !parsed.success) throw new Error("bot_rule_invalid");
    if (input.everySec !== undefined && input.everySec < MIN_SCHEDULE_SEC) throw new Error("bot_schedule_interval_too_short");
    const id = existing?.id ?? "check_" + randomUUID();
    let automationId = existing?.automationId ?? null;
    if (job) {
      const nextSchedule = input.everySec !== undefined
        ? { kind: "every" as const, everySec: input.everySec }
        : job.schedule;
      if (!nextSchedule) throw new Error("bot_schedule_invalid");
      this.updateSchedule(job.id, {
        name: input.name,
        enabled: !operatorPaused,
        schedule: nextSchedule,
        deleteAfterRun: job.deleteAfterRun,
        target: job.target,
        message: job.message,
        ...(job.probe !== undefined ? { probe: job.probe } : {}),
        ...(job.condition !== undefined ? { condition: job.condition } : {}),
        ...(job.actionOptions !== undefined ? { actionOptions: job.actionOptions } : {})
      });
    } else if (input.everySec !== undefined) {
      // The operator removed this check's schedule.
      if (automationId) throw new Error("bot_schedule_user_paused");
      if (store.bots.listChecks(bot.id).filter(check => check.automationId).length >= MAX_SCHEDULES) {
        throw new Error("bot_schedule_limit");
      }
      automationId = this.automations().createJob({
        name: input.name, enabled: true, schedule: { kind: "every", everySec: input.everySec }, deleteAfterRun: false,
        target: { kind: "new_each_run" }, message: "Bot check",
        actionOptions: { kind: "bot", botId: bot.id, checkId: id }
      }).id;
    }
    const check = store.bots.upsertCheck({
      id, botId: bot.id, name: input.name, automationId,
      mechanicalRuleJson: serializeCheckRule(parsed?.data ?? current.rule, false),
      decisionRules: input.decisionRules ?? existing?.decisionRules ?? null
    });
    return { check: this.publicCheck(check), scheduled };
  }

  private automations() {
    if (!this.deps.automations) throw new Error("automation_unavailable");
    return this.deps.automations;
  }

  private updateSchedule(jobId: string, definition: CronDefinitionInput): void {
    if (this.automations().updateJob(jobId, definition).status !== "updated") throw new Error("bot_schedule_running");
  }

  private publicCheck(check: BotCheckRecord) {
    const { rule, botPaused } = parseCheckRule(check.mechanicalRuleJson);
    const job = check.automationId ? this.deps.store.getCronJob(check.automationId) : null;
    return {
      id: check.id, name: check.name, everySec: job?.schedule?.kind === "every" ? job.schedule.everySec : null, rule,
      paused: job ? !job.enabled : botPaused,
      decisionRules: check.decisionRules, lastStatus: check.lastStatus, lastCheckedAt: check.lastCheckedAt
    };
  }

  notify(bot: BotRecord, message: string, requestId: string) {
    const queued = this.deps.store.bots.enqueueNotification(
      JSON.stringify(["bot-notify", bot.id, requestId]), bot.homeConversationId!);
    return { queued, message };
  }

  ask(bot: BotRecord, input: { text: string; options: string[]; threadId?: string; scope: BotAskScope }) {
    if (input.threadId) this.requireWorkThread(bot, input.threadId);
    const ask = this.deps.store.bots.createAsk({
      id: "ask_" + randomUUID(), botId: bot.id, text: input.text, scope: input.scope,
      threadId: input.threadId ?? null, optionsJson: JSON.stringify(input.options)
    });
    return { askId: ask.id, state: ask.state };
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
