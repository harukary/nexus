import React, { useMemo, useState } from "react";
import { ActivityIndicator, Alert, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import * as Clipboard from "expo-clipboard";
import Svg, { Circle, Line, Polyline, Rect, Text as SvgText } from "react-native-svg";
import { ChevronRight, Code2, Copy, Check, Info, RefreshCw } from "lucide-react-native";
import { NexusApiError } from "@nexus/client/client";
import { BACKEND_LABELS, type BackendKind } from "@nexus/client/types";
import {
  quotaOnlyProviders,
  quotaHistoryLines,
  quotaTrend,
  quotaActivityNote, quotaFailureCounts, quotaWorkLabel, quotaFailureLabel, quotaIncreaseLabel,
  type UsageQuotaHistoryBackend, type UsageQuotaFailure, type UsageQuotaIncrease,
  contextPeakPercent,
  formatCacheHitRate,
  formatEstimatedUsd,
  formatGapDuration,
  formatTokenCount,
  pricingCoveragePercent,
  tokenCompositionShares,
  totalExactTokens,
  type ThreadUsageAnalyticsItem,
  type ThreadUsageTurnItem,
  type UsageAnalyticsRange,
  type UsageAnalyticsSummaryResponse,
  type UsageAnalyticsThreadSort,
  type UsageCacheGapBucket,
  type UsageCacheGapBucketKey,
  type UsageMetricsTotals
} from "@nexus/client/usageAnalytics";
import type { HostConnection } from "../../state/authStore";
import { MONO_FONT_FAMILY, TABULAR_NUMS, useTheme } from "../../theme";
import { useI18n } from "../../i18n/I18nProvider";
import type { Locale } from "../../i18n/messages";
import { BackendName } from "../../components/BackendIcon";
import { BottomSheetModal } from "../../components/BottomSheetModal";
import { SkillUsageList } from "./SkillUsageList";
import { StatusBadge } from "../../components/StatusBadge";
import {
  buildDailyChartModel,
  buildMeceBotsRows,
  buildProjectsRows,
  breakdownShareMetric,
  buildDetailedJsonSnapshot,
  buildModelRows,
  buildNeutralJsonSnapshot,
  DASHBOARD_THREAD_DISPLAY_LIMIT,
  DASHBOARD_THREAD_FETCH_LIMIT,
  DASHBOARD_TURN_DISPLAY_LIMIT,
  DASHBOARD_BOT_THREAD_DISPLAY_LIMIT,
  dashboardLoadState,
  shareForItem,
  threadListCoverage,
  threadTurnCoverage,
  providerQuotaLine,
  quotaLabel,
  formatTotalsAmount,
  formatUsageCoverageBadge,
  providerChartColor,
  type BreakdownRowItem,
  type DashboardBreakdownTab
} from "./dashboardModel";

type Localize = (ja: string, en: string) => string;

function QuotaTimeline({ events, title, locale, onOpenThread }: {
  events: UsageQuotaIncrease[] | UsageQuotaFailure[];
  title: string;
  locale: Locale;
  onOpenThread: ((id: string) => void) | undefined;
}) {
  const [limit, setLimit] = useState(0);
  const { theme: { colors } } = useTheme();
  const action = { color: colors.accent.text, fontSize: 13, paddingVertical: 10 };
  return (
    <View>
      <Pressable accessibilityRole="button" accessibilityState={{ expanded: limit > 0 }}
        disabled={!events.length} onPress={() => setLimit(limit ? 0 : 5)}>
        <Text style={[action, !events.length && { color: colors.fg.muted }]}>
          {title}{events.length ? (limit ? " ▴" : " ▾") : ""}
        </Text>
      </Pressable>
      {events.slice(0, limit).map((event, index) => (
        <View key={index} style={{ borderTopWidth: StyleSheet.hairlineWidth, borderColor: colors.border.subtle, paddingVertical: 6 }}>
          <Text style={{ fontSize: 12, lineHeight: 19, color: colors.fg.primary }}>
            {"failedAt" in event ? quotaFailureLabel(event, locale) : quotaIncreaseLabel(event, locale)}
          </Text>
          {("work" in event ? [event.work] : event.candidates).map((work, i) => (
            <Pressable key={i} accessibilityRole="button" disabled={!onOpenThread}
              onPress={() => onOpenThread?.(work.conversationId)}>
              <Text style={[action, !onOpenThread && { color: colors.fg.secondary }]}>
                {quotaWorkLabel(work, locale)}{onOpenThread ? " ↗" : ""}
              </Text>
            </Pressable>
          ))}
        </View>
      ))}
      {limit > 0 && limit < events.length && (
        <Pressable accessibilityRole="button" onPress={() => setLimit(limit + 10)}>
          <Text style={action}>{locale === "ja" ? "さらに表示" : "Show more"} ({events.length - limit})</Text>
        </Pressable>
      )}
    </View>
  );
}

function QuotaHistory({
  history: { windows, backend, failures }, locale, L, onOpenThread
}: {
  history: UsageQuotaHistoryBackend;
  onOpenThread: ((id: string) => void) | undefined;
  locale: Locale;
  L: Localize;
}) {
  const { theme: { colors, colorScheme, radius } } = useTheme();
  const stroke = providerChartColor(backend, colorScheme);
  const caption = { fontSize: 12, color: colors.fg.secondary };
  return (
    <View style={{ gap: 8 }}>
      <Text style={caption}>
        {L("使用率の観測履歴（UTC）。利用拒否の記録とは別です。", "Observed usage (UTC). Execution failures are tracked separately.")}
      </Text>
      {failures ? (
        <>
          <Text style={caption}>{L("プロバイダー全体の保存済み記録です。クレジット不足は枠の上限と区別します。",
            "Provider-wide · retained evidence only. Credits are separate from quota windows.")}</Text>
          <QuotaTimeline events={failures} title={quotaFailureCounts(failures, locale)}
            locale={locale} onOpenThread={onOpenThread} />
          <Text style={caption}>{quotaActivityNote(locale)}</Text>
        </>
      ) : <Text style={caption}>{L("このホストは失敗・稼働履歴を未提供", "Failure and activity history unavailable on this Host.")}</Text>}
      {windows.map(win => {
        const chart = quotaTrend(win);
        const title = [win.quotaGroupLabel, quotaLabel(win, locale)].filter(Boolean).join(" · ");
        return (
          <View key={win.windowKey} style={{ gap: 5, padding: 10, borderRadius: radius.sm, backgroundColor: colors.bg.subtle }}>
            <Text style={[styles.tabularMed, { color: colors.fg.primary }]}>
              {title}{win.latestUsedPercent !== null ? ` · ${win.latestUsedPercent}%` : ""}
            </Text>
            <Text style={caption}>
              {win.consumedDeltaPercent !== null && `${L("期間消費", "Used in range")} ${win.consumedDeltaPercent}% · `}
              {win.peakUsedPercent !== null && `${L("最大", "Peak")} ${win.peakUsedPercent}%`}
            </Text>
            {chart && (
              <>
                <Svg width="100%" height={92} viewBox="-3 -4 306 108" preserveAspectRatio="none">
                  <Line x1={0} x2={300} y1={100} y2={100} stroke={colors.border.subtle} />
                  <Line x1={0} x2={300} y1={10} y2={10} stroke={colors.fg.muted} strokeDasharray="4 4" />
                  {chart.markers.map((x, i) => <Line key={i} x1={x} x2={x} y1={0} y2={100} stroke={colors.fg.muted} strokeDasharray="2 3" />)}
                  {chart.single === null
                    ? <Polyline points={chart.line} fill="none" stroke={stroke} strokeWidth={2} />
                    : <Circle cx={150} cy={chart.single} r={3} fill={stroke} />}
                </Svg>
                <Text style={caption}>{chart.from} – {chart.to}</Text>
                <Text style={caption}>{L("横線 90% · 縦線 推定リセット", "Horizontal 90% · Vertical inferred reset")}</Text>
              </>
            )}
            <Text style={[caption, { lineHeight: 19 }]}>{quotaHistoryLines(win, locale).join("\n")}</Text>
            {win.increases && (
              <QuotaTimeline events={win.increases} title={`${L("増加区間と稼働中の仕事", "Account increases & active work")} · ${win.increases.length}`}
                locale={locale} onOpenThread={onOpenThread} />
            )}
          </View>
        );
      })}
    </View>
  );
}

const RANGE_OPTIONS: readonly { id: UsageAnalyticsRange; ja: string; en: string }[] = [
  { id: "24h", ja: "直近24h", en: "Last 24h" },
  { id: "7d", ja: "7d", en: "7d" },
  { id: "30d", ja: "30d", en: "30d" },
  { id: "all", ja: "All", en: "All" }
];

const BREAKDOWN_TABS: readonly { id: DashboardBreakdownTab; ja: string; en: string }[] = [
  { id: "bots", ja: "Bots", en: "Bots" },
  { id: "projects", ja: "Projects", en: "Projects" },
  { id: "models", ja: "Models", en: "Models" },
  { id: "threads", ja: "Threads", en: "Threads" }
];

const CACHE_GAP_ORDER: readonly UsageCacheGapBucketKey[] = [
  "first_turn",
  "within_5m",
  "5m_to_1h",
  "over_1h"
];

export type HostIdentity = Pick<HostConnection, "epoch"> & {
  profile: Pick<HostConnection["profile"], "serverId" | "deviceId">;
};

export function usageAnalyticsHostKey(host: HostIdentity) {
  return ["usage-analytics", host.profile.serverId, host.profile.deviceId, host.epoch] as const;
}

export function refreshUsageAnalytics(queryClient: QueryClient, host: HostIdentity) {
  return queryClient.invalidateQueries({ queryKey: usageAnalyticsHostKey(host), refetchType: "active" });
}

export function usageAnalyticsSummaryKey(host: HostIdentity, range: UsageAnalyticsRange) {
  return [...usageAnalyticsHostKey(host), "summary", range] as const;
}

export function usageAnalyticsBotsKey(host: HostIdentity, range: UsageAnalyticsRange) {
  return [...usageAnalyticsHostKey(host), "bots", range] as const;
}

export function usageAnalyticsThreadsKey(
  host: HostIdentity,
  range: UsageAnalyticsRange,
  sort: UsageAnalyticsThreadSort
) {
  return [...usageAnalyticsHostKey(host), "threads", range, sort] as const;
}

export function usageAnalyticsThreadDetailKey(
  host: HostIdentity,
  conversationId: string,
  range: UsageAnalyticsRange
) {
  return [...usageAnalyticsHostKey(host), "thread", conversationId, range] as const;
}

export function isUnsupportedAnalyticsError(error: unknown): boolean {
  if (!(error instanceof NexusApiError)) return false;
  return (
    error.statusCode === 404 ||
    error.statusCode === 501 ||
    error.kind === "not_found" ||
    error.kind === "unsupported"
  );
}

export function cacheWrite1hSharePercent(
  totals: Pick<UsageMetricsTotals, "cacheWriteTokens" | "cacheWrite1hTokens">
): number | null {
  if (!Number.isFinite(totals.cacheWriteTokens) || totals.cacheWriteTokens <= 0) return null;
  const raw = Math.round((totals.cacheWrite1hTokens / totals.cacheWriteTokens) * 100);
  return Math.max(0, Math.min(100, raw));
}

export function formatPrimaryLoad(
  totals: Pick<UsageMetricsTotals, "weightedTokens" | "exactTokenTurns" | "contextOnlyTurns" | "sumStepContext">,
  locale: Locale
): { value: string; kind: "weighted" | "context" | "empty"; label: string } {
  if (totals.weightedTokens !== null && totals.exactTokenTurns > 0) {
    return {
      value: formatTokenCount(totals.weightedTokens),
      kind: "weighted",
      label: locale === "ja" ? "加重負荷" : "Weighted"
    };
  }
  if (totals.contextOnlyTurns > 0) {
    return {
      value: formatTokenCount(totals.sumStepContext),
      kind: "context",
      label: locale === "ja" ? "コンテキスト負荷" : "Context load"
    };
  }
  return {
    value: "—",
    kind: "empty",
    label: locale === "ja" ? "負荷" : "Load"
  };
}

export function isOver1hGap(prevTurnGapSec: number | null | undefined): boolean {
  return typeof prevTurnGapSec === "number" && Number.isFinite(prevTurnGapSec) && prevTurnGapSec > 3600;
}

export function gapBucketDisplayLabel(bucket: UsageCacheGapBucketKey, locale: Locale): string {
  switch (bucket) {
    case "first_turn":
      return locale === "ja" ? "初回" : "First";
    case "within_5m":
      return "<5m";
    case "5m_to_1h":
      return "5m–1h";
    case "over_1h":
      return ">1h";
  }
}

export function originDisplayLabel(origin: string, locale: Locale): string {
  switch (origin) {
    case "human":
      return locale === "ja" ? "手動 (human)" : "Human";
    case "cron":
      return locale === "ja" ? "定期 (cron)" : "Cron";
    case "system":
      return locale === "ja" ? "システム (system)" : "System";
    case "task":
      return locale === "ja" ? "タスク (task)" : "Task";
    case "goal":
      return locale === "ja" ? "ゴール (goal)" : "Goal";
    default:
      return origin;
  }
}

export function orderedCacheGapBuckets(buckets: readonly UsageCacheGapBucket[]): UsageCacheGapBucket[] {
  const byKey = new Map(buckets.map(item => [item.bucket, item]));
  const ordered: UsageCacheGapBucket[] = [];
  for (const key of CACHE_GAP_ORDER) {
    const match = byKey.get(key);
    if (match) ordered.push(match);
  }
  for (const item of buckets) {
    if (!CACHE_GAP_ORDER.includes(item.bucket)) ordered.push(item);
  }
  return ordered;
}

type DrilldownTarget =
  | { kind: "summary" }
  | { kind: "provider"; backend: BackendKind; totals?: UsageMetricsTotals }
  | { kind: "breakdown"; item: BreakdownRowItem }
  | { kind: "thread"; thread: ThreadUsageAnalyticsItem }
  | { kind: "json" }
  | { kind: "skills" };

function ErrorFallback({
  error,
  L,
  onRetry
}: {
  error: unknown;
  L: Localize;
  onRetry: () => void;
}) {
  const { theme: { colors, radius } } = useTheme();
  if (isUnsupportedAnalyticsError(error)) {
    return (
      <View
        style={[
          styles.stateCard,
          { backgroundColor: colors.bg.subtle, borderColor: colors.border.subtle, borderRadius: radius.md }
        ]}
      >
        <View style={styles.rowCenter}>
          <Info size={16} color={colors.fg.secondary} />
          <Text style={[styles.stateTitle, { color: colors.fg.primary }]}>
            {L("このホストでは分析機能が未対応です", "Analytics unavailable on this host")}
          </Text>
        </View>
        <Text style={{ fontSize: 12, lineHeight: 18, color: colors.fg.secondary }}>
          {L(
            "ホスト側の Nexus を最新バージョンへ更新すると、利用状況の一次データを表示できます。",
            "Update Nexus on this host to view primary usage analytics."
          )}
        </Text>
      </View>
    );
  }
  const message = error instanceof Error ? error.message : String(error);
  return (
    <View
      style={[
        styles.stateCard,
        { backgroundColor: colors.bg.subtle, borderColor: colors.border.subtle, borderRadius: radius.md }
      ]}
    >
      <Text style={[styles.stateTitle, { color: colors.fg.primary }]}>
        {L("データを読み込めませんでした", "Could not load usage data")}
      </Text>
      <Text style={{ fontSize: 12, lineHeight: 18, color: colors.fg.secondary }}>{message}</Text>
      <Pressable
        accessibilityRole="button"
        onPress={onRetry}
        style={({ pressed }) => [
          styles.retryButton,
          {
            borderRadius: radius.sm,
            borderColor: colors.accent.border,
            backgroundColor: pressed ? colors.accent.soft : colors.bg.canvas
          }
        ]}
      >
        <RefreshCw size={13} color={colors.accent.text} />
        <Text style={{ fontSize: 12, fontWeight: "600", color: colors.accent.text }}>
          {L("再試行", "Retry")}
        </Text>
      </Pressable>
    </View>
  );
}

function QueryWarning({ query, L }: {
  query: { data?: unknown; isError: boolean; isFetching: boolean; refetch: () => Promise<unknown> };
  L: Localize;
}) {
  const { theme: { colors } } = useTheme();
  const state = dashboardLoadState(query);
  if (state !== "error" && state !== "stale") return null;
  return (
    <View style={{ gap: 4 }}>
      <Text style={{ fontSize: 12, color: colors.fg.secondary }}>
        {state === "stale"
          ? L("更新に失敗しました。前回の結果を表示しています。", "Refresh failed. Showing previously loaded data.")
          : L("一部のデータを取得できませんでした。", "This section could not be loaded.")}
      </Text>
      <Pressable accessibilityRole="button" onPress={() => void query.refetch()}>
        <Text style={{ fontSize: 12, color: colors.accent.text }}>{L("再試行", "Retry")}</Text>
      </Pressable>
    </View>
  );
}

function DailyStackedChart({
  summary,
  L
}: {
  summary: UsageAnalyticsSummaryResponse;
  L: Localize;
}) {
  const { theme: { colors, colorScheme } } = useTheme();
  const model = useMemo(() => buildDailyChartModel(summary), [summary]);

  if (model.bars.length === 0) {
    return (
      <Text style={{ fontSize: 12, color: colors.fg.muted }}>
        {L("日別データはまだありません。", "No daily points in this range.")}
      </Text>
    );
  }

  const width = 312;
  const height = 128;
  const leftPad = 32;
  const rightPad = 8;
  const topPad = 18;
  const bottomPad = 24;
  const chartW = width - leftPad - rightPad;
  const chartH = height - topPad - bottomPad;
  const count = model.bars.length;
  const slotW = chartW / Math.max(count, 1);
  const barW = Math.max(4, Math.min(22, slotW * 0.62));
  const labelStride = count > 14 ? Math.ceil(count / 6) : count > 8 ? 2 : 1;

  const formatY = (val: number) =>
    model.metric === "usd"
      ? val >= 10
        ? `$${Math.round(val)}`
        : `$${val.toFixed(1)}`
      : `${Math.round(val)}`;

  return (
    <View style={{ gap: 8 }}>
      <Svg
        viewBox={`0 0 ${width} ${height}`}
        width="100%"
        height={height}
        accessibilityRole="image"
        accessibilityLabel={L("日別消費推移グラフ（UTC）", "Daily usage stacked chart (UTC)")}
      >
        {/* Horizontal guide lines */}
        <Line x1={leftPad} y1={topPad} x2={width - rightPad} y2={topPad} stroke={colors.border.subtle} strokeWidth={1} strokeDasharray="2,2" />
        <Line x1={leftPad} y1={topPad + chartH / 2} x2={width - rightPad} y2={topPad + chartH / 2} stroke={colors.border.subtle} strokeWidth={1} strokeDasharray="2,2" />
        <Line x1={leftPad} y1={topPad + chartH} x2={width - rightPad} y2={topPad + chartH} stroke={colors.border.default} strokeWidth={1} />

        <SvgText x={leftPad - 4} y={topPad + 3} textAnchor="end" fontSize={9} fill={colors.fg.muted}>
          {formatY(model.maxValue)}
        </SvgText>
        <SvgText x={leftPad - 4} y={topPad + chartH / 2 + 3} textAnchor="end" fontSize={9} fill={colors.fg.muted}>
          {formatY(model.maxValue / 2)}
        </SvgText>
        <SvgText x={leftPad - 4} y={topPad + chartH + 3} textAnchor="end" fontSize={9} fill={colors.fg.muted}>
          {model.metric === "usd" ? "$0" : "0"}
        </SvgText>

        {model.bars.map((bar, idx) => {
          const cx = leftPad + slotW * idx + slotW / 2;
          const x = cx - barW / 2;
          let yCursor = topPad + chartH;
          const showTick = idx === 0 || idx === count - 1 || idx % labelStride === 0;
          const totalBarHeight = (bar.totalValue / model.maxValue) * chartH;

          return (
            <React.Fragment key={bar.date}>
              {/* Weekly reset dashed vertical line */}
              {bar.resetBackends.length > 0 ? (
                <Line
                  x1={x - 2}
                  y1={topPad - 4}
                  x2={x - 2}
                  y2={topPad + chartH}
                  stroke={providerChartColor(bar.resetBackends[0]!, colorScheme)}
                  strokeWidth={1.2}
                  strokeDasharray="3,2"
                />
              ) : null}

              {/* Stacked provider segments */}
              {bar.segments.map(seg => {
                if (seg.value <= 0) return null;
                const segH = Math.max(1.5, (seg.value / model.maxValue) * chartH);
                yCursor -= segH;
                return (
                  <Rect
                    key={`${bar.date}:${seg.backend}`}
                    x={x}
                    y={Math.max(topPad, yCursor)}
                    width={barW}
                    height={segH}
                    rx={1.5}
                    fill={seg.backend ? providerChartColor(seg.backend, colorScheme) : colors.fg.muted}
                  />
                );
              })}

              {/* Quota cap hit marker dot */}
              {bar.capHitBackends.length > 0 ? (
                <Circle
                  cx={cx}
                  cy={Math.max(8, topPad + chartH - totalBarHeight - 6)}
                  r={3}
                  fill={colors.status.attention}
                />
              ) : null}

              {/* X-axis tick */}
              {showTick ? (
                <SvgText
                  x={cx}
                  y={height - 7}
                  textAnchor="middle"
                  fontSize={9}
                  fill={idx === count - 1 ? colors.fg.primary : colors.fg.muted}
                >
                  {bar.shortLabel}
                </SvgText>
              ) : null}
            </React.Fragment>
          );
        })}
      </Svg>

      {/* Legend */}
      <View style={styles.legendRow}>
        {model.activeBackends.map(bk => (
          <View key={bk} style={styles.legendItem}>
            <View style={[styles.legendSwatch, { backgroundColor: providerChartColor(bk, colorScheme) }]} />
            <Text style={{ fontSize: 10.5, color: colors.fg.muted }}>{BACKEND_LABELS[bk]?.short ?? bk}</Text>
          </View>
        ))}
        {model.bars.some(bar => bar.segments.some(segment => segment.backend === null && segment.value > 0)) ? (
          <View style={styles.legendItem}>
            <View style={[styles.legendSwatch, { backgroundColor: colors.fg.muted }]} />
            <Text style={{ fontSize: 10.5, color: colors.fg.muted }}>{L("Provider 内訳なし", "Provider split unavailable")}</Text>
          </View>
        ) : null}
        {model.hasResetEvents ? (
          <View style={styles.legendItem}>
            <Text style={{ fontSize: 10.5, color: colors.fg.muted }}>┆ {L("週リセット（推定）", "Wk reset (inferred)")}</Text>
          </View>
        ) : null}
        {model.hasCapHits ? (
          <View style={styles.legendItem}>
            <View style={[styles.legendDot, { backgroundColor: colors.status.attention }]} />
            <Text style={{ fontSize: 10.5, color: colors.fg.muted }}>{L("100% 観測（99.5%以上）", "100% observed (≥99.5%)")}</Text>
          </View>
        ) : null}
      </View>
    </View>
  );
}

function TokenCompositionSection({
  totals,
  L
}: {
  totals: UsageMetricsTotals;
  L: Localize;
}) {
  const { theme: { colors, radius, colorScheme } } = useTheme();
  const shares = tokenCompositionShares(totals);
  const totalTok = totalExactTokens(totals);
  const bd = totals.estimatedUsdBreakdown;
  const cRead = colorScheme === "dark" ? "#60A5FA" : "#2563EB";
  const cWrite = colorScheme === "dark" ? "#E0876A" : "#D97757";
  const cIn = colorScheme === "dark" ? "#A78BFA" : "#7C3AED";
  const cOut = colorScheme === "dark" ? "#2DD4BF" : "#0D9488";

  if (!shares || totals.exactTokenTurns === 0) {
    return (
      <View style={[styles.detailBox, { backgroundColor: colors.bg.subtle, borderColor: colors.border.subtle, borderRadius: radius.md }]}>
        <Text style={[styles.detailHead, { color: colors.fg.secondary }]}>
          {L("トークン構成", "Token Composition")}
        </Text>
        <Text style={{ fontSize: 12, color: colors.fg.muted }}>
          {totals.contextOnlyTurns > 0
            ? L("トークン内訳は未取得（コンテキスト占有量のみ計測）。", "Exact token breakdown unavailable (context-only telemetry).")
            : L("計測データなし。", "No token telemetry.")}
        </Text>
      </View>
    );
  }

  const rows = [
    {
      label: "Cache Read",
      color: cRead,
      tokens: totals.cacheReadTokens,
      pct: Math.round(shares.cacheRead * 1000) / 10,
      usd: bd?.cacheRead ?? null
    },
    {
      label: `Cache Write (5m ${formatTokenCount(totals.cacheWrite5mTokens)} / 1h ${formatTokenCount(totals.cacheWrite1hTokens)})`,
      color: cWrite,
      tokens: totals.cacheWriteTokens,
      pct: Math.round(shares.cacheWrite * 1000) / 10,
      usd: bd?.cacheWrite ?? null
    },
    {
      label: "Uncached Input",
      color: cIn,
      tokens: totals.uncachedInputTokens,
      pct: Math.round(shares.uncachedInput * 1000) / 10,
      usd: bd?.uncachedInput ?? null
    },
    {
      label: totals.reasoningTokens > 0
        ? `Output (incl. ${formatTokenCount(totals.reasoningTokens)} reasoning)`
        : "Output",
      color: cOut,
      tokens: totals.outputTokens,
      pct: Math.round(shares.output * 1000) / 10,
      usd: bd ? bd.output + bd.reasoning : null
    }
  ];

  return (
    <View style={[styles.detailBox, { backgroundColor: colors.bg.subtle, borderColor: colors.border.subtle, borderRadius: radius.md }]}>
      <View style={styles.sectionHeadRow}>
        <Text style={[styles.detailHead, { color: colors.fg.secondary }]}>
          {L("トークン構成", "Token Composition")}
        </Text>
        <Text style={[styles.tabularSmall, { color: colors.fg.muted }]}>
          {formatTokenCount(totalTok)} tok
        </Text>
      </View>
      <View style={[styles.compBarTrack, { backgroundColor: colors.bg.canvas }]}>
        <View style={{ flex: Math.max(0.001, shares.cacheRead), backgroundColor: cRead }} />
        <View style={{ flex: Math.max(0.001, shares.cacheWrite), backgroundColor: cWrite }} />
        <View style={{ flex: Math.max(0.001, shares.uncachedInput), backgroundColor: cIn }} />
        <View style={{ flex: Math.max(0.001, shares.output), backgroundColor: cOut }} />
      </View>
      <View style={{ gap: 6, marginTop: 4 }}>
        {rows.map(row => (
          <View key={row.label} style={styles.tokenRow}>
            <View style={[styles.rowCenter, { flex: 1, minWidth: 0, gap: 6 }]}>
              <View style={[styles.legendSwatch, { backgroundColor: row.color }]} />
              <Text numberOfLines={1} style={{ fontSize: 12, color: colors.fg.primary, flexShrink: 1 }}>
                {row.label}
              </Text>
            </View>
            <Text style={[styles.tabularSmall, { color: colors.fg.secondary }]}>
              {formatTokenCount(row.tokens)} ({row.pct}%)
            </Text>
            <Text style={[styles.tabularSmall, { color: colors.fg.primary, fontWeight: "600", minWidth: 48, textAlign: "right" }]}>
              {formatEstimatedUsd(row.usd)}
            </Text>
          </View>
        ))}
      </View>
    </View>
  );
}

function CacheGapSection({
  buckets,
  locale,
  L
}: {
  buckets: readonly UsageCacheGapBucket[];
  locale: Locale;
  L: Localize;
}) {
  const { theme: { colors, radius } } = useTheme();
  const ordered = orderedCacheGapBuckets(buckets);
  const maxWrite = Math.max(1, ...ordered.map(b => b.cacheWriteTokens));

  return (
    <View style={[styles.detailBox, { backgroundColor: colors.bg.subtle, borderColor: colors.border.subtle, borderRadius: radius.md }]}>
      <View style={styles.sectionHeadRow}>
        <Text style={[styles.detailHead, { color: colors.fg.secondary }]}>
          {L("ターン間隔 × Cache Write", "Turn Gap × Cache Write")}
        </Text>
        <Text style={[styles.tabularSmall, { color: colors.fg.muted }]}>
          {L("Hit率 / CW量", "Hit / CW")}
        </Text>
      </View>
      <View style={{ gap: 8 }}>
        {ordered.map(bucket => {
          const widthPct = bucket.cacheWriteTokens > 0 ? Math.max(4, Math.round((bucket.cacheWriteTokens / maxWrite) * 100)) : 0;
          return (
            <View key={bucket.bucket} style={{ gap: 3 }}>
              <View style={styles.sectionHeadRow}>
                <Text style={[styles.tabularSmall, { color: colors.fg.primary, fontWeight: "600" }]}>
                  {gapBucketDisplayLabel(bucket.bucket, locale)}{" "}
                  <Text style={{ color: colors.fg.muted, fontWeight: "400" }}>{bucket.turns}t</Text>
                </Text>
                <Text style={[styles.tabularSmall, { color: colors.fg.secondary }]}>
                  Hit {formatCacheHitRate(bucket.cacheHitRate)} · CW {formatTokenCount(bucket.cacheWriteTokens)}
                </Text>
              </View>
              <View style={[styles.barTrack, { backgroundColor: colors.bg.canvas }]}>
                <View style={[styles.barFill, { width: `${widthPct}%`, backgroundColor: colors.accent.solid }]} />
              </View>
            </View>
          );
        })}
      </View>
    </View>
  );
}

function ThreadDetailContent({
  host,
  thread,
  range,
  active,
  L,
  onOpenThread
}: {
  host: HostConnection;
  thread: ThreadUsageAnalyticsItem;
  range: UsageAnalyticsRange;
  active: boolean;
  L: Localize;
  onOpenThread?: (conversationId: string) => void;
}) {
  const { theme: { colors, radius } } = useTheme();
  const detailQuery = useQuery({
    queryKey: usageAnalyticsThreadDetailKey(host, thread.conversationId, range),
    enabled: active && Boolean(host.client),
    queryFn: () => host.client!.getThreadUsageAnalytics(thread.conversationId, { range }),
    staleTime: 30_000,
    retry: false
  });

  const turns: readonly ThreadUsageTurnItem[] = detailQuery.data?.turns ?? [];
  const turnCoverage = detailQuery.data ? threadTurnCoverage(detailQuery.data) : null;

  return (
    <View style={{ gap: 12 }}>
      {detailQuery.data?.thread ? <TokenCompositionSection totals={detailQuery.data.thread.totals} L={L} />
        : !detailQuery.data ? <TokenCompositionSection totals={thread.totals} L={L} /> : null}

      <View style={[styles.detailBox, { backgroundColor: colors.bg.subtle, borderColor: colors.border.subtle, borderRadius: radius.md }]}>
        <View style={styles.sectionHeadRow}>
          <Text style={[styles.detailHead, { color: colors.fg.secondary }]}>
            {L("ターン明細", "Turns")}
          </Text>
          {onOpenThread ? (
            <Pressable accessibilityRole="button" onPress={() => onOpenThread(thread.conversationId)}>
              <Text style={{ fontSize: 12, fontWeight: "600", color: colors.accent.text }}>
                {L("スレッドを開く ›", "Open thread ›")}
              </Text>
            </Pressable>
          ) : null}
        </View>
        <QueryWarning query={detailQuery} L={L} />
        {turnCoverage && turnCoverage.omitted > 0 ? (
          <Text style={{ fontSize: 12, color: colors.fg.secondary }}>
            {L(`全${turnCoverage.total}件のうち直近${turnCoverage.shown}件を表示。省略 ${turnCoverage.omitted}件。`,
              `Showing latest ${turnCoverage.shown} of ${turnCoverage.total} turns. ${turnCoverage.omitted} omitted.`)}
          </Text>
        ) : null}
        {detailQuery.isLoading ? (
          <ActivityIndicator size="small" color={colors.fg.secondary} style={{ paddingVertical: 12 }} />
        ) : !detailQuery.data ? null : turns.length === 0 ? (
          <Text style={{ fontSize: 12, color: colors.fg.muted }}>{L("ターン履歴なし", "No turns in range")}</Text>
        ) : (
          turns.slice(-DASHBOARD_TURN_DISPLAY_LIMIT).reverse().map((turn, idx) => {
            const peakPct = contextPeakPercent(turn.peakContextUsed, turn.contextWindow);
            return (
              <View
                key={`${turn.backend}:${turn.backendSessionId}:${turn.turnId}`}
                style={[
                  styles.turnRow,
                  idx > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border.subtle }
                ]}
              >
                <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                  <Text numberOfLines={1} style={{ fontSize: 12, fontWeight: "600", color: colors.fg.primary }}>
                    {turn.model ?? BACKEND_LABELS[turn.backend]?.short ?? turn.backend}
                  </Text>
                  <Text style={[styles.tabularSmall, { color: colors.fg.muted }]}>
                    {turn.tokenMetricsKind === "context_only"
                      ? L("トークン未取得", "no tokens")
                      : `Hit ${formatCacheHitRate(turn.cacheHitRate)} · CW ${formatTokenCount(turn.cacheWriteTokens)}`}
                    {` · Gap ${formatGapDuration(turn.prevTurnGapSec)}`}
                    {turn.resumption ? " · " + ({
                      after_compaction: L("圧縮後", "after compaction"), same_session: L("同一セッション", "same session"),
                      backend_change: L("提供元変更", "provider change"), new_session: L("新規セッション", "new session"),
                      unknown: L("再開区分不明", "unknown resumption")
                    })[turn.resumption] : ""}
                    {turn.usageUncertain ? L(" · 計測区間不明", " · uncertain result boundaries") : ""}
                    {peakPct !== null ? ` · Peak ${peakPct}%` : ""}
                  </Text>
                </View>
                <Text style={[styles.tabularSmall, { fontWeight: "700", color: colors.fg.primary }]}>
                  {formatEstimatedUsd(turn.estimatedUsd)}
                </Text>
              </View>
            );
          })
        )}
      </View>
    </View>
  );
}

