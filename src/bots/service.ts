import { randomUUID } from "node:crypto";
import type { AgentBackendPort, BackendKind } from "../backends/port.js";
import type { ConversationService } from "../conversations/service.js";
import type { SqliteStore, ConversationRecord, CronJobEntry } from "../storage/sqlite.js";
import { validateAutomationAgent } from "../runtime/automation-contract.js";
import { cronJobConfigVersion } from "../runtime/automation-definition.js";
import { assertBotFileSize, initializeBotFiles, readBotFile, writeBotFile } from "./files.js";
import { normalizeBotHomeToolProfile, setBotHomeToolItem } from "./home-tool-profile.js";
import { settleMemoryTurn, undoableMemoryChange, undoMemoryChange } from "./memory-undo.js";
import { botHomeDir, ensureBotHomeDir } from "./paths.js";
import type { BotHomeSeed, BotHomeToolProfile, BotNoticeRecord, BotNoticeScope, BotRecord } from "./types.js";
import { botWorkState } from "./work-state.js";

interface NeedsYouBase {
  id: string;
  botId: string;
  botName: string;
  createdAt: string;
}
type NeedsYouThread = NeedsYouBase & { threadId: string; threadRole: "home" | "work"; title: string | null };

export type BotNeedsYouItem =
  | (NeedsYouThread & { kind: "approval"; method: string })
  | (NeedsYouThread & { kind: "question"; prompts: unknown[] })
  | (NeedsYouBase & { kind: "bot_ask"; threadId: string | null; text: string; options: string[]; scope: BotNoticeScope })
  | (NeedsYouBase & { kind: "uncertain"; source: "wake" | "thread"; threadId: string | null });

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

const EXCERPT_INPUTS = 6;
const EXCERPT_REPLIES = 2;
const EXCERPT_CHARS = 1000;
export const MAX_ACTIVE_BOTS = 10;
/** A mid-sized Home whose last turn ended long enough ago for prompt caches to go cold. */
export const HOME_IDLE_RESET_PEAK_CONTEXT = 60_000;
export const HOME_IDLE_RESET_TURN_MINUTES = 60;
export const HOME_AUTO_RESET_PEAK_CONTEXT = 120_000;
/** A Home the person opened or returned to this recently is left in place. */
export const HOME_AUTO_RESET_QUIET_MINUTES = 5;
/** At the soft limit, an active human conversation stays in place longer than view-only presence. */
export const HOME_SOFT_RESET_INPUT_MINUTES = 30;
/** Past this, only input the person just typed keeps the Home. */
export const HOME_HARD_RESET_PEAK_CONTEXT = 180_000;
export const HOME_HARD_RESET_INPUT_MINUTES = 2;
/** A Home turn this large is logged, to see how often Home does work a work Thread should. */
export const HOME_HEAVY_TURN_STEPS = 15;
export const HOME_HEAVY_TURN_PEAK_CONTEXT = 200_000;

export interface BotHomeAutoReset {
  previousConversationId: string;
  conversationId: string;
  peakContextUsed: number;
  level: "idle" | "soft" | "hard";
}

interface HomeResetCheck {
  homeId: string;
  level: BotHomeAutoReset["level"];
  peakContextUsed: number;
  /** Why the Home stays for now. Null when it can be replaced. */
  deferred: string | null;
}

/** SQLite's UTC timestamp with an explicit zone, so an agent does not read it as local time. */
export const utcTime = (value: string) => value.includes("T") ? value : value.replace(" ", "T") + "Z";

/** Host operations needed to validate and stop Bot work. Absent in storage-only callers. */
export interface BotWorkControl {
  agent: Pick<AgentBackendPort, "getActiveTurn" | "interruptTurn" | "waitUntilThreadIdle" | "listModels" | "listConfiguredBackends">;
  pauseQueue: (conversationId: string) => void;
  cancelTask: (taskId: string) => void;
}

export interface BotStopResult {
  interrupted: string[];
  cancelledTasks: string[];
  failed: string[];
}

