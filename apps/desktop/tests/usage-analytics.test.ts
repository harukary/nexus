import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import type { NexusApiClient } from "@nexus/client/client";
import type {
  BotUsageAnalyticsResponse,
  ThreadUsageAnalyticsDetailResponse,
  ThreadUsageAnalyticsListResponse,
  UsageAnalyticsSummaryResponse,
  UsageMetricsTotals
} from "@nexus/client/usageAnalytics";
import { operations } from "../src/main/operations";
import type { SendReceipts } from "../src/main/send-receipts";
import { AnalyticsView } from "../src/renderer/AnalyticsView";
import {
  UsageAnalyticsPane,
  buildAnalyticsQuery,
  buildThreadAnalyticsQuery,
  formatCacheWriteSplit,
  formatOriginLabel,
  formatPrimaryLoad,
  formatTurnsComposition,
  isContextOnlyTotals,
  isOverOneHourGap,
  isUnsupportedAnalyticsError,
  normalizeDailySeries,
  orderCacheGapBuckets
} from "../src/renderer/UsageAnalyticsPane";
import type { HostStatus } from "../src/shared/bridge";

const HOST: HostStatus = {
  serverId: "srv-1",
  deviceId: "dev-1",
  origin: "https://host.test",
  name: "Test host",
  state: "connected"
};

function makeTotals(overrides: Partial<UsageMetricsTotals> = {}): UsageMetricsTotals {
  return {
    turns: 10,
    exactTokenTurns: 10,
    contextOnlyTurns: 0,
    uncachedInputTokens: 2_000,
    cacheReadTokens: 80_000,
    cacheWriteTokens: 18_000,
    cacheWrite5mTokens: 12_000,
    cacheWrite1hTokens: 6_000,
    cacheWriteOtherTokens: 0,
    outputTokens: 4_000,
    reasoningTokens: 1_200,
    weightedTokens: 57_000,
    cacheHitRate: 0.8,
    over1hTurns: 2,
    stepCount: 16,
    peakContextUsed: 120_000,
    contextWindow: 200_000,
    sumStepContext: 420_000,
    toolCalls: 14,
    ...overrides
  };
}

