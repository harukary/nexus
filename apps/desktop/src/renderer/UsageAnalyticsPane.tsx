import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ChevronDown, ChevronRight, Info, RefreshCw } from "lucide-react";
import { BACKEND_LABELS, type BackendKind } from "@nexus/client/types";
import {
  contextPeakPercent,
  formatCacheHitRate,
  formatGapDuration,
  formatTokenCount,
  type BotUsageAnalyticsItem,
  type ThreadUsageAnalyticsItem,
  type ThreadUsageAnalyticsQuery,
  type ThreadUsageTurnItem,
  type UsageAnalyticsInsight,
  type UsageAnalyticsQuery,
  type UsageAnalyticsRange,
  type UsageAnalyticsSummaryResponse,
  type UsageAnalyticsThreadSort,
  type UsageCacheGapBucket,
  type UsageCacheGapBucketKey,
  type UsageDailyPoint,
  type UsageMetricsTotals
} from "@nexus/client/usageAnalytics";
import { unwrap, type HostStatus } from "../shared/bridge";
import { BackendIcon } from "./BackendIcon";
import { hostKey } from "./Navigation";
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
  ["24h", "24h"],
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
  if (totals.exactTokenTurns > 0 && totals.weightedTokens !== null) return totals.weightedTokens;
  if (totals.sumStepContext > 0) return totals.sumStepContext;
  return totals.turns;
}

