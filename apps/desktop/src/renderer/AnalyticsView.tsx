import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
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
  formatCacheHitRate,
  formatEstimatedUsd,
  formatGapDuration,
  formatTokenCount,
  pricingCoveragePercent,
  tokenCompositionShares,
  totalExactTokens,
  type BotUsageAnalyticsItem,
  type ThreadUsageAnalyticsItem,
  type ThreadUsageAnalyticsQuery,
  type ThreadUsageTurnItem,
  type UsageAnalyticsQuery,
  type UsageAnalyticsRange,
  type UsageAnalyticsSummaryResponse,
  type UsageAnalyticsThreadSort,
  type UsageDailyPoint,
  type UsageMetricsTotals,
  type UsageModelBreakdown,
  type UsageProjectBreakdown,
  type UsageQuotaHistoryBackend
} from "@nexus/client/usageAnalytics";
import { unwrap, type HostStatus } from "../shared/bridge";
import { BackendIcon } from "./BackendIcon";
import { hostKey } from "./Navigation";

export type DashboardBackendFilter = "all" | BackendKind;
export type DashboardBreakdownTab = "bots" | "projects" | "models" | "threads";

export const DASHBOARD_RANGES: readonly [UsageAnalyticsRange, string][] = [
  ["24h", "Today"],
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
  const unpriced = (totals.unpricedModelTurns ?? 0) + totals.contextOnlyTurns;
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
  const unpricedModelTurns = totals.unpricedModelTurns ?? 0;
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
    parts.push(`${unpricedModelTurns} unpriced`);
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
      const used = rem === null ? null : Math.max(0, Math.min(100, 100 - rem));
      const matchedHistory = historyEntry?.windows.find(
        hw =>
          (w.bucketId && hw.bucketId === w.bucketId) ||
          hw.label.toLowerCase() === w.label.toLowerCase()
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
          list.push(`${providerName} weekly reset`);
          weeklyResetsByDate.set(day, list);
        }
      }
      const shortCap = isShortCapWindow(w.durationMinutes, w.label);
      const capTag = shortCap ? `${providerName} 5h cap` : `${providerName} ${w.label} cap`;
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

export function buildNeutralTelemetryJson(
  summary: UsageAnalyticsSummaryResponse,
  unifiedUsage?: UnifiedUsageResponse
): Record<string, unknown> {
  return {
    generatedAt: summary.generatedAt,
    window: summary.window,
    pricingVersion: summary.pricingVersion ?? null,
    pricingSource: summary.pricingSource ?? null,
    totals: summary.totals,
    byBackend: summary.byBackend,
    byProject: summary.byProject,
    byModel: summary.byModel ?? [],
    attribution: summary.attribution ?? [],
    daily: summary.daily,
    dailyByBackend: summary.dailyByBackend ?? [],
    quotaHistory: summary.quotaHistory ?? [],
    cacheGapBuckets: summary.cacheGapBuckets,
    ...(unifiedUsage
      ? {
          accountQuotaSnapshot: {
            fetchedAt: unifiedUsage.fetchedAt,
            backends: unifiedUsage.backends.map(b => ({
              backend: b.backend,
              available: b.available,
              windows: b.windows,
              error: b.error
            }))
          }
        }
      : {})
  };
}

function resolveBreakdownMetricMode(
  items: ReadonlyArray<{ totals: UsageMetricsTotals }>
): "usd" | "weighted" | "context" | "turns" {
  if (items.some(i => (i.totals.estimatedUsd ?? 0) > 0)) return "usd";
  if (items.some(i => i.totals.exactTokenTurns > 0 && (i.totals.weightedTokens ?? 0) > 0)) {
    return "weighted";
  }
  if (items.some(i => i.totals.sumStepContext > 0)) return "context";
  return "turns";
}

function breakdownMetricValue(
  totals: UsageMetricsTotals,
  mode: "usd" | "weighted" | "context" | "turns"
): number | null {
  if (mode === "usd") {
    return totals.estimatedUsd !== null && totals.estimatedUsd !== undefined && totals.estimatedUsd > 0
      ? totals.estimatedUsd
      : null;
  }
  if (mode === "weighted") {
    return totals.exactTokenTurns > 0 && totals.weightedTokens !== null && totals.weightedTokens > 0
      ? totals.weightedTokens
      : null;
  }
  if (mode === "context") {
    return totals.sumStepContext > 0 ? totals.sumStepContext : null;
  }
  return totals.turns > 0 ? totals.turns : null;
}