describe("usage analytics view-model helpers", () => {
  it("detects older-host 404/501 errors without misclassifying transient failures", () => {
    expect(isUnsupportedAnalyticsError(Object.assign(new Error("not found"), { kind: "not_found" }))).toBe(true);
    expect(isUnsupportedAnalyticsError(Object.assign(new Error("unsupported"), { kind: "unsupported" }))).toBe(true);
    expect(isUnsupportedAnalyticsError({ statusCode: 404 })).toBe(true);
    expect(isUnsupportedAnalyticsError({ statusCode: 501 })).toBe(true);
    expect(isUnsupportedAnalyticsError(Object.assign(new Error("offline"), { kind: "network" }))).toBe(false);
    expect(isUnsupportedAnalyticsError(new Error("boom"))).toBe(false);
    expect(isUnsupportedAnalyticsError(null)).toBe(false);
  });

  it("builds analytics query objects cleanly", () => {
    expect(buildAnalyticsQuery("7d", "all")).toEqual({ range: "7d" });
    expect(buildAnalyticsQuery("30d", "claude")).toEqual({ range: "30d", backend: "claude" });
    expect(buildThreadAnalyticsQuery("24h", "codex", "cache_write", 25)).toEqual({
      range: "24h",
      backend: "codex",
      sort: "cache_write",
      limit: 25
    });
  });

  it("preserves provider honesty for context-only metrics and mixed turn counts", () => {
    const contextOnly = makeTotals({
      turns: 4,
      exactTokenTurns: 0,
      contextOnlyTurns: 4,
      uncachedInputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheWrite5mTokens: 0,
      cacheWrite1hTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      weightedTokens: null,
      cacheHitRate: null,
      sumStepContext: 350_000
    });
    expect(isContextOnlyTotals(contextOnly)).toBe(true);
    expect(formatPrimaryLoad(contextOnly)).toEqual({
      label: "Context load",
      value: "350k",
      contextOnly: true
    });
    expect(formatTurnsComposition(contextOnly)).toBe("4 context-only");
    expect(formatCacheWriteSplit(contextOnly)).toBe("No exact cache telemetry");

    const mixed = makeTotals({ turns: 12, exactTokenTurns: 9, contextOnlyTurns: 3 });
    expect(isContextOnlyTotals(mixed)).toBe(false);
    expect(formatTurnsComposition(mixed)).toBe("9 exact · 3 context-only");
    expect(formatCacheWriteSplit(mixed)).toBe("5m 12k · 1h 6.0k");
  });

  it("orders cache gap buckets canonically and normalizes daily trend series", () => {
    const ordered = orderCacheGapBuckets([
      {
        bucket: "over_1h",
        turns: 3,
        uncachedInputTokens: 500,
        cacheReadTokens: 1_000,
        cacheWriteTokens: 15_000,
        cacheWrite5mTokens: 5_000,
        cacheWrite1hTokens: 10_000,
        outputTokens: 800,
        cacheHitRate: 0.06,
        avgCacheWritePerTurn: 5_000
      },
      {
        bucket: "within_5m",
        turns: 6,
        uncachedInputTokens: 200,
        cacheReadTokens: 60_000,
        cacheWriteTokens: 3_000,
        cacheWrite5mTokens: 3_000,
        cacheWrite1hTokens: 0,
        outputTokens: 1_200,
        cacheHitRate: 0.95,
        avgCacheWritePerTurn: 500
      }
    ]);
    expect(ordered.map(item => item.label)).toEqual(["First turn", "<5m", "5m–1h", ">1h"]);
    expect(ordered[0]?.bucket.turns).toBe(0);
    expect(ordered[1]?.sharePercent).toBe(100);
    expect(ordered[3]?.sharePercent).toBe(50);

    const contextDaily = normalizeDailySeries([
      {
        date: "2026-12-27",
        turns: 2,
        exactTokenTurns: 0,
        contextOnlyTurns: 2,
        uncachedInputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        weightedTokens: 0,
        sumStepContext: 100_000
      },
      {
        date: "2026-12-28",
        turns: 4,
        exactTokenTurns: 0,
        contextOnlyTurns: 4,
        uncachedInputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        weightedTokens: 0,
        sumStepContext: 200_000
      }
    ]);
    expect(contextDaily.metric).toBe("context");
    expect(contextDaily.metricLabel).toBe("Context load");
    expect(contextDaily.points[0]?.shortDate).toBe("12-27");
    expect(contextDaily.points[0]?.percent).toBe(50);
    expect(contextDaily.points[1]?.percent).toBe(100);

    expect(formatOriginLabel("cron")).toBe("Cron");
    expect(formatOriginLabel("custom_trigger")).toBe("Custom trigger");
    expect(isOverOneHourGap(3599)).toBe(false);
    expect(isOverOneHourGap(3600)).toBe(true);
  });
});

