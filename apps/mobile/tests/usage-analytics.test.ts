import { describe, expect, it, vi } from "vitest";
import { NexusApiClient, NexusApiError } from "@nexus/client/client";
import {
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
  AlertTriangle: () => null,
  Bot: () => null,
  ChevronDown: () => null,
  ChevronUp: () => null,
  Info: () => null,
  RefreshCw: () => null
}));

vi.mock("@tanstack/react-query", () => ({
  useQuery: vi.fn(),
  useQueryClient: vi.fn()
}));

vi.mock("../src/theme", () => ({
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
