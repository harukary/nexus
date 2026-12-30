import { BACKEND_DISPLAY_ORDER, type BackendKind } from "@nexus/client/types";
import {
  breakdownShareMetric, buildNeutralTelemetryJson, shareForItem,
  formatEstimatedUsd,
  formatTokenCount,
  totalExactTokens,
  type BotUsageAnalyticsResponse,
  type ThreadUsageAnalyticsListResponse,
  type UsageAnalyticsSummaryResponse,
  type ThreadUsageAnalyticsDetailResponse,
  type UsageDailyBackendPoint,
  type UsageMetricsTotals,
  type UsageModelBreakdown,
  type UsageQuotaHistoryBackend,
  type UsageQuotaWindowHistory
} from "@nexus/client/usageAnalytics";

export type DashboardBreakdownTab = "bots" | "projects" | "models" | "threads";

export interface ProviderQuotaSummary {
  backend: BackendKind;
  weekly: UsageQuotaWindowHistory | null;
  shortWindow: UsageQuotaWindowHistory | null;
  primaryWindow: UsageQuotaWindowHistory | null;
  capHitCount: number;
  resetDates: string[];
  capHitDates: string[];
}

export interface DailyStackedBar {
  date: string;
  shortLabel: string;
  totalValue: number;
  turns: number;
  estimatedUsd: number | null;
  segments: Array<{ backend: BackendKind | null; value: number; estimatedUsd: number | null; turns: number }>;
  resetBackends: BackendKind[];
  capHitBackends: BackendKind[];
}

export interface DailyChartModel {
  metric: "usd" | "turns";
  maxValue: number;
  bars: DailyStackedBar[];
  activeBackends: BackendKind[];
  hasResetEvents: boolean;
  hasCapHits: boolean;
}

export interface BreakdownRowItem {
  key: string;
  kind: "bot" | "project" | "unassigned" | "non_bot_total" | "model";
  id: string | null;
  label: string;
  sublabel: string;
  tag: string | null;
  backend?: BackendKind;
  sharePercent: number | null;
  barPercent: number;
  totals: UsageMetricsTotals;
  threadCount?: number;
  priced?: boolean;
}

export function providerChartColor(backend: BackendKind, scheme: "light" | "dark"): string {
  switch (backend) {
    case "claude":
      return scheme === "dark" ? "#E0876A" : "#D97757";
    case "codex":
      return scheme === "dark" ? "#60A5FA" : "#2563EB";
    case "antigravity":
      return scheme === "dark" ? "#2DD4BF" : "#0D9488";
    case "opencode":
      return scheme === "dark" ? "#A1A1AA" : "#71717A";
  }
}

export function summarizeBackendQuota(
  quotaHistory: readonly UsageQuotaHistoryBackend[] | undefined,
  backend: BackendKind
): ProviderQuotaSummary | null {
  const entry = quotaHistory?.find(item => item.backend === backend);
  if (!entry || entry.windows.length === 0) return null;

  const weekly =
    entry.windows.find(w => w.durationMinutes !== null && w.durationMinutes >= 7 * 1440) ??
    entry.windows.find(w => /week|7d/i.test(w.label)) ??
    null;
  const shortWindow =
    entry.windows.find(w => w.durationMinutes !== null && w.durationMinutes > 0 && w.durationMinutes <= 360) ??
    entry.windows.find(w => /5h|session/i.test(w.label)) ??
    null;
  const primaryWindow = weekly ?? shortWindow ?? entry.windows[0] ?? null;

  const resetDates = new Set<string>();
  const capHitDates = new Set<string>();
  let capHitCount = 0;
  for (const w of entry.windows) {
    capHitCount += w.capHitCount;
    for (const dt of w.capHitDates) capHitDates.add(dt);
    for (const ts of w.resetEvents) resetDates.add(ts.slice(0, 10));
  }

  return {
    backend,
    weekly,
    shortWindow,
    primaryWindow,
    capHitCount,
    resetDates: [...resetDates].sort(),
    capHitDates: [...capHitDates].sort()
  };
}