describe("desktop IPC operations for usage analytics", () => {
  it("delegates valid queries and rejects invalid arguments", async () => {
    const client = {
      fetchAuthenticatedBinary: vi.fn().mockResolvedValue({ bytes: new TextEncoder().encode('{"view":"dashboard"}') }),
      getUsageAnalyticsSummary: vi.fn().mockResolvedValue({}),
      listBotUsageAnalytics: vi.fn().mockResolvedValue({}),
      listThreadUsageAnalytics: vi.fn().mockResolvedValue({}),
      getThreadUsageAnalytics: vi.fn().mockResolvedValue({})
    } as unknown as NexusApiClient;
    const ops = operations(client, "srv-1", "dev-1", {} as SendReceipts);

    await ops.getUsageDashboard({ range: "7d", target: { kind: "quota", id: "gemini-weekly" } });
    expect(client.fetchAuthenticatedBinary).toHaveBeenCalledWith(
      "/api/monitoring/analytics/summary?range=7d&view=dashboard&kind=quota&id=gemini-weekly", {});
    expect(() => ops.getUsageDashboard({ range: "all" as never })).toThrow();
    await ops.getUsageAnalyticsSummary({ range: "7d", backend: "claude" });
    await ops.listBotUsageAnalytics({ range: "30d" });
    await ops.listThreadUsageAnalytics({ range: "24h", sort: "cost", limit: 25 });
    await ops.getThreadUsageAnalytics("conv-123", { range: "all", backend: "antigravity" });

    expect(client.getUsageAnalyticsSummary).toHaveBeenCalledWith({ range: "7d", backend: "claude" });
    expect(client.listBotUsageAnalytics).toHaveBeenCalledWith({ range: "30d" });
    expect(client.listThreadUsageAnalytics).toHaveBeenCalledWith({
      range: "24h",
      sort: "cost",
      limit: 25
    });
    expect(client.getThreadUsageAnalytics).toHaveBeenCalledWith("conv-123", {
      range: "all",
      backend: "antigravity"
    });

    expect(() => ops.getUsageAnalyticsSummary({ range: "99d" as never })).toThrow("Invalid usage analytics range.");
    expect(() => ops.listThreadUsageAnalytics({ sort: "bogus" as never })).toThrow("Invalid usage analytics sort.");
    expect(() => ops.listThreadUsageAnalytics({ limit: 0 })).toThrow("Invalid usage analytics limit.");
    expect(() => ops.getThreadUsageAnalytics("", { range: "7d" })).toThrow("Invalid request argument.");
  });
});