export function projectBotAutomation(job: CronJobEntry) {
  return {
    id: job.id,
    name: job.name,
    enabled: job.enabled,
    disabledBy: job.disabledBy ?? null,
    revision: cronJobConfigVersion(job),
    trigger: job.eventTrigger
      ? { kind: "event" as const, event: job.eventTrigger.event, ...(job.eventTrigger.idleSeconds !== undefined ? { idleSeconds: job.eventTrigger.idleSeconds } : {}) }
      : { kind: "schedule" as const, schedule: job.schedule, deleteAfterRun: job.deleteAfterRun },
    prompt: job.message,
    hasProbe: Boolean(job.probe),
    watch: job.probe?.command ?? null,
    condition: job.condition ?? null,
    decision: job.decision?.enabled ? job.decision.prompt : null,
    revisitAtMs: job.revisitAtMs ?? null,
    running: job.running,
    nextRunAtMs: job.nextRunAtMs ?? null,
    lastRunAtMs: job.lastRunAtMs ?? null,
    lastStatus: job.lastStatus ?? null,
    lastError: job.lastError ?? null
  };
}

export class BotService {
  /** The last deferral logged per Bot, so a repeated sweep does not repeat it. */
  private readonly loggedDeferrals = new Map<string, string>();
  private readonly loggedHeavyTurns = new Map<string, string>();

  constructor(private readonly deps: {
    store: SqliteStore;
    workspaceId: string;
    contextHome: string;
    conversations: ConversationService;
    resolveHomeBackend?: (homeConversationId: string) => BackendKind;
    work?: BotWorkControl;
    log?: (eventType: string, action: string, payload: Record<string, unknown>) => void;
  }) {}

  async validateWorkSettings(settings: Parameters<typeof validateAutomationAgent>[1]): Promise<void> {
    if (!this.deps.work) throw new Error("backend_models_unavailable");
    await validateAutomationAgent(this.deps.work.agent, settings);
  }

  private require(botId: string): BotRecord {
    const bot = this.deps.store.bots.getBot(this.deps.workspaceId, botId);
    if (!bot || bot.status === "deleted") throw new Error("bot_not_found");
    return bot;
  }

  /** Idempotent and resumable: each step completes whatever an earlier attempt left. */
  ensureLeaderBot(): BotRecord {
    const { store, workspaceId } = this.deps;
    const bot = store.bots.getLeader(workspaceId)
      ?? store.bots.createBot({ id: "bot_" + randomUUID(), workspaceId, slug: "leader", name: "Nex", isLeader: true });
    return this.provision(bot);
  }

  /** `provisioning -> active`, idempotent on the create request id. */
  createBot(input: { slug: string; name: string; projectIds: string[] | null; agentsMd?: string; requestId: string }): BotRecord {
    const { store, workspaceId, contextHome } = this.deps;
    this.ensureLeaderBot();
    let bot = store.bots.findByCreateRequest(workspaceId, input.requestId);
    if (bot && bot.slug !== input.slug) throw new Error("client_request_id_conflict");
    if (bot?.status === "deleted") throw new Error("bot_deleted");
    if (bot?.status === "active") return bot;
    if (input.agentsMd !== undefined) assertBotFileSize("AGENTS.md", input.agentsMd);
    if (!bot) {
      botHomeDir(contextHome, input.slug);
      for (const projectId of input.projectIds ?? []) {
        if (!store.getProject({ workspaceId, projectId })) throw new Error("project_not_found");
      }
      if (store.bots.listBots(workspaceId).length >= MAX_ACTIVE_BOTS) throw new Error("bot_limit_reached");
      if (store.bots.isSlugUsed(workspaceId, input.slug)) throw new Error("bot_slug_conflict");
      bot = store.bots.transaction(() => {
        const created = store.bots.createBot({
          id: "bot_" + randomUUID(), workspaceId, slug: input.slug, name: input.name, createRequestId: input.requestId
        });
        return store.bots.updateBot({ workspaceId, id: created.id, projectIds: input.projectIds });
      });
    }
    return this.provision(bot, input.agentsMd);
  }

