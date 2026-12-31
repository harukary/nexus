import { describe, expect, it, vi } from "vitest";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { NexusApiClient } from "@nexus/client/client";
import {
  quotaFailureLabel, quotaIncreaseLabel, quotaWorkLabel, quotaActivityNote,
  quotaTrend,
  contextPeakPercent,
  formatCacheHitRate,
  formatGapDuration,
  formatTokenCount
} from "@nexus/client/usageAnalytics";

import { dashboardKey, refreshUsageAnalytics, usageAnalyticsHostKey } from "../src/features/tabs/dashboardModel";
import {
  dashboardJson, detail, formatDurationMinutes, getUsageDashboard, heatmapGrid, legend, percent, quotaRows,
  summaryView, usdPerUnit, type Dashboard
} from "@nexus/client/dashboard";

function createTestClient(body: unknown) {
  const fetchImpl = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => Response.json(body));
  const api = new NexusApiClient({
    origin: "https://host.example",
    token: "fixture",
    fetchImpl: fetchImpl as typeof fetch
  });
  const paths = () =>
    fetchImpl.mock.calls.map(([url, init]) => [
      init?.method,
      String(url).replace("https://host.example", "")
    ]);
  return { api, paths };
}

describe("Usage Analytics client endpoints", () => {
  it("calls summary, bots, threads, and encoded thread detail endpoints with query params", async () => {
    const { api, paths } = createTestClient({});
    await api.getUsageAnalyticsSummary({ range: "7d" });
    await api.listBotUsageAnalytics({ range: "30d", botId: "bot-1" });
    await api.listThreadUsageAnalytics({ range: "24h", sort: "cache_write", limit: 50 });
    await api.getThreadUsageAnalytics("conv/123", { range: "all" });

    expect(paths()).toEqual([
      ["GET", "/api/monitoring/analytics/summary?range=7d"],
      ["GET", "/api/monitoring/analytics/bots?range=30d&botId=bot-1"],
      ["GET", "/api/monitoring/analytics/threads?range=24h&sort=cache_write&limit=50"],
      ["GET", "/api/monitoring/analytics/threads/conv%2F123?range=all"]
    ]);
  });
});

