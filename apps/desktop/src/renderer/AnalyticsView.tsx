import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowUpRight,
  Braces,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  RefreshCw,
  X
} from "lucide-react";
import {
  BACKEND_DISPLAY_ORDER,
  BACKEND_LABELS,
  type BackendKind,
  type BackendUsageSummary,
  type UnifiedUsageResponse
} from "@nexus/client/types";
import {
  countdown,
  remainingPercent,
  resetLabel,
  resetTimestamp
} from "@nexus/client/usageCalendar";
import {
  contextPeakPercent,
  aggregateTotals, breakdownShareMetric, buildNeutralTelemetryJson, exportPeriod, shareForItem,
  formatCacheHitRate,
  formatEstimatedUsd,
  formatGapDuration,
  formatTokenCount,
  pricingCoveragePercent,
  tokenCompositionShares,
  totalExactTokens,
  type BotUsageAnalyticsItem,
  type ThreadUsageAnalyticsItem,
  type ThreadUsageAnalyticsListResponse,
  type ThreadUsageAnalyticsQuery,
  type ThreadUsageTurnItem,
  type UsageAnalyticsQuery,
  type UsageAnalyticsRange,
  type UsageAnalyticsSummaryResponse,
  type UsageAnalyticsThreadSort,
  type UsageAnalyticsWindow,
  type UsageDailyPoint,
  type UsageMetricsTotals,
  type UsageModelBreakdown,
  type UsageProjectBreakdown,
  quotaOnlyProviders,
  quotaHistoryLines,
  quotaTrend,
  quotaActivityNote, quotaFailureCounts, quotaFailureLabel, quotaIncreaseLabel, quotaWorkLabel,
  type UsageQuotaIncrease, type UsageQuotaFailure,
  type UsageQuotaHistoryBackend
} from "@nexus/client/usageAnalytics";
import { unwrap, type HostStatus } from "../shared/bridge";
import { BackendIcon } from "./BackendIcon";
import { hostKey } from "./Navigation";
import { SkillUsageView } from "./SkillUsageView";

export type DashboardBackendFilter = "all" | BackendKind;
export type DashboardBreakdownTab = "bots" | "projects" | "models" | "threads";

export const DASHBOARD_RANGES: readonly [UsageAnalyticsRange, string][] = [
  ["24h", "Rolling 24h"],
  ["7d", "7d"],
  ["30d", "30d"],
  ["all", "All"]
];

export const DASHBOARD_BACKENDS: readonly [DashboardBackendFilter, string][] = [
  ["all", "All"],
  ["claude", "Claude"],
  ["codex", "Codex"],
  ["antigravity", "Antigravity"],
  ["opencode", "OpenCode"]
];

export const DASHBOARD_BREAKDOWNS: readonly [DashboardBreakdownTab, string][] = [
  ["bots", "Bots"],
  ["projects", "Projects"],
  ["models", "Models"],
  ["threads", "Threads"]
];

export const DASHBOARD_THREAD_SORTS: readonly [UsageAnalyticsThreadSort, string][] = [
  ["cost", "API equiv. ($)"],
  ["turns", "Turns"],
  ["cache_write", "Cache write"],
  ["cache_read", "Cache read"],
  ["recent", "Recent"]
];

const ORIGIN_LABELS: Record<string, string> = {
  human: "Human",
  cron: "Automation",
  system: "System",
  task: "Task",
  goal: "Goal",
  bot: "Bot",
  unknown: "Unknown"
};

export function isUnsupportedDashboardError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const kind = "kind" in error ? (error as { kind?: unknown }).kind : undefined;
  const statusCode =
    "statusCode" in error ? (error as { statusCode?: unknown }).statusCode : undefined;
  return kind === "not_found" || kind === "unsupported" || statusCode === 404 || statusCode === 501;
}

export function buildDashboardQuery(
  range: UsageAnalyticsRange,
  backend: DashboardBackendFilter
): UsageAnalyticsQuery {
  return backend === "all" ? { range } : { range, backend };
}

export function buildDashboardThreadQuery(
  range: UsageAnalyticsRange,
  backend: DashboardBackendFilter,
  sort: UsageAnalyticsThreadSort,
  limit = 50
): ThreadUsageAnalyticsQuery {
  return { ...buildDashboardQuery(range, backend), sort, limit };
}

export function formatDashboardAmount(totals: UsageMetricsTotals): string {
  const unpriced = totals.turns - (totals.pricedTurns ?? 0);
  const partial = unpriced > 0 && (totals.pricedTurns ?? 0) > 0;
  return formatEstimatedUsd(totals.estimatedUsd, { partial });
}

export function formatBotRoleLabel(role: "home" | "work" | null | undefined): string | null {
  if (role === "home") return "Home";
  if (role === "work") return "Thread";
  return null;
}