describe("UsageAnalyticsPane rendering", () => {
  const scope = ["host", HOST.serverId, HOST.deviceId];

  it("renders graceful fallback when an older host returns 404/501", async () => {
    for (const kind of ["not_found", "unsupported"] as const) {
      const qc = new QueryClient({
        defaultOptions: { queries: { retry: false, retryOnMount: false } }
      });
      await qc
        .fetchQuery({
          queryKey: [...scope, "usage-analytics", "summary", "7d", "all"],
          queryFn: () => Promise.reject(Object.assign(new Error("Unsupported host."), { kind }))
        })
        .catch(() => {});

      try {
        const html = renderToStaticMarkup(
          createElement(
            QueryClientProvider,
            { client: qc },
            createElement(UsageAnalyticsPane, { host: HOST, openThread: () => {} })
          )
        );
        expect(html).toContain("Update host to view usage analytics");
        expect(html).not.toContain("Usage analytics unavailable.");
      } finally {
        qc.clear();
      }
    }
  });

  it("renders neutral overview KPIs, API equivalent USD, byModel, MECE attribution, quota history, and context-only metrics without insights", () => {
    const qc = new QueryClient();
    const summary: UsageAnalyticsSummaryResponse = {
      generatedAt: "2026-12-28T07:00:00Z",
      window: { range: "7d", from: "2026-12-21T07:00:00Z", to: "2026-12-28T07:00:00Z" },
      pricingVersion: "api-rates-2026-04-est",
      pricingNote: "Estimated from published API rates.",
      totals: makeTotals({
        turns: 14,
        exactTokenTurns: 10,
        contextOnlyTurns: 4,
        pricedTurns: 10,
        unpricedModelTurns: 0,
        estimatedUsd: 18.5,
        over1hTurns: 3
      }),
      cacheGapBuckets: [
        {
          bucket: "within_5m",
          turns: 7,
          uncachedInputTokens: 400,
          cacheReadTokens: 70_000,
          cacheWriteTokens: 2_000,
          cacheWrite5mTokens: 2_000,
          cacheWrite1hTokens: 0,
          outputTokens: 2_000,
          cacheHitRate: 0.967,
          avgCacheWritePerTurn: 286
        },
        {
          bucket: "over_1h",
          turns: 3,
          uncachedInputTokens: 1_600,
          cacheReadTokens: 10_000,
          cacheWriteTokens: 16_000,
          cacheWrite5mTokens: 10_000,
          cacheWrite1hTokens: 6_000,
          outputTokens: 2_000,
          cacheHitRate: 0.362,
          avgCacheWritePerTurn: 5_333
        }
      ],
      byBackend: [
        { backend: "claude", totals: makeTotals({ turns: 10, exactTokenTurns: 10, contextOnlyTurns: 0, pricedTurns: 10, estimatedUsd: 18.5 }) },
        {
          backend: "antigravity",
          totals: makeTotals({
            turns: 4,
            exactTokenTurns: 0,
            contextOnlyTurns: 4,
            pricedTurns: 0,
            estimatedUsd: null,
            weightedTokens: null,
            cacheHitRate: null,
            cacheWriteTokens: 0,
            sumStepContext: 320_000,
            peakContextUsed: 150_000,
            contextWindow: 1_000_000
          })
        }
      ],
      byOrigin: [
        { origin: "human", totals: makeTotals({ turns: 8 }) },
        { origin: "cron", totals: makeTotals({ turns: 2, over1hTurns: 2 }) }
      ],
      byProject: [{ projectId: "proj-1", projectName: "Nexus", totals: makeTotals() }],
      byModel: [
        { backend: "claude", model: "claude-sonnet-4-6", priced: true, totals: makeTotals({ turns: 10, pricedTurns: 10, estimatedUsd: 18.5 }) },
        { backend: "antigravity", model: null, priced: false, totals: makeTotals({ turns: 4, exactTokenTurns: 0, contextOnlyTurns: 4, pricedTurns: 0, estimatedUsd: null }) }
      ],
      attribution: [
        { kind: "bot", id: "bot-1", label: "Ops Bot", slug: "ops", threadCount: 3, backends: ["claude"], totals: makeTotals({ turns: 6, pricedTurns: 6, estimatedUsd: 10.5 }) },
        { kind: "project", id: "proj-1", label: "Nexus", slug: null, threadCount: 2, backends: ["claude"], totals: makeTotals({ turns: 4, pricedTurns: 4, estimatedUsd: 8.0 }) },
        { kind: "unassigned", id: null, label: "No project", slug: null, threadCount: 1, backends: ["antigravity"], totals: makeTotals({ turns: 4, exactTokenTurns: 0, contextOnlyTurns: 4, pricedTurns: 0, estimatedUsd: null }) }
      ],
      daily: [
        {
          date: "2026-12-27",
          turns: 6,
          exactTokenTurns: 4,
          contextOnlyTurns: 2,
          pricedTurns: 4,
          unpricedModelTurns: 0,
          estimatedUsd: 7.5,
          uncachedInputTokens: 800,
          cacheReadTokens: 30_000,
          cacheWriteTokens: 7_000,
          outputTokens: 1_500,
          weightedTokens: 22_000,
          sumStepContext: 140_000
        },
        {
          date: "2026-12-28",
          turns: 8,
          exactTokenTurns: 6,
          contextOnlyTurns: 2,
          pricedTurns: 6,
          unpricedModelTurns: 0,
          estimatedUsd: 11.0,
          uncachedInputTokens: 1_200,
          cacheReadTokens: 50_000,
          cacheWriteTokens: 11_000,
          outputTokens: 2_500,
          weightedTokens: 35_000,
          sumStepContext: 180_000
        }
      ],
      dailyByBackend: [
        {
          date: "2026-12-27",
          backend: "claude",
          turns: 4,
          exactTokenTurns: 4,
          contextOnlyTurns: 0,
          pricedTurns: 4,
          unpricedModelTurns: 0,
          estimatedUsd: 7.5,
          uncachedInputTokens: 800,
          cacheReadTokens: 30_000,
          cacheWriteTokens: 7_000,
          outputTokens: 1_500,
          weightedTokens: 22_000,
          sumStepContext: 140_000
        },
        {
          date: "2026-12-28",
          backend: "claude",
          turns: 6,
          exactTokenTurns: 6,
          contextOnlyTurns: 0,
          pricedTurns: 6,
          unpricedModelTurns: 0,
          estimatedUsd: 11.0,
          uncachedInputTokens: 1_200,
          cacheReadTokens: 50_000,
          cacheWriteTokens: 11_000,
          outputTokens: 2_500,
          weightedTokens: 35_000,
          sumStepContext: 180_000
        }
      ],
      quotaHistory: [
        {
          backend: "claude",
          windows: [
            {
              windowKey: "shared::week",
              label: "week",
              quotaGroupId: "shared",
              quotaGroupLabel: null,
              bucketId: "week",
              durationMinutes: 10080,
              latestUsedPercent: 52,
              latestResetsAt: "2027-01-03T00:00:00Z",
              latestObservedAt: "2026-12-28T06:00:00Z",
              peakUsedPercent: 100,
              consumedDeltaPercent: 64,
              resetEvents: ["2026-12-27T01:00:00Z"],
              capHitCount: 1,
              capHitDates: ["2026-12-28"],
              points: []
            }
          ]
        }
      ],
      insights: []
    };
    qc.setQueryData([...scope, "usage-analytics", "summary", "7d", "all"], summary);

    try {
      const html = renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client: qc },
          createElement(UsageAnalyticsPane, { host: HOST, openThread: () => {} })
        )
      );
      expect(html).toContain("$18.50*");
      expect(html).toContain("71.4% priced · 4 no tokens");
      expect(html).not.toContain("4 unpriced");
      expect(html).toContain("10 exact · 4 context-only");
      expect(html).toContain("Wk +64% · 100% observed 1x");
      expect(html).toContain("Attribution (MECE)");
      expect(html).toContain("Bot · Home+Work");
      expect(html).toContain("By model");
      expect(html).toContain("claude-sonnet-4-6");
      expect(html).toContain("Antigravity");
      expect(html).toContain("No tokens");
      expect(html).toContain("Context load 320k");
      expect(html).toContain("Daily trend");
      expect(html).toContain("First turn");
      expect(html).toContain("&lt;5m");
      expect(html).toContain("5m–1h");
      expect(html).toContain("&gt;1h");
      expect(html).not.toContain("Usage insights");
    } finally {
      qc.clear();
    }
  });

  it("renders Bots view with Home+Work merged and Threads view with API equivalent USD and inline turn drilldown", () => {
    const qc = new QueryClient();
    const botsData: BotUsageAnalyticsResponse = {
      generatedAt: "2026-12-28T07:00:00Z",
      window: { range: "7d", from: null, to: null },
      items: [
        {
          botId: "bot-1",
          slug: "kobo",
          name: "Kobo",
          status: "active",
          isLeader: false,
          wakeCount: 11,
          totals: makeTotals({ turns: 9, pricedTurns: 9, estimatedUsd: 9.25, over1hTurns: 4 }),
          home: makeTotals({ turns: 5, weightedTokens: 32_000, over1hTurns: 3 }),
          work: makeTotals({ turns: 4, weightedTokens: 25_000, over1hTurns: 1 }),
          threads: [
            {
              conversationId: "conv-bot-home",
              title: "Kobo Home",
              botRole: "home",
              backends: ["claude"],
              totals: makeTotals({ turns: 5, pricedTurns: 5, estimatedUsd: 5.5, weightedTokens: 32_000 }),
              lastActivityAt: "2026-12-28T06:50:00Z"
            }
          ]
        }
      ]
    };
    const threadsData: ThreadUsageAnalyticsListResponse = {
      generatedAt: "2026-12-28T07:00:00Z",
      window: { range: "7d", from: null, to: null },
      sort: "cost",
      items: [
        {
          conversationId: "conv-1",
          title: "Usage Analytics Implementation",
          projectId: "proj-1",
          projectName: "Nexus",
          botId: null,
          botSlug: null,
          botName: null,
          botRole: null,
          backends: ["claude"],
          models: ["claude-sonnet-4-5"],
          totals: makeTotals({ turns: 6, pricedTurns: 6, estimatedUsd: 4.8, weightedTokens: 44_000 }),
          lastActivityAt: "2026-12-28T06:55:00Z"
        }
      ]
    };
    const detailData: ThreadUsageAnalyticsDetailResponse = {
      generatedAt: "2026-12-28T07:00:00Z",
      window: { range: "7d", from: null, to: null },
      thread: threadsData.items[0]!,
      turns: [
        {
          backend: "claude",
          backendSessionId: "sess-1",
          turnId: "turn-1",
          model: "claude-sonnet-4-5",
          reasoningEffort: "high",
          inputOrigin: "human",
          causalOrigin: "human",
          startedAt: "2026-12-28T06:40:00Z",
          updatedAt: "2026-12-28T06:41:00Z",
          prevTurnGapSec: 5_400,
          tokenMetricsKind: "exact",
          pricingStatus: "priced",
          estimatedUsd: 1.25,
          uncachedInputTokens: 1_000,
          cacheReadTokens: 20_000,
          cacheWriteTokens: 14_000,
          cacheWrite5mTokens: 4_000,
          cacheWrite1hTokens: 10_000,
          cacheWriteOtherTokens: 0,
          outputTokens: 1_500,
          reasoningTokens: 400,
          weightedTokens: 35_500,
          cacheHitRate: 0.571,
          stepCount: 3,
          peakContextUsed: 130_000,
          contextWindow: 200_000,
          sumStepContext: 260_000,
          toolCalls: 4
        }
      ]
    };

    qc.setQueryData([...scope, "usage-analytics", "bots", "7d", "all"], botsData);
    qc.setQueryData([...scope, "usage-analytics", "threads", "7d", "all", "cost"], threadsData);
    qc.setQueryData([...scope, "usage-analytics", "thread-detail", "conv-1", "7d", "all"], detailData);

    try {
      const botsHtml = renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client: qc },
          createElement(UsageAnalyticsPane, { host: HOST, openThread: () => {}, initialSubView: "bots" })
        )
      );
      expect(botsHtml).toContain("Kobo");
      expect(botsHtml).toContain("Home + Work");
      expect(botsHtml).toContain("$9.25");
      expect(botsHtml).toContain("11 wakes");
      expect(botsHtml).toContain("Kobo Home");
      expect(botsHtml).not.toContain("<strong>Home</strong>");

      const threadsHtml = renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client: qc },
          createElement(UsageAnalyticsPane, {
            host: HOST,
            openThread: () => {},
            initialSubView: "threads",
            initialSelectedThreadId: "conv-1"
          })
        )
      );
      expect(threadsHtml).toContain("Usage Analytics Implementation");
      expect(threadsHtml).toContain("$4.80");
      expect(threadsHtml).toContain("$1.25");
      expect(threadsHtml).toContain("claude-sonnet-4-5");
      expect(threadsHtml).toContain("1.5h");
      expect(threadsHtml).toContain("57.1%");
      expect(threadsHtml).toContain("65%");
    } finally {
      qc.clear();
    }
  });
});

describe("Dashboard v4", () => {
  it("shows both weekly pools with the same duration and hides details on Home", () => {
    const client = new QueryClient();
    client.setQueryData(["host", HOST.serverId, HOST.deviceId, "usage-analytics", "dashboard", "7d", undefined], {
      apiEquivalentCostUsd: 42, pools: [], breakdown: { bot: [] },
      quotas: ["Claude/GPT", "Gemini"].map((name, i) => ({
        id: name, name: name + " · Weekly", durationMinutes: 10080, measuredUsedPercent: i ? 84.9 : 49,
        apiEquivalentCostUsd: 21
      }))
    });
    const html = renderToStaticMarkup(createElement(QueryClientProvider, { client },
      createElement(AnalyticsView, { hosts: [HOST], hostId: HOST.serverId, setHostId: vi.fn(), picker: false, openThread: vi.fn() })));
    expect(html).toContain("Gemini · Weekly");
    expect(html).toContain("Claude/GPT · Weekly");
    expect(html).toContain("84.9%");
    expect(html).not.toMatch(/priced|tokens|Daily|Skill usage|JSON export/);
    client.clear();
  });
});