  /** Completes whatever an earlier attempt left. */
  private provision(bot: BotRecord, agentsMd?: string): BotRecord {
    if (bot.status === "active" && bot.homeConversationId) return bot;
    const { store, workspaceId, contextHome } = this.deps;
    ensureBotHomeDir(contextHome, bot.slug);
    initializeBotFiles(contextHome, bot);
    if (agentsMd !== undefined) writeBotFile(contextHome, bot.slug, "AGENTS.md", agentsMd);
    const home = store.conversations.createThread({
      workspaceId, conversationId: "conv_" + randomUUID(), origin: "system", title: bot.name,
      bot: { id: bot.id, role: "home" }, request: { actorId: "nexus:bots", id: "home:" + bot.id, hash: bot.id }
    });
    return store.bots.updateBot({ workspaceId, id: bot.id, status: "active", homeConversationId: home.conversationId });
  }

  setPaused(botId: string, paused: boolean): BotRecord {
    this.require(botId);
    return this.deps.store.bots.updateBot({ workspaceId: this.deps.workspaceId, id: botId, paused });
  }

  /** Pause first so nothing new starts, then interrupt what is already running. */
  async stopAll(botId: string): Promise<BotStopResult> {
    this.setPaused(botId, true);
    return this.interruptWork(botId);
  }

  private async interruptWork(botId: string): Promise<BotStopResult> {
    const { store, workspaceId, conversations, work } = this.deps;
    const result: BotStopResult = { interrupted: [], cancelledTasks: [], failed: [] };
    for (const { conversationId } of store.bots.listWorkThreads(workspaceId, botId, true)) {
      try {
        if (store.bots.hasQueuedInput(workspaceId, conversationId)) work?.pauseQueue(conversationId);
        // Let an in-flight send record its turn before looking for one.
        await conversations.withThreadLock(conversationId, () => undefined);
        for (const turnId of store.bots.runningTurnIds(workspaceId, conversationId)) {
          if (!work) { result.failed.push(conversationId); continue; }
          const aborted = await conversations.abortTurn(conversationId, turnId, work.agent, () => work.pauseQueue(conversationId));
          (aborted.statusCode === 200 ? result.interrupted : result.failed).push(conversationId);
        }
      } catch {
        result.failed.push(conversationId);
      }
    }
    for (const taskId of store.bots.listActiveTaskIds(workspaceId, botId)) {
      try {
        if (!work) throw new Error("task_cancel_unavailable");
        work.cancelTask(taskId);
        result.cancelledTasks.push(taskId);
      } catch {
        result.failed.push(taskId);
      }
    }
    return result;
  }

  /** Keeps Thread history. Repeating it retries whatever could not be stopped or archived. */
  async deleteBot(botId: string): Promise<BotStopResult & { archiveFailed: string[] }> {
    const { store, workspaceId, conversations } = this.deps;
    const bot = store.bots.getBot(workspaceId, botId);
    if (!bot) throw new Error("bot_not_found");
    if (bot.isLeader) throw new Error("bot_leader_undeletable");
    // Outside the transaction: removal owns one. A run in progress disables itself on its next firing.
    store.removeCronJobsForBot(workspaceId, botId);
    store.bots.transaction(() => {
      if (bot.status !== "deleted") {
        store.bots.updateBot({ workspaceId, id: botId, status: "deleted", paused: true });
        store.bots.messaging(workspaceId).invalidate();
      }
      store.bots.cancelPendingWakes(botId);
      store.bots.cancelOpenNotices(botId);
    });
    const stopped = await this.interruptWork(botId);
    const archiveFailed: string[] = [];
    const threads = store.bots.listWorkThreads(workspaceId, botId).map(thread => thread.conversationId);
    if (bot.homeConversationId) threads.push(bot.homeConversationId);
    for (const conversationId of threads) {
      const current = store.conversations.get(workspaceId, conversationId);
      if (!current || current.archivedAt) continue;
      try {
        await conversations.patchAttributes(conversationId, { expectedRevision: current.attrRevision, archived: true });
      } catch {
        archiveFailed.push(conversationId);
      }
    }
    return { ...stopped, archiveFailed };
  }