export function formatOriginLabel(origin: string | null | undefined): string {
  if (!origin) return "Unknown";
  const key = origin.trim().toLowerCase();
  if (ORIGIN_LABELS[key]) return ORIGIN_LABELS[key];
  const cleaned = key.replaceAll("_", " ");
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

export function summarizeMeasurementCoverage(totals: UsageMetricsTotals): {
  coveragePercent: number | null;
  pricedTurns: number;
  unpricedModelTurns: number;
  contextOnlyTurns: number;
  exactTokenTurns: number;
  summaryText: string;
} {
  const coveragePercent = pricingCoveragePercent(totals);
  const pricedTurns = totals.pricedTurns ?? 0;
  const unpricedModelTurns =
    totals.unpricedModelTurns ?? Math.max(0, totals.turns - pricedTurns - totals.contextOnlyTurns);
  const contextOnlyTurns = totals.contextOnlyTurns;
  const exactTokenTurns = totals.exactTokenTurns;

  if (totals.turns === 0) {
    return {
      coveragePercent: null,
      pricedTurns,
      unpricedModelTurns,
      contextOnlyTurns,
      exactTokenTurns,
      summaryText: "No recorded turns"
    };
  }

  const parts: string[] = [];
  if (coveragePercent !== null) {
    parts.push(`${coveragePercent}% priced`);
  } else if (exactTokenTurns > 0) {
    parts.push(`${exactTokenTurns} exact`);
  }
  if (unpricedModelTurns > 0) {
    parts.push(`${unpricedModelTurns} unpriced model`);
  }
  if (contextOnlyTurns > 0) {
    parts.push(`${contextOnlyTurns} context-only`);
  }

  return {
    coveragePercent,
    pricedTurns,
    unpricedModelTurns,
    contextOnlyTurns,
    exactTokenTurns,
    summaryText: parts.join(" · ") || `${totals.turns} turns`
  };
}

export interface ProviderQuotaWindowView {
  key: string;
  label: string;
  usedPercent: number | null;
  remainingPercent: number | null;
  resetsAt: string | null;
  resetsText?: string;
  consumedDeltaPercent: number | null;
  capHitCount: number;
}

export interface ProviderQuotaView {
  source: "live" | "history" | "none";
  windows: ProviderQuotaWindowView[];
}

function isWeeklyWindow(durationMinutes: number | null | undefined, label: string): boolean {
  return (durationMinutes !== null && durationMinutes !== undefined && durationMinutes >= 7 * 1440) ||
    /week|7d/i.test(label);
}

function isShortCapWindow(durationMinutes: number | null | undefined, label: string): boolean {
  return (durationMinutes !== null && durationMinutes !== undefined && durationMinutes <= 360) ||
    /5h|5-hour|session|burst/i.test(label);
}

function shortQuotaLabel(label: string, durationMinutes: number | null | undefined): string {
  if (isWeeklyWindow(durationMinutes, label)) return "Weekly";
  if (durationMinutes === 300 || /^5h$/i.test(label.trim())) return "5h";
  return label;
}

export function resolveProviderQuota(
  backend: BackendKind,
  liveBackends: readonly BackendUsageSummary[] | undefined,
  quotaHistory: readonly UsageQuotaHistoryBackend[] | undefined
): ProviderQuotaView {
  const historyEntry = quotaHistory?.find(item => item.backend === backend);
  const liveEntry = liveBackends?.find(item => item.backend === backend);

  if (liveEntry && !liveEntry.error && liveEntry.windows.length > 0) {
    const windows: ProviderQuotaWindowView[] = liveEntry.windows.slice(0, 2).map((w, idx) => {
      const rem = remainingPercent(w);
      const used = rem === null ? null : w.usedPercent;
      const matchedHistory = historyEntry?.windows.find(
        hw =>
          (w.quotaGroupId ?? w.quotaGroupLabel ?? "") === (hw.quotaGroupId ?? hw.quotaGroupLabel ?? "") &&
          (w.bucketId && hw.bucketId
            ? hw.bucketId === w.bucketId
            : w.durationMinutes && hw.durationMinutes
              ? hw.durationMinutes === w.durationMinutes
              : hw.label.toLowerCase() === w.label.toLowerCase())
      );
      return {
        key: `${w.bucketId ?? w.label}:${idx}`,
        label: w.quotaGroupLabel
          ? `${w.quotaGroupLabel} · ${shortQuotaLabel(w.label, w.durationMinutes)}`
          : shortQuotaLabel(w.label, w.durationMinutes),
        usedPercent: used,
        remainingPercent: rem,
        resetsAt: w.resetsAt,
        resetsText: w.resetsText,
        consumedDeltaPercent: matchedHistory?.consumedDeltaPercent ?? null,
        capHitCount: matchedHistory?.capHitCount ?? 0
      };
    });
    return { source: "live", windows };
  }

  if (historyEntry && historyEntry.windows.length > 0) {
    // Prefer weekly + shortest (e.g. 5h) window so both horizons are scannable.
    const sorted = [...historyEntry.windows].sort((a, b) => {
      const aScore = isWeeklyWindow(a.durationMinutes, a.label) ? 0 : isShortCapWindow(a.durationMinutes, a.label) ? 1 : 2;
      const bScore = isWeeklyWindow(b.durationMinutes, b.label) ? 0 : isShortCapWindow(b.durationMinutes, b.label) ? 1 : 2;
      return aScore - bScore;
    });
    const windows: ProviderQuotaWindowView[] = sorted.slice(0, 2).map(w => {
      const used =
        w.latestUsedPercent !== null && Number.isFinite(w.latestUsedPercent)
          ? Math.max(0, Math.min(100, w.latestUsedPercent))
          : null;
      return {
        key: w.windowKey,
        label: w.quotaGroupLabel
          ? `${w.quotaGroupLabel} · ${shortQuotaLabel(w.label, w.durationMinutes)}`
          : shortQuotaLabel(w.label, w.durationMinutes),
        usedPercent: used,
        remainingPercent: used === null ? null : Math.max(0, 100 - used),
        resetsAt: w.latestResetsAt,
        consumedDeltaPercent: w.consumedDeltaPercent,
        capHitCount: w.capHitCount
      };
    });
    return { source: "history", windows };
  }

  return { source: "none", windows: [] };
}

export interface DailyChartSegment {
  backend: BackendKind;
  value: number;
  estimatedUsd: number | null;
  turns: number;
}

export interface DailyChartColumn {
  date: string;
  shortDate: string;
  totalValue: number;
  turns: number;
  estimatedUsd: number | null;
  segments: DailyChartSegment[];
  weeklyResetLabels: string[];
  capHitLabels: string[];
  hasFiveHourCap: boolean;
  point: UsageDailyPoint;
}

export interface DailyChartModel {
  mode: "usd" | "weighted" | "context" | "turns";
  unitLabel: string;
  maxValue: number;
  yTicks: Array<{ value: number; label: string; ratio: number }>;
  activeBackends: BackendKind[];
  hasWeeklyReset: boolean;
  hasFiveHourCap: boolean;
  hasOtherCap: boolean;
  columns: DailyChartColumn[];
}

function formatAxisTick(value: number, mode: DailyChartModel["mode"]): string {
  if (mode === "usd") {
    if (value === 0) return "$0";
    if (value < 1) return `$${value.toFixed(2)}`;
    if (value < 10) return `$${value.toFixed(1)}`;
    return `$${Math.round(value)}`;
  }
  if (mode === "turns") return String(Math.round(value));
  return formatTokenCount(value);
}

export function buildDailyChartModel(summary: UsageAnalyticsSummaryResponse): DailyChartModel {
  const daily = summary.daily ?? [];
  const dailyByBackend = summary.dailyByBackend ?? [];

  const hasUsd =
    dailyByBackend.some(p => (p.estimatedUsd ?? 0) > 0) ||
    daily.some(p => (p.estimatedUsd ?? 0) > 0);
  const hasWeighted =
    !hasUsd && daily.some(p => p.exactTokenTurns > 0 && p.weightedTokens > 0);
  const hasContext =
    !hasUsd && !hasWeighted && daily.some(p => p.contextOnlyTurns > 0 && p.sumStepContext > 0);

  const mode: DailyChartModel["mode"] = hasUsd
    ? "usd"
    : hasWeighted
      ? "weighted"
      : hasContext
        ? "context"
        : "turns";

  const unitLabel =
    mode === "usd"
      ? "API equiv. ($) by provider"
      : mode === "weighted"
        ? "Weighted tokens by provider"
        : mode === "context"
          ? "Context load by provider"
          : "Turns by provider";

  const weeklyResetsByDate = new Map<string, string[]>();
  const capHitsByDate = new Map<string, { labels: string[]; hasFiveHour: boolean }>();

  for (const backendEntry of summary.quotaHistory ?? []) {
    const providerName = BACKEND_LABELS[backendEntry.backend]?.short ?? backendEntry.backend;
    for (const w of backendEntry.windows) {
      if (isWeeklyWindow(w.durationMinutes, w.label)) {
        for (const ts of w.resetEvents) {
          const day = ts.slice(0, 10);
          const list = weeklyResetsByDate.get(day) ?? [];
          list.push(`${providerName} weekly reset (inferred)`);
          weeklyResetsByDate.set(day, list);
        }
      }
      const shortCap = isShortCapWindow(w.durationMinutes, w.label);
      const capTag = [providerName, w.quotaGroupLabel, shortQuotaLabel(w.label, w.durationMinutes), "100% observed"].filter(Boolean).join(" · ");
      for (const day of w.capHitDates) {
        const entry = capHitsByDate.get(day) ?? { labels: [], hasFiveHour: false };
        if (!entry.labels.includes(capTag)) entry.labels.push(capTag);
        if (shortCap) entry.hasFiveHour = true;
        capHitsByDate.set(day, entry);
      }
    }
  }

  const activeBackends = BACKEND_DISPLAY_ORDER.filter(bk =>
    dailyByBackend.some(p => p.backend === bk && p.turns > 0)
  );

  const rawColumns: DailyChartColumn[] = daily.map(point => {
    const segments: DailyChartSegment[] = [];
    for (const bk of BACKEND_DISPLAY_ORDER) {
      const pt = dailyByBackend.find(item => item.date === point.date && item.backend === bk);
      if (!pt) continue;
      const value =
        mode === "usd"
          ? (pt.estimatedUsd ?? 0)
          : mode === "weighted"
            ? pt.weightedTokens
            : mode === "context"
              ? pt.sumStepContext
              : pt.turns;
      if (value > 0) {
        segments.push({
          backend: bk,
          value,
          estimatedUsd: pt.estimatedUsd,
          turns: pt.turns
        });
      }
    }

    const segSum = segments.reduce((sum, s) => sum + s.value, 0);
    const fallbackValue =
      mode === "usd"
        ? (point.estimatedUsd ?? 0)
        : mode === "weighted"
          ? point.weightedTokens
          : mode === "context"
            ? point.sumStepContext
            : point.turns;
    const totalValue = segSum > 0 ? segSum : fallbackValue;
    const capInfo = capHitsByDate.get(point.date);

    return {
      date: point.date,
      shortDate: point.date.length >= 10 ? point.date.slice(5) : point.date,
      totalValue,
      turns: point.turns,
      estimatedUsd: point.estimatedUsd ?? null,
      segments,
      weeklyResetLabels: weeklyResetsByDate.get(point.date) ?? [],
      capHitLabels: capInfo?.labels ?? [],
      hasFiveHourCap: capInfo?.hasFiveHour ?? false,
      point
    };
  });

  const rawMax = Math.max(0, ...rawColumns.map(c => c.totalValue));
  const maxValue = rawMax > 0 ? rawMax : mode === "usd" ? 1 : 10;
  const yTicks = [
    { value: maxValue, label: formatAxisTick(maxValue, mode), ratio: 1 },
    { value: maxValue / 2, label: formatAxisTick(maxValue / 2, mode), ratio: 0.5 },
    { value: 0, label: formatAxisTick(0, mode), ratio: 0 }
  ];

  const hasWeeklyReset = rawColumns.some(c => c.weeklyResetLabels.length > 0);
  const hasFiveHourCap = rawColumns.some(c => c.hasFiveHourCap);
  const hasOtherCap = rawColumns.some(c => c.capHitLabels.length > 0 && !c.hasFiveHourCap);

  return {
    mode,
    unitLabel,
    maxValue,
    yTicks,
    activeBackends,
    hasWeeklyReset,
    hasFiveHourCap,
    hasOtherCap,
    columns: rawColumns
  };
}

export { buildNeutralTelemetryJson };

type DashboardJson = {
  title: string;
  totals: UsageMetricsTotals | null;
  details: unknown;
  window?: UsageAnalyticsWindow;
  coverage?: string;
};

type InspectJson = (entry: DashboardJson) => void;

const BREAKDOWN_METRIC_LABELS = {
  usd: "priced API equivalent",
  turns: "recorded turns"
} as const;

export function computeBreakdownShares(
  items: ReadonlyArray<{ totals: UsageMetricsTotals }>,
  totals: UsageMetricsTotals
) {
  const mode = breakdownShareMetric(totals);
  const values = items.map(item => shareForItem(item.totals, totals));
  return { mode, values };
}

function formatBreakdownShare(percent: number | null): string {
  if (percent === null) return "—";
  if (percent === 0) return "0%";
  if (percent < 0.1) return "<0.1%";
  return `${Math.round(percent * 10) / 10}%`;
}

export function describeThreadCoverage(
  list: ThreadUsageAnalyticsListResponse,
  limit: number
): string {
  const shown = list.items.length;
  if (list.totalCount === undefined) {
    return `Showing ${shown} (up to ${limit}) · Total matching threads unknown`;
  }
  const omitted = Math.max(0, list.totalCount - shown);
  return `Showing ${omitted ? "top " : ""}${shown} of ${list.totalCount} matching threads${omitted ? ` · ${omitted} omitted` : ""}`;
}

function formatTurnTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit"
  });
}

function formatWindowSpan(summary: UsageAnalyticsSummaryResponse): string {
  const { from, to, range } = summary.window;
  if (!from && !to) return range === "all" ? "All recorded history" : range;
  const fmt = (iso: string) => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
    return d.toLocaleString([], {
      month: "short", day: "numeric", timeZone: "UTC",
      ...(range === "24h" ? { hour: "2-digit", minute: "2-digit" } : {})
    });
  };
  if (from && to) return `${fmt(from)} – ${fmt(to)} UTC`;
  if (from) return `Since ${fmt(from)} UTC`;
  return `Until ${fmt(to!)} UTC`;
}