function KpiStrip({ totals }: { totals: UsageMetricsTotals }) {
  const primary = formatPrimaryLoad(totals);
  const mixedSub =
    !primary.contextOnly && totals.contextOnlyTurns > 0 && totals.sumStepContext > 0
      ? `+ ${formatTokenCount(totals.sumStepContext)} context-only`
      : primary.contextOnly
        ? "Context-only telemetry"
        : `${formatTokenCount(totals.cacheReadTokens)} cache read`;
  const outputSub =
    totals.exactTokenTurns === 0
      ? "No exact token telemetry"
      : totals.reasoningTokens > 0
        ? `incl. ${formatTokenCount(totals.reasoningTokens)} reasoning`
        : `${formatTokenCount(totals.uncachedInputTokens)} uncached in`;

  return (
    <section className="usage-analytics-kpi-grid" aria-label="Usage analytics summary">
      <div className="usage-analytics-kpi">
        <span className="ui-kv-label">{primary.label}</span>
        <strong className="usage-analytics-kpi-value">{primary.value}</strong>
        <span className="meta">{mixedSub}</span>
      </div>
      <div className="usage-analytics-kpi">
        <span className="ui-kv-label">Cache hit rate</span>
        <strong className="usage-analytics-kpi-value">{formatCacheHitRate(totals.cacheHitRate)}</strong>
        <span className={totals.over1hTurns > 0 ? "usage-analytics-meta-warn" : "meta"}>
          {totals.over1hTurns} cold (&gt;1h)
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

function InsightsStrip({
  insights,
  openThread,
  openBot
}: {
  insights: UsageAnalyticsInsight[];
  openThread: (id: string) => void;
  openBot: (botId: string) => void;
}) {
  if (!insights.length) return null;
  return (
    <section className="usage-analytics-insights" aria-label="Usage insights">
      {insights.map((insight, index) => (
        <div
          key={`${insight.code}:${insight.conversationId ?? insight.botId ?? index}`}
          className={`ui-banner usage-analytics-insight ${insight.severity === "warn" ? "is-warn" : ""}`}
        >
          {insight.severity === "warn" ? <AlertTriangle size={14} /> : <Info size={14} />}
          <div className="usage-analytics-insight-body">
            <div className="usage-analytics-insight-head">
              <span className={`ui-badge ${insight.severity === "warn" ? "is-attention" : "is-running"}`}>
                {insight.severity === "warn" ? "Warn" : "Info"}
              </span>
              <strong>{insight.title}</strong>
            </div>
            <p className="meta">{insight.detail}</p>
          </div>
          <div className="inline-actions">
            {insight.conversationId && (
              <button className="secondary" onClick={() => openThread(insight.conversationId!)}>
                Open thread
              </button>
            )}
            {insight.botId && (
              <button className="secondary" onClick={() => openBot(insight.botId!)}>
                View bot
              </button>
            )}
          </div>
        </div>
      ))}
    </section>
  );
}

function OverviewView({ summary }: { summary: UsageAnalyticsSummaryResponse }) {
  const gapRows = orderCacheGapBuckets(summary.cacheGapBuckets);
  const daily = normalizeDailySeries(summary.daily);
  const maxOrigin = Math.max(1, ...summary.byOrigin.map(item => loadScoreForBar(item.totals)));
  const maxProject = Math.max(1, ...summary.byProject.map(item => loadScoreForBar(item.totals)));
  const labelStride = daily.points.length > 14 ? Math.ceil(daily.points.length / 7) : daily.points.length > 7 ? 2 : 1;

  if (summary.totals.turns === 0) {
    return (
      <section className="ui-card">
        <div className="ui-empty">No usage turns recorded for this filter.</div>
      </section>
    );
  }

  return (
    <div className="usage-analytics-stack">
      <section className="ui-card">
        <div className="ui-card-header">
          <div className="ui-card-header-main">
            <h3>Cache gap buckets</h3>
          </div>
          <span className="meta">Turn gap vs cache reuse</span>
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
                  <span className={`ui-badge ${row.key === "over_1h" && row.bucket.turns > 0 ? "is-attention" : ""}`}>
                    {row.label}
                  </span>
                </span>
                <div className="usage-analytics-bar-track" title={`${row.bucket.turns} turns`}>
                  <div
                    className={`usage-analytics-bar-fill ${row.key === "over_1h" ? "is-warn" : ""}`}
                    style={{ width: `${row.sharePercent}%` }}
                  />
                </div>
                <span className="is-num">{row.bucket.turns}</span>
                <span className="is-num">{formatCacheHitRate(row.bucket.cacheHitRate)}</span>
                <span className="is-num">{formatTokenCount(row.bucket.avgCacheWritePerTurn)}</span>
              </div>
            ))}
          </div>
        </div>
      </section>

      <div className="usage-analytics-grid">
        <section className="ui-card">
          <div className="ui-card-header">
            <h3>By origin</h3>
            <span className="ui-badge">{summary.byOrigin.length}</span>
          </div>
          <div className="ui-card-body is-flush">
            {summary.byOrigin.length ? (
              <div className="ui-list">
                {summary.byOrigin.map(item => {
                  const load = formatPrimaryLoad(item.totals);
                  const pct = Math.max(4, Math.round((loadScoreForBar(item.totals) / maxOrigin) * 100));
                  return (
                    <div className="usage-analytics-breakdown-row" key={item.origin}>
                      <div className="usage-analytics-breakdown-top">
                        <span className="usage-analytics-breakdown-name">
                          <strong>{formatOriginLabel(item.origin)}</strong>
                          {load.contextOnly && <span className="ui-badge">Context-only</span>}
                        </span>
                        <span className="usage-analytics-metrics-inline">
                          <span>{load.value}</span>
                          <span className="meta">{formatCacheHitRate(item.totals.cacheHitRate)}</span>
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
              <div className="ui-empty">No origin data</div>
            )}
          </div>
        </section>

        <section className="ui-card">
          <div className="ui-card-header">
            <h3>By backend</h3>
            <span className="ui-badge">{summary.byBackend.length}</span>
          </div>
          <div className="ui-card-body is-flush">
            {summary.byBackend.length ? (
              <div className="ui-list">
                {summary.byBackend.map(item => {
                  const load = formatPrimaryLoad(item.totals);
                  const peak = formatPeakContextPercent(item.totals.peakContextUsed, item.totals.contextWindow);
                  return (
                    <div className="ui-list-row" key={item.backend}>
                      <div className="ui-list-row-main">
                        <div className="ui-list-row-title">
                          <BackendIcon backend={item.backend} size={14} />
                          <span>{BACKEND_LABELS[item.backend]?.full ?? item.backend}</span>
                          {load.contextOnly && <span className="ui-badge">Context-only</span>}
                        </div>
                        <div className="ui-list-row-meta">
                          {load.contextOnly
                            ? `Context load ${load.value} · Peak ${peak} · ${item.totals.turns} turns`
                            : `Hit ${formatCacheHitRate(item.totals.cacheHitRate)} · Write ${formatTokenCount(item.totals.cacheWriteTokens)} · ${item.totals.turns} turns`}
                        </div>
                      </div>
                      <div className="usage-analytics-row-stat">
                        <strong>{load.value}</strong>
                        <span className="meta">{load.contextOnly ? "Context load" : "Weighted"}</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="ui-empty">No backend data</div>
            )}
          </div>
        </section>

        <section className="ui-card">
          <div className="ui-card-header">
            <h3>By project</h3>
            <span className="ui-badge">{summary.byProject.length}</span>
          </div>
          <div className="ui-card-body is-flush">
            {summary.byProject.length ? (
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
                          <span className="meta">{formatCacheHitRate(item.totals.cacheHitRate)}</span>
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
              <div className="ui-empty">No project data</div>
            )}
          </div>
        </section>

        <section className="ui-card">
          <div className="ui-card-header">
            <h3>Daily trend</h3>
            <span className="meta">{daily.metricLabel}</span>
          </div>
          <div className="ui-card-body">
            {daily.points.length ? (
              <div className="usage-analytics-daily-chart" role="img" aria-label={`Daily ${daily.metricLabel}`}>
                {daily.points.map((entry, idx) => {
                  const showTick = idx === 0 || idx === daily.points.length - 1 || idx % labelStride === 0;
                  const tooltip = [
                    entry.date,
                    `${entry.point.turns} turns`,
                    entry.point.exactTokenTurns > 0
                      ? `Weighted ${formatTokenCount(entry.point.weightedTokens)}`
                      : `Context ${formatTokenCount(entry.point.sumStepContext)}`,
                    entry.point.exactTokenTurns > 0 ? `Write ${formatTokenCount(entry.point.cacheWriteTokens)}` : null
                  ]
                    .filter(Boolean)
                    .join(" · ");
                  return (
                    <div className="usage-analytics-daily-col" key={entry.date} title={tooltip}>
                      <div className="usage-analytics-daily-track">
                        <div
                          className="usage-analytics-daily-bar"
                          style={{ height: `${entry.percent}%` }}
                        />
                      </div>
                      <span className="usage-analytics-daily-tick">{showTick ? entry.shortDate : ""}</span>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="ui-empty">No daily data</div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}

function BotRoleBlock({ label, totals }: { label: string; totals: UsageMetricsTotals }) {
  const load = formatPrimaryLoad(totals);
  return (
    <div className="usage-analytics-bot-role">
      <div className="usage-analytics-bot-role-head">
        <strong>{label}</strong>
        <span className="meta">{totals.turns} turns</span>
      </div>
      <div className="usage-analytics-bot-role-stats">
        <div>
          <span className="ui-kv-label">{load.label}</span>
          <span className="ui-kv-value">{load.value}</span>
        </div>
        <div>
          <span className="ui-kv-label">Hit rate</span>
          <span className="ui-kv-value">{formatCacheHitRate(totals.cacheHitRate)}</span>
        </div>
        <div>
          <span className="ui-kv-label">Cache write</span>
          <span className="ui-kv-value">
            {totals.exactTokenTurns > 0 ? formatTokenCount(totals.cacheWriteTokens) : "—"}
          </span>
        </div>
        <div>
          <span className="ui-kv-label">&gt;1h cold</span>
          <span className="ui-kv-value">{totals.over1hTurns}</span>
        </div>
      </div>
    </div>
  );
}

function BotCard({
  bot,
  focused,
  openThread
}: {
  bot: BotUsageAnalyticsItem;
  focused: boolean;
  openThread: (id: string) => void;
}) {
  const load = formatPrimaryLoad(bot.totals);
  return (
    <section className={`ui-card ${focused ? "usage-analytics-card-focused" : ""}`}>
      <div className="ui-card-header">
        <div className="ui-card-header-main">
          <h3>{bot.name}</h3>
          <span className="meta">@{bot.slug}</span>
          {bot.isLeader && <span className="ui-badge">Leader</span>}
          {bot.status && bot.status !== "active" && <span className="ui-badge is-attention">{bot.status}</span>}
        </div>
        <span className="ui-badge">{bot.wakeCount} wakes</span>
      </div>
      <div className="ui-card-body">
        <div className="ui-kv-grid">
          <div className="ui-kv-item">
            <span className="ui-kv-label">Wakes</span>
            <span className="ui-kv-value">{bot.wakeCount}</span>
          </div>
          <div className="ui-kv-item">
            <span className="ui-kv-label">{load.label}</span>
            <span className="ui-kv-value">{load.value}</span>
          </div>
          <div className="ui-kv-item">
            <span className="ui-kv-label">Cache hit rate</span>
            <span className="ui-kv-value">{formatCacheHitRate(bot.totals.cacheHitRate)}</span>
          </div>
          <div className="ui-kv-item">
            <span className="ui-kv-label">&gt;1h cold resumes</span>
            <span className={`ui-kv-value ${bot.totals.over1hTurns > 0 ? "usage-analytics-value-warn" : ""}`}>
              {bot.totals.over1hTurns}
            </span>
          </div>
          <div className="ui-kv-item">
            <span className="ui-kv-label">Turns</span>
            <span className="ui-kv-value">{bot.totals.turns}</span>
          </div>
        </div>

        <div className="usage-analytics-bot-split">
          <BotRoleBlock label="Home" totals={bot.home} />
          <BotRoleBlock label="Work" totals={bot.work} />
        </div>

        {bot.threads.length > 0 && (
          <div className="usage-analytics-bot-threads">
            <div className="usage-analytics-subheading">Threads ({bot.threads.length})</div>
            <div className="ui-list">
              {bot.threads.map(thread => {
                const threadLoad = formatPrimaryLoad(thread.totals);
                return (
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
                        {thread.totals.turns} turns · {threadLoad.label} {threadLoad.value} · Hit{" "}
                        {formatCacheHitRate(thread.totals.cacheHitRate)}
                      </div>
                    </div>
                    <div className="ui-list-row-actions">
                      <button className="secondary" onClick={() => openThread(thread.conversationId)}>
                        Open thread
                      </button>
                    </div>
                  </div>
                );
              })}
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
              <span className="is-num">Hit rate</span>
              <span className="is-num">Cache write</span>
              <span className="is-num">Peak ctx</span>
            </div>
            {turns.map((turn: ThreadUsageTurnItem) => {
              const coldGap = isOverOneHourGap(turn.prevTurnGapSec);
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
                    <span className={`ui-badge ${coldGap ? "is-attention" : ""}`}>
                      {turn.prevTurnGapSec === null ? "First" : formatGapDuration(turn.prevTurnGapSec)}
                    </span>
                  </span>
                  <span className="meta">{formatOriginLabel(origin)}</span>
                  <span className="usage-analytics-turn-model" title={turn.model ?? undefined}>
                    <BackendIcon backend={turn.backend} size={12} />
                    <span>{turn.model ?? "—"}</span>
                    {isCtxOnly && <span className="ui-badge">Ctx</span>}
                  </span>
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
              <span>{item.totals.turns} turns</span>
              <span>
                {load.label} <strong>{load.value}</strong>
              </span>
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
  const [threadSort, setThreadSort] = useState<UsageAnalyticsThreadSort>("weighted");
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(initialSelectedThreadId);
  const [focusedBotId, setFocusedBotId] = useState<string | null>(null);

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
            <>
              <KpiStrip totals={summary.data.totals} />
              <InsightsStrip
                insights={summary.data.insights}
                openThread={openThread}
                openBot={botId => {
                  setFocusedBotId(botId);
                  setSubView("bots");
                }}
              />
            </>
          )}

          {subView === "skills" && <SkillUsageView host={host} range={range} backend={backend} />}

          {subView === "overview" && summary.data && <OverviewView summary={summary.data} />}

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
                <BotCard
                  key={bot.botId}
                  bot={bot}
                  focused={focusedBotId === bot.botId}
                  openThread={openThread}
                />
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