export function computeBreakdownShares(
  items: ReadonlyArray<{ totals: UsageMetricsTotals }>
): {
  mode: "usd" | "weighted" | "context" | "turns";
  values: Array<{ value: number | null; sharePercent: number | null; barPercent: number }>;
} {
  const mode = resolveBreakdownMetricMode(items);
  const raw = items.map(item => breakdownMetricValue(item.totals, mode));
  const numeric = raw.filter((v): v is number => v !== null && v > 0);
  const sum = numeric.reduce((acc, v) => acc + v, 0);
  const max = Math.max(0, ...numeric);
  const values = raw.map(value => {
    if (value === null || value <= 0 || max <= 0 || sum <= 0) {
      return { value: null, sharePercent: null, barPercent: 0 };
    }
    return {
      value,
      sharePercent: Math.max(1, Math.min(100, Math.round((value / sum) * 100))),
      barPercent: Math.max(4, Math.round((value / max) * 100))
    };
  });
  return { mode, values };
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
    return d.toLocaleDateString([], { month: "short", day: "numeric" });
  };
  if (from && to) return `${fmt(from)} – ${fmt(to)}`;
  if (from) return `Since ${fmt(from)}`;
  return `Until ${fmt(to!)}`;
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
          <span className="meta">{coverage.summaryText}</span>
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