describe("Dashboard v4", () => {
  const quotas = ["Claude/GPT", "Gemini", "Claude", "Codex"].map((pool, i) => ({
    pool, id: pool, name: pool + " · Weekly", durationMinutes: i === 2 ? 300 : 10080,
    measuredUsedPercent: [49, 84.9, 65, 0][i], resetsAt: null, tokens: 100, apiEquivalentCostUsd: 10
  }));
  const rank = { name: "Private name", id: "private-id", tokens: 40, models: ["sample"], apiEquivalentCostUsd: 4, sharePercent: 40 };
  const breakdown = { bot: [rank], project: [rank], thread: [rank], model: [rank] };
  const data: Dashboard = {
    view: "dashboard", window: { range: "7d", from: null, to: null }, quotas, apiEquivalentCostUsd: 8,
    pools: quotas.slice(0, 2).map(q => ({ ...rank, id: q.pool, name: q.pool, quota: q, breakdown })),
    breakdown: { ...breakdown, bot: [] }
  };

  it("opts into the small summary, encodes opaque model names and recognizes an old Host", async () => {
    const { api, paths } = createTestClient(data);
    await getUsageDashboard(api, { range: "7d" });
    await getUsageDashboard(api, { range: "24h", target: { kind: "model", id: "z/glm:free" } });
    expect(paths()).toEqual([
      ["GET", "/api/monitoring/analytics/summary?range=7d&view=dashboard"],
      ["GET", "/api/monitoring/analytics/summary?range=24h&view=dashboard&kind=model&id=z%2Fglm%3Afree"]
    ]);
    await expect(getUsageDashboard(createTestClient({}).api, { range: "7d" })).rejects.toThrow("Update the Host");
  });

  it("retains both Antigravity weeklies and collapses short and unused windows", () => {
    const { active, collapsed } = quotaRows(data);
    expect(active.map(q => percent(q.measuredUsedPercent))).toEqual(["49%", "84.9%"]);
    expect(collapsed.map(q => q.id)).toEqual(["Claude", "Codex"]);
    expect(legend(data).map(p => p.width)).toEqual([50, 50, 0, 0]);
    expect(percent(null)).toBe("—");
  });

  it("uses only the selected pool on cross cards and avoids a Thread self-list", () => {
    expect(detail(data, { kind: "thread", id: "t" }).cards).toEqual([]);
    expect(detail(data, { kind: "bot", id: "b" }).cards).toEqual(["project", "thread"]);
    expect(detail(data, { kind: "model", id: "m" }).cards).toEqual(["bot", "project", "thread"]);
    const project = detail(data, { kind: "project", id: "p" }, "Gemini");
    expect(project.groups.map(p => p.name)).toEqual(["Gemini"]);
    expect(project.breakdown.bot[0].sharePercent).toBe(40);
    const quota = detail(data, { kind: "quota", id: "Gemini" });
    expect(quota.quota?.measuredUsedPercent).toBe(84.9);
    expect(quota.cards).toEqual(["model", "bot", "project", "thread"]);
  });

  it("keeps identifiers and entity names out of default clipboard exports", () => {
    expect(dashboardJson(data, false)).not.toMatch(/private|sample/i);
    expect(dashboardJson(data, true)).toContain("private-id");
  });

  it("formats unknown values as a dash and leaves older Host fields empty", () => {
    expect([formatDurationMinutes(255), formatDurationMinutes(0), formatDurationMinutes(null)]).toEqual(["4h 15m", "0m", "—"]);
    expect([usdPerUnit(1.4, 10), usdPerUnit(null, 10), usdPerUnit(1, 0)]).toEqual(["$0.14", "—", "—"]);
    expect(summaryView(data)).toMatchObject({
      turns: null, avgWastedPercent: null, totalStalledMinutes: null, subscriptions: [], threads: [], bots: []
    });
    expect(heatmapGrid([]).flat()).toHaveLength(42);
  });

  it("exports new totals without Bot or Thread names by default", () => {
    const current: Dashboard = {
      ...data, turns: 3, totalStalledMinutes: 20, bots: [rank], directThreads: [rank], models: [rank],
      subscriptions: [], origins: [], heatmap: []
    };
    const json = dashboardJson(current, false);
    expect(json).not.toMatch(/private|sample|bots|directThreads/i);
    expect(JSON.parse(json)).toMatchObject({ turns: 3, totalStalledMinutes: 20, subscriptions: [] });
  });

  it("retries without the time zone offset when an older Host rejects it", async () => {
    const fetchImpl = vi.fn(async (url: RequestInfo | URL) => String(url).includes("tzOffsetMinutes")
      ? Response.json({ error: "invalid_request" }, { status: 400 }) : Response.json(data));
    const api = new NexusApiClient({ origin: "https://host.example", token: "fixture", fetchImpl: fetchImpl as typeof fetch });
    await expect(getUsageDashboard(api, { range: "7d", tzOffsetMinutes: 540 })).resolves.toMatchObject({ view: "dashboard" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("labels provider failures separately from candidate work in both locales", () => {
    const from = "2026-12-28T23:59:00Z";
    const to = "2026-12-29T01:00:00Z";
    const work = { conversationId: "thread", title: "Check", bot: "Helper", model: null, startedAt: from };
    const credit = { failedAt: to, reason: "workspace_credits_depleted", evidence: "code", work } as const;
    const increase = { from, to, fromPercent: 22.2, toPercent: 22.3, longGap: true, candidates: [work] };
    expect(quotaFailureLabel(credit, "en")).toContain("Workspace out of credits · Provider code");
    expect(quotaFailureLabel({ ...credit, reason: "five_hour_limit", evidence: "message" }, "ja")).toContain("5時間上限 · 文面から判定");
    expect(quotaIncreaseLabel(increase, "ja")).toContain("2026-12-29 01:00:00 · アカウント使用率 22.2% → 22.3% (+0.1pt) · 単独候補 · 観測間隔が30分超");
    expect(quotaIncreaseLabel({ ...increase, candidates: [work, work] }, "en")).toContain("2 candidate turns");
    expect(quotaIncreaseLabel({ ...increase, candidates: [] }, "ja")).toContain("候補なし");
    expect(quotaWorkLabel(work, "ja")).toContain("Bot · Helper · Check · モデル不明");
    expect(quotaActivityNote("ja")).toContain("外部利用");
  });

  it("plots reset markers at observation time", () => {
    const start = "2026-12-28T00:00:00Z";
    const reset = "2026-12-28T01:00:00Z";
    const end = "2026-12-28T04:00:00Z";
    const weekly = {
      windowKey: "shared::week", label: "week", quotaGroupId: "shared", quotaGroupLabel: null,
      bucketId: "week", durationMinutes: 10080, latestUsedPercent: 45, latestResetsAt: null,
      latestObservedAt: end, peakUsedPercent: 45, consumedDeltaPercent: 12, resetEvents: [],
      capHitCount: 0, capHitDates: [], points: []
    };
    const short = {
      ...weekly, windowKey: "shared::5h", label: "5h", bucketId: "5h", durationMinutes: 300,
      latestUsedPercent: 0, peakUsedPercent: 90, resetEvents: [reset],
      points: [
        { observedAt: start, usedPercent: 90, resetsAt: reset },
        { observedAt: reset, usedPercent: 0, resetsAt: null },
        { observedAt: end, usedPercent: 0, resetsAt: null }
      ]
    };
    expect(quotaTrend(short)).toMatchObject({ markers: [75], line: "0.00,10 75.00,100 300.00,100" });
  });
});

describe("shared formatters", () => {
  it("formats shared usage analytics values cleanly", () => {
    expect(formatTokenCount(1_500_000)).toBe("1.5M");
    expect(formatCacheHitRate(0.842)).toBe("84.2%");
    expect(formatGapDuration(4200)).toBe("1.2h");
    expect(contextPeakPercent(85_000, 100_000)).toBe(85);
    expect(contextPeakPercent(null, 100_000)).toBeNull();
  });
});

it("refreshes visible Dashboard queries for the selected host and keeps unopened lists lazy", async () => {
  const queryClient = new QueryClient();
  const host = { profile: { serverId: "host", deviceId: "device" }, epoch: 1 };
  const byHost = usageAnalyticsHostKey(host);
  const specs = [
    { key: dashboardKey(host, "7d"), visible: true },
    { key: [...byHost, "skills", "7d"], visible: true },
    { key: dashboardKey(host, "7d", { kind: "thread", id: "one" }), visible: true },
    { key: dashboardKey(host, "7d", { kind: "bot", id: "one" }), visible: false },
    { key: dashboardKey(host, "30d"), visible: false },
    { key: dashboardKey({ ...host, epoch: 2 }, "7d"), visible: true }
  ];

  const observed = specs.map(({ key, visible }) => {
    const fetch = vi.fn(async () => ({ updated: true }));
    queryClient.setQueryData(key, { updated: false });
    const observer = new QueryObserver(queryClient, {
      queryKey: key, queryFn: fetch, enabled: visible, staleTime: Infinity
    });
    return { fetch, unsubscribe: observer.subscribe(() => {}) };
  });

  try {
    await refreshUsageAnalytics(queryClient, host);
    expect(observed.map(({ fetch }) => fetch.mock.calls.length)).toEqual([1, 1, 1, 0, 0, 0]);
  } finally {
    observed.forEach(({ unsubscribe }) => unsubscribe());
    queryClient.clear();
  }
});