export function formatQuotaLine(
  quota: ProviderQuotaSummary | null,
  locale: "ja" | "en"
): string {
  if (!quota || !quota.primaryWindow) {
    return locale === "ja" ? "枠履歴なし" : "No quota history";
  }
  const parts: string[] = [];
  const win = quota.weekly ?? quota.primaryWindow;
  const prefix = quota.weekly ? (locale === "ja" ? "週枠" : "Wk") : win.label;
  if (win.consumedDeltaPercent !== null && win.consumedDeltaPercent > 0) {
    parts.push(`${prefix} +${Math.round(win.consumedDeltaPercent)}%`);
  } else if (win.latestUsedPercent !== null) {
    parts.push(`${prefix} ${Math.round(win.latestUsedPercent)}%`);
  }
  if (quota.capHitCount > 0) {
    parts.push(locale === "ja" ? `上限 ${quota.capHitCount}回` : `cap ${quota.capHitCount}x`);
  }
  return parts.length > 0 ? parts.join(" · ") : (locale === "ja" ? "枠履歴記録中" : "Recording quota");
}

function emptyTotals(): UsageMetricsTotals {
  return {
    turns: 0,
    exactTokenTurns: 0,
    contextOnlyTurns: 0,
    pricedTurns: 0,
    unpricedModelTurns: 0,
    unpricedModels: [],
    estimatedUsd: null,
    estimatedUsdBreakdown: null,
    uncachedInputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheWrite5mTokens: 0,
    cacheWrite1hTokens: 0,
    cacheWriteOtherTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    weightedTokens: null,
    cacheHitRate: null,
    over1hTurns: 0,
    stepCount: 0,
    peakContextUsed: null,
    contextWindow: null,
    sumStepContext: 0,
    toolCalls: 0
  };
}