  /** Operator answer. The wake that carries it to Home commits with it. */
  answerAsk(botId: string, askId: string, answer: string): BotNoticeRecord {
    this.require(botId);
    const { store, workspaceId } = this.deps;
    const answerJson = JSON.stringify(answer);
    return store.bots.transaction(() => {
      const ask = store.bots.getNotice(botId, askId);
      if (ask?.kind !== "ask") throw new Error("bot_ask_not_found");
      store.bots.markSeen(workspaceId, botId, true);
      if (ask.state === "answered" && ask.answerJson === answerJson) return ask;
      if (ask.state !== "open" || !store.bots.answerAsk({ botId, id: askId, answerJson })) throw new Error("bot_ask_closed");
      store.bots.enqueueWake({
        id: "wake_" + randomUUID(), botId, reason: "ask_answered", sourceKey: "ask:" + askId,
        payloadJson: JSON.stringify({ askId, threadId: ask.threadId, text: ask.text, answer })
      });
      return store.bots.getNotice(botId, askId)!;
    });
  }

  /** The person closes a notice without answering. The next Home input tells the Bot; no turn starts for it. */
  dismissNotice(botId: string, noticeId: string): BotNoticeRecord {
    this.require(botId);
    const notice = this.closeNotice(botId, noticeId, "dismissed");
    this.deps.store.bots.markSeen(this.deps.workspaceId, botId, true);
    return notice;
  }

  /** The person opened this Bot's Home, or (passive) a client refreshed an open one.
   * Returns what was unread until now, which the client keeps on screen for the visit. */
  markSeen(botId: string, passive = false) {
    const { lastReadMessageId } = this.require(botId);
    const { bots } = this.deps.store;
    return bots.transaction(() => {
      const unreadFrom = bots.unreadReplies(botId);
      bots.markSeen(this.deps.workspaceId, botId, passive);
      return { lastReadMessageId, unreadFrom };
    });
  }

  /** Pinned Bots sort first. Muted ones stay out of unread badges and Push. */
  setPreferences(botId: string, input: { pinned?: boolean; muted?: boolean }): BotRecord {
    this.require(botId);
    return this.deps.store.bots.setPreferences(this.deps.workspaceId, botId, input);
  }

  /** Repeating the same close is a no-op; a notice closed any other way is a conflict. */
  closeNotice(botId: string, noticeId: string, state: "withdrawn" | "dismissed"): BotNoticeRecord {
    const { bots } = this.deps.store;
    const closed = bots.closeNotice(botId, noticeId, state);
    const notice = bots.getNotice(botId, noticeId);
    if (!notice) throw new Error("bot_ask_not_found");
    if (!closed && notice.state !== state) throw new Error("bot_ask_closed");
    return notice;
  }

  list() {
    this.ensureLeaderBot();
    const { store, workspaceId } = this.deps;
    return store.bots.listBots(workspaceId).map(bot => {
      const counts = store.bots.summaryCounts(workspaceId, bot.id);
      return {
        ...this.publicBot(bot),
        previousHomeConversationIds: store.bots.listPreviousHomeConversationIds(workspaceId, bot.id, bot.homeConversationId),
        counts,
        pendingAskCount: counts.pendingAsks,
        ...store.bots.summaryActivity(workspaceId, bot.id)
      };
    });
  }

  publicBot(bot: BotRecord) {
    const { homeSeed: _homeSeed, createRequestId: _createRequestId, pinnedAt, mutedAt, ...rest } = bot;
    return { ...rest, pinned: pinnedAt !== null, muted: mutedAt !== null };
  }

