import { botAgo, botAutomationLiveness, botCreationPrompt, botWorkRows, type BotSummary, type BotNeedsYouItem, type BotWorkRow, type BotWorkThread } from "@nexus/client/bots";
import type { SseConnectionState } from "@nexus/client/sse";
import type { TimelineEntry } from "@nexus/client/timeline";
import type { ConversationSummary } from "@nexus/client/types";
import { parseServerTimestamp } from "@nexus/client/time";

export interface BotView {
  serverId: string;
  deviceId: string;
  botId: string | null;
}

export function parseBotView(value: string | null): BotView | null {
  if (!value) return null;
  try {
    const view = JSON.parse(value);
    return typeof view?.serverId === "string" && typeof view.deviceId === "string" &&
      (view.botId === null || typeof view.botId === "string") ? view : null;
  } catch { return null; }
}

/** Never open a different Home for a deleted Bot or a re-paired Host. */
export function restoredBot<T extends { id: string }>(bots: T[] | undefined, view: BotView | null, profile?: Pick<BotView, "serverId" | "deviceId">) {
  if (!view?.botId || view.serverId !== profile?.serverId || view.deviceId !== profile.deviceId) return null;
  if (!bots) return undefined; // Pending list. Do not flash the directory before the saved Home.
  return bots.find(bot => bot.id === view.botId) ?? null;
}

/** The shared summary caps recent completions at ten. The Threads tab lists every assignment. */
export function assignedWorkRows(threads: BotWorkThread[], summaries: ConversationSummary[]) {
  const byId = new Map(summaries.map(row => [row.conversationId, row]));
  return threads.map(thread => {
    const summary = byId.get(thread.conversationId);
    const { active, completed } = botWorkRows([thread], summary ? [summary] : []);
    return active[0] ?? completed[0];
  });
}

/** Match Desktop's state categories without hiding older Mobile assignments. */
export function botThreadGroups(rows: readonly BotWorkRow[]) {
  return {
    active: rows.filter(row => row.state !== "done"),
    finished: rows.filter(row => row.state === "done")
  };
}

export function botHomeStatus(
  bot: Pick<BotSummary, "pausedAt" | "status" | "homeConversationId" | "running">,
  threadCount: number, connection?: SseConnectionState, homeRunning = false
) {
  if (connection === "offline" || connection === "revoked") return "Offline";
  if (connection === "reconnecting") return "Reconnecting";
  if (bot.pausedAt) return "Paused";
  if (!bot.homeConversationId || bot.status === "provisioning" || connection === "connecting") return "Preparing";
  if (threadCount) return `Needs you in Threads · ${threadCount}`;
  return bot.running || homeRunning ? "Running" : "Online";
}

/** Items are already scoped to one host. Bot IDs can repeat across hosts. */
export function botAttention(items: readonly BotNeedsYouItem[], botId: string) {
  const selected = items.filter(item => item.botId === botId);
  const asks = selected.filter((item): item is BotAskItem => item.kind === "bot_ask");
  const threads = selected.filter(item => item.kind === "uncertain" ? item.source === "thread"
    : item.kind !== "bot_ask" && item.threadRole === "work");
  return { selected, asks, threadCount: threads.length, approval: threads.some(item => item.kind === "approval") };
}

export type BotAskItem = Extract<BotNeedsYouItem, { kind: "bot_ask" }>;

/** When the person last wrote in this chat. Inputs the Host wrote itself do not count. */
export function lastPersonInputAt(timeline: readonly TimelineEntry[]): number {
  return timeline.reduce((latest, entry) => entry.kind === "user"
    ? Math.max(latest, parseServerTimestamp(entry.msg.createdAt).getTime() || 0) : latest, 0);
}

export const isSetAside = (createdAt: string, personInputAt: number) => personInputAt > parseServerTimestamp(createdAt).getTime();

/** A question the person has not talked past yet comes before the ones they set aside. */
export function nextAsk(asks: readonly BotAskItem[], personInputAt: number): BotAskItem | undefined {
  return asks.find(ask => !isSetAside(ask.createdAt, personInputAt)) ?? asks[0];
}

export function creationDraft(existing: string, japanese: boolean) {
  const prompt = japanese
    ? "次の役割を担当する新しい Bot を作ってください。不明な点は質問してください。"
    : botCreationPrompt("").trim();
  return existing.includes(prompt) ? existing : [existing, prompt + "\n\n"].filter(Boolean).join("\n\n");
}

export function workTime(value: string, japanese: boolean, now = Date.now()) {
  const ago = botAgo(value, now);
  return japanese ? ago.replace("just now", "たった今").replace("m ago", "分前").replace("h ago", "時間前").replace("d ago", "日前") : ago;
}

export function automationStatus(automation: Parameters<typeof botAutomationLiveness>[0], paused: boolean, japanese: boolean, now = Date.now()) {
  const status = botAutomationLiveness(automation, paused, now);
  if (!japanese) return status;
  const ago = automation.lastRunAtMs ? workTime(new Date(automation.lastRunAtMs).toISOString(), true, now) : null;
  switch (status.tone) {
    case "idle": return { ...status, text: "まだ実行していません" };
    case "paused": return { ...status, text: ago ? "一時停止中 · 前回 " + ago : "一時停止中" };
    case "error": return { ...status, text: "✕ エラー · " + (automation.lastError ?? "不明") + " · " + ago };
    case "ok": return { ...status, text: "✓ " + ago + (automation.lastStatus === "skipped" ? " · スキップ" : "に実行") };
  }
}