export function mergeTotals(list: readonly UsageMetricsTotals[]): UsageMetricsTotals {
  if (list.length === 0) return emptyTotals();
  let turns = 0;
  let exactTokenTurns = 0;
  let contextOnlyTurns = 0;
  let pricedTurns = 0;
  let unpricedModelTurns = 0;
  const unpricedModels = new Set<string>();
  let usdSum = 0;
  let hasUsd = false;
  let usdUncached = 0;
  let usdRead = 0;
  let usdWrite = 0;
  let usdOut = 0;
  let usdReason = 0;
  let hasUsdBreakdown = false;
  let uncachedInputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let cacheWrite5mTokens = 0;
  let cacheWrite1hTokens = 0;
  let cacheWriteOtherTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let weightedSum = 0;
  let over1hTurns = 0;
  let stepCount = 0;
  let peakContextUsed: number | null = null;
  let contextWindow: number | null = null;
  let sumStepContext = 0;
  let toolCalls = 0;

  for (const t of list) {
    turns += t.turns;
    exactTokenTurns += t.exactTokenTurns;
    contextOnlyTurns += t.contextOnlyTurns;
    pricedTurns += t.pricedTurns ?? 0;
    unpricedModelTurns += t.unpricedModelTurns ?? 0;
    for (const m of t.unpricedModels ?? []) unpricedModels.add(m);
    if (t.estimatedUsd !== null && t.estimatedUsd !== undefined) {
      hasUsd = true;
      usdSum += t.estimatedUsd;
    }
    if (t.estimatedUsdBreakdown) {
      hasUsdBreakdown = true;
      usdUncached += t.estimatedUsdBreakdown.uncachedInput;
      usdRead += t.estimatedUsdBreakdown.cacheRead;
      usdWrite += t.estimatedUsdBreakdown.cacheWrite;
      usdOut += t.estimatedUsdBreakdown.output;
      usdReason += t.estimatedUsdBreakdown.reasoning;
    }
    uncachedInputTokens += t.uncachedInputTokens;
    cacheReadTokens += t.cacheReadTokens;
    cacheWriteTokens += t.cacheWriteTokens;
    cacheWrite5mTokens += t.cacheWrite5mTokens;
    cacheWrite1hTokens += t.cacheWrite1hTokens;
    cacheWriteOtherTokens += t.cacheWriteOtherTokens;
    outputTokens += t.outputTokens;
    reasoningTokens += t.reasoningTokens;
    if (t.weightedTokens !== null) weightedSum += t.weightedTokens;
    over1hTurns += t.over1hTurns;
    stepCount += t.stepCount;
    if (t.peakContextUsed !== null) {
      peakContextUsed = peakContextUsed === null ? t.peakContextUsed : Math.max(peakContextUsed, t.peakContextUsed);
    }
    if (t.contextWindow !== null) {
      contextWindow = contextWindow === null ? t.contextWindow : Math.max(contextWindow, t.contextWindow);
    }
    sumStepContext += t.sumStepContext;
    toolCalls += t.toolCalls;
  }

  const denom = uncachedInputTokens + cacheReadTokens + cacheWriteTokens;
  return {
    turns,
    exactTokenTurns,
    contextOnlyTurns,
    pricedTurns,
    unpricedModelTurns,
    unpricedModels: [...unpricedModels].sort(),
    estimatedUsd: hasUsd ? Math.round(usdSum * 1_000_000) / 1_000_000 : null,
    estimatedUsdBreakdown: hasUsdBreakdown
      ? {
          uncachedInput: Math.round(usdUncached * 1_000_000) / 1_000_000,
          cacheRead: Math.round(usdRead * 1_000_000) / 1_000_000,
          cacheWrite: Math.round(usdWrite * 1_000_000) / 1_000_000,
          output: Math.round(usdOut * 1_000_000) / 1_000_000,
          reasoning: Math.round(usdReason * 1_000_000) / 1_000_000
        }
      : null,
    uncachedInputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    cacheWrite5mTokens,
    cacheWrite1hTokens,
    cacheWriteOtherTokens,
    outputTokens,
    reasoningTokens,
    weightedTokens: exactTokenTurns > 0 ? weightedSum : null,
    cacheHitRate: exactTokenTurns > 0 && denom > 0 ? cacheReadTokens / denom : null,
    over1hTurns,
    stepCount,
    peakContextUsed,
    contextWindow,
    sumStepContext,
    toolCalls
  };
}

