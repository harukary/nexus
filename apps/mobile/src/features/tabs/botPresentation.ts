import {
  botAgo, botAutomationLiveness, botCreationPrompt, botWorkRows,
  type BotMessageRoute, type BotMessageRouteChange, type BotMessagingDiffConflict, type BotMessagingDocumentDiff,
  type BotNeedsYouItem, type BotSummary, type BotWorkThread
} from "@nexus/client/bots";
import type { TimelineEntry } from "@nexus/client/timeline";
import type { ConversationSummary } from "@nexus/client/types";
import { parseServerTimestamp } from "@nexus/client/time";

/** The shared summary caps recent completions at ten. The Work sheet lists every assignment. */
export function assignedWorkRows(threads: BotWorkThread[], summaries: ConversationSummary[]) {
  const byId = new Map(summaries.map(row => [row.conversationId, row]));
  return threads.map(thread => {
    const summary = byId.get(thread.conversationId);
    const { active, completed } = botWorkRows([thread], summary ? [summary] : []);
    return active[0] ?? completed[0];
  });
}

/** The list comes first when there is another Bot or Host to switch to. */
export function initialBotSheetView(botId: string | undefined, botCount: number, hostCount: number) {
  return botId && botCount <= 1 && hostCount <= 1 ? { view: "detail" as const, botId } : { view: "bots" as const };
}

/** Items are already scoped to one host. Bot IDs can repeat across hosts. */
export function botAttention(items: readonly BotNeedsYouItem[], botId: string) {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(item.botId, (counts.get(item.botId) ?? 0) + 1);
  const asks = items.filter((item): item is BotAskItem => item.kind === "bot_ask" && item.botId === botId);
  return { counts, asks };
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

export function botMessagingBotLabel(bots: readonly Pick<BotSummary, "id" | "name" | "slug">[], id: string): string {
  const bot = bots.find(item => item.id === id);
  return bot ? bot.name || `@${bot.slug}` : id;
}

export function botMessagingActorLabel(
  actorType: BotMessageRouteChange["actorType"],
  actorBotId: string | null,
  bots: readonly Pick<BotSummary, "id" | "name" | "slug">[],
  japanese: boolean
): string {
  if (actorType === "operator") return japanese ? "Operator" : "Operator";
  if (actorType === "delete") {
    const name = actorBotId ? botMessagingBotLabel(bots, actorBotId) : null;
    return japanese ? (name ? `Bot削除 · ${name}` : "Bot削除") : (name ? `Bot deleted · ${name}` : "Bot deleted");
  }
  const name = actorBotId ? botMessagingBotLabel(bots, actorBotId) : null;
  return name ? `Bot · ${name}` : "Bot";
}

export function botMessagingRouteSummary(
  route: Pick<BotMessageRoute, "enabled" | "kinds" | "allowReply" | "disabledBy">,
  japanese: boolean
): string {
  if (!route.enabled) {
    return route.disabledBy === "operator"
      ? (japanese ? "停止中（operator保護）" : "Stopped (operator)")
      : (japanese ? "停止中" : "Stopped");
  }
  const reply = route.allowReply
    ? (japanese ? "返信許可" : "reply allowed")
    : (japanese ? "返信なし" : "no reply");
  return `${route.kinds.join(", ")} · ${reply}`;
}

export function botMessagingDiffSummary(diff: BotMessagingDocumentDiff, japanese: boolean): string {
  const parts: string[] = [];
  if (diff.enabledChanged) {
    parts.push(diff.afterEnabled
      ? (japanese ? "全体通信を再開" : "Messaging resumed")
      : (japanese ? "全体通信を停止" : "Messaging paused"));
  }
  if (diff.added.length) parts.push(japanese ? `追加 ${diff.added.length}` : `+${diff.added.length} added`);
  if (diff.changed.length) parts.push(japanese ? `変更 ${diff.changed.length}` : `~${diff.changed.length} changed`);
  if (diff.removed.length) parts.push(japanese ? `削除 ${diff.removed.length}` : `-${diff.removed.length} removed`);
  return parts.length ? parts.join(" · ") : (japanese ? "ルート変更なし" : "No route changes");
}

export function botMessagingConflictText(
  conflict: BotMessagingDiffConflict,
  bots: readonly Pick<BotSummary, "id" | "name" | "slug">[],
  japanese: boolean
): string {
  switch (conflict.kind) {
    case "global_disabled":
      return japanese ? "全体通信が operator により停止保護されています。" : "Global messaging is stopped by operator protection.";
    case "operator_disabled": {
      const pair = `${botMessagingBotLabel(bots, conflict.from)} → ${botMessagingBotLabel(bots, conflict.to)}`;
      return japanese ? `${pair} は operator により停止保護されています。` : `${pair} is stopped by operator protection.`;
    }
    case "reply_locked": {
      const pair = `${botMessagingBotLabel(bots, conflict.from)} → ${botMessagingBotLabel(bots, conflict.to)}`;
      return japanese ? `${pair} の返信禁止は operator により保護されています。` : `${pair} has replies locked off by operator.`;
    }
  }
}
