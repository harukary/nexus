import { describe, expect, it } from "vitest";
import { botListBadge, botListRows, botListTime, currentBotSummary, type BotSummary } from "@nexus/client/bots";

function bot(id: string, overrides: Partial<BotSummary> = {}): BotSummary {
  const at = "2026-12-28T12:00:00Z";
  return {
    id, workspaceId: "workspace", slug: id, name: id, icon: null, isLeader: false, status: "active",
    homeConversationId: "conv_a", projectIds: null, dailyWakeLimit: 12, pausedAt: null,
    revision: 2, createdAt: at, updatedAt: at,
    counts: { pendingAsks: 0, pendingWakes: 0, workThreads: 0, automations: 0 }, ...overrides
  };
}

describe("Bots navigator and rail", () => {
  it("never goes back to a stale Home from either query", () => {
    const latest = bot("a", { homeConversationId: "conv_new", revision: 3 });
    const old = bot("a");
    expect(currentBotSummary(latest, { bot: old, counts: old.counts })).toBe(latest);
    expect(currentBotSummary(old, { bot: latest, counts: latest.counts }).homeConversationId).toBe("conv_new");
    expect(currentBotSummary(old, { bot: bot("b", { revision: 5 }), counts: old.counts })).toBe(old);
  });

  it("orders decisions before unread, then activity, counts asks once and excludes paused Bots", () => {
    const base = { botId: "ask", botName: "A", createdAt: "2026-12-26", threadId: "t" };
    const rows = botListRows([
      bot("paused", { pausedAt: "2026-12-28", unreadCount: 8, pendingAskCount: 5 }),
      bot("read", { lastActivity: { at: "2026-12-30", text: "Done", kind: "assistant" } }),
      bot("unread", { unreadCount: 2 }), bot("ask", { pendingAskCount: 1, unreadCount: 1 })
    ], [
      { ...base, id: "a", kind: "bot_ask", text: "Proceed?", scope: "once", options: [] },
      { ...base, id: "b", kind: "approval", threadRole: "work", title: "Release", method: "exec" }
    ]);
    expect(rows.map(row => row.bot.id)).toEqual(["ask", "unread", "read", "paused"]);
    expect(rows[0]).toMatchObject({ tag: "Approval", preview: "Release · exec", asks: 2 });
    expect(botListBadge(rows)).toEqual({ total: 5, asks: 2 });
    expect(botListBadge(rows.slice(1))).toEqual({ total: 2, asks: 0 });
    expect(botListBadge(rows.slice(2))).toEqual({ total: 0, asks: 0 });
  });

  it("handles older summaries, stable ties and local calendar boundaries", () => {
    expect(botListRows([bot("b"), bot("a")]).map(row => row.bot.id)).toEqual(["a", "b"]);
    const now = new Date(2026, 11, 30, 16);
    const time = (day: number, hour: number) => botListTime(new Date(2026, 11, day, hour).toISOString(), now);
    expect([time(30, 16), time(30, 12), time(29, 12), time(28, 12)]).toEqual(["Now", "12:00", "Yesterday", "12/28"]);
  });
});