export function buildDailyChartModel(summary: UsageAnalyticsSummaryResponse): DailyChartModel {
  const byBackendPoints: readonly UsageDailyBackendPoint[] = summary.dailyByBackend ?? [];
  const hasUsd =
    byBackendPoints.some(p => (p.estimatedUsd ?? 0) > 0) ||
    summary.daily.some(d => (d.estimatedUsd ?? 0) > 0);
  const metric: "usd" | "turns" = hasUsd ? "usd" : "turns";

  // Collect reset dates (weekly preferred) & cap hit dates per backend
  const resetByDate = new Map<string, Set<BackendKind>>();
  const capByDate = new Map<string, Set<BackendKind>>();
  for (const backendEntry of summary.quotaHistory ?? []) {
    for (const win of backendEntry.windows) {
      const isWeekly = (win.durationMinutes !== null && win.durationMinutes >= 7 * 1440) || /week|7d/i.test(win.label);
      if (isWeekly) {
        for (const ts of win.resetEvents) {
          const day = ts.slice(0, 10);
          const set = resetByDate.get(day) ?? new Set<BackendKind>();
          set.add(backendEntry.backend);
          resetByDate.set(day, set);
        }
      }
      for (const day of win.capHitDates) {
        const set = capByDate.get(day) ?? new Set<BackendKind>();
        set.add(backendEntry.backend);
        capByDate.set(day, set);
      }
    }
  }

  const datesSet = new Set<string>();
  for (const d of summary.daily) datesSet.add(d.date);
  for (const p of byBackendPoints) datesSet.add(p.date);
  const dates = [...datesSet].sort();

  const pointsByDate = new Map<string, UsageDailyBackendPoint[]>();
  for (const p of byBackendPoints) {
    const list = pointsByDate.get(p.date) ?? [];
    list.push(p);
    pointsByDate.set(p.date, list);
  }
  const dailyMap = new Map(summary.daily.map(d => [d.date, d]));
  const activeBackendsSet = new Set<BackendKind>();

  const bars: DailyStackedBar[] = dates.map(date => {
    const dayPoints = pointsByDate.get(date) ?? [];
    const fallbackDay = dailyMap.get(date);
    const segments: DailyStackedBar["segments"] = [];

    if (dayPoints.length > 0) {
      for (const bk of BACKEND_DISPLAY_ORDER) {
        const pt = dayPoints.find(p => p.backend === bk);
        if (!pt) continue;
        const val = metric === "usd" ? (pt.estimatedUsd ?? 0) : pt.turns;
        if (val > 0 || pt.turns > 0) {
          activeBackendsSet.add(bk);
          segments.push({ backend: bk, value: val, estimatedUsd: pt.estimatedUsd, turns: pt.turns });
        }
      }
    } else if (fallbackDay) {
      const val = metric === "usd" ? (fallbackDay.estimatedUsd ?? 0) : fallbackDay.turns;
      segments.push({
        backend: null,
        value: val,
        estimatedUsd: fallbackDay.estimatedUsd ?? null,
        turns: fallbackDay.turns
      });
    }

    const totalValue = segments.reduce((sum, s) => sum + s.value, 0);
    const turns = fallbackDay?.turns ?? segments.reduce((sum, s) => sum + s.turns, 0);
    const estimatedUsd =
      fallbackDay?.estimatedUsd !== undefined
        ? fallbackDay.estimatedUsd
        : segments.some(s => s.estimatedUsd !== null)
          ? segments.reduce((sum, s) => sum + (s.estimatedUsd ?? 0), 0)
          : null;

    return {
      date,
      shortLabel: date.length >= 10 ? date.slice(5) : date,
      totalValue,
      turns,
      estimatedUsd,
      segments,
      resetBackends: [...(resetByDate.get(date) ?? [])].sort(),
      capHitBackends: [...(capByDate.get(date) ?? [])].sort()
    };
  });

  const maxValue = Math.max(metric === "usd" ? 0.01 : 1, ...bars.map(b => b.totalValue));
  const activeBackends = BACKEND_DISPLAY_ORDER.filter(b => activeBackendsSet.has(b));
  return {
    metric,
    maxValue,
    bars,
    activeBackends,
    hasResetEvents: bars.some(b => b.resetBackends.length > 0),
    hasCapHits: bars.some(b => b.capHitBackends.length > 0)
  };
}

export { breakdownShareMetric, shareForItem };

function formatTurnsAndTokens(totals: UsageMetricsTotals, locale: "ja" | "en", threadCount?: number): string {
  const parts: string[] = [];
  if (threadCount !== undefined) {
    parts.push(locale === "ja" ? `${threadCount}スレッド` : `${threadCount} threads`);
  }
  parts.push(locale === "ja" ? `${totals.turns}ターン` : `${totals.turns} turns`);
  const exactSum = totalExactTokens(totals);
  if (exactSum > 0) {
    parts.push(`${formatTokenCount(exactSum)} tok`);
  } else if (totals.contextOnlyTurns > 0) {
    parts.push(locale === "ja" ? "トークン未取得" : "no tokens");
  }
  return parts.join(" · ");
}

