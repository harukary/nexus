import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronDown, ChevronRight, Copy, RefreshCw } from "lucide-react";
import { BACKEND_DISPLAY_ORDER, BACKEND_LABELS, type BackendKind } from "@nexus/client/types";
import {
  contextPeakPercent,
  formatCacheHitRate,
  formatEstimatedUsd,
  formatGapDuration,
  formatTokenCount,
  pricingCoveragePercent,
  totalExactTokens,
  type BotUsageAnalyticsItem,
  type ThreadUsageAnalyticsItem,
  type ThreadUsageAnalyticsQuery,
  type ThreadUsageTurnItem,
  type UsageAnalyticsQuery,
  type UsageAnalyticsRange,
  type UsageAnalyticsSummaryResponse,
  type UsageAnalyticsThreadSort,
  type UsageCacheGapBucket,
  type UsageCacheGapBucketKey,
  type UsageDailyPoint,
  type UsageMetricsTotals,
  type UsageQuotaHistoryBackend
} from "@nexus/client/usageAnalytics";
import { unwrap, type HostStatus } from "../shared/bridge";
import { BackendIcon } from "./BackendIcon";
import { hostKey } from "./Navigation";
import { QuotaHistory } from "./AnalyticsView";
import { SkillUsageView } from "./SkillUsageView";

export type UsageAnalyticsSubView = "overview" | "bots" | "threads" | "skills";
export type UsageAnalyticsBackendFilter = "all" | BackendKind;

type Props = {
  host: HostStatus;
  openThread: (id: string) => void;
  initialSubView?: UsageAnalyticsSubView;
  initialSelectedThreadId?: string | null;
};

export const ANALYTICS_RANGES: readonly [UsageAnalyticsRange, string][] = [
  ["24h", "Today"],
  ["7d", "7d"],
  ["30d", "30d"],
  ["all", "All"]
];

export const ANALYTICS_BACKENDS: readonly [UsageAnalyticsBackendFilter, string][] = [
  ["all", "All"],
  ["claude", "Claude"],
  ["codex", "Codex"],
  ["antigravity", "Antigravity"],
  ["opencode", "OpenCode"]
];

export const ANALYTICS_SUBVIEWS: readonly [UsageAnalyticsSubView, string][] = [
  ["overview", "Overview"],
  ["bots", "Bots"],
  ["threads", "Threads"],
  ["skills", "Skills"]
];

export const ANALYTICS_THREAD_SORTS: readonly [UsageAnalyticsThreadSort, string][] = [
  ["cost", "API Est. ($)"],
  ["weighted", "Weighted"],
  ["cache_write", "Cache Write"],
  ["cache_read", "Cache Read"],
  ["context_load", "Context Load"],
  ["turns", "Turns"],
  ["recent", "Recent"]
];

const CACHE_GAP_ORDER: readonly [UsageCacheGapBucketKey, string][] = [
  ["first_turn", "First turn"],
  ["within_5m", "<5m"],
  ["5m_to_1h", "5m–1h"],
  ["over_1h", ">1h"]
];

const ORIGIN_LABELS: Record<string, string> = {
  human: "Human",
  cron: "Cron",
  system: "System",
  task: "Task",
  goal: "Goal",
  bot: "Bot",
  unknown: "Unknown"
};

export function isUnsupportedAnalyticsError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const kind = "kind" in error ? (error as { kind?: unknown }).kind : undefined;
  const statusCode = "statusCode" in error ? (error as { statusCode?: unknown }).statusCode : undefined;
  return kind === "not_found" || kind === "unsupported" || statusCode === 404 || statusCode === 501;
}

export function buildAnalyticsQuery(
  range: UsageAnalyticsRange,
  backend: UsageAnalyticsBackendFilter
): UsageAnalyticsQuery {
  return backend === "all" ? { range } : { range, backend };
}

export function buildThreadAnalyticsQuery(
  range: UsageAnalyticsRange,
  backend: UsageAnalyticsBackendFilter,
  sort: UsageAnalyticsThreadSort,
  limit = 50
): ThreadUsageAnalyticsQuery {
  return { ...buildAnalyticsQuery(range, backend), sort, limit };
}

export function isContextOnlyTotals(totals: UsageMetricsTotals): boolean {
  return totals.exactTokenTurns === 0 && totals.contextOnlyTurns > 0;
}

export function formatPrimaryLoad(totals: UsageMetricsTotals): {
  label: string;
  value: string;
  contextOnly: boolean;
} {
  if (totals.turns === 0) {
    return { label: "Weighted load", value: "—", contextOnly: false };
  }
  if (isContextOnlyTotals(totals)) {
    return {
      label: "Context load",
      value: formatTokenCount(totals.sumStepContext),
      contextOnly: true
    };
  }
  return {
    label: "Weighted load",
    value: formatTokenCount(totals.weightedTokens),
    contextOnly: false
  };
}

export function formatTurnsComposition(totals: UsageMetricsTotals): string {
  if (totals.turns === 0) return "No turns in range";
  if (totals.exactTokenTurns > 0 && totals.contextOnlyTurns > 0) {
    return `${totals.exactTokenTurns} exact · ${totals.contextOnlyTurns} context-only`;
  }
  if (totals.contextOnlyTurns > 0) {
    return `${totals.contextOnlyTurns} context-only`;
  }
  return totals.stepCount > 0
    ? `${totals.exactTokenTurns} exact · ${totals.stepCount} steps`
    : `${totals.exactTokenTurns} exact`;
}