function HeroSummaryRow({
  totals,
  pricingVersion,
  pricingNote
}: {
  totals: UsageMetricsTotals;
  pricingVersion?: string;
  pricingNote?: string;
}) {
  const coverage = summarizeMeasurementCoverage(totals);
  const amountText = formatDashboardAmount(totals);
  const exactPricedPct = totals.turns > 0 ? (coverage.pricedTurns / totals.turns) * 100 : 0;
  const exactUnpricedPct =
    totals.turns > 0 ? (coverage.unpricedModelTurns / totals.turns) * 100 : 0;
  const contextOnlyPct =
    totals.turns > 0 ? (coverage.contextOnlyTurns / totals.turns) * 100 : 0;

  const isContextOnly = totals.exactTokenTurns === 0 && totals.contextOnlyTurns > 0;
  const turnsSub =
    totals.turns === 0
      ? "No turns in range"
      : totals.exactTokenTurns > 0 && totals.contextOnlyTurns > 0
        ? `${totals.exactTokenTurns} exact · ${totals.contextOnlyTurns} context-only`
        : totals.contextOnlyTurns > 0
          ? `${totals.contextOnlyTurns} context-only`
          : totals.stepCount > 0
            ? `${totals.exactTokenTurns} exact · ${totals.stepCount} steps`
            : `${totals.exactTokenTurns} exact`;

  const cacheSub =
    totals.turns === 0
      ? "No turns in range"
      : totals.exactTokenTurns === 0
        ? "Context-only telemetry"
        : `${formatTokenCount(totals.cacheReadTokens)} read · ${formatTokenCount(totals.cacheWriteTokens)} write${totals.over1hTurns > 0 ? ` · >1h: ${totals.over1hTurns}` : ""}`;

  const outputLabel = isContextOnly ? "Context load" : "Output tokens";
  const outputValue = isContextOnly
    ? formatTokenCount(totals.sumStepContext)
    : totals.exactTokenTurns > 0
      ? formatTokenCount(totals.outputTokens)
      : "—";
  const outputSub =
    totals.turns === 0
      ? "No turns in range"
      : isContextOnly
        ? `${totals.stepCount} steps recorded`
        : totals.exactTokenTurns === 0
          ? "Context-only telemetry"
          : totals.reasoningTokens > 0
            ? `incl. ${formatTokenCount(totals.reasoningTokens)} reasoning`
            : `${formatTokenCount(totals.uncachedInputTokens)} uncached input`;

  return (
    <section className="dashboard-hero" aria-label="Telemetry summary">
      <div
        className="dashboard-hero-primary"
        title={[pricingVersion ? `Pricing: ${pricingVersion}` : null, pricingNote]
          .filter(Boolean)
          .join(" — ") || undefined}
      >
        <div className="dashboard-hero-eyebrow">
          <span>API equivalent</span>
          {pricingVersion && <span className="dashboard-mono-tag">{pricingVersion}</span>}
        </div>
        <div className="dashboard-hero-figure">{amountText}</div>
        <div className="dashboard-coverage-row">
          <span className="meta">{coverage.summaryText} · {coverage.pricedTurns}/{totals.turns} priced · API estimate only</span>
          {totals.turns > 0 && (
            <div
              className="dashboard-coverage-bar"
              aria-label={`Measurement coverage: ${coverage.summaryText}`}
            >
              {exactPricedPct > 0 && (
                <span className="is-priced" style={{ width: `${exactPricedPct}%` }} />
              )}
              {exactUnpricedPct > 0 && (
                <span className="is-unpriced" style={{ width: `${exactUnpricedPct}%` }} />
              )}
              {contextOnlyPct > 0 && (
                <span className="is-context" style={{ width: `${contextOnlyPct}%` }} />
              )}
            </div>
          )}
        </div>
      </div>

      <div className="dashboard-metric-card">
        <span className="dashboard-metric-label">Turns</span>
        <strong className="dashboard-metric-value">{totals.turns}</strong>
        <span className="meta">{turnsSub}</span>
      </div>

      <div className="dashboard-metric-card">
        <span className="dashboard-metric-label">Cache hit rate</span>
        <strong className="dashboard-metric-value">
          {formatCacheHitRate(totals.cacheHitRate)}
        </strong>
        <span className="meta">{cacheSub}</span>
      </div>

      <div className="dashboard-metric-card">
        <span className="dashboard-metric-label">{outputLabel}</span>
        <strong className="dashboard-metric-value">{outputValue}</strong>
        <span className="meta">{outputSub}</span>
      </div>
    </section>
  );
}

function TokenMixMiniBar({ totals }: { totals: UsageMetricsTotals }) {
  const shares = tokenCompositionShares(totals);
  if (!shares) {
    const peakPct = contextPeakPercent(totals.peakContextUsed, totals.contextWindow);
    return (
      <div className="dashboard-token-mix is-unavailable">
        <div className="dashboard-token-mix-head">
          <span>Token mix</span>
          <span className="meta">
            Context-only{peakPct !== null ? ` · Peak ${peakPct}%` : ""}
          </span>
        </div>
        <div className="dashboard-token-mix-track is-empty" />
      </div>
    );
  }

  const parts = [
    {
      key: "input",
      label: "In",
      fullLabel: "Uncached input",
      share: shares.uncachedInput,
      tokens: totals.uncachedInputTokens
    },
    {
      key: "read",
      label: "Read",
      fullLabel: "Cache read",
      share: shares.cacheRead,
      tokens: totals.cacheReadTokens
    },
    {
      key: "write",
      label: "Write",
      fullLabel: "Cache write",
      share: shares.cacheWrite,
      tokens: totals.cacheWriteTokens
    },
    {
      key: "output",
      label: "Out",
      fullLabel: "Output",
      share: shares.output,
      tokens: totals.outputTokens
    }
  ];

  const tooltip = parts
    .map(p => `${p.fullLabel}: ${formatTokenCount(p.tokens)} (${Math.round(p.share * 100)}%)`)
    .join(" · ");

  return (
    <div className="dashboard-token-mix" title={tooltip}>
      <div className="dashboard-token-mix-head">
        <span>Token mix</span>
        <span className="meta">{formatTokenCount(totalExactTokens(totals))} total</span>
      </div>
      <div className="dashboard-token-mix-track" role="img" aria-label={tooltip}>
        {parts.map(p =>
          p.share > 0 ? (
            <span
              key={p.key}
              className={`dashboard-mix-seg is-${p.key}`}
              style={{ width: `${Math.max(1.5, p.share * 100)}%` }}
            />
          ) : null
        )}
      </div>
      <div className="dashboard-token-mix-legend">
        {parts.map(p => (
          <span key={p.key} className="dashboard-mix-item">
            <span className={`dashboard-mix-dot is-${p.key}`} aria-hidden="true" />
            <span>{p.label}</span>
            <span className="dashboard-mix-val">{formatTokenCount(p.tokens)}</span>
          </span>
        ))}
      </div>
    </div>
  );
}

function QuotaTimeline({ events, openThread }: {
  events: UsageQuotaIncrease[] | UsageQuotaFailure[];
  openThread: (id: string) => void;
}) {
  const [limit, setLimit] = useState(5);
  return (
    <div className="dashboard-quota-events">
      {events.slice(0, limit).map((event, i) => (
        <div className="dashboard-quota-event" key={i}>
          <div>{"failedAt" in event ? quotaFailureLabel(event, "en") : quotaIncreaseLabel(event, "en")}</div>
          {("work" in event ? [event.work] : event.candidates).map((work, index) => (
            <button type="button" className="dashboard-quota-work" key={index}
              onClick={() => openThread(work.conversationId)}>
              {quotaWorkLabel(work, "en")} ↗
            </button>
          ))}
        </div>
      ))}
      {limit < events.length && (
        <button type="button" className="secondary" onClick={() => setLimit(limit + 10)}>
          Show more ({events.length - limit} left)
        </button>
      )}
    </div>
  );
}

export function QuotaHistory({ history: { windows, failures }, openThread }: {
  history: UsageQuotaHistoryBackend;
  openThread: (id: string) => void;
}) {
  return (
    <details className="dashboard-quota-history">
      <summary>Usage trends &amp; reset history{failures?.length ? ` · ${quotaFailureCounts(failures, "en")}` : ""}</summary>
      <div className="dashboard-quota-meta">
        Observed usage (UTC). Execution failures are tracked separately.
        Horizontal line 90% · Vertical lines indicate inferred resets.
      </div>
      {failures ? (
        <>
          <strong>{quotaFailureCounts(failures, "en")}</strong>
          <div className="dashboard-quota-meta">Provider-wide · retained evidence only. Credits are separate from quota windows.</div>
          <QuotaTimeline events={failures} openThread={openThread} />
          <div className="dashboard-quota-meta">{quotaActivityNote("en")}</div>
        </>
      ) : <div className="dashboard-quota-meta">Failure and activity history unavailable on this Host.</div>}
      {windows.map(win => {
        const chart = quotaTrend(win);
        const label = [win.quotaGroupLabel, shortQuotaLabel(win.label, win.durationMinutes)].filter(Boolean).join(" · ");
        return (
          <div key={win.windowKey} className="dashboard-quota-series">
            <strong>{label}</strong>
            <div className="dashboard-quota-meta">
              {win.consumedDeltaPercent !== null && `+${win.consumedDeltaPercent}% in range · `}
              {win.peakUsedPercent !== null && `Peak ${win.peakUsedPercent}%`}
            </div>
            {chart && (
              <>
                <svg viewBox="-3 -4 306 108" preserveAspectRatio="none" role="img" aria-label={`${label} quota used, 0 to 100%`}>
                  <line x2="300" y1="100" y2="100" stroke="var(--border)" />
                  <line x2="300" y1="10" y2="10" stroke="var(--attention)" strokeDasharray="4 4" />
                  {chart.markers.map((x, i) => <line key={i} x1={x} x2={x} y2="100" stroke="var(--muted)" strokeDasharray="2 3" />)}
                  {chart.single === null
                    ? <polyline points={chart.line} fill="none" stroke="var(--focus)" strokeWidth="2" vectorEffect="non-scaling-stroke" />
                    : <circle cx="150" cy={chart.single} r="3" fill="var(--focus)" />}
                </svg>
                <div className="dashboard-quota-meta">{chart.from} – {chart.to}</div>
              </>
            )}
            <div className="dashboard-quota-meta">{quotaHistoryLines(win, "en").join("\n")}</div>
            {win.increases && (
              <details>
                <summary>Account increases &amp; active work · {win.increases.length}</summary>
                <QuotaTimeline events={win.increases} openThread={openThread} />
              </details>
            )}
          </div>
        );
      })}
    </details>
  );
}