export function buildMeceBotsRows(
  summary: UsageAnalyticsSummaryResponse,
  locale: "ja" | "en"
): BreakdownRowItem[] {
  const items = summary.attribution ?? [];
  const botItems = items.filter(i => i.kind === "bot");
  const nonBotItems = items.filter(i => i.kind === "project");

  const rows: BreakdownRowItem[] = botItems.map(item => {
    const { sharePercent, barPercent } = shareForItem(item.totals, summary.totals);
    return {
      key: `bot:${item.id ?? item.label}`,
      kind: "bot",
      id: item.id,
      label: item.label,
      sublabel: formatTurnsAndTokens(item.totals, locale, item.threadCount),
      tag: "Home+Work",
      sharePercent,
      barPercent,
      totals: item.totals,
      threadCount: item.threadCount
    };
  });

  if (nonBotItems.length > 0) {
    const merged = mergeTotals(nonBotItems.map(i => i.totals));
    const threadCount = nonBotItems.reduce((sum, i) => sum + i.threadCount, 0);
    const { sharePercent, barPercent } = shareForItem(merged, summary.totals);
    rows.push({
      key: "non-bot-total",
      kind: "non_bot_total",
      id: null,
      label: locale === "ja" ? "直接スレッド（Project あり）" : "Direct threads (with project)",
      sublabel: formatTurnsAndTokens(merged, locale, threadCount),
      tag: null,
      sharePercent,
      barPercent,
      totals: merged,
      threadCount
    });
  }

  for (const item of items.filter(i => i.kind === "unassigned")) {
    rows.push({
      key: "direct-no-project", kind: "unassigned", id: null,
      label: locale === "ja" ? "直接スレッド（Project なし）" : "Direct threads (no project)",
      sublabel: formatTurnsAndTokens(item.totals, locale, item.threadCount), tag: null,
      ...shareForItem(item.totals, summary.totals), totals: item.totals, threadCount: item.threadCount
    });
  }
  return rows;
}

export function buildProjectsRows(
  summary: UsageAnalyticsSummaryResponse,
  locale: "ja" | "en"
): BreakdownRowItem[] {
  return summary.byProject.map(project => ({
    key: JSON.stringify(["project", project.projectId]),
    kind: project.projectId === null ? "unassigned" : "project",
    id: project.projectId,
    label: project.projectId === null ? (locale === "ja" ? "Project なし" : "No project") : project.projectName,
    sublabel: formatTurnsAndTokens(project.totals, locale),
    tag: null,
    totals: project.totals,
    ...shareForItem(project.totals, summary.totals)
  }));
}

export function buildModelRows(
  summary: UsageAnalyticsSummaryResponse,
  locale: "ja" | "en"
): BreakdownRowItem[] {
  const models: readonly UsageModelBreakdown[] = summary.byModel ?? [];
  return models.map(entry => {
    const { sharePercent, barPercent } = shareForItem(entry.totals, summary.totals);
    const unpricedTag =
      entry.totals.contextOnlyTurns > 0 && entry.totals.exactTokenTurns === 0
        ? (locale === "ja" ? "トークン未取得" : "no tokens")
        : !entry.priced
          ? (locale === "ja" ? "単価未登録" : "unpriced")
          : null;
    return {
      key: `model:${entry.backend}:${entry.model ?? "unknown"}`,
      kind: "model",
      id: entry.model,
      label: entry.model ?? (locale === "ja" ? `${entry.backend}（モデル未記録）` : `${entry.backend} (unknown model)`),
      sublabel: formatTurnsAndTokens(entry.totals, locale),
      tag: unpricedTag,
      backend: entry.backend,
      sharePercent,
      barPercent,
      totals: entry.totals,
      priced: entry.priced
    };
  });
}

export function formatTotalsAmount(totals: UsageMetricsTotals): { text: string; partial: boolean } {
  const unpricedCount = totals.turns - (totals.pricedTurns ?? 0);
  const partial = unpricedCount > 0 && (totals.pricedTurns ?? 0) > 0;
  return {
    text: formatEstimatedUsd(totals.estimatedUsd, { partial }),
    partial
  };
}