export function formatCacheWriteSplit(totals: UsageMetricsTotals): string {
  if (totals.exactTokenTurns === 0) return "No exact cache telemetry";
  const parts = [
    `5m ${formatTokenCount(totals.cacheWrite5mTokens)}`,
    `1h ${formatTokenCount(totals.cacheWrite1hTokens)}`
  ];
  if (totals.cacheWriteOtherTokens > 0) {
    parts.push(`other ${formatTokenCount(totals.cacheWriteOtherTokens)}`);
  }
  return parts.join(" · ");
}

export function formatOriginLabel(origin: string | null | undefined): string {
  if (!origin) return "Unknown";
  const key = origin.trim().toLowerCase();
  if (ORIGIN_LABELS[key]) return ORIGIN_LABELS[key];
  const cleaned = key.replaceAll("_", " ");
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

export function formatPeakContextPercent(
  peak: number | null | undefined,
  windowSize: number | null | undefined
): string {
  const pct = contextPeakPercent(peak, windowSize);
  return pct === null ? "—" : `${pct}%`;
}

export function orderCacheGapBuckets(buckets: readonly UsageCacheGapBucket[]): Array<{
  key: UsageCacheGapBucketKey;
  label: string;
  bucket: UsageCacheGapBucket;
  sharePercent: number;
}> {
  const byKey = new Map<UsageCacheGapBucketKey, UsageCacheGapBucket>();
  for (const item of buckets) byKey.set(item.bucket, item);
  const rows = CACHE_GAP_ORDER.map(([key, label]) => {
    const bucket: UsageCacheGapBucket = byKey.get(key) ?? {
      bucket: key,
      turns: 0,
      uncachedInputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheWrite5mTokens: 0,
      cacheWrite1hTokens: 0,
      outputTokens: 0,
      cacheHitRate: null,
      avgCacheWritePerTurn: null
    };
    return { key, label, bucket };
  });
  const maxTurns = Math.max(1, ...rows.map(row => row.bucket.turns));
  return rows.map(row => ({
    ...row,
    sharePercent: row.bucket.turns > 0 ? Math.max(4, Math.round((row.bucket.turns / maxTurns) * 100)) : 0
  }));
}

export function normalizeDailySeries(daily: readonly UsageDailyPoint[]): {
  metric: "weighted" | "context" | "turns";
  metricLabel: string;
  maxValue: number;
  points: Array<{
    date: string;
    shortDate: string;
    value: number;
    percent: number;
    point: UsageDailyPoint;
  }>;
} {
  const hasWeighted = daily.some(d => d.exactTokenTurns > 0 && d.weightedTokens > 0);
  const hasContext = !hasWeighted && daily.some(d => d.contextOnlyTurns > 0 && d.sumStepContext > 0);
  const metric = hasWeighted ? "weighted" : hasContext ? "context" : "turns";
  const metricLabel =
    metric === "weighted" ? "Weighted tokens" : metric === "context" ? "Context load" : "Turns";
  const rawValues = daily.map(d =>
    metric === "weighted" ? d.weightedTokens : metric === "context" ? d.sumStepContext : d.turns
  );
  const maxValue = Math.max(1, ...rawValues);
  const points = daily.map((point, index) => {
    const value = rawValues[index] ?? 0;
    return {
      date: point.date,
      shortDate: point.date.length >= 10 ? point.date.slice(5) : point.date,
      value,
      percent: value > 0 ? Math.max(6, Math.round((value / maxValue) * 100)) : 0,
      point
    };
  });
  return { metric, metricLabel, maxValue, points };
}

export function isOverOneHourGap(seconds: number | null | undefined): boolean {
  return seconds !== null && seconds !== undefined && Number.isFinite(seconds) && seconds >= 3600;
}

function formatTurnTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function loadScoreForBar(totals: UsageMetricsTotals): number {
  if (totals.estimatedUsd !== null && totals.estimatedUsd !== undefined && totals.estimatedUsd > 0) {
    return totals.estimatedUsd;
  }
  if (totals.exactTokenTurns > 0 && totals.weightedTokens !== null) return totals.weightedTokens;
  if (totals.sumStepContext > 0) return totals.sumStepContext;
  return totals.turns;
}

function formatAmountWithCoverage(totals: UsageMetricsTotals): string {
  const unpriced = (totals.unpricedModelTurns ?? Math.max(0, totals.turns - (totals.pricedTurns ?? 0) - totals.contextOnlyTurns)) + totals.contextOnlyTurns;
  const partial = unpriced > 0 && (totals.pricedTurns ?? 0) > 0;
  return formatEstimatedUsd(totals.estimatedUsd, { partial });
}

function formatCoverageSubtext(totals: UsageMetricsTotals): string {
  const coverage = pricingCoveragePercent(totals);
  const unpricedModelTurns =
    totals.unpricedModelTurns ??
    Math.max(0, totals.turns - (totals.pricedTurns ?? 0) - totals.contextOnlyTurns);
  const contextOnlyTurns = totals.contextOnlyTurns;
  if (coverage !== null) {
    const parts = [`${coverage}% priced`];
    if (unpricedModelTurns > 0) parts.push(`${unpricedModelTurns} unpriced model`);
    if (contextOnlyTurns > 0) parts.push(`${contextOnlyTurns} no tokens`);
    return parts.join(" · ");
  }
  if (unpricedModelTurns > 0 && contextOnlyTurns > 0) {
    return `${unpricedModelTurns} unpriced model · ${contextOnlyTurns} no tokens`;
  }
  if (contextOnlyTurns > 0) return "No tokens (context-only)";
  if (unpricedModelTurns > 0) return "Unpriced model";
  return totals.turns === 0 ? "No turns in range" : "Unpriced";
}

function summarizeQuotaForBackend(
  quotaHistory: readonly UsageQuotaHistoryBackend[] | undefined,
  backend: BackendKind
): string {
  const entry = quotaHistory?.find(item => item.backend === backend);
  if (!entry || entry.windows.length === 0) return "No quota history";
  const weekly =
    entry.windows.find(w => w.durationMinutes !== null && w.durationMinutes >= 7 * 1440) ??
    entry.windows.find(w => /week|7d/i.test(w.label)) ??
    entry.windows[0]!;
  const parts: string[] = [];
  const label = weekly.durationMinutes !== null && weekly.durationMinutes >= 7 * 1440 ? "Wk" : weekly.label;
  if (weekly.consumedDeltaPercent !== null && weekly.consumedDeltaPercent > 0) {
    parts.push(`${label} +${Math.round(weekly.consumedDeltaPercent)}%`);
  } else if (weekly.latestUsedPercent !== null) {
    parts.push(`${label} ${Math.round(weekly.latestUsedPercent)}%`);
  }
  const caps = weekly.capHitCount;
  if (caps > 0) parts.push(`100% observed ${caps}x`);
  return parts.length > 0 ? parts.join(" · ") : "Recording quota";
}

function KpiStrip({ totals, pricingVersion }: { totals: UsageMetricsTotals; pricingVersion?: string }) {
  const amountText = formatAmountWithCoverage(totals);
  const coverageSub = formatCoverageSubtext(totals);
  const outputSub =
    totals.exactTokenTurns === 0
      ? "No exact token telemetry"
      : totals.reasoningTokens > 0
        ? `incl. ${formatTokenCount(totals.reasoningTokens)} reasoning`
        : `${formatTokenCount(totals.uncachedInputTokens)} uncached in`;

  return (
    <section className="usage-analytics-kpi-grid" aria-label="Usage analytics summary">
      <div className="usage-analytics-kpi" title={pricingVersion ? `Pricing table: ${pricingVersion}` : undefined}>
        <span className="ui-kv-label">API Equivalent (Est.)</span>
        <strong className="usage-analytics-kpi-value">{amountText}</strong>
        <span className="meta">{coverageSub}</span>
      </div>
      <div className="usage-analytics-kpi">
        <span className="ui-kv-label">Cache hit rate</span>
        <strong className="usage-analytics-kpi-value">{formatCacheHitRate(totals.cacheHitRate)}</strong>
        <span className="meta">
          {formatTokenCount(totals.cacheReadTokens)} read · &gt;1h: {totals.over1hTurns}t
        </span>
      </div>
      <div className="usage-analytics-kpi">
        <span className="ui-kv-label">Cache write</span>
        <strong className="usage-analytics-kpi-value">
          {totals.exactTokenTurns > 0 ? formatTokenCount(totals.cacheWriteTokens) : "—"}
        </strong>
        <span className="meta">{formatCacheWriteSplit(totals)}</span>
      </div>
      <div className="usage-analytics-kpi">
        <span className="ui-kv-label">Output</span>
        <strong className="usage-analytics-kpi-value">
          {totals.exactTokenTurns > 0 ? formatTokenCount(totals.outputTokens) : "—"}
        </strong>
        <span className="meta">{outputSub}</span>
      </div>
      <div className="usage-analytics-kpi">
        <span className="ui-kv-label">Turns</span>
        <strong className="usage-analytics-kpi-value">{totals.turns}</strong>
        <span className="meta">{formatTurnsComposition(totals)}</span>
      </div>
    </section>
  );
}

function OverviewView({ summary, openThread }: { summary: UsageAnalyticsSummaryResponse; openThread: Props["openThread"] }) {
  const gapRows = orderCacheGapBuckets(summary.cacheGapBuckets);
  const daily = normalizeDailySeries(summary.daily);
  const attribution = summary.attribution ?? [];
  const byModel = summary.byModel ?? [];
  const maxAttr = Math.max(1, ...attribution.map(item => loadScoreForBar(item.totals)));
  const maxModel = Math.max(1, ...byModel.map(item => loadScoreForBar(item.totals)));
  const maxProject = Math.max(1, ...summary.byProject.map(item => loadScoreForBar(item.totals)));

  // Daily stacked by backend (USD when available, otherwise fallback to daily metric)
  const dailyByBackend = summary.dailyByBackend ?? [];
  const useUsdDaily = dailyByBackend.some(p => (p.estimatedUsd ?? 0) > 0);
  const resetDates = new Set<string>();
  const capHitDates = new Set<string>();
  for (const b of summary.quotaHistory ?? []) {
    for (const w of b.windows) {
      const isWeekly = (w.durationMinutes !== null && w.durationMinutes >= 7 * 1440) || /week|7d/i.test(w.label);
      if (isWeekly) {
        for (const ts of w.resetEvents) resetDates.add(ts.slice(0, 10));
      }
      for (const day of w.capHitDates) capHitDates.add(day);
    }
  }
  const activeBackends = BACKEND_DISPLAY_ORDER.filter(bk => dailyByBackend.some(p => p.backend === bk));
  const dailyStackedPoints = daily.points.map(entry => {
    const segs = BACKEND_DISPLAY_ORDER.map(bk => {
      const pt = dailyByBackend.find(p => p.date === entry.date && p.backend === bk);
      if (!pt) return null;
      const val = useUsdDaily ? (pt.estimatedUsd ?? 0) : pt.turns;
      return val > 0 ? { backend: bk, value: val, estimatedUsd: pt.estimatedUsd, turns: pt.turns } : null;
    }).filter((x): x is { backend: BackendKind; value: number; estimatedUsd: number | null; turns: number } => x !== null);
    const total = segs.reduce((sum, s) => sum + s.value, 0);
    return {
      ...entry,
      segs,
      stackedTotal: total,
      hasReset: resetDates.has(entry.date),
      hasCapHit: capHitDates.has(entry.date)
    };
  });
  const maxStacked = Math.max(useUsdDaily ? 0.01 : 1, ...dailyStackedPoints.map(p => p.stackedTotal));
  const labelStride =
    dailyStackedPoints.length > 14 ? Math.ceil(dailyStackedPoints.length / 7) : dailyStackedPoints.length > 7 ? 2 : 1;

  if (summary.totals.turns === 0 && !summary.quotaHistory?.length) {
    return (
      <section className="ui-card">
        <div className="ui-empty">No usage turns recorded for this filter.</div>
      </section>
    );
  }

  return (
    <div className="usage-analytics-stack">
      <div className="usage-analytics-grid">
        {/* By Provider ($ API eq. + Account Quota %) */}
        <section className="ui-card">
          <div className="ui-card-header">
            <h3>By provider</h3>
            <span className="meta">$ Nexus est. / % Account quota</span>
          </div>
          <div className="ui-card-body is-flush">
            {summary.byBackend.length ? (
              <div className="ui-list">
                {summary.byBackend.map(item => {
                  const load = formatPrimaryLoad(item.totals);
                  const peak = formatPeakContextPercent(item.totals.peakContextUsed, item.totals.contextWindow);
                  const quotaLine = summarizeQuotaForBackend(summary.quotaHistory, item.backend);
                  const amount = formatAmountWithCoverage(item.totals);
                  return (
                    <div className="ui-list-row" key={item.backend}>
                      <div className="ui-list-row-main">
                        <div className="ui-list-row-title">
                          <BackendIcon backend={item.backend} size={14} />
                          <span>{BACKEND_LABELS[item.backend]?.full ?? item.backend}</span>
                          {load.contextOnly && <span className="ui-badge">No tokens</span>}
                        </div>
                        <div className="ui-list-row-meta">
                          {load.contextOnly
                            ? `Context load ${load.value} · Peak ${peak} · ${item.totals.turns} turns`
                            : `${formatTokenCount(totalExactTokens(item.totals))} tok · Hit ${formatCacheHitRate(item.totals.cacheHitRate)} · ${item.totals.turns} turns`}
                        </div>
                      </div>
                      <div className="usage-analytics-row-stat">
                        <strong>{amount}</strong>
                        <span className="meta">{quotaLine}</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="ui-empty">No provider data</div>
            )}
          </div>
          {summary.quotaHistory?.map(history => (
            <div className="ui-card-body" key={history.backend}>
              <strong>{BACKEND_LABELS[history.backend].full}</strong>
              <QuotaHistory history={history} openThread={openThread} />
            </div>
          ))}
        </section>

        {/* Daily stacked trend + reset & cap markers */}
        <section className="ui-card">
          <div className="ui-card-header">
            <h3>Daily trend</h3>
            <span className="meta">{useUsdDaily ? "API Est. ($) by provider" : daily.metricLabel}</span>
          </div>
          <div className="ui-card-body">
            {dailyStackedPoints.length ? (
              <>
                <div className="usage-analytics-daily-chart" role="img" aria-label={`Daily ${useUsdDaily ? "API equivalent USD" : daily.metricLabel}`}>
                  {dailyStackedPoints.map((entry, idx) => {
                    const showTick = idx === 0 || idx === dailyStackedPoints.length - 1 || idx % labelStride === 0;
                    const tooltip = [
                      entry.date,
                      entry.point.estimatedUsd !== null && entry.point.estimatedUsd !== undefined
                        ? formatEstimatedUsd(entry.point.estimatedUsd)
                        : null,
                      `${entry.point.turns} turns`,
                      entry.hasReset ? "Weekly reset observed" : null,
                      entry.hasCapHit ? "100% observed (≥99.5%)" : null
                    ]
                      .filter(Boolean)
                      .join(" · ");
                    return (
                      <div
                        className={`usage-analytics-daily-col ${entry.hasReset ? "has-reset" : ""}`}
                        key={entry.date}
                        title={tooltip}
                      >
                        {entry.hasCapHit && <span className="usage-analytics-daily-cap" title="100% observed (≥99.5%)" />}
                        <div className="usage-analytics-daily-track">
                          {entry.segs.length > 0 ? (
                            entry.segs.map(seg => (
                              <div
                                key={`${entry.date}:${seg.backend}`}
                                className={`usage-analytics-daily-bar is-${seg.backend}`}
                                style={{ height: `${Math.max(4, Math.round((seg.value / maxStacked) * 100))}%` }}
                              />
                            ))
                          ) : (
                            <div className="usage-analytics-daily-bar" style={{ height: `${entry.percent}%` }} />
                          )}
                        </div>
                        <span className="usage-analytics-daily-tick">{showTick ? entry.shortDate : ""}</span>
                      </div>
                    );
                  })}
                </div>
                {activeBackends.length > 0 && (
                  <div className="usage-analytics-daily-legend">
                    {activeBackends.map(bk => (
                      <span className="usage-analytics-daily-legend-item" key={bk}>
                        <span className={`usage-analytics-swatch is-${bk}`} />
                        {BACKEND_LABELS[bk]?.short ?? bk}
                      </span>
                    ))}
                    {resetDates.size > 0 && <span className="usage-analytics-daily-legend-item">┆ Weekly reset</span>}
                    {capHitDates.size > 0 && (
                      <span className="usage-analytics-daily-legend-item">
                        <span className="usage-analytics-daily-cap" style={{ marginBottom: 0 }} />
                        100% observed (≥99.5%)
                      </span>
                    )}
                  </div>
                )}
              </>
            ) : (
              <div className="ui-empty">No daily data</div>
            )}
          </div>
        </section>

        {/* MECE Attribution (Bots Home+Work merged / non-Bot Projects / No project) */}
        <section className="ui-card">
          <div className="ui-card-header">
            <h3>Attribution (MECE)</h3>
            <span className="meta">Bots combined · Non-Bot projects</span>
          </div>
          <div className="ui-card-body is-flush">
            {attribution.length ? (
              <div className="ui-list">
                {attribution.map(item => {
                  const pct = Math.max(4, Math.round((loadScoreForBar(item.totals) / maxAttr) * 100));
                  const amount = formatAmountWithCoverage(item.totals);
                  return (
                    <div className="usage-analytics-breakdown-row" key={`${item.kind}:${item.id ?? "none"}`}>
                      <div className="usage-analytics-breakdown-top">
                        <span className="usage-analytics-breakdown-name">
                          <strong title={item.label}>{item.label}</strong>
                          {item.kind === "bot" && <span className="ui-badge">Bot · Home+Work</span>}
                          {item.kind === "unassigned" && <span className="ui-badge">No project</span>}
                        </span>
                        <span className="usage-analytics-metrics-inline">
                          <span>{amount}</span>
                          <span className="meta">{item.totals.turns}t</span>
                        </span>
                      </div>
                      <div className="usage-analytics-bar-track">
                        <div className="usage-analytics-bar-fill" style={{ width: `${pct}%` }} />
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : summary.byProject.length ? (
              <div className="ui-list">
                {summary.byProject.map(item => {
                  const load = formatPrimaryLoad(item.totals);
                  const pct = Math.max(4, Math.round((loadScoreForBar(item.totals) / maxProject) * 100));
                  return (
                    <div className="usage-analytics-breakdown-row" key={item.projectId ?? "__unassigned__"}>
                      <div className="usage-analytics-breakdown-top">
                        <span className="usage-analytics-breakdown-name">
                          <strong title={item.projectName}>{item.projectName || "Unassigned"}</strong>
                        </span>
                        <span className="usage-analytics-metrics-inline">
                          <span>{load.value}</span>
                          <span className="meta">{item.totals.turns}t</span>
                        </span>
                      </div>
                      <div className="usage-analytics-bar-track">
                        <div className="usage-analytics-bar-fill" style={{ width: `${pct}%` }} />
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="ui-empty">No attribution data</div>
            )}
          </div>
        </section>

        {/* By Model */}
        <section className="ui-card">
          <div className="ui-card-header">
            <h3>By model</h3>
            <span className="ui-badge">{byModel.length}</span>
          </div>
          <div className="ui-card-body is-flush">
            {byModel.length ? (
              <div className="ui-list">
                {byModel.map(item => {
                  const pct = Math.max(4, Math.round((loadScoreForBar(item.totals) / maxModel) * 100));
                  const isContextOnly = item.totals.exactTokenTurns === 0 && item.totals.contextOnlyTurns > 0;
                  return (
                    <div className="usage-analytics-breakdown-row" key={`${item.backend}:${item.model ?? "unknown"}`}>
                      <div className="usage-analytics-breakdown-top">
                        <span className="usage-analytics-breakdown-name">
                          <BackendIcon backend={item.backend} size={13} />
                          <strong title={item.model ?? undefined}>{item.model ?? `${item.backend} (unknown)`}</strong>
                          {isContextOnly ? (
                            <span className="ui-badge">No tokens</span>
                          ) : !item.priced ? (
                            <span className="ui-badge">Unpriced</span>
                          ) : null}
                        </span>
                        <span className="usage-analytics-metrics-inline">
                          <span>{formatAmountWithCoverage(item.totals)}</span>
                          <span className="meta">{item.totals.turns}t</span>
                        </span>
                      </div>
                      <div className="usage-analytics-bar-track">
                        <div className="usage-analytics-bar-fill" style={{ width: `${pct}%` }} />
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="ui-empty">No model data</div>
            )}
          </div>
        </section>
      </div>

      {/* Turn gap × cache write primary table (neutral) */}
      <section className="ui-card">
        <div className="ui-card-header">
          <div className="ui-card-header-main">
            <h3>Turn gap × cache reuse</h3>
          </div>
          <span className="meta">
            {summary.pricingVersion ? `Pricing ${summary.pricingVersion}` : "Primary turn metrics"}
          </span>
        </div>
        <div className="ui-card-body is-flush">
          <div className="usage-analytics-gap-table">
            <div className="usage-analytics-gap-head">
              <span>Gap</span>
              <span>Volume</span>
              <span className="is-num">Turns</span>
              <span className="is-num">Hit rate</span>
              <span className="is-num">Avg write / turn</span>
            </div>
            {gapRows.map(row => (
              <div className="usage-analytics-gap-row" key={row.key}>
                <span>
                  <span className="ui-badge">{row.label}</span>
                </span>
                <div className="usage-analytics-bar-track" title={`${row.bucket.turns} turns`}>
                  <div className="usage-analytics-bar-fill" style={{ width: `${row.sharePercent}%` }} />
                </div>
                <span className="is-num">{row.bucket.turns}</span>
                <span className="is-num">{formatCacheHitRate(row.bucket.cacheHitRate)}</span>
                <span className="is-num">{formatTokenCount(row.bucket.avgCacheWritePerTurn)}</span>
              </div>
            ))}
          </div>
        </div>
      </section>
    </div>
  );
}

function BotCard({
  bot,
  openThread
}: {
  bot: BotUsageAnalyticsItem;
  openThread: (id: string) => void;
}) {
  const amount = formatAmountWithCoverage(bot.totals);
  return (
    <section className="ui-card">
      <div className="ui-card-header">
        <div className="ui-card-header-main">
          <h3>{bot.name}</h3>
          <span className="meta">@{bot.slug}</span>
          <span className="ui-badge">Home + Work</span>
          {bot.isLeader && <span className="ui-badge">Leader</span>}
        </div>
        <span className="ui-badge">{bot.wakeCount} wakes</span>
      </div>
      <div className="ui-card-body">
        <div className="ui-kv-grid">
          <div className="ui-kv-item">
            <span className="ui-kv-label">API Equivalent (Est.)</span>
            <span className="ui-kv-value">{amount}</span>
          </div>
          <div className="ui-kv-item">
            <span className="ui-kv-label">Turns</span>
            <span className="ui-kv-value">{bot.totals.turns}</span>
          </div>
          <div className="ui-kv-item">
            <span className="ui-kv-label">Cache hit rate</span>
            <span className="ui-kv-value">{formatCacheHitRate(bot.totals.cacheHitRate)}</span>
          </div>
          <div className="ui-kv-item">
            <span className="ui-kv-label">Cache write</span>
            <span className="ui-kv-value">
              {bot.totals.exactTokenTurns > 0 ? formatTokenCount(bot.totals.cacheWriteTokens) : "—"}
            </span>
          </div>
          <div className="ui-kv-item">
            <span className="ui-kv-label">&gt;1h gap turns</span>
            <span className="ui-kv-value">{bot.totals.over1hTurns}</span>
          </div>
        </div>

        {bot.threads.length > 0 && (
          <div className="usage-analytics-bot-threads">
            <div className="usage-analytics-subheading">Threads ({bot.threads.length})</div>
            <div className="ui-list">
              {bot.threads.map(thread => (
                <div className="ui-list-row" key={thread.conversationId}>
                  <div className="ui-list-row-main">
                    <div className="ui-list-row-title">
                      <span>{thread.title || "Untitled thread"}</span>
                      {thread.botRole && <span className="ui-badge">{thread.botRole}</span>}
                      <span className="usage-analytics-icons">
                        {thread.backends.map(b => (
                          <BackendIcon key={b} backend={b} size={13} />
                        ))}
                      </span>
                    </div>
                    <div className="ui-list-row-meta">
                      {formatAmountWithCoverage(thread.totals)} · {thread.totals.turns} turns · Hit{" "}
                      {formatCacheHitRate(thread.totals.cacheHitRate)}
                    </div>
                  </div>
                  <div className="ui-list-row-actions">
                    <button className="secondary" onClick={() => openThread(thread.conversationId)}>
                      Open thread
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

function ThreadDrilldown({
  host,
  threadId,
  range,
  backend,
  openThread
}: {
  host: HostStatus;
  threadId: string;
  range: UsageAnalyticsRange;
  backend: UsageAnalyticsBackendFilter;
  openThread: (id: string) => void;
}) {
  const prefix = hostKey(host);
  const query = buildAnalyticsQuery(range, backend);
  const detail = useQuery({
    queryKey: [...prefix, "usage-analytics", "thread-detail", threadId, range, backend],
    enabled: host.state === "connected",
    retry: false,
    staleTime: 30_000,
    queryFn: () => window.nexus.call(host.serverId, "getThreadUsageAnalytics", threadId, query).then(unwrap)
  });

  if (detail.isLoading && !detail.data) {
    return <div className="usage-analytics-drilldown meta">Loading turn breakdown…</div>;
  }
  if (detail.isError && !detail.data) {
    return (
      <div className="usage-analytics-drilldown">
        <p className="error">Turn breakdown unavailable.</p>
        <button className="secondary" onClick={() => void detail.refetch()}>
          Retry
        </button>
      </div>
    );
  }

  const turns = detail.data?.turns ?? [];
  const summaryThread = detail.data?.thread;

  return (
    <div className="usage-analytics-drilldown" aria-label="Turn-by-turn breakdown">
      <div className="usage-analytics-drilldown-head">
        <span className="meta">
          {turns.length} turn{turns.length === 1 ? "" : "s"}
          {summaryThread?.models.length ? ` · ${summaryThread.models.join(", ")}` : ""}
          {summaryThread ? ` · ${summaryThread.totals.toolCalls} tool calls` : ""}
        </span>
        <button className="secondary" onClick={() => openThread(threadId)}>
          Open thread
        </button>
      </div>
      {turns.length === 0 ? (
        <p className="meta">No turns recorded in this window.</p>
      ) : (
        <div className="usage-analytics-turns-scroll">
          <div className="usage-analytics-turns-table">
            <div className="usage-analytics-turns-head">
              <span>Time</span>
              <span>Gap</span>
              <span>Origin</span>
              <span>Model</span>
              <span className="is-num">API Est.</span>
              <span className="is-num">Hit rate</span>
              <span className="is-num">Cache write</span>
              <span className="is-num">Peak ctx</span>
            </div>
            {turns.map((turn: ThreadUsageTurnItem) => {
              const isCtxOnly = turn.tokenMetricsKind === "context_only";
              const origin = turn.causalOrigin ?? turn.inputOrigin;
              const peakPct = formatPeakContextPercent(turn.peakContextUsed, turn.contextWindow);
              return (
                <div
                  className="usage-analytics-turn-row"
                  key={`${turn.backend}:${turn.backendSessionId}:${turn.turnId}`}
                >
                  <span className="meta" title={turn.startedAt}>
                    {formatTurnTime(turn.startedAt)}
                  </span>
                  <span>
                    <span className="ui-badge">
                      {turn.prevTurnGapSec === null ? "First" : formatGapDuration(turn.prevTurnGapSec)}
                    </span>
                  </span>
                  <span className="meta">{formatOriginLabel(origin)}</span>
                  <span className="usage-analytics-turn-model" title={turn.model ?? undefined}>
                    <BackendIcon backend={turn.backend} size={12} />
                    <span>{turn.model ?? "—"}</span>
                    {isCtxOnly && <span className="ui-badge">No tokens</span>}
                  </span>
                  <span className="is-num">{formatEstimatedUsd(turn.estimatedUsd)}</span>
                  <span className="is-num">{isCtxOnly ? "—" : formatCacheHitRate(turn.cacheHitRate)}</span>
                  <span className="is-num">
                    {isCtxOnly ? `Ctx ${formatTokenCount(turn.sumStepContext)}` : formatTokenCount(turn.cacheWriteTokens)}
                  </span>
                  <span className="is-num">{peakPct}</span>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

function ThreadRow({
  host,
  item,
  selected,
  onToggle,
  range,
  backend,
  openThread
}: {
  host: HostStatus;
  item: ThreadUsageAnalyticsItem;
  selected: boolean;
  onToggle: () => void;
  range: UsageAnalyticsRange;
  backend: UsageAnalyticsBackendFilter;
  openThread: (id: string) => void;
}) {
  const load = formatPrimaryLoad(item.totals);
  const peak = formatPeakContextPercent(item.totals.peakContextUsed, item.totals.contextWindow);
  return (
    <div className={`usage-analytics-thread-entry ${selected ? "is-expanded" : ""}`}>
      <div className="usage-analytics-thread-row">
        <button
          type="button"
          className="usage-analytics-thread-toggle"
          aria-expanded={selected}
          onClick={onToggle}
        >
          {selected ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          <div className="usage-analytics-thread-main">
            <div className="ui-list-row-title">
              <span>{item.title || "Untitled thread"}</span>
              {item.projectName && <span className="ui-badge">{item.projectName}</span>}
              {item.botName && (
                <span className="ui-badge">
                  {item.botName}
                  {item.botRole ? ` · ${item.botRole}` : ""}
                </span>
              )}
              {load.contextOnly && <span className="ui-badge">Context-only</span>}
              <span className="usage-analytics-icons">
                {item.backends.map(b => (
                  <BackendIcon key={b} backend={b} size={13} />
                ))}
              </span>
            </div>
            <div className="usage-analytics-thread-metrics">
              <span>
                API Est. <strong>{formatAmountWithCoverage(item.totals)}</strong>
              </span>
              <span>{item.totals.turns} turns</span>
              <span>Hit {formatCacheHitRate(item.totals.cacheHitRate)}</span>
              <span>
                Write {item.totals.exactTokenTurns > 0 ? formatTokenCount(item.totals.cacheWriteTokens) : "—"}
              </span>
              <span>Peak {peak}</span>
            </div>
          </div>
        </button>
        <div className="ui-list-row-actions">
          <button className="secondary" onClick={() => openThread(item.conversationId)}>
            Open thread
          </button>
        </div>
      </div>
      {selected && (
        <ThreadDrilldown
          host={host}
          threadId={item.conversationId}
          range={range}
          backend={backend}
          openThread={openThread}
        />
      )}
    </div>
  );
}

export function UsageAnalyticsPane({
  host,
  openThread,
  initialSubView = "overview",
  initialSelectedThreadId = null
}: Props) {
  const prefix = hostKey(host);
  const queryClient = useQueryClient();
  const [range, setRange] = useState<UsageAnalyticsRange>("7d");
  const [backend, setBackend] = useState<UsageAnalyticsBackendFilter>("all");
  const [subView, setSubView] = useState<UsageAnalyticsSubView>(initialSubView);
  const [threadSort, setThreadSort] = useState<UsageAnalyticsThreadSort>("cost");
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(initialSelectedThreadId);
  const [copiedJson, setCopiedJson] = useState(false);

  const query = buildAnalyticsQuery(range, backend);
  const threadQuery = buildThreadAnalyticsQuery(range, backend, threadSort);

  const summary = useQuery({
    queryKey: [...prefix, "usage-analytics", "summary", range, backend],
    enabled: host.state === "connected",
    retry: false,
    staleTime: 30_000,
    queryFn: () => window.nexus.call(host.serverId, "getUsageAnalyticsSummary", query).then(unwrap)
  });

  const unsupportedSummary = isUnsupportedAnalyticsError(summary.error);

  const bots = useQuery({
    queryKey: [...prefix, "usage-analytics", "bots", range, backend],
    enabled: host.state === "connected" && subView === "bots" && !unsupportedSummary,
    retry: false,
    staleTime: 30_000,
    queryFn: () => window.nexus.call(host.serverId, "listBotUsageAnalytics", query).then(unwrap)
  });

  const threads = useQuery({
    queryKey: [...prefix, "usage-analytics", "threads", range, backend, threadSort],
    enabled: host.state === "connected" && subView === "threads" && !unsupportedSummary,
    retry: false,
    staleTime: 30_000,
    queryFn: () => window.nexus.call(host.serverId, "listThreadUsageAnalytics", threadQuery).then(unwrap)
  });

  const unsupported =
    unsupportedSummary ||
    (subView === "bots" && isUnsupportedAnalyticsError(bots.error)) ||
    (subView === "threads" && isUnsupportedAnalyticsError(threads.error));

  const hasError =
    summary.isError || (subView === "bots" && bots.isError) || (subView === "threads" && threads.isError);

  const refresh = () => {
    void summary.refetch();
    if (subView === "skills") void queryClient.invalidateQueries({ queryKey: [...prefix, "usage-analytics", "skills"] });
    if (subView === "bots") void bots.refetch();
    if (subView === "threads") void threads.refetch();
  };

  return (
    <div className="usage-analytics-pane">
      <div className="usage-analytics-controls">
        <div className="usage-analytics-controls-row">
          <div className="ui-segmented" role="group" aria-label="Analytics view">
            {ANALYTICS_SUBVIEWS.map(([id, label]) => (
              <button key={id} aria-pressed={subView === id} onClick={() => setSubView(id)}>
                {label}
              </button>
            ))}
          </div>
          <div className="usage-analytics-controls-right">
            <div className="filter-chips usage-analytics-chips-tight" role="group" aria-label="Time range">
              {ANALYTICS_RANGES.map(([id, label]) => (
                <button key={id} aria-pressed={range === id} onClick={() => setRange(id)}>
                  {label}
                </button>
              ))}
            </div>
            <span className="meta" role="status">
              {hasError && !unsupported ? "Unconfirmed" : ""}
            </span>
            {summary.data && (
              <button
                className="secondary"
                aria-label="Copy primary usage JSON"
                title="Copy neutral primary-data JSON"
                onClick={() => {
                  const payload = JSON.stringify(
                    {
                      generatedAt: summary.data.generatedAt,
                      window: summary.data.window,
                      pricingVersion: summary.data.pricingVersion ?? null,
                      totals: summary.data.totals,
                      byBackend: summary.data.byBackend,
                      byModel: summary.data.byModel ?? [],
                      attribution: summary.data.attribution ?? [],
                      dailyByBackend: summary.data.dailyByBackend ?? [],
                      // Preserve the legacy clipboard format without adding Thread references.
                      quotaHistory: summary.data.quotaHistory?.map(({ backend, windows }) => ({
                        backend, windows: windows.map(({ increases: _activity, ...history }) => history)
                      })) ?? [],
                      cacheGapBuckets: summary.data.cacheGapBuckets
                    },
                    null,
                    2
                  );
                  void navigator.clipboard?.writeText(payload).then(() => {
                    setCopiedJson(true);
                    setTimeout(() => setCopiedJson(false), 1800);
                  });
                }}
              >
                {copiedJson ? <Check size={13} /> : <Copy size={13} />}
                <span>{copiedJson ? "Copied" : "JSON"}</span>
              </button>
            )}
            <button
              className="icon-button"
              aria-label="Refresh usage analytics"
              title="Refresh usage analytics"
              onClick={refresh}
            >
              <RefreshCw size={15} />
            </button>
          </div>
        </div>
        <div className="filter-chips usage-analytics-chips-tight" role="group" aria-label="Backend filter">
          {ANALYTICS_BACKENDS.map(([id, label]) => (
            <button key={id} aria-pressed={backend === id} onClick={() => setBackend(id)}>
              {id !== "all" && <BackendIcon backend={id} size={12} />}
              {label}
            </button>
          ))}
        </div>
      </div>

      {unsupported ? (
        <section className="ui-card">
          <div className="ui-empty">
            <strong>Update host to view usage analytics</strong>
            <span className="meta">
              This host does not expose Threads &amp; Bots usage analytics yet. Update Nexus Host and refresh.
            </span>
          </div>
        </section>
      ) : (
        <>
          {summary.isLoading && !summary.data && <p className="meta">Loading usage analytics…</p>}
          {summary.isError && !summary.data && (
            <div className="ui-banner is-error">
              <span>Usage analytics unavailable.</span>
              <button className="secondary" onClick={refresh}>
                Retry
              </button>
            </div>
          )}

          {summary.data && subView !== "skills" && (
            <KpiStrip totals={summary.data.totals} pricingVersion={summary.data.pricingVersion} />
          )}

          {subView === "skills" && <SkillUsageView host={host} range={range} backend={backend} />}

          {subView === "overview" && summary.data && <OverviewView summary={summary.data} openThread={openThread} />}

          {subView === "bots" && (
            <div className="usage-analytics-stack">
              {bots.isLoading && !bots.data && <p className="meta">Loading Bot analytics…</p>}
              {bots.isError && !bots.data && (
                <div className="ui-banner is-error">
                  <span>Bot usage analytics unavailable.</span>
                  <button className="secondary" onClick={() => void bots.refetch()}>
                    Retry
                  </button>
                </div>
              )}
              {bots.data && bots.data.items.length === 0 && (
                <section className="ui-card">
                  <div className="ui-empty">No Bot usage recorded for this filter.</div>
                </section>
              )}
              {bots.data?.items.map(bot => (
                <BotCard key={bot.botId} bot={bot} openThread={openThread} />
              ))}
            </div>
          )}

          {subView === "threads" && (
            <div className="usage-analytics-stack">
              <div className="usage-analytics-sort-bar">
                <span className="meta">Sort by</span>
                <div className="filter-chips usage-analytics-chips-tight" role="group" aria-label="Sort threads">
                  {ANALYTICS_THREAD_SORTS.map(([id, label]) => (
                    <button key={id} aria-pressed={threadSort === id} onClick={() => setThreadSort(id)}>
                      {label}
                    </button>
                  ))}
                </div>
              </div>
              {threads.isLoading && !threads.data && <p className="meta">Loading Thread analytics…</p>}
              {threads.isError && !threads.data && (
                <div className="ui-banner is-error">
                  <span>Thread usage analytics unavailable.</span>
                  <button className="secondary" onClick={() => void threads.refetch()}>
                    Retry
                  </button>
                </div>
              )}
              {threads.data && threads.data.items.length === 0 && (
                <section className="ui-card">
                  <div className="ui-empty">No Thread usage recorded for this filter.</div>
                </section>
              )}
              {threads.data && threads.data.items.length > 0 && (
                <section className="ui-card">
                  <div className="ui-card-body is-flush">
                    <div className="ui-list">
                      {threads.data.items.map(item => (
                        <ThreadRow
                          key={item.conversationId}
                          host={host}
                          item={item}
                          selected={selectedThreadId === item.conversationId}
                          onToggle={() =>
                            setSelectedThreadId(current =>
                              current === item.conversationId ? null : item.conversationId
                            )
                          }
                          range={range}
                          backend={backend}
                          openThread={openThread}
                        />
                      ))}
                    </div>
                  </div>
                </section>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