function ProviderCardsSection({
  openThread,
  summary,
  unifiedUsage,
  now
}: {
  summary: UsageAnalyticsSummaryResponse;
  openThread: (id: string) => void;
  unifiedUsage?: UnifiedUsageResponse;
  now: number;
}) {
  const quotaOnly = quotaOnlyProviders(summary);
  if (!summary.byBackend.length && !quotaOnly.length) return null;

  return (
    <section className="dashboard-section" aria-label="Providers">
      <div className="dashboard-section-head">
        <h2>Providers</h2>
        <span className="meta">$ Nexus API equiv. and % Account quota are measured separately</span>
      </div>
      <div className="dashboard-provider-grid">
        {summary.byBackend.map(item => {
          const providerName = BACKEND_LABELS[item.backend]?.full ?? item.backend;
          const isContextOnly =
            item.totals.exactTokenTurns === 0 && item.totals.contextOnlyTurns > 0;
          const history = summary.quotaHistory?.find(entry => entry.backend === item.backend);
          const quota = resolveProviderQuota(
            item.backend,
            unifiedUsage?.backends,
            summary.quotaHistory
          );
          const amount = formatDashboardAmount(item.totals);
          const peakPct = contextPeakPercent(
            item.totals.peakContextUsed,
            item.totals.contextWindow
          );

          return (
            <article className="dashboard-provider-card" key={item.backend}>
              <header className="dashboard-provider-head">
                <div className="dashboard-provider-title">
                  <span
                    className={`dashboard-provider-swatch is-${item.backend}`}
                    aria-hidden="true"
                  />
                  <BackendIcon backend={item.backend} size={15} />
                  <h3>{providerName}</h3>
                </div>
                <span className="ui-badge">{item.totals.turns} turns</span>
              </header>

              {/* Zone A: Nexus-recorded API equivalent ($) */}
              <div className="dashboard-provider-zone">
                <div className="dashboard-provider-zone-row">
                  <span className="dashboard-zone-label">Nexus API equiv.</span>
                  <strong className="dashboard-provider-usd">{amount}</strong>
                </div>
                <div className="meta dashboard-tabular">
                  {isContextOnly
                    ? `Context-only · ${formatTokenCount(item.totals.sumStepContext)} load${peakPct !== null ? ` · Peak ${peakPct}%` : ""}`
                    : `Hit ${formatCacheHitRate(item.totals.cacheHitRate)} · ${formatTokenCount(item.totals.outputTokens)} out`}
                </div>
              </div>

              {/* Zone B: Account quota (%) — visually and semantically separated from ($) */}
              <div className="dashboard-provider-zone is-quota">
                <div className="dashboard-provider-zone-row">
                  <span className="dashboard-zone-label">
                    Account quota{quota.source === "history" ? " (recorded)" : ""}
                  </span>
                  {quota.source === "none" && <span className="meta">Not reported</span>}
                </div>
                {quota.windows.length > 0 && (
                  <div className="dashboard-quota-list">
                    {quota.windows.map(win => {
                      const resetMs = resetTimestamp({
                        label: win.label,
                        usedPercent: win.usedPercent,
                        resetsAt: win.resetsAt,
                        resetsText: win.resetsText
                      });
                      const resetMeta = win.resetsAt
                        ? [
                            resetLabel(
                              {
                                label: win.label,
                                usedPercent: win.usedPercent,
                                resetsAt: win.resetsAt,
                                resetsText: win.resetsText
                              },
                              now
                            ),
                            countdown(resetMs, now)
                          ]
                            .filter(Boolean)
                            .join(" · ")
                        : null;
                      const usedText =
                        win.usedPercent !== null ? `${win.usedPercent}% used` : "—";
                      const deltaText =
                        win.consumedDeltaPercent !== null && win.consumedDeltaPercent > 0
                          ? `+${win.consumedDeltaPercent}% in range`
                          : null;
                      const capText = win.capHitCount > 0 ? `100% observed ${win.capHitCount}×` : null;

                      return (
                        <div className="dashboard-quota-window" key={win.key}>
                          <div className="dashboard-quota-row">
                            <span className="dashboard-quota-name">{win.label}</span>
                            <span className="dashboard-quota-pct">{usedText}</span>
                          </div>
                          {win.usedPercent !== null && (
                            <div
                              className="dashboard-quota-meter"
                              role="progressbar"
                              aria-label={`${providerName} ${win.label} account quota used`}
                              aria-valuemin={0}
                              aria-valuemax={100}
                              aria-valuenow={Math.round(win.usedPercent)}
                            >
                              <span
                                className={`dashboard-quota-fill ${win.usedPercent >= 95 ? "is-high" : ""}`}
                                style={{ width: `${Math.min(100, Math.max(0, win.usedPercent))}%` }}
                              />
                            </div>
                          )}
                          {(resetMeta || deltaText || capText) && (
                            <div className="dashboard-quota-meta">
                              {[deltaText, capText, resetMeta].filter(Boolean).join(" · ")}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
                {history && <QuotaHistory history={history} openThread={openThread} />}
              </div>

              {/* Zone C: Token-mix mini-bar */}
              <TokenMixMiniBar totals={item.totals} />
            </article>
          );
        })}
        {quotaOnly.map(history => (
          <article className="dashboard-provider-card" key={history.backend}>
            <header className="dashboard-provider-head">
              <h3>{BACKEND_LABELS[history.backend]?.full ?? history.backend}</h3>
              <span className="ui-badge">No ledger turns</span>
            </header>
            <div className="dashboard-provider-zone is-quota">
              <span className="dashboard-zone-label">Account quota (recorded)</span>
              {history.windows.map(win => (
                <div className="dashboard-quota-row" key={win.windowKey}>
                  <span className="dashboard-quota-name">{win.label}</span>
                  <span>{win.latestUsedPercent === null ? "—" : `${win.latestUsedPercent}% used`}</span>
                </div>
              ))}
              <QuotaHistory history={history} openThread={openThread} />
            </div>
          </article>
        ))}
      </div>
    </section>
  );
}

function DailyStackedChartCard({ summary }: { summary: UsageAnalyticsSummaryResponse }) {
  const model = useMemo(() => buildDailyChartModel(summary), [summary]);
  const [activeIndex, setActiveIndex] = useState<number | null>(null);

  const inspected =
    activeIndex !== null && model.columns[activeIndex] ? model.columns[activeIndex]! : null;
  const labelStride =
    model.columns.length > 16
      ? Math.ceil(model.columns.length / 7)
      : model.columns.length > 8
        ? 2
        : 1;

  return (
    <section className="ui-card dashboard-daily-card" aria-label="Daily trend">
      <div className="ui-card-header">
        <div className="ui-card-header-main">
          <h2>Daily trend (UTC)</h2>
          <span className="meta">{model.unitLabel}</span>
        </div>
        <div className="dashboard-chart-legend">
          {model.activeBackends.map(bk => (
            <span className="dashboard-legend-item" key={bk}>
              <span className={`dashboard-provider-swatch is-${bk}`} aria-hidden="true" />
              {BACKEND_LABELS[bk]?.short ?? bk}
            </span>
          ))}
          {model.hasWeeklyReset && (
            <span className="dashboard-legend-item">
              <span className="dashboard-legend-reset" aria-hidden="true" />
              Weekly reset (inferred)
            </span>
          )}
          {(model.hasFiveHourCap || model.hasOtherCap) && (
            <span className="dashboard-legend-item">
              <span className="dashboard-legend-cap" aria-hidden="true" />
              100% observed (≥99.5%)
            </span>
          )}
        </div>
      </div>

      <div className="ui-card-body">
        {model.columns.length === 0 ? (
          <div className="ui-empty">No daily records in this window.</div>
        ) : (
          <>
            <div
              className="dashboard-daily-plot"
              role="img"
              aria-label={`Daily ${model.unitLabel}`}
            >
              <div className="dashboard-y-axis" aria-hidden="true">
                {model.yTicks.map(tick => (
                  <span key={tick.ratio} className="dashboard-y-tick">
                    {tick.label}
                  </span>
                ))}
              </div>

              <div className="dashboard-bars-area">
                <div className="dashboard-grid-lines" aria-hidden="true">
                  <span className="dashboard-grid-row" />
                  <span className="dashboard-grid-row" />
                  <span className="dashboard-grid-row" />
                </div>

                <div className="dashboard-bars-cols">
                  {model.columns.map((col, idx) => {
                    const showTick =
                      idx === 0 || idx === model.columns.length - 1 || idx % labelStride === 0;
                    const isFocused = activeIndex === idx;
                    const tooltip = [
                      col.date,
                      col.estimatedUsd !== null ? formatEstimatedUsd(col.estimatedUsd) : null,
                      `${col.turns} turns`,
                      ...col.weeklyResetLabels,
                      ...col.capHitLabels
                    ]
                      .filter(Boolean)
                      .join(" · ");

                    return (
                      <button
                        key={col.date}
                        type="button"
                        className={`dashboard-day-col ${isFocused ? "is-active" : ""} ${col.weeklyResetLabels.length > 0 ? "has-reset" : ""}`}
                        title={tooltip}
                        aria-label={tooltip}
                        onMouseEnter={() => setActiveIndex(idx)}
                        onMouseLeave={() => setActiveIndex(null)}
                        onFocus={() => setActiveIndex(idx)}
                        onBlur={() => setActiveIndex(null)}
                      >
                        <div className="dashboard-day-cap-slot" aria-hidden="true">
                          {col.capHitLabels.length > 0 && (
                            <span
                              className="dashboard-day-cap-diamond"
                              title={col.capHitLabels.join(" · ")}
                            />
                          )}
                        </div>
                        <div className="dashboard-day-stack">
                          {col.segments.length > 0 ? (
                            col.segments.map(seg => (
                              <span
                                key={`${col.date}:${seg.backend}`}
                                className={`dashboard-day-seg is-${seg.backend}`}
                                style={{
                                  height: `${Math.max(3, (seg.value / model.maxValue) * 100)}%`
                                }}
                              />
                            ))
                          ) : col.totalValue > 0 ? (
                            <span
                              className="dashboard-day-seg"
                              style={{
                                height: `${Math.max(3, (col.totalValue / model.maxValue) * 100)}%`
                              }}
                            />
                          ) : null}
                        </div>
                        <span className="dashboard-x-tick">{showTick ? col.shortDate : ""}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            <div className="dashboard-chart-readout" aria-live="polite">
              {inspected ? (
                <>
                  <strong>{inspected.date}</strong>
                  <span className="dashboard-tabular">
                    {inspected.estimatedUsd !== null
                      ? formatEstimatedUsd(inspected.estimatedUsd)
                      : formatTokenCount(inspected.totalValue)}
                  </span>
                  <span className="meta">{inspected.turns} turns</span>
                  {inspected.segments.map(seg => (
                    <span className="dashboard-readout-chip" key={seg.backend}>
                      <span
                        className={`dashboard-provider-swatch is-${seg.backend}`}
                        aria-hidden="true"
                      />
                      {BACKEND_LABELS[seg.backend]?.short ?? seg.backend}{" "}
                      {seg.estimatedUsd !== null
                        ? formatEstimatedUsd(seg.estimatedUsd)
                        : `${seg.turns}t`}
                    </span>
                  ))}
                  {inspected.weeklyResetLabels.map(label => (
                    <span className="ui-badge" key={label}>
                      {label}
                    </span>
                  ))}
                  {inspected.capHitLabels.map(label => (
                    <span className="ui-badge is-attention" key={label}>
                      {label}
                    </span>
                  ))}
                </>
              ) : (
                <span className="meta">
                  Hover or focus a day bar to inspect provider figures and quota window events.
                </span>
              )}
            </div>
          </>
        )}
      </div>
    </section>
  );
}

function TotalsDetailPanel({
  totals,
  title,
  onViewJson
}: {
  totals: UsageMetricsTotals;
  title: string;
  onViewJson: () => void;
}) {
  const peakPct = contextPeakPercent(totals.peakContextUsed, totals.contextWindow);
  const usd = totals.estimatedUsdBreakdown;
  return (
    <div className="dashboard-drilldown" aria-label={`${title} details`}>
      <div className="dashboard-drilldown-head">
        <span className="meta">
          {totals.turns} turns · {totals.stepCount} steps · {totals.toolCalls} tool calls
          {totals.over1hTurns > 0 ? ` · >1h gap: ${totals.over1hTurns}` : ""}
        </span>
        <button type="button" className="secondary" onClick={onViewJson}>
          <Braces size={13} />
          <span>Inspect JSON</span>
        </button>
      </div>
      <div className="ui-kv-grid">
        <div className="ui-kv-item">
          <span className="ui-kv-label">Uncached input</span>
          <span className="ui-kv-value">
            {totals.exactTokenTurns > 0 ? formatTokenCount(totals.uncachedInputTokens) : "—"}
          </span>
        </div>
        <div className="ui-kv-item">
          <span className="ui-kv-label">Cache read</span>
          <span className="ui-kv-value">
            {totals.exactTokenTurns > 0 ? formatTokenCount(totals.cacheReadTokens) : "—"}
          </span>
        </div>
        <div className="ui-kv-item">
          <span className="ui-kv-label">Cache write</span>
          <span className="ui-kv-value">
            {totals.exactTokenTurns > 0
              ? `${formatTokenCount(totals.cacheWriteTokens)} (5m ${formatTokenCount(totals.cacheWrite5mTokens)} · 1h ${formatTokenCount(totals.cacheWrite1hTokens)})`
              : "—"}
          </span>
        </div>
        <div className="ui-kv-item">
          <span className="ui-kv-label">Output / Reasoning</span>
          <span className="ui-kv-value">
            {totals.exactTokenTurns > 0
              ? `${formatTokenCount(totals.outputTokens)} / ${formatTokenCount(totals.reasoningTokens)}`
              : "—"}
          </span>
        </div>
        <div className="ui-kv-item">
          <span className="ui-kv-label">Cache hit rate</span>
          <span className="ui-kv-value">{formatCacheHitRate(totals.cacheHitRate)}</span>
        </div>
        <div className="ui-kv-item">
          <span className="ui-kv-label">Peak context</span>
          <span className="ui-kv-value">{peakPct === null ? "—" : `${peakPct}%`}</span>
        </div>
      </div>
      {usd && (
        <div className="meta dashboard-tabular">
          API equiv. split: In {formatEstimatedUsd(usd.uncachedInput)} · Read{" "}
          {formatEstimatedUsd(usd.cacheRead)} · Write {formatEstimatedUsd(usd.cacheWrite)} · Out{" "}
          {formatEstimatedUsd(usd.output)}
          {usd.reasoning > 0 ? ` · Reasoning ${formatEstimatedUsd(usd.reasoning)}` : ""}
        </div>
      )}
    </div>
  );
}

function ThreadDrilldownPanel({
  host,
  threadId,
  range,
  backend,
  openThread,
  onInspectJson
}: {
  host: HostStatus;
  threadId: string;
  range: UsageAnalyticsRange;
  backend: DashboardBackendFilter;
  openThread: (id: string) => void;
  onInspectJson: InspectJson;
}) {
  const prefix = hostKey(host);
  const query = buildDashboardQuery(range, backend);
  const detail = useQuery({
    queryKey: [...prefix, "usage-analytics", "thread-detail", threadId, range, backend],
    enabled: host.state === "connected",
    retry: false,
    staleTime: 30_000,
    queryFn: () =>
      window.nexus.call(host.serverId, "getThreadUsageAnalytics", threadId, query).then(unwrap)
  });

  if (detail.isLoading && !detail.data) {
    return <div className="dashboard-drilldown meta">Loading turn telemetry…</div>;
  }
  if (detail.isError && !detail.data) {
    return (
      <div className="dashboard-drilldown">
        <p className="error">Turn telemetry unavailable.</p>
        <button type="button" className="secondary" onClick={() => void detail.refetch()}>
          Retry
        </button>
      </div>
    );
  }

  const turns = detail.data?.turns ?? [];
  const summaryThread = detail.data?.thread;
  const totalTurns = summaryThread?.totals.turns;
  const turnCoverage = totalTurns === undefined
    ? `${turns.length} turn rows returned · Total unknown`
    : `${turns.length} of ${totalTurns} recorded turns${totalTurns > turns.length
      ? ` · ${totalTurns - turns.length} omitted`
      : ""}`;

  return (
    <div className="dashboard-drilldown" aria-label="Turn-by-turn telemetry">
      {detail.isError && (
        <DashboardQueryNotice
          message="Turn telemetry refresh failed. Showing stale data."
          retry={() => void detail.refetch()}
        />
      )}
      <div className="dashboard-drilldown-head">
        <span className="meta">
          {turnCoverage}
          {summaryThread?.models.length ? ` · ${summaryThread.models.join(", ")}` : ""}
          {summaryThread ? ` · ${summaryThread.totals.toolCalls} tool calls` : ""}
        </span>
        <div className="inline-actions">
          {detail.data && (
            <button
              type="button"
              className="secondary"
              onClick={() =>
                onInspectJson({
                  title: summaryThread?.title || "Thread telemetry",
                  totals: summaryThread?.totals ?? null,
                  details: detail.data,
                  window: detail.data?.window,
                  coverage: turnCoverage
                })
              }
            >
              <Braces size={13} />
              <span>JSON</span>
            </button>
          )}
          <button type="button" className="secondary" onClick={() => openThread(threadId)}>
            <span>Open thread</span>
            <ArrowUpRight size={13} />
          </button>
        </div>
      </div>

      {turns.length === 0 ? (
        <p className="meta">
          {totalTurns ? "No turn rows were returned." : "No turns recorded in this window."}
        </p>
      ) : (
        <div className="dashboard-turns-scroll">
          <div className="dashboard-turns-table">
            <div className="dashboard-turns-head">
              <span>Time</span>
              <span>Gap</span>
              <span>Origin</span>
              <span>Model</span>
              <span className="is-num">API equiv.</span>
              <span className="is-num">Hit rate</span>
              <span className="is-num">Cache write</span>
              <span className="is-num">Peak ctx</span>
            </div>
            {turns.map((turn: ThreadUsageTurnItem) => {
              const isCtxOnly = turn.tokenMetricsKind === "context_only";
              const origin = turn.causalOrigin ?? turn.inputOrigin;
              const peakPct = contextPeakPercent(turn.peakContextUsed, turn.contextWindow);
              return (
                <div
                  className="dashboard-turn-row"
                  key={`${turn.backend}:${turn.backendSessionId}:${turn.turnId}`}
                >
                  <span className="meta" title={turn.startedAt}>
                    {formatTurnTime(turn.startedAt)}
                  </span>
                  <span>
                    <span className="ui-badge" title={(turn.resumption ?? "unknown").replaceAll("_", " ")}>
                      {turn.prevTurnGapSec === null
                        ? "First"
                        : formatGapDuration(turn.prevTurnGapSec)}
                    </span>
                  </span>
                  <span className="meta">{formatOriginLabel(origin)}</span>
                  <span className="dashboard-turn-model" title={turn.model ?? undefined}>
                    <BackendIcon backend={turn.backend} size={12} />
                    <span>{turn.model ?? "—"}</span>
                    {isCtxOnly && <span className="ui-badge">Context-only</span>}
                  </span>
                  <span className="is-num" title={turn.usageUncertain ? "Uncertain result boundaries" : undefined}>
                    {turn.usageUncertain ? "≈ " : ""}{formatEstimatedUsd(turn.estimatedUsd)}
                  </span>
                  <span className="is-num">
                    {isCtxOnly ? "—" : formatCacheHitRate(turn.cacheHitRate)}
                  </span>
                  <span className="is-num">
                    {isCtxOnly
                      ? `Ctx ${formatTokenCount(turn.sumStepContext)}`
                      : formatTokenCount(turn.cacheWriteTokens)}
                  </span>
                  <span className="is-num">{peakPct === null ? "—" : `${peakPct}%`}</span>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

function BreakdownSection({
  host,
  summary,
  range,
  backend,
  tab,
  setTab,
  selectedKey,
  setSelectedKey,
  openThread,
  onInspectJson
}: {
  host: HostStatus;
  summary: UsageAnalyticsSummaryResponse;
  range: UsageAnalyticsRange;
  backend: DashboardBackendFilter;
  tab: DashboardBreakdownTab;
  setTab: (tab: DashboardBreakdownTab) => void;
  selectedKey: string | null;
  setSelectedKey: (key: string | null) => void;
  openThread: (id: string) => void;
  onInspectJson: InspectJson;
}) {
  const prefix = hostKey(host);
  const [threadSort, setThreadSort] = useState<UsageAnalyticsThreadSort>("cost");
  const query = buildDashboardQuery(range, backend);
  const threadQuery = buildDashboardThreadQuery(range, backend, threadSort);

  const bots = useQuery({
    queryKey: [...prefix, "usage-analytics", "bots", range, backend],
    enabled: host.state === "connected" && tab === "bots",
    retry: false,
    staleTime: 30_000,
    queryFn: () => window.nexus.call(host.serverId, "listBotUsageAnalytics", query).then(unwrap)
  });

  const threads = useQuery({
    queryKey: [...prefix, "usage-analytics", "threads", range, backend, threadSort],
    enabled: host.state === "connected" && tab === "threads",
    retry: false,
    staleTime: 30_000,
    queryFn: () =>
      window.nexus.call(host.serverId, "listThreadUsageAnalytics", threadQuery).then(unwrap)
  });

  const switchTab = (next: DashboardBreakdownTab) => {
    setTab(next);
    setSelectedKey(null);
  };

  const botItems: BotUsageAnalyticsItem[] = bots.data?.items ?? [];
  const projectItems: UsageProjectBreakdown[] = summary.byProject ?? [];
  const modelItems: UsageModelBreakdown[] = summary.byModel ?? [];
  const threadItems: ThreadUsageAnalyticsItem[] = threads.data?.items ?? [];

  const items = { bots: botItems, projects: projectItems, models: modelItems, threads: threadItems }[tab];
  const shares = useMemo(() => computeBreakdownShares(items, summary.totals), [items, summary.totals]);
  const directTurnsByProject = useMemo(() => new Map(summary.attribution?.flatMap(item => {
    if (item.kind === "bot") return [];
    return [[item.id, item.totals.turns] as const];
  })), [summary.attribution]);

  const toggleRow = (key: string) => {
    setSelectedKey(selectedKey === key ? null : key);
  };

  return (
    <section className="ui-card dashboard-breakdown-card" aria-label="Telemetry breakdown">
      <div className="ui-card-header dashboard-breakdown-header">
        <div className="dashboard-breakdown-controls">
          <h2>Breakdown</h2>
          <div className="ui-segmented" role="group" aria-label="Breakdown dimension">
            {DASHBOARD_BREAKDOWNS.map(([id, label]) => (
              <button
                key={id}
                type="button"
                aria-pressed={tab === id}
                onClick={() => switchTab(id)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="dashboard-breakdown-right">
          {tab === "threads" && (
            <label className="dashboard-sort-label">
              <span className="meta">Sort</span>
              <select
                aria-label="Sort threads"
                value={threadSort}
                onChange={e => {
                  setThreadSort(e.target.value as UsageAnalyticsThreadSort);
                  setSelectedKey(null);
                }}
              >
                {DASHBOARD_THREAD_SORTS.map(([id, label]) => (
                  <option key={id} value={id}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
      </div>

      <div className="dashboard-breakdown-note meta">
        <span>Share of all {BREAKDOWN_METRIC_LABELS[shares.mode]} in the selected period and provider filter.</span>
        {tab === "bots" && <span>Bot totals include Home and Work. Direct work and unassigned threads are listed separately.</span>}
        {tab === "projects" && <span>All work by project, including direct and Bot-attributed work.</span>}
        {tab === "threads" && threads.data && (
          <span>{describeThreadCoverage(threads.data, threadQuery.limit ?? 50)}</span>
        )}
      </div>
      <div className="ui-card-body is-flush">
        {/* BOTS TAB */}
        {tab === "bots" && (
          <>
            {summary.attribution?.filter(row => row.kind !== "bot").map(row => (
              <div className="dashboard-breakdown-note meta" key={JSON.stringify([row.kind, row.id])}>
                <span>{row.kind === "unassigned" ? "Direct · No project" : "Direct · " + row.label}</span>
                <span>{row.totals.turns} turns · {formatDashboardAmount(row.totals)} · {formatBreakdownShare(shareForItem(row.totals, summary.totals).sharePercent)}</span>
              </div>
            ))}
            {bots.isLoading && !bots.data && (
              <div className="ui-empty">Loading Bot telemetry…</div>
            )}
            {bots.isError && (
              <DashboardQueryNotice
                message={bots.data ? "Bot telemetry refresh failed. Showing stale data."
                  : "Partial dashboard: Bot telemetry unavailable."}
                retry={() => void bots.refetch()}
              />
            )}
            {bots.data && !bots.isError && botItems.length === 0 && (
              <div className="ui-empty">No Bot turns recorded for this filter.</div>
            )}
            {botItems.length > 0 && (
              <div className="dashboard-breakdown-list">
                {botItems.map((bot, idx) => {
                  const key = `bot:${bot.botId}`;
                  const expanded = selectedKey === key;
                  const share = shares.values[idx]!;
                  const exactTok = totalExactTokens(bot.totals);

                  return (
                    <div
                      key={key}
                      className={`dashboard-breakdown-item ${expanded ? "is-expanded" : ""}`}
                    >
                      <button
                        type="button"
                        className="dashboard-breakdown-trigger"
                        aria-expanded={expanded}
                        onClick={() => toggleRow(key)}
                      >
                        {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                        <div className="dashboard-breakdown-main">
                          <div className="dashboard-breakdown-top">
                            <span className="dashboard-breakdown-name">
                              <strong>{bot.name}</strong>
                              <span className="meta">@{bot.slug}</span>
                              {bot.isLeader && <span className="ui-badge">Leader</span>}
                              <span className="ui-badge">{bot.threads.length} threads</span>
                              {bot.wakeCount > 0 && (
                                <span className="meta">{bot.wakeCount} wakes</span>
                              )}
                            </span>
                            <span className="dashboard-breakdown-stats">
                              <strong>{formatDashboardAmount(bot.totals)}</strong>
                              <span className="meta dashboard-share-pct">
                                {formatBreakdownShare(share.sharePercent)}
                              </span>
                              <span className="meta dashboard-turn-stat">{bot.totals.turns}t</span>
                              <span className="meta dashboard-tok-stat">
                                {exactTok > 0
                                  ? `${formatTokenCount(exactTok)} tok`
                                  : `Ctx ${formatTokenCount(bot.totals.sumStepContext)}`}
                              </span>
                            </span>
                          </div>
                          <div className="dashboard-share-track">
                            <div
                              className="dashboard-share-fill"
                              style={{ width: `${share.barPercent}%` }}
                            />
                          </div>
                        </div>
                      </button>

                      {expanded && (
                        <div className="dashboard-drilldown" aria-label={`${bot.name} threads`}>
                          <div className="dashboard-drilldown-head">
                            <span className="meta">
                              Cache hit {formatCacheHitRate(bot.totals.cacheHitRate)} · Cache write{" "}
                              {bot.totals.exactTokenTurns > 0
                                ? formatTokenCount(bot.totals.cacheWriteTokens)
                                : "—"}
                              {bot.totals.over1hTurns > 0
                                ? ` · >1h gap: ${bot.totals.over1hTurns}`
                                : ""}
                            </span>
                            <button
                              type="button"
                              className="secondary"
                              onClick={() => onInspectJson({ title: `Bot: ${bot.name}`, totals: bot.totals, details: bot, window: bots.data?.window })}
                            >
                              <Braces size={13} />
                              <span>JSON</span>
                            </button>
                          </div>
                          {bot.threads.length > 0 ? (
                            <div className="dashboard-subthread-list">
                              {bot.threads.map(thread => {
                                const roleLabel = formatBotRoleLabel(thread.botRole);
                                return (
                                  <div
                                    className="dashboard-subthread-row"
                                    key={thread.conversationId}
                                  >
                                    <div className="dashboard-subthread-main">
                                      <span className="dashboard-breakdown-name">
                                        <span>{thread.title || "Untitled thread"}</span>
                                        {roleLabel && <span className="ui-badge">{roleLabel}</span>}
                                        <span className="dashboard-backend-icons">
                                          {thread.backends.map(b => (
                                            <BackendIcon key={b} backend={b} size={12} />
                                          ))}
                                        </span>
                                      </span>
                                      <span className="meta dashboard-tabular">
                                        {formatDashboardAmount(thread.totals)} ·{" "}
                                        {thread.totals.turns} turns · Hit{" "}
                                        {formatCacheHitRate(thread.totals.cacheHitRate)}
                                      </span>
                                    </div>
                                    <button
                                      type="button"
                                      className="secondary"
                                      onClick={() => openThread(thread.conversationId)}
                                    >
                                      <span>Open thread</span>
                                      <ArrowUpRight size={13} />
                                    </button>
                                  </div>
                                );
                              })}
                            </div>
                          ) : (
                            <p className="meta">No constituent threads recorded.</p>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </>
        )}

        {/* PROJECTS TAB */}
        {tab === "projects" && (
          <>
            {projectItems.length === 0 ? (
              <div className="ui-empty">No Project turns recorded for this filter.</div>
            ) : (
              <div className="dashboard-breakdown-list">
                {projectItems.map((item, idx) => {
                  const key = `project:${item.projectId ?? "__unassigned__"}`;
                  const expanded = selectedKey === key;
                  const share = shares.values[idx]!;
                  const exactTok = totalExactTokens(item.totals);
                  const label = item.projectName || "No project";
                  const directTurns = summary.attribution?.length
                    ? directTurnsByProject.get(item.projectId) ?? 0
                    : null;

                  return (
                    <div
                      key={key}
                      className={`dashboard-breakdown-item ${expanded ? "is-expanded" : ""}`}
                    >
                      <button
                        type="button"
                        className="dashboard-breakdown-trigger"
                        aria-expanded={expanded}
                        onClick={() => toggleRow(key)}
                      >
                        {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                        <div className="dashboard-breakdown-main">
                          <div className="dashboard-breakdown-top">
                            <span className="dashboard-breakdown-name">
                              <strong>{label}</strong>
                              {!item.projectId && <span className="ui-badge">Unassigned</span>}
                              <span className="meta">
                                {directTurns !== null && directTurns <= item.totals.turns
                                  ? `${directTurns} direct · ${item.totals.turns - directTurns} Bot turns`
                                  : "Turn attribution unavailable"}
                              </span>
                            </span>
                            <span className="dashboard-breakdown-stats">
                              <strong>{formatDashboardAmount(item.totals)}</strong>
                              <span className="meta dashboard-share-pct">
                                {formatBreakdownShare(share.sharePercent)}
                              </span>
                              <span className="meta dashboard-turn-stat">{item.totals.turns}t</span>
                              <span className="meta dashboard-tok-stat">
                                {exactTok > 0
                                  ? `${formatTokenCount(exactTok)} tok`
                                  : `Ctx ${formatTokenCount(item.totals.sumStepContext)}`}
                              </span>
                            </span>
                          </div>
                          <div className="dashboard-share-track">
                            <div
                              className="dashboard-share-fill"
                              style={{ width: `${share.barPercent}%` }}
                            />
                          </div>
                        </div>
                      </button>
                      {expanded && (
                        <TotalsDetailPanel
                          totals={item.totals}
                          title={label}
                          onViewJson={() => onInspectJson({ title: `Project: ${label}`, totals: item.totals, details: item })}
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </>
        )}

        {/* MODELS TAB */}
        {tab === "models" && (
          <>
            {modelItems.length === 0 ? (
              <div className="ui-empty">No Model turns recorded for this filter.</div>
            ) : (
              <div className="dashboard-breakdown-list">
                {modelItems.map((item, idx) => {
                  const key = `model:${item.backend}:${item.model ?? "unknown"}`;
                  const expanded = selectedKey === key;
                  const share = shares.values[idx]!;
                  const exactTok = totalExactTokens(item.totals);
                  const isCtxOnly =
                    item.totals.exactTokenTurns === 0 && item.totals.contextOnlyTurns > 0;
                  const label = item.model ?? `${BACKEND_LABELS[item.backend]?.full ?? item.backend} (unknown)`;

                  return (
                    <div
                      key={key}
                      className={`dashboard-breakdown-item ${expanded ? "is-expanded" : ""}`}
                    >
                      <button
                        type="button"
                        className="dashboard-breakdown-trigger"
                        aria-expanded={expanded}
                        onClick={() => toggleRow(key)}
                      >
                        {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                        <div className="dashboard-breakdown-main">
                          <div className="dashboard-breakdown-top">
                            <span className="dashboard-breakdown-name">
                              <BackendIcon backend={item.backend} size={13} />
                              <strong title={label}>{label}</strong>
                              {isCtxOnly ? (
                                <span className="ui-badge">Context-only</span>
                              ) : !item.priced ? (
                                <span className="ui-badge">Unpriced</span>
                              ) : null}
                            </span>
                            <span className="dashboard-breakdown-stats">
                              <strong>{formatDashboardAmount(item.totals)}</strong>
                              <span className="meta dashboard-share-pct">
                                {formatBreakdownShare(share.sharePercent)}
                              </span>
                              <span className="meta dashboard-turn-stat">{item.totals.turns}t</span>
                              <span className="meta dashboard-tok-stat">
                                {exactTok > 0
                                  ? `${formatTokenCount(exactTok)} tok`
                                  : `Ctx ${formatTokenCount(item.totals.sumStepContext)}`}
                              </span>
                            </span>
                          </div>
                          <div className="dashboard-share-track">
                            <div
                              className={`dashboard-share-fill is-${item.backend}`}
                              style={{ width: `${share.barPercent}%` }}
                            />
                          </div>
                        </div>
                      </button>
                      {expanded && (
                        <TotalsDetailPanel
                          totals={item.totals}
                          title={label}
                          onViewJson={() => onInspectJson({ title: `Model: ${label}`, totals: item.totals, details: item })}
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </>
        )}

        {/* THREADS TAB */}
        {tab === "threads" && (
          <>
            {threads.isLoading && !threads.data && (
              <div className="ui-empty">Loading Thread telemetry…</div>
            )}
            {threads.isError && (
              <DashboardQueryNotice
                message={threads.data ? "Thread telemetry refresh failed. Showing stale data."
                  : "Partial dashboard: Thread telemetry unavailable."}
                retry={() => void threads.refetch()}
              />
            )}
            {threads.data && !threads.isError && threadItems.length === 0 && (
              <div className="ui-empty">No Threads recorded for this filter.</div>
            )}
            {threadItems.length > 0 && (
              <div className="dashboard-breakdown-list">
                {threadItems.map((item, idx) => {
                  const key = `thread:${item.conversationId}`;
                  const expanded = selectedKey === key;
                  const share = shares.values[idx]!;
                  const exactTok = totalExactTokens(item.totals);
                  const roleLabel = formatBotRoleLabel(item.botRole);

                  return (
                    <div
                      key={key}
                      className={`dashboard-breakdown-item ${expanded ? "is-expanded" : ""}`}
                    >
                      <button
                        type="button"
                        className="dashboard-breakdown-trigger"
                        aria-expanded={expanded}
                        onClick={() => toggleRow(key)}
                      >
                        {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                        <div className="dashboard-breakdown-main">
                          <div className="dashboard-breakdown-top">
                            <span className="dashboard-breakdown-name">
                              <strong title={item.title || "Untitled thread"}>
                                {item.title || "Untitled thread"}
                              </strong>
                              {item.projectName && (
                                <span className="ui-badge">{item.projectName}</span>
                              )}
                              {item.botId ? (
                                <span className="ui-badge">
                                  {item.botName || "Bot-attributed"}
                                  {roleLabel ? ` · ${roleLabel}` : ""}
                                </span>
                              ) : <span className="ui-badge">Direct</span>}
                              <span className="dashboard-backend-icons">
                                {item.backends.map(b => (
                                  <BackendIcon key={b} backend={b} size={12} />
                                ))}
                              </span>
                            </span>
                            <span className="dashboard-breakdown-stats">
                              <strong>{formatDashboardAmount(item.totals)}</strong>
                              <span className="meta dashboard-share-pct">
                                {formatBreakdownShare(share.sharePercent)}
                              </span>
                              <span className="meta dashboard-turn-stat">{item.totals.turns}t</span>
                              <span className="meta dashboard-tok-stat">
                                {exactTok > 0
                                  ? `${formatTokenCount(exactTok)} tok`
                                  : `Ctx ${formatTokenCount(item.totals.sumStepContext)}`}
                              </span>
                            </span>
                          </div>
                          <div className="dashboard-share-track">
                            <div
                              className="dashboard-share-fill"
                              style={{ width: `${share.barPercent}%` }}
                            />
                          </div>
                        </div>
                      </button>

                      {expanded && (
                        <ThreadDrilldownPanel
                          host={host}
                          threadId={item.conversationId}
                          range={range}
                          backend={backend}
                          openThread={openThread}
                          onInspectJson={onInspectJson}
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );
}

function DashboardQueryNotice({ message, retry }: { message: string; retry: () => void }) {
  return (
    <div className="ui-banner is-error" role="status">
      <span>{message}</span>
      <button type="button" className="secondary" onClick={retry}>Retry</button>
    </div>
  );
}

function JsonDrawer({
  summary,
  detail,
  unifiedUsage,
  onClose
}: {
  summary: UsageAnalyticsSummaryResponse;
  detail: DashboardJson | null;
  unifiedUsage?: UnifiedUsageResponse;
  onClose: () => void;
}) {
  const [includeDetails, setIncludeDetails] = useState(false);
  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "failed">("idle");
  const title = detail?.title ?? "Telemetry JSON";
  const coverage = detail
    ? detail.coverage ?? "This export contains the data returned for the selected breakdown row."
    : "This export contains the summary and available quota snapshots. Quota history includes Thread and Bot references when available.";
  const formatted = useMemo(() => {
    if (includeDetails) {
      const telemetry = detail?.details ?? { summary, accountQuotaSnapshot: unifiedUsage };
      return JSON.stringify({ coverage, telemetry }, null, 2);
    }
    const aggregate = detail ? {
      window: exportPeriod(detail.window ?? summary.window),
      totals: detail.totals ? aggregateTotals(detail.totals) : null
    } : buildNeutralTelemetryJson(summary);
    return JSON.stringify(aggregate, null, 2);
  }, [coverage, detail, includeDetails, summary, unifiedUsage]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const copyJson = async () => {
    try {
      await navigator.clipboard.writeText(formatted);
      setCopyStatus("copied");
    } catch {
      setCopyStatus("failed");
    }
  };

  return (
    <div
      className="dashboard-json-backdrop"
      role="presentation"
      onClick={e => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside
        className="dashboard-json-drawer"
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <header className="dashboard-json-head">
          <div>
            <h2>{title}</h2>
            <p className="meta">{includeDetails ? "Detailed telemetry" : "Aggregate-only telemetry"}</p>
          </div>
          <div className="inline-actions">
            <button type="button" className="secondary" onClick={copyJson}>
              {copyStatus === "copied" ? <Check size={13} /> : <Copy size={13} />}
              <span>{copyStatus === "copied" ? "Copied" : "Copy"}</span>
            </button>
            <button
              type="button"
              className="icon-button"
              aria-label="Close JSON view"
              title="Close (Esc)"
              onClick={onClose}
            >
              <X size={16} />
            </button>
          </div>
        </header>
        <div className="dashboard-json-options">
          <label>
            <input type="checkbox" checked={includeDetails} onChange={event => {
              setIncludeDetails(event.target.checked);
              setCopyStatus("idle");
            }} />
            Include details with identifiers
          </label>
          <p className="meta">Details may contain identifiers, names, labels, session IDs, and provider error text.</p>
          {includeDetails && <p className="meta">{coverage}</p>}
          {copyStatus === "failed" && <p className="error" role="status">Clipboard copy failed.</p>}
        </div>
        <pre className="dashboard-json-pre">{formatted}</pre>
      </aside>
    </div>
  );
}

export type AnalyticsViewProps = {
  hosts: HostStatus[];
  hostId: string;
  setHostId: (id: string) => void;
  picker: boolean;
  openThread: (host: HostStatus, id: string) => void;
  initialRange?: UsageAnalyticsRange;
  initialBackend?: DashboardBackendFilter;
  initialBreakdown?: DashboardBreakdownTab;
  initialSelectedKey?: string | null;
  initialJsonOpen?: boolean;
};

/** `picker` shows the host choice here while the navigator that normally holds it is closed. */
export function AnalyticsView({
  hosts,
  hostId,
  setHostId,
  picker,
  openThread,
  initialRange = "7d",
  initialBackend = "all",
  initialBreakdown = "bots",
  initialSelectedKey = null,
  initialJsonOpen = false
}: AnalyticsViewProps) {
  const connected = hosts.filter(item => item.state === "connected");
  const host = connected.find(item => item.serverId === hostId) ?? connected[0];

  const [range, setRange] = useState<UsageAnalyticsRange>(initialRange);
  const [backend, setBackend] = useState<DashboardBackendFilter>(initialBackend);
  const [breakdown, setBreakdown] = useState<DashboardBreakdownTab>(initialBreakdown);
  const [selectedKey, setSelectedKey] = useState<string | null>(initialSelectedKey);
  const [jsonModal, setJsonModal] = useState<DashboardJson | "summary" | null>(
    initialJsonOpen ? "summary" : null
  );
  const [showSkills, setShowSkills] = useState(false);
  const queryClient = useQueryClient();
  const hostScope = host ? hostKey(host).join(":") : null;
  const previousHostScope = useRef(hostScope);
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);

  // Reset drill-down selection when host changes.
  useEffect(() => {
    if (previousHostScope.current === hostScope) return;
    previousHostScope.current = hostScope;
    setSelectedKey(null);
    setJsonModal(null);
  }, [hostScope]);

  const prefix = host ? hostKey(host) : ["host", "none", "none"];
  const query = buildDashboardQuery(range, backend);

  const summary = useQuery({
    queryKey: [...prefix, "usage-analytics", "summary", range, backend],
    enabled: Boolean(host && !showSkills),
    retry: false,
    staleTime: 30_000,
    queryFn: () =>
      window.nexus.call(host!.serverId, "getUsageAnalyticsSummary", query).then(unwrap)
  });

  // Share the exact cache key used by SidebarUsage / ProvidersPane for zero extra traffic.
  const unifiedUsage = useQuery({
    queryKey: [...prefix, "usage"],
    enabled: Boolean(host && !showSkills && host.info?.capabilities.usage !== false),
    retry: false,
    staleTime: 60_000,
    queryFn: () => window.nexus.call(host!.serverId, "getUnifiedUsage").then(unwrap)
  });

  const unsupported = !summary.data && isUnsupportedDashboardError(summary.error);
  const hasQuotaErrors = unifiedUsage.data?.backends.some(item =>
    item.error && summary.data?.byBackend.some(row => row.backend === item.backend)
  ) ?? false;

  const refresh = () => {
    if (!host) return;
    void queryClient.refetchQueries({
      queryKey: [...prefix, "usage-analytics", ...(showSkills ? ["skills"] : [])],
      type: "active"
    });
    if (!showSkills && host.info?.capabilities.usage !== false) void unifiedUsage.refetch();
  };

  return (
    <div className="page-view dashboard-view">
      <header className="page-header dashboard-header">
        <div className="dashboard-header-title">
          <h1>Dashboard</h1>
          {host && !picker && <span className="meta">{host.name}</span>}
          {picker && connected.length > 1 && (
            <select
              aria-label="Dashboard host"
              value={host?.serverId}
              onChange={e => setHostId(e.target.value)}
            >
              {connected.map(item => (
                <option key={item.serverId} value={item.serverId}>
                  {item.name}
                </option>
              ))}
            </select>
          )}
        </div>

        {host && (
          <div className="dashboard-header-actions">
            <div className="ui-segmented" role="group" aria-label="Time range">
              {DASHBOARD_RANGES.map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={range === id}
                  onClick={() => {
                    setRange(id);
                    setSelectedKey(null);
                    setJsonModal(null);
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="secondary"
              onClick={() => {
                setShowSkills(value => !value);
                setJsonModal(null);
              }}
            >
              {showSkills ? "Back to overview" : "Skill usage"}
            </button>
            {!showSkills && (
              <button
                type="button"
                className="secondary dashboard-json-btn"
                aria-pressed={Boolean(jsonModal)}
                disabled={!summary.data}
                onClick={() => setJsonModal(jsonModal ? null : "summary")}
              >
                <Braces size={13} />
                <span>JSON</span>
              </button>
            )}
            <button
              type="button"
              className="icon-button"
              aria-label="Refresh dashboard"
              title="Refresh dashboard"
              onClick={refresh}
            >
              <RefreshCw size={15} />
            </button>
          </div>
        )}
      </header>

      <div className="dashboard-body">
        {!host ? (
          <section className="ui-card">
            <div className="ui-empty">
              <strong>No host connected</strong>
              <span className="meta">Connect a Nexus Host to inspect recorded telemetry.</span>
            </div>
          </section>
        ) : (
          <div className="dashboard-content">
            {/* Compact provider filter strip */}
            <div className="dashboard-filter-bar">
              <div className="filter-chips dashboard-filter-chips" role="group" aria-label="Provider filter">
                {DASHBOARD_BACKENDS.map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    aria-pressed={backend === id}
                    onClick={() => {
                      setBackend(id);
                      setSelectedKey(null);
                      setJsonModal(null);
                    }}
                  >
                    {id !== "all" && <BackendIcon backend={id} size={12} />}
                    <span>{label}</span>
                  </button>
                ))}
              </div>
              <div className="dashboard-filter-meta">
                {!showSkills && summary.data && (
                  <span className="meta dashboard-tabular">{formatWindowSpan(summary.data)}</span>
                )}
              </div>
            </div>

            {showSkills ? (
              <section aria-label="Skill usage">
                <SkillUsageView key={hostScope} host={host} range={range} backend={backend} />
              </section>
            ) : unsupported ? (
              <section className="ui-card">
                <div className="ui-empty">
                  <strong>Update host to view telemetry</strong>
                  <span className="meta">
                    This host does not expose usage telemetry endpoints yet.
                  </span>
                  <button type="button" className="secondary" onClick={refresh}>Retry</button>
                </div>
              </section>
            ) : (
              <>
                {summary.isLoading && !summary.data && (
                  <p className="meta">Loading telemetry…</p>
                )}
                {summary.isError && (
                  <DashboardQueryNotice
                    message={summary.data ? "Telemetry refresh failed. Showing stale data." : "Telemetry unavailable."}
                    retry={() => void summary.refetch()}
                  />
                )}

                {summary.data && (
                  <>
                    {(summary.data.recovery?.length ?? 0) > 0 && (
                      <section className="ui-card" aria-label="Thread recovery">
                        <strong>Active threads and quota stops</strong>
                        <p className="meta">Grouped by provider. A shared quota is possible. Check history, artifacts and pending actions before resuming or choosing another model.</p>
                        {summary.data.recovery?.map(item => (
                          <div key={item.conversationId}>
                            <button type="button" className="secondary" onClick={() => openThread(host, item.conversationId)}>
                              {item.backend} · {item.status === "running" ? "Running" : "Quota stopped"} · {item.title || item.conversationId}
                            </button>
                            <span className="meta"> {item.model ?? "Model unknown"} · {item.toolCalls ?? "?"} tools · last completed turn {item.lastCompletedAt ?? "unknown"}
                              {item.status === "quota_stopped" && ` · reset ${item.resetAt ?? "unknown"}`}</span>
                          </div>
                        ))}
                      </section>
                    )}
                    {!!summary.data.totals.uncertainUsageTurns && (
                      <p className="meta">{summary.data.totals.uncertainUsageTurns} turns have uncertain result boundaries. Token totals and API equivalents may be incomplete.</p>
                    )}
                    <HeroSummaryRow
                      totals={summary.data.totals}
                      pricingVersion={summary.data.pricingVersion}
                      pricingNote={summary.data.pricingNote}
                    />

                    {summary.data.totals.turns === 0 && (
                      <ProviderCardsSection openThread={id => openThread(host, id)} summary={summary.data} now={now} />
                    )}
                    {summary.data.totals.turns === 0 ? (
                      <section className="ui-card dashboard-empty-card">
                        <div className="ui-empty">
                          <strong>No recorded turns in this window</strong>
                          <span className="meta">
                            Recorded turns and provider token telemetry will appear here for{" "}
                            {host.name}
                            {backend !== "all"
                              ? ` (${BACKEND_LABELS[backend]?.full ?? backend})`
                              : ""}
                            .
                          </span>
                        </div>
                      </section>
                    ) : (
                      <>
                        {(unifiedUsage.isError || hasQuotaErrors) && (
                          <DashboardQueryNotice
                            message={unifiedUsage.isError
                              ? unifiedUsage.data
                                ? "Account quota refresh failed. Showing stale quota data where available."
                                : "Partial dashboard: Account quota unavailable. Showing recorded quota where available."
                              : "Partial dashboard: Live account quota unavailable for some providers. Showing recorded quota where available."}
                            retry={() => void unifiedUsage.refetch()}
                          />
                        )}
                        <ProviderCardsSection
                          openThread={id => openThread(host, id)}
                          summary={summary.data}
                          unifiedUsage={unifiedUsage.data}
                          now={now}
                        />

                        <DailyStackedChartCard summary={summary.data} />

                        <BreakdownSection
                          host={host}
                          summary={summary.data}
                          range={range}
                          backend={backend}
                          tab={breakdown}
                          setTab={setBreakdown}
                          selectedKey={selectedKey}
                          setSelectedKey={setSelectedKey}
                          openThread={id => openThread(host, id)}
                          onInspectJson={setJsonModal}
                        />
                      </>
                    )}
                  </>
                )}
              </>
            )}
          </div>
        )}
      </div>

      {jsonModal && summary.data && previousHostScope.current === hostScope && (
        <JsonDrawer
          summary={summary.data}
          detail={jsonModal === "summary" ? null : jsonModal}
          unifiedUsage={unifiedUsage.data}
          onClose={() => setJsonModal(null)}
        />
      )}
    </div>
  );
}