  needsYou(botId?: string): { items: BotNeedsYouItem[]; totalCount: number } {
    if (botId !== undefined) this.require(botId);
    const rows = this.deps.store.bots.listNeedsYou(this.deps.workspaceId, botId ?? null);
    const wakeThreads = new Set(rows.uncertainWakes.map(wake => wake.threadId));
    const items: BotNeedsYouItem[] = [
      ...rows.approvals.map(({ requestKey, ...row }) => ({ kind: "approval" as const, id: requestKey, ...row })),
      ...rows.questions.map(({ requestId, promptsJson, ...row }) =>
        ({ kind: "question" as const, id: requestId, ...row, prompts: JSON.parse(promptsJson) as unknown[] })),
      ...rows.asks.map(ask => ({
        kind: "bot_ask" as const, id: ask.id, botId: ask.botId, botName: ask.botName, threadId: ask.threadId, text: ask.text,
        options: ask.optionsJson ? JSON.parse(ask.optionsJson) as string[] : [], scope: ask.scope, createdAt: ask.createdAt
      })),
      ...rows.uncertainWakes.map(({ batchId, ...wake }) => ({ kind: "uncertain" as const, id: batchId, source: "wake" as const, ...wake })),
      // A Home blocked by its uncertain wake is one item, not two.
      ...rows.recoveryThreads.filter(thread => !wakeThreads.has(thread.threadId)).map(thread => ({
        kind: "uncertain" as const, id: thread.threadId, source: "thread" as const, botId: thread.botId,
        botName: thread.botName, threadId: thread.threadId, createdAt: thread.createdAt
      }))
    ];
    return { items, totalCount: items.length };
  }

  /** Catches a turn end that was not observed. A running or unsettled Home is left alone. */
  private settleIdleMemory(bot: BotRecord): void {
    const { store, workspaceId, contextHome } = this.deps;
    const home = bot.homeConversationId;
    if (!home || store.bots.isThreadExecuting(workspaceId, home) || store.conversations.requiresRecovery(workspaceId, home)) return;
    settleMemoryTurn(contextHome, bot.slug);
  }

  async undoMemory(botId: string): Promise<void> {
    const home = this.require(botId).homeConversationId;
    if (!home) throw new Error("bot_home_unavailable");
    const { store, workspaceId, contextHome, conversations } = this.deps;
    await conversations.withThreadLock(home, () => {
      const bot = this.require(botId);
      if (bot.homeConversationId !== home) throw new Error("bot_revision_conflict");
      if (store.bots.isThreadExecuting(workspaceId, home)) throw new Error("bot_home_busy");
      this.settleIdleMemory(bot);
      undoMemoryChange(contextHome, bot.slug);
    });
  }

  /** The Home's current backend, or null while there is no Home. */
  homeBackend(botId: string): { bot: BotRecord; backend: BackendKind | null } {
    const bot = this.require(botId);
    const backend = bot.homeConversationId && this.deps.resolveHomeBackend
      ? this.deps.resolveHomeBackend(bot.homeConversationId)
      : null;
    return { bot, backend };
  }

  /** The revision check makes this a no-overwrite change of one item. */
  setHomeItem(botId: string, input: { expectedRevision: number; kind: "skill" | "mcp"; name: string; enabled: boolean }): Promise<BotRecord> {
    const bot = this.require(botId);
    return this.update(botId, {
      expectedRevision: input.expectedRevision,
      homeToolProfile: setBotHomeToolItem(bot.homeToolProfile, input.kind, input.name, input.enabled)
    });
  }

