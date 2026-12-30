import { describe, expect, it, vi } from "vitest";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { NexusApiClient, NexusApiError } from "@nexus/client/client";
import {
  quotaOnlyProviders, quotaFailureLabel, quotaIncreaseLabel, quotaWorkLabel, quotaActivityNote,
  quotaTrend,
  quotaHistoryLines,
  contextPeakPercent,
  formatCacheHitRate,
  formatGapDuration,
  formatTokenCount,
  type UsageCacheGapBucket
} from "@nexus/client/usageAnalytics";

vi.mock("react-native", () => ({
  ActivityIndicator: () => null,
  Pressable: () => null,
  ScrollView: () => null,
  StyleSheet: {
    hairlineWidth: 1,
    create: <T,>(styles: T): T => styles
  },
  Text: () => null,
  View: () => null
}));

vi.mock("lucide-react-native", () => ({
  Check: () => null,
  ChevronRight: () => null,
  Code2: () => null,
  Copy: () => null,
  Info: () => null,
  RefreshCw: () => null
}));

vi.mock("expo-clipboard", () => ({
  setStringAsync: vi.fn()
}));

vi.mock("react-native-svg", () => ({
  default: () => null,
  Circle: () => null,
  Line: () => null,
  Polyline: () => null,
  Rect: () => null,
  Text: () => null
}));

vi.mock("../src/components/BottomSheetModal", () => ({
  BottomSheetModal: () => null
}));

vi.mock("@tanstack/react-query", async importOriginal => ({
  ...await importOriginal<typeof import("@tanstack/react-query")>(),
  useQuery: vi.fn(),
  useQueryClient: vi.fn()
}));

vi.mock("../src/theme", () => ({
  MONO_FONT_FAMILY: "monospace",
  TABULAR_NUMS: ["tabular-nums"],
  useTheme: vi.fn()
}));

vi.mock("../src/i18n/I18nProvider", () => ({
  useI18n: vi.fn()
}));

vi.mock("../src/components/BackendIcon", () => ({
  BackendName: () => null
}));

vi.mock("../src/features/tabs/SkillUsageList", () => ({
  SkillUsageList: () => null
}));

vi.mock("../src/components/StatusBadge", () => ({
  StatusBadge: () => null
}));

import {
  cacheWrite1hSharePercent,
  formatPrimaryLoad,
  gapBucketDisplayLabel,
  isOver1hGap,
  isUnsupportedAnalyticsError,
  orderedCacheGapBuckets,
  originDisplayLabel,
  refreshUsageAnalytics,
  usageAnalyticsBotsKey,
  usageAnalyticsHostKey,
  usageAnalyticsSummaryKey,
  usageAnalyticsThreadDetailKey,
  usageAnalyticsThreadsKey
} from "../src/features/tabs/UsageAnalyticsPane";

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

import {
  buildDailyChartModel,
  buildMeceBotsRows,
  buildProjectsRows,
  buildDetailedJsonSnapshot,
  breakdownShareMetric,
  dashboardLoadState,
  DASHBOARD_THREAD_DISPLAY_LIMIT,
  shareForItem,
  threadListCoverage,
  threadTurnCoverage,
  buildModelRows,
  buildNeutralJsonSnapshot,
  formatQuotaLine, providerQuotaLine,
  formatUsageCoverageBadge,
  summarizeBackendQuota
} from "../src/features/tabs/dashboardModel";
import {
  formatEstimatedUsd,
  pricingCoveragePercent,
  type UsageAnalyticsSummaryResponse,
  type ThreadUsageAnalyticsListResponse,
  type ThreadUsageAnalyticsItem,
  type ThreadUsageTurnItem,
  type UsageMetricsTotals
} from "@nexus/client/usageAnalytics";

function sampleTotals(overrides: Partial<UsageMetricsTotals> = {}): UsageMetricsTotals {
  return {
    turns: 10,
    exactTokenTurns: 10,
    contextOnlyTurns: 0,
    pricedTurns: 10,
    unpricedModelTurns: 0,
    unpricedModels: [],
    estimatedUsd: 12.5,
    estimatedUsdBreakdown: {
      uncachedInput: 2.0,
      cacheRead: 3.0,
      cacheWrite: 4.5,
      output: 3.0,
      reasoning: 0
    },
    uncachedInputTokens: 100_000,
    cacheReadTokens: 1_000_000,
    cacheWriteTokens: 200_000,
    cacheWrite5mTokens: 150_000,
    cacheWrite1hTokens: 50_000,
    cacheWriteOtherTokens: 0,
    outputTokens: 50_000,
    reasoningTokens: 0,
    weightedTokens: 500_000,
    cacheHitRate: 0.77,
    over1hTurns: 1,
    stepCount: 12,
    peakContextUsed: 120_000,
    contextWindow: 200_000,
    sumStepContext: 600_000,
    toolCalls: 14,
    ...overrides
  };
}