export function formatUsageCoverageBadge(
  totals: UsageMetricsTotals,
  coveragePercent: number | null,
  locale: "ja" | "en"
): string {
  const unpricedModelTurns =
    totals.unpricedModelTurns ??
    Math.max(0, totals.turns - (totals.pricedTurns ?? 0) - totals.contextOnlyTurns);
  const contextOnlyTurns = totals.contextOnlyTurns;
  const L = (ja: string, en: string) => (locale === "ja" ? ja : en);
  if (coveragePercent !== null) {
    const parts = [L(`算出 ${coveragePercent}%`, `${coveragePercent}% priced`)];
    if (unpricedModelTurns > 0) {
      parts.push(L(`単価未登録 ${unpricedModelTurns}t`, `${unpricedModelTurns} unpriced model`));
    }
    if (contextOnlyTurns > 0) {
      parts.push(L(`トークン未取得 ${contextOnlyTurns}t`, `${contextOnlyTurns} no tokens`));
    }
    return parts.join(" · ");
  }
  if (unpricedModelTurns > 0 && contextOnlyTurns > 0) {
    return L(
      `単価未登録 ${unpricedModelTurns}t · トークン未取得 ${contextOnlyTurns}t`,
      `${unpricedModelTurns} unpriced model · ${contextOnlyTurns} no tokens`
    );
  }
  if (contextOnlyTurns > 0) return L("トークン未取得", "No tokens");
  if (unpricedModelTurns > 0) return L("単価未登録", "Unpriced model");
  return L("単価算出なし", "Unpriced");
}

export const DASHBOARD_THREAD_FETCH_LIMIT = 30;
export const DASHBOARD_THREAD_DISPLAY_LIMIT = 12;
export const DASHBOARD_TURN_DISPLAY_LIMIT = 20;
export const DASHBOARD_BOT_THREAD_DISPLAY_LIMIT = 10;

// Accept the optional count while supporting clients and hosts that predate it.
type CountedThreads = ThreadUsageAnalyticsListResponse & { totalCount?: number };

export function threadListCoverage(data: CountedThreads, displayLimit: number) {
  const loaded = data.items.length;
  const shown = Math.min(loaded, displayLimit);
  const reported = data.totalCount;
  const total = typeof reported === "number" && Number.isSafeInteger(reported) && reported >= loaded
    ? reported
    : null;
  return { loaded, shown, total, omitted: total === null ? null : total - shown };
}

export function threadTurnCoverage(data: ThreadUsageAnalyticsDetailResponse) {
  const loaded = data.turns.length;
  const total = data.thread?.totals.turns ?? loaded;
  const shown = Math.min(loaded, DASHBOARD_TURN_DISPLAY_LIMIT);
  return { loaded, shown, total, omitted: Math.max(0, total - shown, loaded - shown) };
}

export type DashboardLoadState = "unloaded" | "loading" | "error" | "stale" | "ready";

export function dashboardLoadState(query: { data?: unknown; isError: boolean; isFetching: boolean }): DashboardLoadState {
  if (query.isError) return query.data === undefined ? "error" : "stale";
  if (query.data !== undefined) return "ready";
  return query.isFetching ? "loading" : "unloaded";
}

export function buildNeutralJsonSnapshot(summary: UsageAnalyticsSummaryResponse): string {
  return JSON.stringify(buildNeutralTelemetryJson(summary), null, 2);
}

export function buildDetailedJsonSnapshot(
  summary: UsageAnalyticsSummaryResponse,
  bots: { data?: BotUsageAnalyticsResponse; isError: boolean; isFetching: boolean },
  threads: { data?: CountedThreads; isError: boolean; isFetching: boolean },
  summaryState: DashboardLoadState
): string {
  return JSON.stringify({
    coverage: {
      summary: summaryState,
      bots: { state: dashboardLoadState(bots), exported: bots.data?.items.length ?? 0 },
      threads: {
        state: dashboardLoadState(threads),
        ...(threads.data ? threadListCoverage(threads.data, threads.data.items.length) : {
          loaded: 0, shown: 0, total: null, omitted: null
        }),
        exported: threads.data?.items.length ?? 0
      },
      turnDetailsIncluded: false
    },
    summary,
    bots: bots.data?.items ?? [],
    threads: threads.data?.items ?? []
  }, null, 2);
}
