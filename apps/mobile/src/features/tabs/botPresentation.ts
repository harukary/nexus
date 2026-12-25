import { botAgo, botCheckLiveness, botCreationPrompt, botWorkRows, type BotNeedsYouItem, type BotWorkThread } from "@nexus/client/bots";
import type { ConversationSummary } from "@nexus/client/types";

/** The shared summary caps recent completions at ten. The Work sheet lists every assignment. */
export function assignedWorkRows(threads: BotWorkThread[], summaries: ConversationSummary[]) {
  const byId = new Map(summaries.map(row => [row.conversationId, row]));
  return threads.map(thread => {
    const summary = byId.get(thread.conversationId);
    const { active, completed } = botWorkRows([thread], summary ? [summary] : []);
    return active[0] ?? completed[0];
  });
}

/** Items are already scoped to one host. Bot IDs can repeat across hosts. */
export function botAttention(items: readonly BotNeedsYouItem[], botId: string) {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(item.botId, (counts.get(item.botId) ?? 0) + 1);
  const ask = items.find(item => item.kind === "bot_ask" && item.botId === botId);
  return { counts, ask: ask?.kind === "bot_ask" ? ask : undefined };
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

export function checkStatus(check: Parameters<typeof botCheckLiveness>[0], paused: boolean, japanese: boolean, now = Date.now()) {
  const status = botCheckLiveness(check, paused, now);
  if (!japanese) return status;
  const ago = check.lastCheckedAt && workTime(check.lastCheckedAt, true, now);
  switch (status.tone) {
    case "idle": return { ...status, text: "まだ確認していません" };
    case "paused": return { ...status, text: ago ? "一時停止中 · 前回の確認は" + ago : "一時停止中" };
    case "error": return { ...status, text: "✕ 確認エラー · " + (check.lastStatus ?? "不明") + " · " + ago };
    case "ok": return { ...status, text: "✓ " + ago + (ago === "たった今" ? "確認・" : "に確認・") + (check.lastStatus === "triggered" ? "変更に対応" : "異常なし") };
  }
}