  detail(botId: string) {
    const bot = this.require(botId);
    const { store, workspaceId, contextHome } = this.deps;
    this.settleIdleMemory(bot);
    const change = undoableMemoryChange(contextHome, bot.slug);
    return {
      memoryUndo: change ? { changedAt: change.changedAt, afterHash: change.afterHash, canUndo: true as const } : null,
      bot: this.publicBot(bot),
      agentsMd: readBotFile(contextHome, bot.slug, "AGENTS.md"),
      memoryMd: readBotFile(contextHome, bot.slug, "MEMORY.md"),
      workThreads: this.listWorkThreads(bot.id),
      automations: store.listCronJobsForBot(workspaceId, bot.id).map(projectBotAutomation),
      pendingAsks: store.bots.listOpenNotices(bot.id, "ask"),
      notices: store.bots.listOpenNotices(bot.id, "notify"),
      attention: store.bots.attention(bot.id),
      counts: store.bots.summaryCounts(workspaceId, bot.id)
    };
  }

  /** Compact rows for the Threads list. Titles only: no previews, prompts or Bot files. */
  workThreadStates(botId: string) {
    const bot = this.require(botId);
    return this.deps.store.bots.listWorkThreadStates(this.deps.workspaceId, bot.id, 200).map(row => ({
      conversationId: row.conversationId, title: row.title || null, projectName: row.projectName,
      updatedAt: row.updatedAt, state: botWorkState(row)
    }));
  }

  private listWorkThreads(botId: string): Array<{ conversationId: string; title: string | null; updatedAt: string }> {
    const page = this.deps.store.conversations.listFiltered({ workspaceId: this.deps.workspaceId, botId, limit: 200 });
    return page.items.filter(row => row.botRole === "work")
      .map(row => ({ conversationId: row.conversationId, title: row.title, updatedAt: row.updatedAt }));
  }

