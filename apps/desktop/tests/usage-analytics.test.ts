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
import {
  AnalyticsView,
  buildDailyChartModel,
  buildDashboardQuery,
  buildDashboardThreadQuery,
  buildNeutralTelemetryJson,
  computeBreakdownShares,
  describeThreadCoverage,
  formatBotRoleLabel,
  formatDashboardAmount,
  isUnsupportedDashboardError,
  resolveProviderQuota,
  summarizeMeasurementCoverage
} from "../src/renderer/AnalyticsView";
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
      getUsageAnalyticsSummary: vi.fn().mockResolvedValue({}),
      listBotUsageAnalytics: vi.fn().mockResolvedValue({}),
      listThreadUsageAnalytics: vi.fn().mockResolvedValue({}),
      getThreadUsageAnalytics: vi.fn().mockResolvedValue({})
    } as unknown as NexusApiClient;
    const ops = operations(client, "srv-1", "dev-1", {} as SendReceipts);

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
      expect(html).toContain("Failure and activity history unavailable on this Host");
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

describe("AnalyticsView (Neon 2-layer Dashboard)", () => {
  const scope = ["host", HOST.serverId, HOST.deviceId];

  it("exposes honest coverage, role, quota resolution, daily chart, and neutral JSON helpers", () => {
    expect(isUnsupportedDashboardError({ statusCode: 404 })).toBe(true);
    expect(isUnsupportedDashboardError({ kind: "unsupported" })).toBe(true);
    expect(isUnsupportedDashboardError(new Error("timeout"))).toBe(false);

    expect(buildDashboardQuery("30d", "codex")).toEqual({ range: "30d", backend: "codex" });
    expect(buildDashboardThreadQuery("7d", "all", "turns", 20)).toEqual({
      range: "7d",
      sort: "turns",
      limit: 20
    });

    // Never use "Work" terminology for Bot roles.
    expect(formatBotRoleLabel("home")).toBe("Home");
    expect(formatBotRoleLabel("work")).toBe("Thread");
    expect(formatBotRoleLabel(null)).toBeNull();

    const mixed = makeTotals({
      turns: 20,
      exactTokenTurns: 16,
      contextOnlyTurns: 4,
      pricedTurns: 14,
      unpricedModelTurns: 2,
      estimatedUsd: 12.4
    });
    expect(formatDashboardAmount(mixed)).toBe("$12.40*");
    expect(summarizeMeasurementCoverage(mixed).summaryText).toBe("70% priced · 2 unpriced model · 4 context-only");

    // Live quota takes precedence over history; absent quota degrades cleanly to source "none".
    const liveQuota = resolveProviderQuota(
      "claude",
      [
        {
          backend: "claude",
          available: true,
          fetchedAt: "2026-12-28T07:00:00Z",
          error: null,
          windows: [{ label: "week", durationMinutes: 10080, usedPercent: 42, resetsAt: "2027-01-03T00:00:00Z" }]
        }
      ],
      undefined
    );
    expect(liveQuota.source).toBe("live");
    expect(liveQuota.windows[0]?.usedPercent).toBe(42);
    expect(resolveProviderQuota("antigravity", [], []).source).toBe("none");

    // Breakdown share bars never mix USD and context-only token units in the same scale.
    const shares = computeBreakdownShares([
      { totals: makeTotals({ estimatedUsd: 8.0, pricedTurns: 5 }) },
      { totals: makeTotals({ estimatedUsd: 2.0, pricedTurns: 2 }) },
      {
        totals: makeTotals({
          estimatedUsd: null,
          pricedTurns: 0,
          exactTokenTurns: 0,
          contextOnlyTurns: 4,
          sumStepContext: 1_700_000
        })
      }
    ], makeTotals({ estimatedUsd: 20 }));
    expect(shares.mode).toBe("usd");
    expect(shares.values[0]?.sharePercent).toBe(40);
    expect(shares.values[0]?.barPercent).toBe(40);
    expect(shares.values[1]?.sharePercent).toBe(10);
    expect(shares.values[2]?.sharePercent).toBeNull();
    expect(shares.values[2]?.barPercent).toBe(0);
  });

  it("renders Layer 1 scan, weekly reset + 5h cap markers, neutral breakdowns, Layer 2 drill-down, JSON drawer, and empty state", () => {
    const qc = new QueryClient();
    const summary: UsageAnalyticsSummaryResponse = {
      generatedAt: "2026-12-28T07:00:00Z",
      window: { range: "7d", from: "2026-12-21T07:00:00Z", to: "2026-12-28T07:00:00Z" },
      pricingVersion: "api-rates-2026-04-est",
      totals: makeTotals({
        turns: 14,
        exactTokenTurns: 10,
        contextOnlyTurns: 4,
        pricedTurns: 10,
        unpricedModelTurns: 0,
        estimatedUsd: 18.5
      }),
      cacheGapBuckets: [],
      byBackend: [
        { backend: "claude", totals: makeTotals({ turns: 10, exactTokenTurns: 10, pricedTurns: 10, estimatedUsd: 18.5 }) },
        {
          backend: "antigravity",
          totals: makeTotals({
            turns: 4,
            exactTokenTurns: 0,
            contextOnlyTurns: 4,
            pricedTurns: 0,
            estimatedUsd: null,
            uncachedInputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            outputTokens: 0,
            weightedTokens: null,
            cacheHitRate: null,
            sumStepContext: 320_000,
            peakContextUsed: 150_000,
            contextWindow: 1_000_000
          })
        }
      ],
      byOrigin: [],
      byProject: [{ projectId: "proj-1", projectName: "Nexus Core", totals: makeTotals({ estimatedUsd: 18.5, pricedTurns: 10 }) }],
      byModel: [
        { backend: "claude", model: "claude-sonnet-4-6", priced: true, totals: makeTotals({ estimatedUsd: 18.5, pricedTurns: 10 }) }
      ],
      attribution: [
        { kind: "project", id: "proj-1", label: "Direct-only result", slug: null, threadCount: 1,
          backends: ["claude"], totals: makeTotals({ turns: 3 }) }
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
          failures: [{
            failedAt: "2026-12-28T05:01:00Z", reason: "five_hour_limit", evidence: "message",
            work: { conversationId: "failed-thread", title: "Job failed", bot: "Helper", model: null, startedAt: "2026-12-28T05:00:00Z" }
          }],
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
              peakUsedPercent: 88,
              consumedDeltaPercent: 64,
              resetEvents: ["2026-12-27T01:00:00Z"],
              capHitCount: 0,
              capHitDates: [],
              points: []
            },
            {
              windowKey: "shared::5h",
              label: "5h",
              quotaGroupId: "shared",
              quotaGroupLabel: null,
              bucketId: "5h",
              durationMinutes: 300,
              latestUsedPercent: 36,
              latestResetsAt: "2026-12-28T11:00:00Z",
              latestObservedAt: "2026-12-28T06:00:00Z",
              peakUsedPercent: 100,
              consumedDeltaPercent: 80,
              resetEvents: [],
              capHitCount: 1,
              capHitDates: ["2026-12-28"],
              increases: [{
                from: "2026-12-28T04:59:00Z", to: "2026-12-28T05:00:00Z",
                fromPercent: 94, toPercent: 100, longGap: false, candidates: [
                  { conversationId: "job", title: "Task", bot: null, model: "sample", startedAt: "2026-12-28T04:58:00Z" }
                ]
              }],
              observedIntervals: [{
                thresholdPercent: 99.5,
                firstObservedAt: "2026-12-28T05:00:00Z",
                lastObservedAt: "2026-12-28T05:00:00Z",
                peakUsedPercent: 100
              }],
              points: [
                { observedAt: "2026-12-28T05:00:00Z", usedPercent: 100, resetsAt: null },
                { observedAt: "2026-12-28T06:00:00Z", usedPercent: 36, resetsAt: null }
              ]
            }
          ]
        }
      ],
      insights: [{ code: "over_1h_cache_writes", severity: "warn", title: "Hidden insight", detail: "Excluded from neutral telemetry" }]
    };

    const chart = buildDailyChartModel(summary);
    expect(chart.hasWeeklyReset).toBe(true);
    expect(chart.hasFiveHourCap).toBe(true);

    const neutralPayload = buildNeutralTelemetryJson({
      ...summary,
      totals: { ...summary.totals, unpricedModels: ["private-model"] }
    });
    expect(Object.keys(neutralPayload)).toEqual(["window", "totals", "byBackend"]);
    expect(neutralPayload.totals).toMatchObject({ turns: 14, pricedTurns: 10, contextOnlyTurns: 4 });
    expect(neutralPayload.byBackend).toHaveLength(2);
    expect(JSON.stringify(neutralPayload)).not.toMatch(/private-model|proj-1|Nexus Core|claude-sonnet|shared::5h|Hidden insight/);

    qc.setQueryData([...scope, "usage-analytics", "summary", "7d", "all"], summary);

    try {
      const html = renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client: qc },
          createElement(AnalyticsView, {
            hosts: [HOST],
            hostId: HOST.serverId,
            setHostId: () => {},
            picker: false,
            openThread: () => {},
            initialBreakdown: "projects",
            initialSelectedKey: "project:proj-1",
            initialJsonOpen: true
          })
        )
      );
      expect(html).toContain("Dashboard");
      expect(html).toContain("$18.50*");
      expect(html).toContain("71.4% priced · 4 context-only");
      expect(html).toContain("Nexus API equiv.");
      expect(html).toContain("Account quota");
      expect(html).toContain("Weekly reset");
      expect(html).toContain("100% observed (≥99.5%)");
      expect(html).toContain("5h quota used, 0 to 100%");
      expect(html.match(/5h limit · Message match/g)).toHaveLength(1);
      expect(html).toContain("Bot · Helper · Job failed · Unknown model");
      expect(html).toContain("Account usage 94% → 100% (+6pt) · One candidate");
      expect(html).toContain("Task · sample");
      expect(html).toContain("Inferred resets · 1");
      expect(html).toContain("100% (≥99.5%) observed runs · 1");
      expect(html).toContain("Observation intervals unavailable on this Host");
      expect(html).toContain("Scheduled reset · 2027-01-03 00:00:00");
      expect(html).toContain("Nexus Core");
      expect(html).toContain("Telemetry JSON");
      expect(html).toContain("Aggregate-only telemetry");
      expect(html).toContain("Include details with identifiers");
      expect(html).toContain("3 direct · 7 Bot turns");
      expect(html).toContain("Share of all priced API equivalent");
      expect(html).toContain("Rolling 24h");
      expect(html).toContain("Daily trend (UTC)");
      expect(html).not.toContain("Hidden insight");
      expect(html).not.toContain("Home+Work");
      expect(html).not.toContain("Home + Work");
      expect(html).toContain("Skill usage");

      // Empty state rendering
      qc.setQueryData([...scope, "usage-analytics", "summary", "7d", "all"], {
        ...summary,
        totals: makeTotals({
          turns: 0,
          exactTokenTurns: 0,
          contextOnlyTurns: 0,
          pricedTurns: 0,
          unpricedModelTurns: 0,
          estimatedUsd: null,
          cacheHitRate: null,
          outputTokens: 0
        }),
        byBackend: [],
        byProject: [],
        byModel: [],
        daily: [],
        dailyByBackend: [],
        quotaHistory: []
      });
      const emptyHtml = renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client: qc },
          createElement(AnalyticsView, {
            hosts: [HOST],
            hostId: HOST.serverId,
            setHostId: () => {},
            picker: false,
            openThread: () => {}
          })
        )
      );
      expect(emptyHtml).toContain("No recorded turns in this window");
    } finally {
      qc.clear();
    }
  });
  it("reports capped and unknown thread counts while sharing against all filtered work", () => {
    const items = Array.from({ length: 50 }, (_, index) => ({
      conversationId: `private-thread-${index}`,
      title: `Thread ${index}`,
      projectId: null, projectName: null, botId: null, botName: null, botSlug: null, botRole: null,
      backends: [], models: [], totals: makeTotals({ turns: 1, estimatedUsd: 1 }),
      lastActivityAt: "2026-12-28T07:00:00Z"
    }));
    const list = {
      generatedAt: "2026-12-28T07:00:00Z",
      window: { range: "7d", from: null, to: null },
      sort: "cost",
      items
    } satisfies ThreadUsageAnalyticsListResponse;
    expect(describeThreadCoverage({ ...list, totalCount: 80 }, 50)).toBe("Showing top 50 of 80 matching threads · 30 omitted");
    expect(describeThreadCoverage(list, 50)).toBe("Showing 50 (up to 50) · Total matching threads unknown");
    expect(describeThreadCoverage({ ...list, totalCount: 50 }, 50)).toBe("Showing 50 of 50 matching threads");
    const shares = computeBreakdownShares(items, makeTotals({ turns: 80, estimatedUsd: 100 }));
    expect(shares.values.every(value => value.sharePercent === 1 && value.barPercent === 1)).toBe(true);
  });

  it("retains summary and stale thread rows on partial failure, with scoped retries", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
    const window = { range: "7d", from: null, to: null } as const;
    const totals = makeTotals({ turns: 1, estimatedUsd: 1 });
    const item = {
      conversationId: "private-thread", title: "Cached thread", totals,
      projectId: null, projectName: null, botId: null, botName: null, botSlug: null, botRole: null,
      backends: [], models: [], lastActivityAt: "2026-12-28T07:00:00Z"
    };
    const generatedAt = "2026-12-28T07:00:00Z";
    const threadsKey = [...scope, "usage-analytics", "threads", "7d", "all", "cost"];
    const summaryKey = [...scope, "usage-analytics", "summary", "7d", "all"];
    const failure = new Error("private provider error");
    const fail = async () => { throw failure; };
    qc.setQueryData(summaryKey, {
      generatedAt, window, totals: { ...totals, turns: 2, estimatedUsd: 2 },
      byProject: [], byOrigin: [], byBackend: [{ backend: "claude", totals }],
      daily: [], cacheGapBuckets: [], insights: []
    } satisfies UsageAnalyticsSummaryResponse);
    const render = () => renderToStaticMarkup(createElement(
      QueryClientProvider, { client: qc },
      createElement(AnalyticsView, {
        hosts: [HOST], hostId: HOST.serverId, setHostId: () => {}, picker: false,
        openThread: () => {}, initialBreakdown: "threads", initialSelectedKey: "thread:private-thread"
      })
    ));
    try {
      await expect(qc.fetchQuery({ queryKey: threadsKey, queryFn: fail })).rejects.toBe(failure);
      let html = render();
      expect(html).toContain("Partial dashboard: Thread telemetry unavailable.");
      expect(html).toContain("Retry");
      expect(html).toContain("Providers");
      expect(html).not.toContain("No Threads recorded");

      qc.setQueryData(threadsKey, { generatedAt, window, sort: "cost", items: [item], totalCount: 2 });
      qc.setQueryData([...scope, "usage-analytics", "thread-detail", item.conversationId, "7d", "all"], {
        generatedAt, window, thread: item, turns: []
      } satisfies ThreadUsageAnalyticsDetailResponse);
      await expect(qc.fetchQuery({ queryKey: threadsKey, queryFn: fail })).rejects.toBe(failure);
      await expect(qc.fetchQuery({ queryKey: [...scope, "usage"], queryFn: fail })).rejects.toBe(failure);
      html = render();
      expect(html).toContain("Partial dashboard: Account quota unavailable.");
      expect(html).toContain("Thread telemetry refresh failed. Showing stale data.");
      expect(html).toContain("Showing top 1 of 2 matching threads · 1 omitted");
      expect(html).toContain("Cached thread");
      expect(html).toContain("0 of 1 recorded turns · 1 omitted");
      expect(html).not.toContain(failure.message);
      await expect(qc.fetchQuery({ queryKey: summaryKey, queryFn: fail })).rejects.toBe(failure);
      expect(render()).toContain("Telemetry refresh failed. Showing stale data.");
    } finally {
      qc.clear();
    }
  });

});