function ProviderCardsSection({
  summary,
  unifiedUsage,
  now
}: {
  summary: UsageAnalyticsSummaryResponse;
  unifiedUsage?: UnifiedUsageResponse;
  now: number;
}) {
  if (!summary.byBackend.length) return null;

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
                        win.usedPercent !== null ? `${Math.round(win.usedPercent)}% used` : "—";
                      const deltaText =
                        win.consumedDeltaPercent !== null && win.consumedDeltaPercent > 0
                          ? `+${Math.round(win.consumedDeltaPercent)}% in range`
                          : null;
                      const capText = win.capHitCount > 0 ? `cap ${win.capHitCount}×` : null;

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
              </div>

              {/* Zone C: Token-mix mini-bar */}
              <TokenMixMiniBar totals={item.totals} />
            </article>
          );
        })}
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
          <h2>Daily trend</h2>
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
              Weekly reset
            </span>
          )}
          {(model.hasFiveHourCap || model.hasOtherCap) && (
            <span className="dashboard-legend-item">
              <span className="dashboard-legend-cap" aria-hidden="true" />
              {model.hasFiveHourCap ? "5h cap" : "Quota cap"}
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
  onInspectJson: (title: string, payload: unknown) => void;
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

  return (
    <div className="dashboard-drilldown" aria-label="Turn-by-turn telemetry">
      <div className="dashboard-drilldown-head">
        <span className="meta">
          {turns.length} turn{turns.length === 1 ? "" : "s"}
          {summaryThread?.models.length ? ` · ${summaryThread.models.join(", ")}` : ""}
          {summaryThread ? ` · ${summaryThread.totals.toolCalls} tool calls` : ""}
        </span>
        <div className="inline-actions">
          {detail.data && (
            <button
              type="button"
              className="secondary"
              onClick={() =>
                onInspectJson(summaryThread?.title || "Thread telemetry", detail.data)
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
        <p className="meta">No turns recorded in this window.</p>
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
                    <span className="ui-badge">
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
                  <span className="is-num">{formatEstimatedUsd(turn.estimatedUsd)}</span>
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
  onInspectJson: (title: string, payload: unknown) => void;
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

  const botShares = useMemo(() => computeBreakdownShares(botItems), [botItems]);
  const projectShares = useMemo(() => computeBreakdownShares(projectItems), [projectItems]);
  const modelShares = useMemo(() => computeBreakdownShares(modelItems), [modelItems]);
  const threadShares = useMemo(() => computeBreakdownShares(threadItems), [threadItems]);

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
          {tab === "bots" && <span className="meta">Home and Bot-owned Threads combined</span>}
          {tab === "threads" && (
            <label className="dashboard-sort-label">
              <span className="meta">Sort</span>
              <select
                aria-label="Sort threads"
                value={threadSort}
                onChange={e => setThreadSort(e.target.value as UsageAnalyticsThreadSort)}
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

      <div className="ui-card-body is-flush">
        {/* BOTS TAB */}
        {tab === "bots" && (
          <>
            {bots.isLoading && !bots.data && (
              <div className="ui-empty">Loading Bot telemetry…</div>
            )}
            {bots.isError && !bots.data && (
              <div className="ui-empty">
                <span>Bot telemetry unavailable.</span>
                <button type="button" className="secondary" onClick={() => void bots.refetch()}>
                  Retry
                </button>
              </div>
            )}
            {bots.data && botItems.length === 0 && (
              <div className="ui-empty">No Bot turns recorded for this filter.</div>
            )}
            {botItems.length > 0 && (
              <div className="dashboard-breakdown-list">
                {botItems.map((bot, idx) => {
                  const key = `bot:${bot.botId}`;
                  const expanded = selectedKey === key;
                  const share = botShares.values[idx]!;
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
                                {share.sharePercent === null ? "—" : `${share.sharePercent}%`}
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
                              onClick={() => onInspectJson(`Bot: ${bot.name}`, bot)}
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
                  const share = projectShares.values[idx]!;
                  const exactTok = totalExactTokens(item.totals);
                  const label = item.projectName || "No project";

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
                            </span>
                            <span className="dashboard-breakdown-stats">
                              <strong>{formatDashboardAmount(item.totals)}</strong>
                              <span className="meta dashboard-share-pct">
                                {share.sharePercent === null ? "—" : `${share.sharePercent}%`}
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
                          onViewJson={() => onInspectJson(`Project: ${label}`, item)}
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
                  const share = modelShares.values[idx]!;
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
                                {share.sharePercent === null ? "—" : `${share.sharePercent}%`}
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
                          onViewJson={() => onInspectJson(`Model: ${label}`, item)}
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
            {threads.isError && !threads.data && (
              <div className="ui-empty">
                <span>Thread telemetry unavailable.</span>
                <button type="button" className="secondary" onClick={() => void threads.refetch()}>
                  Retry
                </button>
              </div>
            )}
            {threads.data && threadItems.length === 0 && (
              <div className="ui-empty">No Threads recorded for this filter.</div>
            )}
            {threadItems.length > 0 && (
              <div className="dashboard-breakdown-list">
                {threadItems.map((item, idx) => {
                  const key = `thread:${item.conversationId}`;
                  const expanded = selectedKey === key;
                  const share = threadShares.values[idx]!;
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
                              {item.botName && (
                                <span className="ui-badge">
                                  {item.botName}
                                  {roleLabel ? ` · ${roleLabel}` : ""}
                                </span>
                              )}
                              <span className="dashboard-backend-icons">
                                {item.backends.map(b => (
                                  <BackendIcon key={b} backend={b} size={12} />
                                ))}
                              </span>
                            </span>
                            <span className="dashboard-breakdown-stats">
                              <strong>{formatDashboardAmount(item.totals)}</strong>
                              <span className="meta dashboard-share-pct">
                                {share.sharePercent === null ? "—" : `${share.sharePercent}%`}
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

function JsonDrawer({
  title,
  subtitle,
  payload,
  onClose
}: {
  title: string;
  subtitle?: string;
  payload: unknown;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const formatted = useMemo(() => JSON.stringify(payload, null, 2), [payload]);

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

  const copyJson = () => {
    void navigator.clipboard?.writeText(formatted).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    });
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
            {subtitle && <p className="meta">{subtitle}</p>}
          </div>
          <div className="inline-actions">
            <button type="button" className="secondary" onClick={copyJson}>
              {copied ? <Check size={13} /> : <Copy size={13} />}
              <span>{copied ? "Copied" : "Copy"}</span>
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
  const [jsonModal, setJsonModal] = useState<{ title: string; payload: unknown } | null>(
    initialJsonOpen ? { title: "Raw telemetry JSON", payload: null } : null
  );
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);

  // Reset drill-down selection when host changes.
  useEffect(() => {
    setSelectedKey(null);
    setJsonModal(null);
  }, [host?.serverId]);

  const prefix = host ? hostKey(host) : ["host", "none", "none"];
  const query = buildDashboardQuery(range, backend);

  const summary = useQuery({
    queryKey: [...prefix, "usage-analytics", "summary", range, backend],
    enabled: Boolean(host && host.state === "connected"),
    retry: false,
    staleTime: 30_000,
    queryFn: () =>
      window.nexus.call(host!.serverId, "getUsageAnalyticsSummary", query).then(unwrap)
  });

  // Share the exact cache key used by SidebarUsage / ProvidersPane for zero extra traffic.
  const unifiedUsage = useQuery({
    queryKey: [...prefix, "usage"],
    enabled: Boolean(host && host.state === "connected" && host.info?.capabilities.usage !== false),
    retry: false,
    staleTime: 60_000,
    queryFn: () => window.nexus.call(host!.serverId, "getUnifiedUsage").then(unwrap)
  });

  const unsupported = isUnsupportedDashboardError(summary.error);

  const neutralJsonPayload = useMemo(
    () => (summary.data ? buildNeutralTelemetryJson(summary.data, unifiedUsage.data) : null),
    [summary.data, unifiedUsage.data]
  );

  const toggleRootJson = () => {
    if (jsonModal) {
      setJsonModal(null);
    } else if (neutralJsonPayload) {
      setJsonModal({ title: "Raw telemetry JSON", payload: neutralJsonPayload });
    }
  };

  const refresh = () => {
    if (!host) return;
    void summary.refetch();
    if (host.info?.capabilities.usage !== false) void unifiedUsage.refetch();
  };

  const activeJsonPayload =
    jsonModal && jsonModal.payload !== null
      ? jsonModal.payload
      : jsonModal
        ? neutralJsonPayload
        : null;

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
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="secondary dashboard-json-btn"
              aria-pressed={Boolean(jsonModal)}
              disabled={!summary.data}
              title="Open raw telemetry JSON"
              onClick={toggleRootJson}
            >
              <Braces size={13} />
              <span>JSON</span>
            </button>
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
                    }}
                  >
                    {id !== "all" && <BackendIcon backend={id} size={12} />}
                    <span>{label}</span>
                  </button>
                ))}
              </div>
              <div className="dashboard-filter-meta">
                {summary.isError && !unsupported && (
                  <span className="meta" role="status">
                    Unconfirmed
                  </span>
                )}
                {summary.data && (
                  <span className="meta dashboard-tabular">{formatWindowSpan(summary.data)}</span>
                )}
              </div>
            </div>

            {unsupported ? (
              <section className="ui-card">
                <div className="ui-empty">
                  <strong>Update host to view telemetry</strong>
                  <span className="meta">
                    This host does not expose usage telemetry endpoints yet. Update Nexus Host and refresh.
                  </span>
                </div>
              </section>
            ) : (
              <>
                {summary.isLoading && !summary.data && (
                  <p className="meta">Loading telemetry…</p>
                )}
                {summary.isError && !summary.data && (
                  <div className="ui-banner is-error">
                    <span>Telemetry unavailable.</span>
                    <button type="button" className="secondary" onClick={refresh}>
                      Retry
                    </button>
                  </div>
                )}

                {summary.data && (
                  <>
                    <HeroSummaryRow
                      totals={summary.data.totals}
                      pricingVersion={summary.data.pricingVersion}
                      pricingNote={summary.data.pricingNote}
                    />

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
                        <ProviderCardsSection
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
                          onInspectJson={(title, payload) => setJsonModal({ title, payload })}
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

      {jsonModal && activeJsonPayload !== null && (
        <JsonDrawer
          title={jsonModal.title}
          subtitle={
            host
              ? `${host.name} · ${DASHBOARD_RANGES.find(([id]) => id === range)?.[1] ?? range}${backend !== "all" ? ` · ${BACKEND_LABELS[backend]?.full ?? backend}` : ""}`
              : undefined
          }
          payload={activeJsonPayload}
          onClose={() => setJsonModal(null)}
        />
      )}
    </div>
  );
}