export function UsageAnalyticsPane({
  host,
  active,
  onOpenThread
}: {
  host: HostConnection | undefined;
  active: boolean;
  onOpenThread?: (conversationId: string) => void;
}) {
  const { theme: { colors, radius, colorScheme } } = useTheme();
  const { locale } = useI18n();
  const L: Localize = (ja, en) => (locale === "ja" ? ja : en);

  const queryClient = useQueryClient();
  const [refreshing, setRefreshing] = useState(false);
  const [range, setRange] = useState<UsageAnalyticsRange>("7d");
  const [breakdownTab, setBreakdownTab] = useState<DashboardBreakdownTab>("bots");
  const [drilldown, setDrilldown] = useState<DrilldownTarget | null>(null);
  const [detailedJson, setDetailedJson] = useState(false);
  const [copiedJson, setCopiedJson] = useState(false);
  const botId = drilldown?.kind === "breakdown" && drilldown.item.kind === "bot" ? drilldown.item.id : null;

  const summaryQuery = useQuery({
    queryKey: host ? usageAnalyticsSummaryKey(host, range) : ["usage-analytics", "none", "summary", range],
    enabled: Boolean(host?.client && active),
    queryFn: () => host!.client!.getUsageAnalyticsSummary({ range }),
    staleTime: 30_000,
    retry: false
  });

  const botsQuery = useQuery({
    queryKey: host ? usageAnalyticsBotsKey(host, range) : ["usage-analytics", "none", "bots", range],
    enabled: Boolean(host?.client && active && botId),
    queryFn: () => host!.client!.listBotUsageAnalytics({ range }),
    staleTime: 30_000,
    retry: false
  });

  const threadsQuery = useQuery({
    queryKey: host ? usageAnalyticsThreadsKey(host, range, "cost") : ["usage-analytics", "none", "threads", range, "cost"],
    enabled: Boolean(host?.client && active && (breakdownTab === "threads" || drilldown?.kind === "thread")),
    queryFn: () => host!.client!.listThreadUsageAnalytics({ range, sort: "cost", limit: DASHBOARD_THREAD_FETCH_LIMIT }),
    staleTime: 30_000,
    retry: false
  });

  const aggregateJson = useMemo(() => summaryQuery.data && drilldown?.kind === "json" && !detailedJson
    ? buildNeutralJsonSnapshot(summaryQuery.data)
    : "", [summaryQuery.data, drilldown?.kind, detailedJson]);

  if (!host?.client) {
    return (
      <Text style={{ fontSize: 13, color: colors.fg.secondary, paddingVertical: 12 }}>
        {L("設定からホストに接続してください。", "Pair a host in Settings.")}
      </Text>
    );
  }

  const summary = summaryQuery.data;
  const botsData = botsQuery.data;
  const threadsData = threadsQuery.data;

  const rows = summary
    ? breakdownTab === "bots" ? buildMeceBotsRows(summary, locale)
      : breakdownTab === "projects" ? buildProjectsRows(summary, locale)
        : breakdownTab === "models" ? buildModelRows(summary, locale) : []
    : [];
  const threadCoverage = threadsData ? threadListCoverage(threadsData, DASHBOARD_THREAD_DISPLAY_LIMIT) : null;
  const selectedBot = botId ? botsData?.items.find(bot => bot.botId === botId) : undefined;
  const summaryState = dashboardLoadState(summaryQuery);

  const refreshDetails = async () => {
    setRefreshing(true);
    try {
      await refreshUsageAnalytics(queryClient, host);
    } finally {
      setRefreshing(false);
    }
  };
  const detailRefresh = <RefreshControl refreshing={refreshing} onRefresh={() => void refreshDetails()} tintColor={colors.fg.secondary} />;

  const copyJson = async () => {
    if (!summary) return;
    try {
      await Clipboard.setStringAsync(detailedJson
        ? buildDetailedJsonSnapshot(summary, botsQuery, threadsQuery, summaryState)
        : aggregateJson);
      setCopiedJson(true);

    } catch {
      Alert.alert(L("コピーできませんでした", "Could not copy JSON"));
    }
  };

  return (
    <View style={styles.root}>
      {/* Range pills + AI JSON primary data button */}
      <View style={styles.topControls}>
        <View style={[styles.rangeTrack, { backgroundColor: colors.bg.subtle, borderColor: colors.border.subtle, borderRadius: radius.sm }]}>
          {RANGE_OPTIONS.map(opt => {
            const selected = range === opt.id;
            return (
              <Pressable
                key={opt.id}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                onPress={() => {
                  setDrilldown(null);
                  setRange(opt.id);
                }}
                style={[
                  styles.rangePill,
                  selected && { backgroundColor: colors.bg.canvas, borderRadius: radius.xs }
                ]}
              >
                <Text
                  style={{
                    fontSize: 12,
                    fontWeight: selected ? "700" : "500",
                    color: selected ? colors.fg.primary : colors.fg.secondary
                  }}
                >
                  {L(opt.ja, opt.en)}
                </Text>
              </Pressable>
            );
          })}
        </View>
        {summary ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={L("一次データ JSON を開く", "Inspect primary JSON")}
            onPress={() => {
              setDetailedJson(false);
              setCopiedJson(false);
              setDrilldown({ kind: "json" });
            }}
            style={[
              styles.jsonBtn,
              { backgroundColor: colors.bg.subtle, borderColor: colors.border.subtle, borderRadius: radius.sm }
            ]}
          >
            <Code2 size={13} color={colors.fg.secondary} />
            <Text style={{ fontSize: 11, fontWeight: "700", fontFamily: MONO_FONT_FAMILY, color: colors.fg.primary }}>
              JSON
            </Text>
          </Pressable>
        ) : null}
      </View>

      <Pressable accessibilityRole="button" onPress={() => setDrilldown({ kind: "skills" })}
        style={[styles.retryButton, { borderRadius: radius.sm, borderColor: colors.border.subtle, backgroundColor: colors.bg.subtle }]}>
        <Text style={{ fontSize: 12, fontWeight: "600", color: colors.accent.text }}>
          {L("Skill 利用状況", "Skill usage")}
        </Text>
        <ChevronRight size={13} color={colors.accent.text} />
      </Pressable>

      {summary ? <QueryWarning query={summaryQuery} L={L} /> : null}
      {summaryQuery.isLoading && !summary ? (
        <View style={{ paddingVertical: 32, alignItems: "center" }}>
          <ActivityIndicator color={colors.fg.secondary} />
        </View>
      ) : summaryQuery.isError && !summary ? (
        <ErrorFallback error={summaryQuery.error} L={L} onRetry={() => void summaryQuery.refetch()} />
      ) : summary ? (
        (() => {
          const { totals } = summary;
          const quotaOnly = quotaOnlyProviders(summary);
          const coverage = pricingCoveragePercent(totals);
          const heroAmount = formatTotalsAmount(totals);
          const totalTok = totalExactTokens(totals);
          const pricedUsdTotal = summary.byBackend.reduce((acc, b) => acc + (b.totals.estimatedUsd ?? 0), 0);

          return (
            <View style={styles.stack}>
              {summary.recovery?.length ? (
                <View style={styles.stack}>
                  <Text style={{ color: colors.fg.primary, fontWeight: "600" }}>
                    {L("実行中と利用上限で停止したスレッド", "Active threads and quota stops")}
                  </Text>
                  <Text style={{ color: colors.fg.secondary }}>
                    {L("同じ提供元でも枠の共有は未確認です。再開やモデル変更の前に履歴・成果物・未確認の操作を確認してください。",
                      "A shared quota is possible. Check history, artifacts and pending actions before resuming or switching models.")}
                  </Text>
                  {summary.recovery.map(item => (
                    <Pressable key={item.conversationId} accessibilityRole="button" disabled={!onOpenThread}
                      onPress={() => onOpenThread?.(item.conversationId)}>
                      <Text style={{ color: colors.accent.text }}>
                        {item.backend} · {item.status === "running" ? L("実行中", "Running") : L("上限停止", "Quota stopped")} · {item.title || item.conversationId}
                      </Text>
                      <Text style={{ color: colors.fg.secondary }}>
                        {item.model ?? "?"} · {item.toolCalls ?? "?"} tools · {L("前回完了", "Last completed")} {item.lastCompletedAt ?? "?"}
                        {item.status === "quota_stopped" ? ` · ${L("枠の回復", "Reset")} ${item.resetAt ?? "?"}` : ""}
                      </Text>
                    </Pressable>
                  ))}
                </View>
              ) : null}
              {totals.uncertainUsageTurns ? (
                <Text style={{ color: colors.fg.secondary }}>
                  {L(`区間不明の報告を含む ${totals.uncertainUsageTurns} ターンはトークン・API換算額に誤差があり得ます。`,
                    `${totals.uncertainUsageTurns} turns have uncertain result boundaries. Token totals and API equivalents may be incomplete.`)}
                </Text>
              ) : null}
              {totals.turns === 0 ? (
                <Text style={[styles.tabularSmall, { color: colors.fg.secondary }]}>
                  {L("この期間の利用記録はありません。", "No recorded usage in this range.")}
                </Text>
              ) : null}
              {/* 1. Hero Spend Card */}
              <Pressable
                accessibilityRole="button"
                onPress={() => setDrilldown({ kind: "summary" })}
                style={[
                  styles.card,
                  { backgroundColor: colors.bg.subtle, borderColor: colors.border.subtle, borderRadius: radius.md }
                ]}
              >
                <View style={styles.sectionHeadRow}>
                  <Text style={[styles.sectionTitle, { color: colors.fg.secondary }]}>
                    {L("API 換算額（推定）", "API Equivalent (Est.)")}
                  </Text>
                  <View style={[styles.covBadge, { backgroundColor: colors.bg.canvas, borderColor: colors.border.subtle, borderRadius: radius.pill }]}>
                    <Text style={[styles.tabularSmall, { color: colors.fg.secondary }]}>
                      {formatUsageCoverageBadge(totals, coverage, locale)}
                    </Text>
                  </View>
                </View>

                <View style={styles.heroAmountRow}>
                  <Text style={[styles.heroAmount, { color: colors.fg.primary }]}>{heroAmount.text}</Text>
                  <ChevronRight size={17} color={colors.fg.muted} />
                </View>

                <Text style={[styles.tabularSmall, { color: colors.fg.secondary }]}>
                  {`${totals.turns.toLocaleString()} ${L("ターン", "turns")} · ${
                    totalTok > 0 ? `${formatTokenCount(totalTok)} tok` : L("トークン未取得", "no tokens")
                  }${totals.contextOnlyTurns > 0 ? ` · ${L(`トークン未取得 ${totals.contextOnlyTurns}t`, `no tokens ${totals.contextOnlyTurns}t`)}` : ""}`}
                </Text>

                {pricedUsdTotal > 0 ? (
                  <View style={[styles.shareStrip, { backgroundColor: colors.bg.canvas }]}>
                    {summary.byBackend.map(b => {
                      const val = b.totals.estimatedUsd ?? 0;
                      if (val <= 0) return null;
                      return (
                        <View
                          key={b.backend}
                          style={{ flex: val / pricedUsdTotal, backgroundColor: providerChartColor(b.backend, colorScheme) }}
                        />
                      );
                    })}
                  </View>
                ) : null}
              </Pressable>

              {/* 2. By Provider ($ API eq. & Account Quota %) */}
              <View style={[styles.card, { backgroundColor: colors.bg.subtle, borderColor: colors.border.subtle, borderRadius: radius.md }]}>
                <View style={styles.sectionHeadRow}>
                  <Text style={[styles.sectionTitle, { color: colors.fg.secondary }]}>
                    {L("Provider 別", "By Provider")}
                  </Text>
                  <Text style={{ fontSize: 11, color: colors.fg.muted }}>
                    {L("$ Nexus記録 / % 枠使用率", "$ Nexus est. / % Quota used")}
                  </Text>
                </View>
                {summary.byBackend.length === 0 && !quotaOnly.length ? (
                  <Text style={{ fontSize: 12, color: colors.fg.muted }}>
                    {L("この期間の記録はまだありません。", "No recorded usage in this range.")}
                  </Text>
                ) : (
                  summary.byBackend.map((entry, idx) => {
                    const amount = formatTotalsAmount(entry.totals);
                    const shares = tokenCompositionShares(entry.totals);
                    const baseColor = providerChartColor(entry.backend, colorScheme);
                    const isContextOnly = entry.totals.exactTokenTurns === 0 && entry.totals.contextOnlyTurns > 0;
                    const peakPct = contextPeakPercent(entry.totals.peakContextUsed, entry.totals.contextWindow);
                    return (
                      <Pressable
                        key={entry.backend}
                        accessibilityRole="button"
                        onPress={() => setDrilldown({ kind: "provider", backend: entry.backend, totals: entry.totals })}
                        style={[
                          styles.providerRow,
                          idx > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border.subtle }
                        ]}
                      >
                        <View style={{ flex: 1, minWidth: 0, gap: 5 }}>
                          <View style={[styles.rowCenter, { gap: 6 }]}>
                            <BackendName
                              backend={entry.backend}
                              size={15}
                              style={{ fontSize: 13.5, fontWeight: "700", color: colors.fg.primary }}
                            />
                            <Text style={[styles.tabularSmall, { color: colors.fg.muted }]}>
                              {isContextOnly
                                ? L(`トークン未取得${peakPct !== null ? ` · Peak ${peakPct}%` : ""}`, `no tokens${peakPct !== null ? ` · Peak ${peakPct}%` : ""}`)
                                : formatTokenCount(totalExactTokens(entry.totals))}
                            </Text>
                          </View>
                          {shares ? (
                            <View style={[styles.miniStack, { backgroundColor: colors.bg.canvas }]}>
                              <View style={{ flex: Math.max(0.001, shares.cacheRead), backgroundColor: baseColor, opacity: 0.35 }} />
                              <View style={{ flex: Math.max(0.001, shares.cacheWrite), backgroundColor: baseColor, opacity: 0.72 }} />
                              <View style={{ flex: Math.max(0.001, shares.uncachedInput + shares.output), backgroundColor: baseColor }} />
                            </View>
                          ) : (
                            <View style={[styles.miniStack, { backgroundColor: colors.bg.canvas }]}>
                              <View style={{ flex: 1, backgroundColor: baseColor, opacity: 0.25 }} />
                            </View>
                          )}
                        </View>
                        <View style={{ alignItems: "flex-end", maxWidth: "55%", gap: 2 }}>
                          <Text style={[styles.tabularMed, { color: entry.totals.estimatedUsd === null ? colors.fg.muted : colors.fg.primary }]}>
                            {amount.text}
                          </Text>
                          <Text style={[styles.tabularSmall, { color: colors.fg.muted }]}>
                            {providerQuotaLine(summary.quotaHistory, entry.backend, locale)}
                          </Text>
                        </View>
                        <ChevronRight size={14} color={colors.fg.muted} />
                      </Pressable>
                    );
                  })
                )}
                {quotaOnly.map(({ backend }) => (
                  <Pressable key={backend} accessibilityRole="button" style={styles.providerRow}
                    onPress={() => setDrilldown({ kind: "provider", backend })}>
                    <BackendName backend={backend} size={15} style={{ color: colors.fg.primary }} />
                    <Text style={[styles.tabularSmall, { flex: 1, textAlign: "right", color: colors.fg.muted }]}>
                      {providerQuotaLine(summary.quotaHistory, backend, locale)}
                    </Text>
                    <ChevronRight size={14} color={colors.fg.muted} />
                  </Pressable>
                ))}
              </View>

              {/* 3. Daily Stacked Chart + Weekly Reset + Cap Hit */}
              <View style={[styles.card, { backgroundColor: colors.bg.subtle, borderColor: colors.border.subtle, borderRadius: radius.md }]}>
                <View style={styles.sectionHeadRow}>
                  <Text style={[styles.sectionTitle, { color: colors.fg.secondary }]}>
                    {L("日別消費と枠イベント（UTC）", "Daily Spend & Quota Events (UTC)")}
                  </Text>
                  <Text style={{ fontSize: 11, color: colors.fg.muted }}>
                    {L("積み上げ / 週リセット / 観測", "Stacked / Reset / Observations")}
                  </Text>
                </View>
                <DailyStackedChart summary={summary} L={L} />
              </View>

              {/* 4. 4-Slice MECE Breakdown (Bots / Projects / Models / Threads) */}
              <View style={[styles.card, { backgroundColor: colors.bg.subtle, borderColor: colors.border.subtle, borderRadius: radius.md }]}>
                <View style={styles.sectionHeadRow}>
                  <Text style={[styles.sectionTitle, { color: colors.fg.secondary }]}>
                    {L("消費の内訳", "Breakdown")}
                  </Text>
                  <Text style={{ fontSize: 11, flexShrink: 1, textAlign: "right", color: colors.fg.muted }}>
                    {breakdownShareMetric(totals) === "usd"
                      ? L("期間の算出済 USD に対する割合", "Share of period priced USD")
                      : L("期間の全ターンに対する割合", "Share of all period turns")}
                  </Text>
                </View>

                <View style={[styles.segTrack, { backgroundColor: colors.bg.canvas, borderColor: colors.border.subtle, borderRadius: radius.sm }]}>
                  {BREAKDOWN_TABS.map(tab => {
                    const activeTab = breakdownTab === tab.id;
                    return (
                      <Pressable
                        key={tab.id}
                        accessibilityRole="tab"
                        accessibilityState={{ selected: activeTab }}
                        onPress={() => setBreakdownTab(tab.id)}
                        style={[
                          styles.segTab,
                          activeTab && { backgroundColor: colors.bg.subtle, borderRadius: radius.xs }
                        ]}
                      >
                        <Text
                          style={{
                            fontSize: 11.5,
                            fontWeight: activeTab ? "700" : "500",
                            color: activeTab ? colors.fg.primary : colors.fg.secondary
                          }}
                        >
                          {L(tab.ja, tab.en)}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>

                {breakdownTab === "projects" || breakdownTab === "bots" ? (
                  <Text style={[styles.tabularSmall, { color: colors.fg.secondary }]}>
                    {breakdownTab === "projects"
                      ? L("Project ごとの全利用（Bot と直接スレッド）", "All work by project (Bot and direct threads)")
                      : L("Bot への帰属（Home + Work）と直接スレッド", "Attribution to Bots (Home + Work) and direct threads")}
                  </Text>
                ) : null}
                {breakdownTab === "threads" ? <QueryWarning query={threadsQuery} L={L} /> : null}
                {breakdownTab === "threads" && threadCoverage && threadCoverage.shown > 0 ? (
                  <Text style={[styles.tabularSmall, { color: colors.fg.secondary }]}>
                    {L(`コスト順の上位 ${threadCoverage.shown}件を表示。`, `Showing top ${threadCoverage.shown} by cost ranking. `)}
                    {threadCoverage.total === null
                      ? L(`取得 ${threadCoverage.loaded}件・全件数と省略件数は不明。`, `${threadCoverage.loaded} loaded. Total and omitted counts unknown.`)
                      : L(`全 ${threadCoverage.total}件・省略 ${threadCoverage.omitted}件。`, `${threadCoverage.total} matching, ${threadCoverage.omitted} omitted.`)}
                  </Text>
                ) : null}
                {breakdownTab === "threads" ? (
                  threadsQuery.isLoading && !threadsData ? (
                    <ActivityIndicator size="small" color={colors.fg.secondary} style={{ paddingVertical: 14 }} />
                  ) : !threadsData ? null : threadsData.items.length === 0 ? (
                    <Text style={{ fontSize: 12, color: colors.fg.muted, paddingVertical: 8 }}>
                      {L("該当スレッドはありません。", "No threads in this range.")}
                    </Text>
                  ) : (
                    threadsData.items.slice(0, DASHBOARD_THREAD_DISPLAY_LIMIT).map((thread, idx) => {
                      const amount = formatTotalsAmount(thread.totals);
                      const { sharePercent, barPercent } = shareForItem(thread.totals, totals);
                      return (
                        <Pressable
                          key={thread.conversationId}
                          accessibilityRole="button"
                          onPress={() => setDrilldown({ kind: "thread", thread })}
                          style={[
                            styles.bdRow,
                            idx > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border.subtle }
                          ]}
                        >
                          <View style={styles.sectionHeadRow}>
                            <View style={[styles.rowCenter, { flex: 1, minWidth: 0, gap: 5 }]}>
                              <Text numberOfLines={1} style={{ fontSize: 13, fontWeight: "600", color: colors.fg.primary, flexShrink: 1 }}>
                                {thread.title?.trim() || L("無題スレッド", "Untitled")}
                              </Text>
                              <StatusBadge compact kind="neutral" label={thread.botId
                                ? thread.botName || L("Bot 帰属", "Bot")
                                : L("直接", "Direct")} />
                            </View>
                            <Text style={[styles.tabularMed, { color: colors.fg.primary }]}>
                              {amount.text}
                              {sharePercent !== null ? <Text style={{ fontSize: 11, fontWeight: "400", color: colors.fg.muted }}> {sharePercent}%</Text> : null}
                            </Text>
                          </View>
                          <View style={[styles.barTrack, { backgroundColor: colors.bg.canvas }]}>
                            <View style={[styles.barFill, { width: `${barPercent}%`, backgroundColor: colors.accent.solid }]} />
                          </View>
                          <Text style={[styles.tabularSmall, { color: colors.fg.muted }]}>
                            {`${thread.projectName ?? L("Project なし", "No project")} · ${thread.totals.turns}t`}
                          </Text>
                        </Pressable>
                      );
                    })
                  )
                ) : (
                  (() => {
                    if (rows.length === 0) {
                      return (
                        <Text style={{ fontSize: 12, color: colors.fg.muted, paddingVertical: 8 }}>
                          {totals.turns > 0 && breakdownTab === "bots"
                            ? L("Bot と直接スレッドへの帰属データを取得できません。", "Bot and direct attribution data is unavailable.")
                            : L("データはありません。", "No entries in this range.")}
                        </Text>
                      );
                    }
                    return rows.map((item, idx) => {
                      const amount = formatTotalsAmount(item.totals);
                      const barColor = item.backend
                        ? providerChartColor(item.backend, colorScheme)
                        : colors.accent.solid;
                      return (
                        <Pressable
                          key={item.key}
                          accessibilityRole="button"
                          onPress={() => setDrilldown({ kind: "breakdown", item })}
                          style={[
                            styles.bdRow,
                            idx > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border.subtle }
                          ]}
                        >
                          <View style={styles.sectionHeadRow}>
                            <View style={[styles.rowCenter, { flex: 1, minWidth: 0, gap: 5 }]}>
                              <Text numberOfLines={1} style={{ fontSize: 13, fontWeight: "600", color: colors.fg.primary, flexShrink: 1 }}>
                                {item.label}
                              </Text>
                              {item.tag ? <StatusBadge compact kind="neutral" label={item.tag} /> : null}
                            </View>
                            <Text style={[styles.tabularMed, { color: item.totals.estimatedUsd === null ? colors.fg.muted : colors.fg.primary }]}>
                              {amount.text}
                              {item.sharePercent !== null ? (
                                <Text style={{ fontSize: 11, fontWeight: "400", color: colors.fg.muted }}>
                                  {" "}{item.sharePercent}%
                                </Text>
                              ) : null}
                            </Text>
                          </View>
                          <View style={[styles.barTrack, { backgroundColor: colors.bg.canvas }]}>
                            <View
                              style={[
                                styles.barFill,
                                {
                                  width: `${item.barPercent}%`,
                                  backgroundColor: barColor,
                                  opacity: item.kind === "non_bot_total" || item.kind === "unassigned" ? 0.55 : 1
                                }
                              ]}
                            />
                          </View>
                          <Text style={[styles.tabularSmall, { color: colors.fg.muted }]}>{item.sublabel}</Text>
                        </Pressable>
                      );
                    });
                  })()
                )}
              </View>

              {/* Pricing transparency footnote */}
              {summary.pricingVersion ? (
                <Text style={{ fontSize: 11, lineHeight: 16, color: colors.fg.muted, paddingHorizontal: 2 }}>
                  {L(
                    `単価表 ${summary.pricingVersion}（公開 API 単価の推定換算）。アカウント枠 % とは別指標で相互換算しません。`,
                    `Pricing table ${summary.pricingVersion} (estimated from published API rates). Account quota % is tracked separately without conversion.`
                  )}
                </Text>
              ) : null}
            </View>
          );
        })()
      ) : null}

      {/* ==================== LAYER 2: DRILLDOWN MODAL ==================== */}
      {drilldown?.kind === "skills" ? (
        <BottomSheetModal visible title={L("Skill 利用状況", "Skill usage")} onClose={() => setDrilldown(null)}>
          <ScrollView style={{ maxHeight: 520 }} contentContainerStyle={{ paddingBottom: 16 }} refreshControl={detailRefresh}>
            <SkillUsageList host={host} active={active} range={range} queryKey={[...usageAnalyticsHostKey(host), "skills"]} />
          </ScrollView>
        </BottomSheetModal>
      ) : null}
      {drilldown && drilldown.kind !== "skills" && summary ? (
        <BottomSheetModal
          visible
          title={
            drilldown.kind === "summary"
              ? L("期間一次データ詳細", "Period Primary Metrics")
              : drilldown.kind === "provider"
                ? BACKEND_LABELS[drilldown.backend]?.full ?? drilldown.backend
                : drilldown.kind === "breakdown"
                  ? drilldown.item.label
                  : drilldown.kind === "thread"
                    ? drilldown.thread.title || L("スレッド詳細", "Thread Detail")
                    : L("一次データ JSON（AI 連携用）", "Primary Data JSON")
          }
          onClose={() => setDrilldown(null)}
        >
          <ScrollView style={{ maxHeight: 520 }} contentContainerStyle={{ gap: 12, paddingBottom: 16 }} refreshControl={detailRefresh}>
            {drilldown.kind === "json" ? (
              <>
                <Text style={{ fontSize: 12, color: colors.fg.secondary }}>
                  {detailedJson
                    ? L("詳細には名前・タイトル・識別子が含まれます。共有先を確認してください。取得済みの一覧のみを含み、省略件数（不明の場合あり）を記録します。枠履歴にはスレッドと Bot の稼働情報も含まれます。",
                        "Details include names, titles and identifiers. Check who will receive them. The export includes loaded lists only and reports omitted counts where known. Quota history may include Thread and Bot activity.")
                    : L("期間と数値集計のみをコピーします。", "Copy the period and numeric aggregates.")}
                </Text>
                {summaryState === "stale" ? <QueryWarning query={summaryQuery} L={L} /> : null}
                <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: detailedJson }}
                  onPress={() => { setDetailedJson(value => !value); setCopiedJson(false); }}>
                  <Text style={{ fontSize: 12, fontWeight: "600", color: colors.accent.text }}>
                    {detailedJson ? "☑ " : "☐ "}{L("識別子を含む詳細を追加", "Include details with identifiers")}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => void copyJson()}
                  style={[styles.retryButton, { borderRadius: radius.sm, borderColor: colors.accent.border, backgroundColor: colors.bg.canvas }]}
                >
                  {copiedJson ? <Check size={13} color={colors.status.success} /> : <Copy size={13} color={colors.accent.text} />}
                  <Text style={{ fontSize: 12, fontWeight: "600", color: copiedJson ? colors.status.success : colors.accent.text }}>
                    {copiedJson ? L("コピー済", "Copied") : detailedJson
                      ? L("詳細 JSON をコピー", "Copy detailed JSON")
                      : L("集計 JSON をコピー", "Copy aggregate JSON")}
                  </Text>
                </Pressable>
                {aggregateJson ? (
                  <View style={[styles.jsonBox, { backgroundColor: colors.code.bg, borderColor: colors.border.subtle, borderRadius: radius.sm }]}>
                    <Text selectable style={{ fontFamily: MONO_FONT_FAMILY, fontSize: 11, color: colors.fg.primary, lineHeight: 16 }}>
                      {aggregateJson}
                    </Text>
                  </View>
                ) : null}
              </>
            ) : drilldown.kind === "thread" ? (
              <ThreadDetailContent
                host={host}
                thread={drilldown.thread}
                range={range}
                active={active}
                L={L}
                onOpenThread={
                  onOpenThread
                    ? id => {
                        setDrilldown(null);
                        onOpenThread(id);
                      }
                    : undefined
                }
              />
            ) : (
              (() => {
                const targetTotals =
                  drilldown.kind === "summary"
                    ? summary.totals
                    : drilldown.kind === "provider"
                      ? summary.byBackend.find(entry => entry.backend === drilldown.backend)?.totals ?? drilldown.totals
                      : rows.find(row => row.key === drilldown.item.key)?.totals ?? drilldown.item.totals;
                const history = drilldown.kind === "provider"
                  ? summary.quotaHistory?.find(entry => entry.backend === drilldown.backend)
                  : undefined;
                const quotaDetail = history
                  ? <QuotaHistory history={history} locale={locale} L={L} onOpenThread={onOpenThread ? id => {
                      setDrilldown(null);
                      onOpenThread(id);
                    } : undefined} />
                  : null;
                if (!targetTotals) return quotaDetail;
                const peakPct = contextPeakPercent(targetTotals.peakContextUsed, targetTotals.contextWindow);
                const amount = formatTotalsAmount(targetTotals);

                return (
                  <>
                    <View style={styles.kpiRow3}>
                      <View style={[styles.kpiCell, { backgroundColor: colors.bg.subtle, borderRadius: radius.sm }]}>
                        <Text style={{ fontSize: 10.5, color: colors.fg.muted }}>{L("API 換算", "API Est.")}</Text>
                        <Text style={[styles.tabularMed, { color: colors.fg.primary, marginTop: 2 }]}>{amount.text}</Text>
                      </View>
                      <View style={[styles.kpiCell, { backgroundColor: colors.bg.subtle, borderRadius: radius.sm }]}>
                        <Text style={{ fontSize: 10.5, color: colors.fg.muted }}>{L("ターン", "Turns")}</Text>
                        <Text style={[styles.tabularMed, { color: colors.fg.primary, marginTop: 2 }]}>{targetTotals.turns}</Text>
                      </View>
                      <View style={[styles.kpiCell, { backgroundColor: colors.bg.subtle, borderRadius: radius.sm }]}>
                        <Text style={{ fontSize: 10.5, color: colors.fg.muted }}>{L("Peak Ctx", "Peak Ctx")}</Text>
                        <Text style={[styles.tabularMed, { color: colors.fg.primary, marginTop: 2 }]}>
                          {peakPct !== null ? `${peakPct}%` : formatTokenCount(targetTotals.peakContextUsed)}
                        </Text>
                      </View>
                    </View>

                    {quotaDetail}
                    <TokenCompositionSection totals={targetTotals} L={L} />

                    {drilldown.kind === "summary" ? (
                      <CacheGapSection buckets={summary.cacheGapBuckets} locale={locale} L={L} />
                    ) : null}

                    {/* Bot combined threads (Home + Work flat by spend) */}
                    {botId ? <QueryWarning query={botsQuery} L={L} /> : null}
                    {botId && botsQuery.isLoading ? <ActivityIndicator size="small" color={colors.fg.secondary} /> : null}
                    {botId && botsData && !selectedBot ? (
                      <Text style={[styles.tabularSmall, { color: colors.fg.secondary }]}>
                        {L("この Bot の詳細はありません。", "No detail for this Bot in this range.")}
                      </Text>
                    ) : null}
                    {selectedBot ? (
                      <View style={[styles.detailBox, { backgroundColor: colors.bg.subtle, borderColor: colors.border.subtle, borderRadius: radius.md }]}>
                        <View style={styles.sectionHeadRow}>
                          <Text style={[styles.detailHead, { color: colors.fg.secondary }]}>
                            {L("所属スレッド（Home + Work 統合）", "Threads (Home + Work combined)")}
                          </Text>
                          <Text style={[styles.tabularSmall, { color: colors.fg.muted }]}>
                            {selectedBot.wakeCount} wakes
                          </Text>
                        </View>
                        <Text style={[styles.tabularSmall, { color: colors.fg.secondary }]}>
                          {L(`取得 ${selectedBot.threads.length}件のうち ${Math.min(selectedBot.threads.length, DASHBOARD_BOT_THREAD_DISPLAY_LIMIT)}件を表示。`,
                            `Showing ${Math.min(selectedBot.threads.length, DASHBOARD_BOT_THREAD_DISPLAY_LIMIT)} of ${selectedBot.threads.length} loaded threads.`)}
                        </Text>
                        {selectedBot.threads.slice(0, DASHBOARD_BOT_THREAD_DISPLAY_LIMIT).map((th, i) => (
                          <Pressable
                            key={th.conversationId}
                            accessibilityRole="button"
                            disabled={!onOpenThread}
                            onPress={() => {
                              if (!onOpenThread) return;
                              setDrilldown(null);
                              onOpenThread(th.conversationId);
                            }}
                            style={[
                              styles.turnRow,
                              i > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border.subtle }
                            ]}
                          >
                            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                              <Text numberOfLines={1} style={{ fontSize: 12.5, fontWeight: "600", color: colors.fg.primary }}>
                                {th.title || L("無題スレッド", "Untitled")}
                              </Text>
                              <Text style={[styles.tabularSmall, { color: colors.fg.muted }]}>
                                {`${th.totals.turns}t · Hit ${formatCacheHitRate(th.totals.cacheHitRate)}`}
                              </Text>
                            </View>
                            <Text style={[styles.tabularSmall, { fontWeight: "700", color: colors.fg.primary }]}>
                              {formatEstimatedUsd(th.totals.estimatedUsd)}
                            </Text>
                          </Pressable>
                        ))}
                      </View>
                    ) : null}

                    {/* Coverage & telemetry metadata */}
                    <View style={[styles.detailBox, { backgroundColor: colors.bg.subtle, borderColor: colors.border.subtle, borderRadius: radius.md }]}>
                      <Text style={[styles.detailHead, { color: colors.fg.secondary }]}>
                        {L("計測カバレッジ・補助実測", "Coverage & Telemetry")}
                      </Text>
                      <Text style={[styles.tabularSmall, { color: colors.fg.secondary }]}>
                        {L(
                          `算出済 ${targetTotals.pricedTurns ?? 0}t · 単価未登録 ${targetTotals.unpricedModelTurns ?? 0}t · トークン未取得 ${targetTotals.contextOnlyTurns}t`,
                          `Priced ${targetTotals.pricedTurns ?? 0}t · Unpriced model ${targetTotals.unpricedModelTurns ?? 0}t · No tokens ${targetTotals.contextOnlyTurns}t`
                        )}
                      </Text>
                      <Text style={[styles.tabularSmall, { color: colors.fg.secondary }]}>
                        {`Steps ${targetTotals.stepCount} · Tool calls ${targetTotals.toolCalls} · Cache hit ${formatCacheHitRate(targetTotals.cacheHitRate)}`}
                      </Text>
                      {(targetTotals.unpricedModels?.length ?? 0) > 0 ? (
                        <Text style={[styles.tabularSmall, { color: colors.fg.muted }]}>
                          {L("未算出モデル: ", "Unpriced models: ")}
                          {targetTotals.unpricedModels!.join(", ")}
                        </Text>
                      ) : null}
                    </View>
                  </>
                );
              })()
            )}
          </ScrollView>
        </BottomSheetModal>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { gap: 12 },
  stack: { gap: 12 },
  topControls: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8
  },
  rangeTrack: {
    flexDirection: "row",
    borderWidth: StyleSheet.hairlineWidth,
    padding: 2,
    gap: 2
  },
  rangePill: {
    paddingHorizontal: 11,
    paddingVertical: 6
  },
  jsonBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderWidth: StyleSheet.hairlineWidth
  },
  card: {
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
    gap: 10
  },
  sectionHeadRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8
  },
  sectionTitle: {
    fontSize: 11.5,
    fontWeight: "700",
    textTransform: "uppercase",
    letterSpacing: 0.5
  },
  covBadge: {
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 8,
    paddingVertical: 2
  },
  heroAmountRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between"
  },
  heroAmount: {
    fontSize: 28,
    fontWeight: "700",
    fontVariant: [...TABULAR_NUMS],
    letterSpacing: -0.5
  },
  shareStrip: {
    flexDirection: "row",
    height: 7,
    borderRadius: 999,
    overflow: "hidden",
    gap: 1.5
  },
  providerRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingVertical: 8
  },
  miniStack: {
    flexDirection: "row",
    height: 4,
    borderRadius: 999,
    overflow: "hidden",
    maxWidth: 168,
    gap: 1
  },
  legendRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 10,
    alignItems: "center"
  },
  legendItem: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4
  },
  legendSwatch: {
    width: 8,
    height: 8,
    borderRadius: 2
  },
  legendDot: {
    width: 7,
    height: 7,
    borderRadius: 3.5
  },
  segTrack: {
    flexDirection: "row",
    borderWidth: StyleSheet.hairlineWidth,
    padding: 2,
    gap: 2
  },
  segTab: {
    flex: 1,
    alignItems: "center",
    paddingVertical: 6
  },
  bdRow: {
    paddingVertical: 8,
    gap: 5
  },
  barTrack: {
    height: 5,
    borderRadius: 999,
    overflow: "hidden"
  },
  barFill: {
    height: "100%",
    borderRadius: 999
  },
  rowCenter: {
    flexDirection: "row",
    alignItems: "center"
  },
  tabularSmall: {
    fontSize: 11.5,
    fontVariant: [...TABULAR_NUMS]
  },
  tabularMed: {
    fontSize: 14,
    fontWeight: "700",
    fontVariant: [...TABULAR_NUMS]
  },
  stateCard: {
    borderWidth: StyleSheet.hairlineWidth,
    padding: 14,
    gap: 8
  },
  stateTitle: {
    fontSize: 14,
    fontWeight: "700"
  },
  retryButton: {
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "flex-start",
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderWidth: 1
  },
  detailBox: {
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
    gap: 8
  },
  detailHead: {
    fontSize: 11.5,
    fontWeight: "700",
    textTransform: "uppercase",
    letterSpacing: 0.4
  },
  compBarTrack: {
    flexDirection: "row",
    height: 9,
    borderRadius: 999,
    overflow: "hidden",
    gap: 1.5
  },
  tokenRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8
  },
  turnRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingVertical: 8
  },
  kpiRow3: {
    flexDirection: "row",
    gap: 8
  },
  kpiCell: {
    flex: 1,
    padding: 10
  },
  jsonBox: {
    borderWidth: StyleSheet.hairlineWidth,
    padding: 10
  }
});