  async update(botId: string, patch: BotPatch): Promise<BotRecord> {
    const bot = this.require(botId);
    const apply = (): BotRecord => {
      const { store, workspaceId, contextHome } = this.deps;
      const current = this.require(botId);
      if (patch.expectedRevision !== undefined && current.revision !== patch.expectedRevision) throw new Error("bot_revision_conflict");
      for (const projectId of patch.projectIds ?? []) {
        if (!store.getProject({ workspaceId, projectId })) throw new Error("project_not_found");
      }
      if (patch.agentsMd !== undefined || patch.memoryMd !== undefined) {
        if (current.homeConversationId && store.bots.isThreadExecuting(workspaceId, current.homeConversationId)) {
          throw new Error("bot_home_busy");
        }
        // Validate both before writing either.
        if (patch.agentsMd !== undefined) assertBotFileSize("AGENTS.md", patch.agentsMd);
        if (patch.memoryMd !== undefined) assertBotFileSize("MEMORY.md", patch.memoryMd);
        // The operator's edit must not be recorded as the last turn's change.
        if (patch.memoryMd !== undefined) this.settleIdleMemory(current);
        if (patch.agentsMd !== undefined) writeBotFile(contextHome, current.slug, "AGENTS.md", patch.agentsMd);
        if (patch.memoryMd !== undefined) writeBotFile(contextHome, current.slug, "MEMORY.md", patch.memoryMd);
      }
      const normalizedHomeToolProfile = patch.homeToolProfile === undefined
        ? undefined
        : patch.homeToolProfile === null
          ? null
          : normalizeBotHomeToolProfile(patch.homeToolProfile);
      return store.bots.updateBot({
        workspaceId, id: botId,
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.icon !== undefined ? { icon: patch.icon } : {}),
        ...(patch.projectIds !== undefined ? { projectIds: patch.projectIds } : {}),
        ...(normalizedHomeToolProfile !== undefined ? { homeToolProfile: normalizedHomeToolProfile } : {}),
        ...(patch.paused !== undefined ? { paused: patch.paused } : {})
      });
    };
    return bot.homeConversationId ? this.deps.conversations.withThreadLock(bot.homeConversationId, apply) : apply();
  }

  private overview(bot: BotRecord): string {
    const { store, workspaceId } = this.deps;
    const lines = [
      ...this.listWorkThreads(bot.id).slice(0, 10).map(thread => `Work thread: ${thread.title ?? thread.conversationId}`),
      ...store.listCronJobsForBot(workspaceId, bot.id).map(job =>
        `Automation: ${job.name} (${job.enabled ? (job.lastStatus ?? "ready") : "paused"})`),
      ...store.bots.listOpenNotices(bot.id, "ask").map(ask => `Pending ask: ${ask.text.slice(0, 200)}`)
    ];
    return lines.join("\n") || "No work threads, checks or pending asks.";
  }

  /** Replaces the Home Thread. Bot files, checks, schedules and work threads stay. */
  async resetBotHome(botId: string, expectedHomeConversationId?: string): Promise<ConversationRecord> {
    const previousId = this.require(botId).homeConversationId;
    if (!previousId) throw new Error("bot_home_unavailable");
    return this.deps.conversations.withThreadLock(previousId, () => {
      if (expectedHomeConversationId !== undefined) {
        // Check again under the lock so a concurrent refresh of this Home can be replayed.
        const currentId = this.require(botId).homeConversationId;
        if (currentId !== expectedHomeConversationId || currentId !== previousId) {
          const current = currentId && this.deps.store.conversations.get(this.deps.workspaceId, currentId);
          if (!current) throw new Error("bot_home_unavailable");
          return current;
        }
      }
      return this.replaceHome(botId, previousId);
    });
  }

  /** Null while the Home's measured context (and idle age for the idle band) is below the limit. */
  private homeResetCheck(botId: string): HomeResetCheck | null {
    const { store, workspaceId } = this.deps;
    const bot = store.bots.getBot(workspaceId, botId);
    const homeId = bot?.status === "active" ? bot.homeConversationId : null;
    if (!bot || !homeId) return null;
    const peakContextUsed = store.latestPeakContext(workspaceId, homeId);
    if (peakContextUsed === null || peakContextUsed < HOME_IDLE_RESET_PEAK_CONTEXT) return null;
    const level: BotHomeAutoReset["level"] | null = peakContextUsed >= HOME_HARD_RESET_PEAK_CONTEXT
      ? "hard"
      : peakContextUsed >= HOME_AUTO_RESET_PEAK_CONTEXT
        ? "soft"
        : store.bots.isLastEndedTurnOlderThan(workspaceId, homeId, HOME_IDLE_RESET_TURN_MINUTES)
          ? "idle"
          : null;
    if (!level) return null;
    return { homeId, level, peakContextUsed, deferred: this.homeResetBlocker(bot, homeId, level) };
  }

  private homeResetBlocker(bot: BotRecord, homeId: string, level: BotHomeAutoReset["level"]): string | null {
    const { store, workspaceId } = this.deps;
    if (bot.pausedAt) return "paused";
    const home = store.conversations.get(workspaceId, homeId);
    if (!home || home.archivedAt || home.executionClosedAt) return "home_closed";
    // A new Home has run nothing. One the Host just created gets two turns, so an
    // oversized starting context cannot replace the Home on every wake. The hard
    // limit does not wait for the second one.
    const turns = level !== "hard" && bot.homeSeed?.automatic ? 2 : 1;
    if (store.bots.countEndedTurns(workspaceId, homeId) < turns) return "new_home";
    if (store.bots.isThreadExecuting(workspaceId, homeId)) return "executing";
    if (store.conversations.requiresRecovery(workspaceId, homeId)) return "recovery_required";
    if (store.bots.hasPendingWork(workspaceId, homeId)) return "pending_work";
    if (level === "hard") return store.bots.hasHumanInputWithin(bot.id, HOME_HARD_RESET_INPUT_MINUTES) ? "recent_input" : null;
    if (level === "soft" && store.bots.hasHumanInputWithin(bot.id, HOME_SOFT_RESET_INPUT_MINUTES)) return "recent_input";
    return store.bots.isActiveWithin(bot.id, HOME_AUTO_RESET_QUIET_MINUTES) ? "person_present" : null;
  }

  private logDeferral(botId: string, { homeId, level, peakContextUsed }: HomeResetCheck, reason: string): void {
    const key = `${homeId}:${level}:${reason}`;
    if (this.loggedDeferrals.get(botId) === key) return;
    this.loggedDeferrals.set(botId, key);
    this.deps.log?.("bot.home_auto_reset_deferred", "bot_home_auto_reset_deferred",
      { botId, conversationId: homeId, level, reason, peakContextUsed });
  }

  private logHeavyHomeTurn(botId: string): void {
    const { store, workspaceId } = this.deps;
    const conversationId = store.bots.getBot(workspaceId, botId)?.homeConversationId;
    const turn = conversationId ? store.latestTurnLoad(workspaceId, conversationId) : null;
    if (!turn || this.loggedHeavyTurns.get(botId) === turn.turnId) return;
    if (turn.stepCount < HOME_HEAVY_TURN_STEPS && (turn.peakContextUsed ?? 0) < HOME_HEAVY_TURN_PEAK_CONTEXT) return;
    this.loggedHeavyTurns.set(botId, turn.turnId);
    this.deps.log?.("bot.home_heavy_turn", "bot_home_heavy_turn", { botId, conversationId, ...turn });
  }

  /** Called before a Host-started turn and while the Bot is idle. Never waits for
   * the Home: a busy Home is left alone. */
  async autoResetHome(botId: string): Promise<BotHomeAutoReset | null> {
    // Before any replacement, which would move on to a Home without that turn.
    this.logHeavyHomeTurn(botId);
    const check = this.homeResetCheck(botId);
    if (!check) return null;
    if (check.deferred) {
      this.logDeferral(botId, check, check.deferred);
      return null;
    }
    const previousConversationId = check.homeId;
    let locked = false;
    const reset = await this.deps.conversations.tryWithThreadLock(previousConversationId, (): BotHomeAutoReset | null => {
      locked = true;
      const current = this.homeResetCheck(botId);
      if (!current || current.homeId !== previousConversationId) return null;
      if (current.deferred) {
        this.logDeferral(botId, current, current.deferred);
        return null;
      }
      this.settleIdleMemory(this.require(botId));
      const home = this.replaceHome(botId, previousConversationId, true);
      const { level, peakContextUsed } = current;
      return { previousConversationId, conversationId: home.conversationId, peakContextUsed, level };
    });
    if (!locked) this.logDeferral(botId, check, "home_locked");
    if (reset) {
      this.loggedDeferrals.delete(botId);
      this.deps.log?.("bot.home_auto_reset", "bot_home_auto_reset", { botId, reason: `context_${reset.level}_limit`, ...reset });
    }
    return reset ?? null;
  }

  /** The caller holds the previous Home's Thread lock. */
  private replaceHome(botId: string, previousId: string, automatic = false): ConversationRecord {
    const { store, workspaceId, contextHome } = this.deps;
    const bot = this.require(botId);
    if (bot.homeConversationId !== previousId) throw new Error("bot_revision_conflict");
    ensureBotHomeDir(contextHome, bot.slug);
    initializeBotFiles(contextHome, bot);
    // Automated wakes outnumber people: keep what a person said, plus the latest replies to anything.
    const recent = [...store.conversations.listPersonExchanges(workspaceId, previousId, EXCERPT_INPUTS),
      ...store.conversations.listReplies(workspaceId, previousId, EXCERPT_REPLIES)];
    const excerpts: BotHomeSeed["excerpts"] = [...new Map(recent.map(message => [message.messageId, message])).values()]
      .sort((a, b) => a.messageId - b.messageId)
      .map(message => ({
        role: message.direction === "inbound" ? "user" : "assistant", at: utcTime(message.createdAt),
        text: message.text.length > EXCERPT_CHARS ? message.text.slice(0, EXCERPT_CHARS) + "…" : message.text
      }));
    return store.conversations.replaceBotHome({
      workspaceId, botId, previousId, conversationId: "conv_" + randomUUID(), title: bot.name,
      seed: {
        previousConversationId: previousId, createdAt: new Date().toISOString(), overview: this.overview(bot),
        excerpts, ...(automatic ? { automatic } : {})
      }
    });
  }
}