describe("Dashboard primary-data view model", () => {
  it("separates Bot attribution from all project usage and builds a UTC daily chart", () => {
    const summary: UsageAnalyticsSummaryResponse = {
      generatedAt: "2026-12-28T12:00:00Z",
      window: { range: "7d", from: "2026-12-21T12:00:00Z", to: "2026-12-28T12:00:00Z" },
      pricingVersion: "api-rates-2026-04-est",
      pricingNote: "Estimated from published API rates.",
      totals: sampleTotals({ turns: 16, exactTokenTurns: 14, contextOnlyTurns: 2, pricedTurns: 12, unpricedModelTurns: 2, estimatedUsd: 20.0 }),
      cacheGapBuckets: [],
      byBackend: [
        { backend: "claude", totals: sampleTotals({ turns: 10, pricedTurns: 10, estimatedUsd: 14.0 }) },
        { backend: "codex", totals: sampleTotals({ turns: 4, pricedTurns: 2, unpricedModelTurns: 2, estimatedUsd: 6.0 }) },
        {
          backend: "antigravity",
          totals: sampleTotals({
            turns: 2,
            exactTokenTurns: 0,
            contextOnlyTurns: 2,
            pricedTurns: 0,
            estimatedUsd: null,
            estimatedUsdBreakdown: null,
            weightedTokens: null,
            cacheHitRate: null
          })
        }
      ],
      byOrigin: [],
      byProject: [
        { projectId: "proj-api", projectName: "API", totals: sampleTotals({ turns: 14, estimatedUsd: 18 }) },
        { projectId: null, projectName: "Unassigned", totals: sampleTotals({ turns: 2, estimatedUsd: 2 }) }
      ],
      byModel: [
        { backend: "claude", model: "claude-sonnet-4-6", priced: true, totals: sampleTotals({ turns: 10, pricedTurns: 10, estimatedUsd: 14.0 }) },
        { backend: "codex", model: "local/custom", priced: false, totals: sampleTotals({ turns: 2, pricedTurns: 0, unpricedModelTurns: 2, estimatedUsd: null }) }
      ],
      attribution: [
        {
          kind: "bot",
          id: "bot-ops",
          label: "Ops Bot",
          slug: "ops",
          threadCount: 5,
          backends: ["claude"],
          totals: sampleTotals({ turns: 8, pricedTurns: 8, estimatedUsd: 10.0 })
        },
        {
          kind: "project",
          id: "proj-api",
          label: "API",
          slug: null,
          threadCount: 4,
          backends: ["codex"],
          totals: sampleTotals({ turns: 6, pricedTurns: 4, unpricedModelTurns: 2, estimatedUsd: 8.0 })
        },
        {
          kind: "unassigned",
          id: null,
          label: "No project",
          slug: null,
          threadCount: 2,
          backends: ["antigravity"],
          totals: sampleTotals({ turns: 2, exactTokenTurns: 0, contextOnlyTurns: 2, pricedTurns: 0, estimatedUsd: 2.0 })
        }
      ],
      daily: [
        { date: "2026-12-27", turns: 8, exactTokenTurns: 8, contextOnlyTurns: 0, pricedTurns: 8, unpricedModelTurns: 0, estimatedUsd: 12.0, uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, weightedTokens: 0, sumStepContext: 0 },
        { date: "2026-12-28", turns: 8, exactTokenTurns: 6, contextOnlyTurns: 2, pricedTurns: 4, unpricedModelTurns: 2, estimatedUsd: 8.0, uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, weightedTokens: 0, sumStepContext: 0 }
      ],
      dailyByBackend: [
        { date: "2026-12-27", backend: "claude", turns: 8, exactTokenTurns: 8, contextOnlyTurns: 0, pricedTurns: 8, unpricedModelTurns: 0, estimatedUsd: 12.0, uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, weightedTokens: 0, sumStepContext: 0 },
        { date: "2026-12-28", backend: "codex", turns: 6, exactTokenTurns: 6, contextOnlyTurns: 0, pricedTurns: 4, unpricedModelTurns: 2, estimatedUsd: 8.0, uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, weightedTokens: 0, sumStepContext: 0 }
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
              latestUsedPercent: 45,
              latestResetsAt: "2027-01-03T00:00:00Z",
              latestObservedAt: "2026-12-28T11:00:00Z",
              peakUsedPercent: 100,
              consumedDeltaPercent: 68,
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

    const botsRows = buildMeceBotsRows(summary, "en");
    expect(botsRows.map(r => r.label)).toEqual(["Ops Bot", "Direct threads (with project)", "Direct threads (no project)"]);
    expect(botsRows.reduce((s, r) => s + r.totals.turns, 0)).toBe(summary.totals.turns);

    const projRows = buildProjectsRows(summary, "en");
    expect(projRows.map(r => r.label)).toEqual(["API", "No project"]);
    expect(projRows[0]).toMatchObject({ sharePercent: 90, totals: { turns: 14 } });
    expect(buildMeceBotsRows({ ...summary, attribution: undefined }, "en")).toEqual([]);
    expect(projRows.reduce((s, r) => s + r.totals.turns, 0)).toBe(summary.totals.turns);

    const modelRows = buildModelRows(summary, "en");
    expect(modelRows[1]?.tag).toBe("unpriced");
    expect(formatEstimatedUsd(modelRows[1]?.totals.estimatedUsd)).toBe("—");
    expect(pricingCoveragePercent(summary.totals)).toBe(75);
    expect(formatUsageCoverageBadge(summary.totals, 75, "en")).toBe("75% priced · 2 unpriced model · 2 no tokens");
    expect(formatUsageCoverageBadge(summary.totals, 75, "ja")).toBe("算出 75% · 単価未登録 2t · トークン未取得 2t");
    expect(formatUsageCoverageBadge(sampleTotals({ turns: 3, exactTokenTurns: 0, contextOnlyTurns: 3, pricedTurns: 0, unpricedModelTurns: 0 }), null, "en")).toBe("No tokens");
    expect(formatUsageCoverageBadge(sampleTotals({ turns: 2, exactTokenTurns: 2, contextOnlyTurns: 0, pricedTurns: 0, unpricedModelTurns: 2 }), null, "en")).toBe("Unpriced model");
    expect(formatUsageCoverageBadge(sampleTotals({ turns: 4, exactTokenTurns: 2, contextOnlyTurns: 2, pricedTurns: 0, unpricedModelTurns: 2 }), null, "ja")).toBe("単価未登録 2t · トークン未取得 2t");

    const chart = buildDailyChartModel(summary);
    expect(chart.metric).toBe("usd");
    expect(chart.hasResetEvents).toBe(true);
    expect(chart.hasCapHits).toBe(true);
    expect(chart.bars[0]?.resetBackends).toEqual(["claude"]);
    expect(chart.bars[1]?.capHitBackends).toEqual(["claude"]);

    const quota = summarizeBackendQuota(summary.quotaHistory, "claude");
    expect(formatQuotaLine(quota, "en")).toBe("Weekly 45%");
    expect(formatQuotaLine([], "en")).toBe("No quota history");
    expect(quotaOnlyProviders(summary)).toEqual([]);
    expect(quotaOnlyProviders({ ...summary, byBackend: [] })).toEqual(summary.quotaHistory);
    expect(quotaHistoryLines(quota[0]!, "ja")).toContain("このホストは到達区間を未提供");

    expect(buildDailyChartModel({ ...summary, dailyByBackend: undefined }).bars[0]?.segments[0]?.backend)
      .toBeNull();
  });

  it("labels provider failures separately from candidate work in both locales", () => {
    const from = "2026-12-28T23:59:00Z";
    const to = "2026-12-29T01:00:00Z";
    const work = { conversationId: "thread", title: "Check", bot: "Helper", model: null, startedAt: from };
    const credit = { failedAt: to, reason: "workspace_credits_depleted", evidence: "code", work } as const;
    const increase = { from, to, fromPercent: 22.2, toPercent: 22.3, longGap: true, candidates: [work] };
    const line = providerQuotaLine([{ backend: "codex", windows: [], failures: [credit] }], "codex", "ja");
    expect(line).toContain("上限による失敗 0件 · 残高不足 1件");
    expect(quotaFailureLabel(credit, "en")).toContain("Workspace out of credits · Provider code");
    expect(quotaFailureLabel({ ...credit, reason: "five_hour_limit", evidence: "message" }, "ja")).toContain("5時間上限 · 文面から判定");
    expect(quotaIncreaseLabel(increase, "ja")).toContain("2026-12-29 01:00:00 · アカウント使用率 22.2% → 22.3% (+0.1pt) · 単独候補 · 観測間隔が30分超");
    expect(quotaIncreaseLabel({ ...increase, candidates: [work, work] }, "en")).toContain("2 candidate turns");
    expect(quotaIncreaseLabel({ ...increase, candidates: [] }, "ja")).toContain("候補なし");
    expect(quotaWorkLabel(work, "ja")).toContain("Bot · Helper · Check · モデル不明");
    expect(quotaActivityNote("ja")).toContain("外部利用");
  });

  it("shows 5h and weekly usage separately and plots reset markers at observation time", () => {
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
    const both = summarizeBackendQuota([{ backend: "claude", windows: [weekly, short] }], "claude");
    expect(formatQuotaLine(both, "en")).toBe("5h 0% · Weekly 45%");
    expect(formatQuotaLine(both, "ja")).toBe("5時間 0% · 週間 45%");
    expect(quotaTrend(short)).toMatchObject({ markers: [75], line: "0.00,10 75.00,100 300.00,100" });
  });
});

describe("UsageAnalyticsPane helpers", () => {
  it("scopes analytics query keys by server, device, epoch, range, sort, and thread", () => {
    const hostA = { profile: { serverId: "srv-a", deviceId: "dev-1" }, epoch: 1 };
    const hostAEpoch2 = { profile: { serverId: "srv-a", deviceId: "dev-1" }, epoch: 2 };
    const hostB = { profile: { serverId: "srv-b", deviceId: "dev-1" }, epoch: 1 };

    expect(usageAnalyticsHostKey(hostA)).toEqual(["usage-analytics", "srv-a", "dev-1", 1]);
    expect(
      new Set(
        [
          usageAnalyticsSummaryKey(hostA, "7d"),
          usageAnalyticsSummaryKey(hostAEpoch2, "7d"),
          usageAnalyticsSummaryKey(hostB, "7d"),
          usageAnalyticsSummaryKey(hostA, "30d"),
          usageAnalyticsBotsKey(hostA, "7d"),
          usageAnalyticsThreadsKey(hostA, "7d", "weighted"),
          usageAnalyticsThreadsKey(hostA, "7d", "cache_write"),
          usageAnalyticsThreadDetailKey(hostA, "conv-1", "7d")
        ].map(k => JSON.stringify(k))
      ).size
    ).toBe(8);
  });

  it("identifies older-host 404/501 errors as unsupported analytics", () => {
    expect(isUnsupportedAnalyticsError(new NexusApiError("not_found", "Not found", 404))).toBe(true);
    expect(isUnsupportedAnalyticsError(new NexusApiError("unsupported", "Not implemented", 501))).toBe(true);
    expect(isUnsupportedAnalyticsError(new NexusApiError("unavailable", "Server error", 500))).toBe(false);
    expect(isUnsupportedAnalyticsError(new NexusApiError("network", "Offline"))).toBe(false);
    expect(isUnsupportedAnalyticsError(new Error("generic"))).toBe(false);
  });

  it("computes 1h cache write share percentage safely", () => {
    expect(cacheWrite1hSharePercent({ cacheWriteTokens: 0, cacheWrite1hTokens: 0 })).toBeNull();
    expect(cacheWrite1hSharePercent({ cacheWriteTokens: 1000, cacheWrite1hTokens: 250 })).toBe(25);
    expect(cacheWrite1hSharePercent({ cacheWriteTokens: 1000, cacheWrite1hTokens: 1500 })).toBe(100);
  });

  it("preserves provider honesty between exact weighted load and context-only load", () => {
    expect(
      formatPrimaryLoad(
        { weightedTokens: 125_000, exactTokenTurns: 4, contextOnlyTurns: 0, sumStepContext: 0 },
        "en"
      )
    ).toEqual({ value: "125k", kind: "weighted", label: "Weighted" });

    expect(
      formatPrimaryLoad(
        { weightedTokens: null, exactTokenTurns: 0, contextOnlyTurns: 3, sumStepContext: 420_000 },
        "ja"
      )
    ).toEqual({ value: "420k", kind: "context", label: "コンテキスト負荷" });

    expect(
      formatPrimaryLoad(
        { weightedTokens: null, exactTokenTurns: 0, contextOnlyTurns: 0, sumStepContext: 0 },
        "en"
      )
    ).toEqual({ value: "—", kind: "empty", label: "Load" });
  });

  it("detects >1h cold resume gaps and formats labels consistently", () => {
    expect(isOver1hGap(null)).toBe(false);
    expect(isOver1hGap(3600)).toBe(false);
    expect(isOver1hGap(3601)).toBe(true);

    expect(gapBucketDisplayLabel("first_turn", "ja")).toBe("初回");
    expect(gapBucketDisplayLabel("first_turn", "en")).toBe("First");
    expect(gapBucketDisplayLabel("over_1h", "ja")).toBe(">1h");

    expect(originDisplayLabel("human", "ja")).toBe("手動 (human)");
    expect(originDisplayLabel("cron", "en")).toBe("Cron");
    expect(originDisplayLabel("custom_source", "en")).toBe("custom_source");

    const sampleBucket = (bucket: UsageCacheGapBucket["bucket"]): UsageCacheGapBucket => ({
      bucket,
      turns: 1,
      uncachedInputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheWrite5mTokens: 0,
      cacheWrite1hTokens: 0,
      outputTokens: 0,
      cacheHitRate: null,
      avgCacheWritePerTurn: null
    });

    expect(
      orderedCacheGapBuckets([
        sampleBucket("over_1h"),
        sampleBucket("first_turn"),
        sampleBucket("5m_to_1h"),
        sampleBucket("within_5m")
      ]).map(b => b.bucket)
    ).toEqual(["first_turn", "within_5m", "5m_to_1h", "over_1h"]);
  });

  it("formats shared usage analytics values cleanly", () => {
    expect(formatTokenCount(1_500_000)).toBe("1.5M");
    expect(formatCacheHitRate(0.842)).toBe("84.2%");
    expect(formatGapDuration(4200)).toBe("1.2h");
    expect(contextPeakPercent(85_000, 100_000)).toBe(85);
    expect(contextPeakPercent(null, 100_000)).toBeNull();
  });
});

const period = {
  range: "7d",
  from: "2026-12-21T12:00:00.000Z",
  to: "2026-12-28T12:00:00.000Z"
} as const;

function sampleSummary(): UsageAnalyticsSummaryResponse {
  const totals = sampleTotals({ turns: 100, estimatedUsd: 200, unpricedModels: ["private model"] });
  return {
    generatedAt: period.to,
    window: period,
    totals,
    pricingNote: "private note",
    byBackend: [{ backend: "claude", totals }],
    byProject: [{ projectId: "private project id", projectName: "private project", totals }],
    byOrigin: [],
    daily: [],
    cacheGapBuckets: [],
    insights: []
  };
}

const sampleThread: ThreadUsageAnalyticsItem = {
  conversationId: "private thread id",
  title: "private thread title",
  projectId: "private project id",
  projectName: "private project",
  botId: "private bot id",
  botName: "private bot name",
  botSlug: "private-bot-slug",
  botRole: "home",
  backends: ["claude"],
  models: ["private model"],
  totals: sampleTotals({ turns: 51, estimatedUsd: 10 }),
  lastActivityAt: period.to
};

function sampleThreads(): ThreadUsageAnalyticsListResponse & { totalCount: number } {
  return {
    generatedAt: period.to,
    window: period,
    sort: "cost",
    totalCount: 61,
    items: Array.from({ length: 30 }, (_, i) => ({ ...sampleThread, conversationId: `private thread id ${i}` }))
  };
}

describe("Dashboard usage coverage and export", () => {
  it("shows top 12 of 61 filtered threads and uses summary-wide cost or turn denominators", () => {
    const data = sampleThreads();
    expect(threadListCoverage(data, DASHBOARD_THREAD_DISPLAY_LIMIT))
      .toEqual({ loaded: 30, shown: 12, total: 61, omitted: 49 });
    expect(threadListCoverage({ ...data, totalCount: undefined }, DASHBOARD_THREAD_DISPLAY_LIMIT))
      .toEqual({ loaded: 30, shown: 12, total: null, omitted: null });
    expect(threadListCoverage({ ...data, totalCount: 12 }, DASHBOARD_THREAD_DISPLAY_LIMIT).total).toBeNull();

    const grand = sampleSummary().totals;
    expect(breakdownShareMetric(grand)).toBe("usd");
    expect(shareForItem(sampleThread.totals, grand).sharePercent).toBe(5);
    expect(shareForItem(sampleTotals({ estimatedUsd: null }), grand).sharePercent).toBeNull();
    expect(shareForItem(sampleTotals({ estimatedUsd: 0 }), grand).sharePercent).toBe(0);
    const turnsGrand = { ...grand, estimatedUsd: null };
    expect(breakdownShareMetric(turnsGrand)).toBe("turns");
    expect(shareForItem(sampleThread.totals, turnsGrand).sharePercent).toBe(51);
  });

  it("distinguishes a truncated turn list from a successful empty result", () => {
    const turns = Array.from({ length: 45 }, (_, i) => ({ turnId: String(i) }) as ThreadUsageTurnItem);
    expect(threadTurnCoverage({ generatedAt: period.to, window: period, thread: sampleThread, turns }))
      .toEqual({ loaded: 45, shown: 20, total: 51, omitted: 31 });
    expect(threadTurnCoverage({ generatedAt: period.to, window: period, thread: null, turns: [] }))
      .toEqual({ loaded: 0, shown: 0, total: 0, omitted: 0 });
  });

  it("whitelists aggregate fields and ignores unexpected free text in runtime data", () => {
    const summary = sampleSummary();
    const totals = { ...summary.totals, turns: "private malformed total", name: "private extra field" } as unknown as UsageMetricsTotals;
    const raw = buildNeutralJsonSnapshot({
      ...summary,
      totals,
      byBackend: [
        { backend: "claude", totals },
        { backend: "private provider" as "claude", totals }
      ]
    });
    expect(raw).not.toContain("private");
    expect(JSON.parse(raw)).toMatchObject({
      window: period,
      totals: { turns: null, estimatedUsd: 200 },
      byBackend: [{ backend: "claude", totals: { turns: null } }]
    });
    expect(Object.keys(JSON.parse(raw))).toEqual(["window", "totals", "byBackend"]);
  });

  it("marks partial export when Bots fail and Threads are stale and truncated", () => {
    const bots = { isError: true, isFetching: false, error: new Error("private network error") };
    const threads = { data: sampleThreads(), isError: true, isFetching: false };
    const raw = buildDetailedJsonSnapshot(sampleSummary(), bots, threads, "ready");
    expect(raw).not.toContain("private network error");
    const data = JSON.parse(raw);
    expect(data.coverage).toEqual({
      summary: "ready",
      bots: { state: "error", exported: 0 },
      threads: { state: "stale", loaded: 30, shown: 30, total: 61, omitted: 31, exported: 30 },
      turnDetailsIncluded: false
    });
    expect(data.threads).toHaveLength(30);
    expect(data.threads[0].conversationId).toBe("private thread id 0");
    const unloaded = { isError: false, isFetching: false };
    expect(dashboardLoadState(unloaded)).toBe("unloaded");
    expect(dashboardLoadState({ ...unloaded, isFetching: true })).toBe("loading");
    expect(dashboardLoadState({ ...unloaded, data: { items: [] } })).toBe("ready");
    expect(JSON.parse(buildDetailedJsonSnapshot(sampleSummary(), unloaded, unloaded, "stale")).coverage)
      .toMatchObject({ summary: "stale", threads: { state: "unloaded", total: null, omitted: null } });
  });
});

it("refreshes visible Dashboard queries for the selected host and keeps unopened lists lazy", async () => {
  const queryClient = new QueryClient();
  const host = { profile: { serverId: "host", deviceId: "device" }, epoch: 1 };
  const byHost = usageAnalyticsHostKey(host);
  const specs = [
    { key: usageAnalyticsSummaryKey(host, "7d"), visible: true },
    { key: [...byHost, "skills", "7d"], visible: true },
    { key: usageAnalyticsThreadDetailKey(host, "one", "7d"), visible: true },
    { key: usageAnalyticsBotsKey(host, "7d"), visible: false },
    { key: usageAnalyticsThreadsKey(host, "30d", "cost"), visible: false },
    { key: usageAnalyticsSummaryKey({ ...host, epoch: 2 }, "7d"), visible: true }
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
