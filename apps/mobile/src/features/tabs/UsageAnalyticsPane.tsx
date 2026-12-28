import React, { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Bot, ChevronDown, ChevronUp, Info, RefreshCw } from "lucide-react-native";
import { NexusApiError } from "@nexus/client/client";
import {
  contextPeakPercent,
  formatCacheHitRate,
  formatGapDuration,
  formatTokenCount,
  type BotUsageAnalyticsItem,
  type ThreadUsageAnalyticsItem,
  type ThreadUsageTurnItem,
  type UsageAnalyticsInsight,
  type UsageAnalyticsRange,
  type UsageAnalyticsSummaryResponse,
  type UsageAnalyticsThreadSort,
  type UsageCacheGapBucket,
  type UsageCacheGapBucketKey,
  type UsageMetricsTotals
} from "@nexus/client/usageAnalytics";
import type { HostConnection } from "../../state/authStore";
import { TABULAR_NUMS, useTheme } from "../../theme";
import { useI18n } from "../../i18n/I18nProvider";
import type { Locale } from "../../i18n/messages";
import { BackendName } from "../../components/BackendIcon";
import { StatusBadge } from "../../components/StatusBadge";
import { SkillUsageList } from "./SkillUsageList";

type AnalyticsSection = "overview" | "bots" | "threads" | "skills";
type Localize = (ja: string, en: string) => string;

const RANGE_OPTIONS: readonly { id: UsageAnalyticsRange; ja: string; en: string }[] = [
  { id: "24h", ja: "24h", en: "24h" },
  { id: "7d", ja: "7d", en: "7d" },
  { id: "30d", ja: "30d", en: "30d" },
  { id: "all", ja: "全期間", en: "All" }
];

const SECTION_OPTIONS: readonly { id: AnalyticsSection; ja: string; en: string }[] = [
  { id: "overview", ja: "概要", en: "Overview" },
  { id: "bots", ja: "Bots", en: "Bots" },
  { id: "threads", ja: "Threads", en: "Threads" },
  { id: "skills", ja: "Skills", en: "Skills" }
];

const THREAD_SORT_OPTIONS: readonly { id: UsageAnalyticsThreadSort; ja: string; en: string }[] = [
  { id: "weighted", ja: "負荷", en: "Weighted" },
  { id: "cache_write", ja: "Write", en: "Write" },
  { id: "context_load", ja: "Context", en: "Context" },
  { id: "turns", ja: "Turns", en: "Turns" },
  { id: "recent", ja: "最新", en: "Recent" }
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

function SectionHeading({ title, subtitle }: { title: string; subtitle?: string }) {
  const { theme: { colors } } = useTheme();
  return (
    <View style={styles.sectionHeading}>
      <Text accessibilityRole="header" style={[styles.sectionTitle, { color: colors.fg.secondary }]}>
        {title}
      </Text>
      {subtitle ? (
        <Text numberOfLines={1} style={{ fontSize: 11, color: colors.fg.muted }}>
          {subtitle}
        </Text>
      ) : null}
    </View>
  );
}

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
            "ホスト側の Nexus を最新バージョンへ更新すると、スレッド・Bot ごとのトークン分析やキャッシュ効率を表示できます。",
            "Update Nexus on this host to view per-Thread and per-Bot token analytics and cache efficiency."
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
      <View style={styles.rowCenter}>
        <AlertTriangle size={16} color={colors.status.attention} />
        <Text style={[styles.stateTitle, { color: colors.fg.primary }]}>
          {L("分析データを読み込めませんでした", "Could not load analytics")}
        </Text>
      </View>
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

function InsightCard({
  insight,
  onInspectThread,
  L
}: {
  insight: UsageAnalyticsInsight;
  onInspectThread?: (conversationId: string) => void;
  L: Localize;
}) {
  const { theme: { colors, radius } } = useTheme();
  const isWarn = insight.severity === "warn";
  const accentFg = isWarn ? colors.status.attention : colors.accent.text;
  const accentBg = isWarn ? colors.status.attentionBg : colors.accent.soft;
  const Icon = isWarn ? AlertTriangle : Info;
  const interactive = Boolean(insight.conversationId && onInspectThread);

  const body = (
    <View
      style={[
        styles.insightCard,
        {
          backgroundColor: accentBg,
          borderColor: colors.border.subtle,
          borderRadius: radius.md
        }
      ]}
    >
      <View style={styles.insightHeader}>
        <Icon size={15} color={accentFg} />
        <Text style={[styles.insightTitle, { color: colors.fg.primary }]}>{insight.title}</Text>
      </View>
      <Text style={{ fontSize: 12, lineHeight: 17, color: colors.fg.secondary }}>{insight.detail}</Text>
      {interactive ? (
        <Text style={{ fontSize: 11, fontWeight: "600", color: accentFg }}>
          {L("スレッド詳細を見る →", "Inspect thread →")}
        </Text>
      ) : null}
    </View>
  );

  if (interactive && insight.conversationId && onInspectThread) {
    return (
      <Pressable
        accessibilityRole="button"
        onPress={() => onInspectThread(insight.conversationId!)}
        style={({ pressed }) => ({ opacity: pressed ? 0.8 : 1 })}
      >
        {body}
      </Pressable>
    );
  }
  return body;
}

function OverviewView({
  data,
  locale,
  L,
  onInspectThread
}: {
  data: UsageAnalyticsSummaryResponse;
  locale: Locale;
  L: Localize;
  onInspectThread: (conversationId: string) => void;
}) {
  const { theme: { colors, radius } } = useTheme();
  const { totals } = data;

  if (totals.turns === 0) {
    return (
      <View
        style={[
          styles.stateCard,
          { backgroundColor: colors.bg.subtle, borderColor: colors.border.subtle, borderRadius: radius.md }
        ]}
      >
        <Text style={{ fontSize: 13, color: colors.fg.secondary }}>
          {L("この期間の利用履歴はまだありません。", "No recorded turns in this range.")}
        </Text>
      </View>
    );
  }

  const primaryLoad = formatPrimaryLoad(totals, locale);
  const share1h = cacheWrite1hSharePercent(totals);
  const hitColor =
    totals.cacheHitRate === null
      ? colors.fg.primary
      : totals.cacheHitRate < 0.5
        ? colors.status.attention
        : totals.cacheHitRate >= 0.8
          ? colors.status.success
          : colors.fg.primary;

  const buckets = orderedCacheGapBuckets(data.cacheGapBuckets);

  return (
    <View style={styles.stack}>
      {/* 2x2 KPI Grid */}
      <View style={styles.kpiGrid}>
        <View
          style={[
            styles.kpiCard,
            { backgroundColor: colors.bg.subtle, borderColor: colors.border.subtle, borderRadius: radius.md }
          ]}
        >
          <Text numberOfLines={1} style={[styles.kpiLabel, { color: colors.fg.secondary }]}>
            {primaryLoad.kind === "context"
              ? L("コンテキスト負荷", "Context Load")
              : L("加重負荷", "Weighted Load")}
          </Text>
          <Text style={[styles.kpiValue, { color: colors.fg.primary }]}>{primaryLoad.value}</Text>
          <Text numberOfLines={2} style={[styles.kpiSub, { color: colors.fg.muted }]}>
            {primaryLoad.kind === "weighted"
              ? `In ${formatTokenCount(totals.uncachedInputTokens)} · Out ${formatTokenCount(totals.outputTokens)}`
              : L("コンテキスト計測のみ", "Context-only telemetry")}
          </Text>
        </View>

        <View
          style={[
            styles.kpiCard,
            { backgroundColor: colors.bg.subtle, borderColor: colors.border.subtle, borderRadius: radius.md }
          ]}
        >
          <Text numberOfLines={1} style={[styles.kpiLabel, { color: colors.fg.secondary }]}>
            {L("キャッシュヒット率", "Cache Hit Rate")}
          </Text>
          <Text style={[styles.kpiValue, { color: hitColor }]}>{formatCacheHitRate(totals.cacheHitRate)}</Text>
          <Text numberOfLines={2} style={[styles.kpiSub, { color: colors.fg.muted }]}>
            {`Read ${formatTokenCount(totals.cacheReadTokens)}`}
          </Text>
        </View>

        <View
          style={[
            styles.kpiCard,
            { backgroundColor: colors.bg.subtle, borderColor: colors.border.subtle, borderRadius: radius.md }
          ]}
        >
          <Text numberOfLines={1} style={[styles.kpiLabel, { color: colors.fg.secondary }]}>
            {L("キャッシュ書込", "Cache Write")}
          </Text>
          <Text style={[styles.kpiValue, { color: colors.fg.primary }]}>
            {formatTokenCount(totals.cacheWriteTokens)}
          </Text>
          <Text numberOfLines={2} style={[styles.kpiSub, { color: share1h !== null && share1h >= 50 ? colors.status.attention : colors.fg.muted }]}>
            {share1h !== null
              ? L(
                  `1h比率 ${share1h}% · 5m ${formatTokenCount(totals.cacheWrite5mTokens)}`,
                  `1h share ${share1h}% · 5m ${formatTokenCount(totals.cacheWrite5mTokens)}`
                )
              : L("書込なし", "No cache writes")}
          </Text>
        </View>

        <View
          style={[
            styles.kpiCard,
            { backgroundColor: colors.bg.subtle, borderColor: colors.border.subtle, borderRadius: radius.md }
          ]}
        >
          <Text numberOfLines={1} style={[styles.kpiLabel, { color: colors.fg.secondary }]}>
            {L("ターン数", "Turns")}
          </Text>
          <Text style={[styles.kpiValue, { color: colors.fg.primary }]}>
            {totals.turns.toLocaleString()}
          </Text>
          <Text numberOfLines={2} style={[styles.kpiSub, { color: colors.fg.muted }]}>
            {L(
              `厳密 ${totals.exactTokenTurns} · Ctxのみ ${totals.contextOnlyTurns}`,
              `Exact ${totals.exactTokenTurns} · Context-only ${totals.contextOnlyTurns}`
            )}
          </Text>
        </View>
      </View>

      {/* Insights */}
      {data.insights.length > 0 ? (
        <View style={styles.sectionBlock}>
          <SectionHeading title={L("インサイト", "Insights")} />
          <View style={styles.tightStack}>
            {data.insights.map((insight, index) => (
              <InsightCard
                key={`${insight.code}:${insight.conversationId ?? insight.botId ?? index}`}
                insight={insight}
                onInspectThread={onInspectThread}
                L={L}
              />
            ))}
          </View>
        </View>
      ) : null}

      {/* Cache Gap Buckets */}
      {buckets.length > 0 ? (
        <View style={styles.sectionBlock}>
          <SectionHeading
            title={L("ターン間隔とキャッシュ効率", "Cache Gap Buckets")}
            subtitle={L("ヒット率 · 平均書込", "Hit rate · Avg write")}
          />
          <View
            style={[
              styles.listCard,
              { backgroundColor: colors.bg.subtle, borderColor: colors.border.subtle, borderRadius: radius.md }
            ]}
          >
            {buckets.map((bucket, idx) => {
              const isCold = bucket.bucket === "over_1h" && bucket.turns > 0;
              const hitPct =
                bucket.cacheHitRate !== null && Number.isFinite(bucket.cacheHitRate)
                  ? Math.max(0, Math.min(100, Math.round(bucket.cacheHitRate * 100)))
                  : null;
              return (
                <View
                  key={bucket.bucket}
                  style={[
                    styles.listRow,
                    idx > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border.subtle }
                  ]}
                >
                  <View style={styles.listRowTop}>
                    <View style={[styles.rowCenter, { gap: 6 }]}>
                      <Text
                        style={{
                          fontSize: 13,
                          fontWeight: "600",
                          color: isCold ? colors.status.attention : colors.fg.primary
                        }}
                      >
                        {gapBucketDisplayLabel(bucket.bucket, locale)}
                      </Text>
                      <Text style={[styles.tabularSmall, { color: colors.fg.muted }]}>
                        {L(`${bucket.turns}ターン`, `${bucket.turns} turns`)}
                      </Text>
                    </View>
                    <View style={[styles.rowCenter, { gap: 10 }]}>
                      <Text
                        style={[
                          styles.tabularSmall,
                          {
                            fontWeight: "600",
                            color: isCold && bucket.cacheHitRate !== null && bucket.cacheHitRate < 0.5
                              ? colors.status.attention
                              : colors.fg.primary
                          }
                        ]}
                      >
                        {formatCacheHitRate(bucket.cacheHitRate)}
                      </Text>
                      <Text style={[styles.tabularSmall, { color: colors.fg.secondary }]}>
                        {L("平均", "Avg")} {formatTokenCount(bucket.avgCacheWritePerTurn)}
                      </Text>
                    </View>
                  </View>
                  {hitPct !== null ? (
                    <View style={[styles.barTrack, { backgroundColor: colors.bg.canvas }]}>
                      <View
                        style={[
                          styles.barFill,
                          {
                            width: `${hitPct}%`,
                            backgroundColor: isCold ? colors.status.attention : colors.accent.solid
                          }
                        ]}
                      />
                    </View>
                  ) : null}
                </View>
              );
            })}
          </View>
        </View>
      ) : null}

      {/* Origin Breakdown */}
      {data.byOrigin.length > 0 ? (
        <View style={styles.sectionBlock}>
          <SectionHeading title={L("起点別 (Origin)", "By Origin")} />
          <View
            style={[
              styles.listCard,
              { backgroundColor: colors.bg.subtle, borderColor: colors.border.subtle, borderRadius: radius.md }
            ]}
          >
            {data.byOrigin.map((item, idx) => {
              const load = formatPrimaryLoad(item.totals, locale);
              return (
                <View
                  key={item.origin}
                  style={[
                    styles.listRow,
                    idx > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border.subtle }
                  ]}
                >
                  <View style={styles.listRowTop}>
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text numberOfLines={1} style={{ fontSize: 13, fontWeight: "600", color: colors.fg.primary }}>
                        {originDisplayLabel(item.origin, locale)}
                      </Text>
                      <Text style={[styles.tabularSmall, { color: colors.fg.muted }]}>
                        {L(`${item.totals.turns}ターン`, `${item.totals.turns} turns`)}
                        {item.totals.over1hTurns > 0 ? ` · >1h: ${item.totals.over1hTurns}` : ""}
                      </Text>
                    </View>
                    <View style={{ alignItems: "flex-end", gap: 2 }}>
                      <Text style={[styles.tabularMed, { color: colors.fg.primary }]}>
                        {load.value}
                        {load.kind === "context" ? ` ${L("Ctx", "Ctx")}` : ""}
                      </Text>
                      <Text style={[styles.tabularSmall, { color: colors.fg.secondary }]}>
                        {L("ヒット", "Hit")} {formatCacheHitRate(item.totals.cacheHitRate)}
                      </Text>
                    </View>
                  </View>
                </View>
              );
            })}
          </View>
        </View>
      ) : null}

      {/* Backend Breakdown */}
      {data.byBackend.length > 0 ? (
        <View style={styles.sectionBlock}>
          <SectionHeading title={L("プロバイダー別 (Backend)", "By Backend")} />
          <View
            style={[
              styles.listCard,
              { backgroundColor: colors.bg.subtle, borderColor: colors.border.subtle, borderRadius: radius.md }
            ]}
          >
            {data.byBackend.map((item, idx) => {
              const contextOnly = item.totals.exactTokenTurns === 0 && item.totals.contextOnlyTurns > 0;
              const peakPct = contextPeakPercent(item.totals.peakContextUsed, item.totals.contextWindow);
              return (
                <View
                  key={item.backend}
                  style={[
                    styles.listRow,
                    idx > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border.subtle }
                  ]}
                >
                  <View style={styles.listRowTop}>
                    <View style={[styles.rowCenter, { flex: 1, minWidth: 0, gap: 6, flexWrap: "wrap" }]}>
                      <BackendName
                        backend={item.backend}
                        size={15}
                        style={{ fontSize: 13, fontWeight: "700", color: colors.fg.primary }}
                      />
                      {contextOnly ? (
                        <StatusBadge compact kind="neutral" label={L("コンテキストのみ", "Context-only")} />
                      ) : null}
                    </View>
                    <Text style={[styles.tabularMed, { color: colors.fg.primary }]}>
                      {contextOnly
                        ? `${L("Ctx負荷", "Ctx Load")} ${formatTokenCount(item.totals.sumStepContext)}`
                        : formatTokenCount(item.totals.weightedTokens)}
                    </Text>
                  </View>
                  {contextOnly ? (
                    <Text style={[styles.tabularSmall, { color: colors.fg.secondary }]}>
                      {`${L(`${item.totals.turns}ターン`, `${item.totals.turns} turns`)} · Steps ${item.totals.stepCount}${
                        peakPct !== null
                          ? ` · Peak ${peakPct}%`
                          : item.totals.peakContextUsed !== null
                            ? ` · Peak ${formatTokenCount(item.totals.peakContextUsed)}`
                            : ""
                      }`}
                    </Text>
                  ) : (
                    <Text style={[styles.tabularSmall, { color: colors.fg.secondary }]}>
                      {`${L(`${item.totals.turns}ターン`, `${item.totals.turns} turns`)} · Hit ${formatCacheHitRate(
                        item.totals.cacheHitRate
                      )} · Write ${formatTokenCount(item.totals.cacheWriteTokens)} · Out ${formatTokenCount(
                        item.totals.outputTokens
                      )}${item.totals.contextOnlyTurns > 0 ? ` · Ctx-only ${item.totals.contextOnlyTurns}` : ""}`}
                    </Text>
                  )}
                </View>
              );
            })}
          </View>
        </View>
      ) : null}
    </View>
  );
}

function BotCard({
  item,
  locale,
  L
}: {
  item: BotUsageAnalyticsItem;
  locale: Locale;
  L: Localize;
}) {
  const { theme: { colors, radius } } = useTheme();
  const totalLoad = formatPrimaryLoad(item.totals, locale);
  const homeLoad = formatPrimaryLoad(item.home, locale);
  const workLoad = formatPrimaryLoad(item.work, locale);
  const visibleThreads = item.threads.slice(0, 5);
  const hiddenCount = Math.max(0, item.threads.length - visibleThreads.length);

  return (
    <View
      style={[
        styles.card,
        { backgroundColor: colors.bg.subtle, borderColor: colors.border.subtle, borderRadius: radius.md }
      ]}
    >
      <View style={styles.cardHeader}>
        <View style={[styles.rowCenter, { flex: 1, minWidth: 0, gap: 6 }]}>
          <Bot size={16} color={colors.accent.text} />
          <Text numberOfLines={1} style={{ fontSize: 15, fontWeight: "700", color: colors.fg.primary, flexShrink: 1 }}>
            {item.name}
          </Text>
          {item.isLeader ? <StatusBadge compact kind="running" label="Leader" /> : null}
          {item.status && item.status !== "active" ? (
            <StatusBadge compact kind="neutral" label={item.status} />
          ) : null}
        </View>
        <Text style={[styles.tabularSmall, { color: colors.fg.muted }]}>@{item.slug}</Text>
      </View>

      {/* Core metrics */}
      <View style={styles.metricsStrip}>
        <View style={styles.metricCell}>
          <Text style={[styles.metricCellLabel, { color: colors.fg.muted }]}>{L("起動", "Wakes")}</Text>
          <Text style={[styles.metricCellValue, { color: colors.fg.primary }]}>{item.wakeCount}</Text>
        </View>
        <View style={styles.metricCell}>
          <Text style={[styles.metricCellLabel, { color: colors.fg.muted }]}>{totalLoad.label}</Text>
          <Text style={[styles.metricCellValue, { color: colors.fg.primary }]}>{totalLoad.value}</Text>
        </View>
        <View style={styles.metricCell}>
          <Text style={[styles.metricCellLabel, { color: colors.fg.muted }]}>{L("ヒット率", "Hit Rate")}</Text>
          <Text style={[styles.metricCellValue, { color: colors.fg.primary }]}>
            {formatCacheHitRate(item.totals.cacheHitRate)}
          </Text>
        </View>
        <View style={styles.metricCell}>
          <Text style={[styles.metricCellLabel, { color: colors.fg.muted }]}>{L(">1h再開", ">1h Cold")}</Text>
          <Text
            style={[
              styles.metricCellValue,
              { color: item.totals.over1hTurns > 0 ? colors.status.attention : colors.fg.primary }
            ]}
          >
            {item.totals.over1hTurns}
          </Text>
        </View>
      </View>

      {/* Home vs Work split */}
      <View style={styles.splitRow}>
        <View
          style={[
            styles.splitBox,
            { backgroundColor: colors.bg.canvas, borderColor: colors.border.subtle, borderRadius: radius.sm }
          ]}
        >
          <Text style={{ fontSize: 11, fontWeight: "700", color: colors.fg.secondary }}>Home</Text>
          <Text style={[styles.tabularSmall, { color: colors.fg.primary }]}>
            {homeLoad.value} · {L(`${item.home.turns}t`, `${item.home.turns}t`)}
          </Text>
          <Text style={[styles.tabularSmall, { color: colors.fg.muted }]}>
            Hit {formatCacheHitRate(item.home.cacheHitRate)}
          </Text>
        </View>
        <View
          style={[
            styles.splitBox,
            { backgroundColor: colors.bg.canvas, borderColor: colors.border.subtle, borderRadius: radius.sm }
          ]}
        >
          <Text style={{ fontSize: 11, fontWeight: "700", color: colors.fg.secondary }}>Work</Text>
          <Text style={[styles.tabularSmall, { color: colors.fg.primary }]}>
            {workLoad.value} · {L(`${item.work.turns}t`, `${item.work.turns}t`)}
          </Text>
          <Text style={[styles.tabularSmall, { color: colors.fg.muted }]}>
            Hit {formatCacheHitRate(item.work.cacheHitRate)}
          </Text>
        </View>
      </View>

      {/* Top Bot threads */}
      {visibleThreads.length > 0 ? (
        <View style={[styles.subList, { borderTopColor: colors.border.subtle }]}>
          <Text style={{ fontSize: 11, fontWeight: "600", color: colors.fg.secondary }}>
            {L("主なスレッド", "Top Threads")}
          </Text>
          {visibleThreads.map(thread => {
            const threadLoad = formatPrimaryLoad(thread.totals, locale);
            return (
              <View key={thread.conversationId} style={styles.botThreadRow}>
                <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                  <View style={[styles.rowCenter, { gap: 5 }]}>
                    {thread.botRole ? (
                      <Text
                        style={[
                          styles.inlineTag,
                          {
                            color: colors.fg.secondary,
                            backgroundColor: colors.bg.canvas,
                            borderRadius: radius.xs
                          }
                        ]}
                      >
                        {thread.botRole === "home" ? "Home" : "Work"}
                      </Text>
                    ) : null}
                    <Text numberOfLines={1} style={{ fontSize: 12, color: colors.fg.primary, flexShrink: 1 }}>
                      {thread.title?.trim() || L("無題スレッド", "Untitled")}
                    </Text>
                  </View>
                  <Text style={[styles.tabularSmall, { color: colors.fg.muted }]}>
                    {`${thread.totals.turns}t · Hit ${formatCacheHitRate(thread.totals.cacheHitRate)}`}
                  </Text>
                </View>
                <Text style={[styles.tabularSmall, { fontWeight: "600", color: colors.fg.primary }]}>
                  {threadLoad.value}
                </Text>
              </View>
            );
          })}
          {hiddenCount > 0 ? (
            <Text style={{ fontSize: 11, color: colors.fg.muted }}>
              {L(`他 ${hiddenCount} 件のスレッド`, `+${hiddenCount} more threads`)}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function TurnRow({
  turn,
  index,
  L
}: {
  turn: ThreadUsageTurnItem;
  index: number;
  L: Localize;
}) {
  const { theme: { colors, radius } } = useTheme();
  const coldGap = isOver1hGap(turn.prevTurnGapSec);
  const peakPct = contextPeakPercent(turn.peakContextUsed, turn.contextWindow);
  const origin = turn.causalOrigin ?? turn.inputOrigin;
  const contextOnly = turn.tokenMetricsKind === "context_only";

  return (
    <View
      style={[
        styles.turnRow,
        index > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border.subtle }
      ]}
    >
      <View style={styles.listRowTop}>
        <View style={[styles.rowCenter, { flex: 1, minWidth: 0, gap: 6, flexWrap: "wrap" }]}>
          <Text style={[styles.tabularSmall, { fontWeight: "700", color: colors.fg.secondary }]}>
            #{index + 1}
          </Text>
          <BackendName
            backend={turn.backend}
            variant="short"
            size={13}
            style={{ fontSize: 11, fontWeight: "600", color: colors.fg.primary }}
          />
          {turn.model ? (
            <Text numberOfLines={1} style={{ fontSize: 11, color: colors.fg.muted, flexShrink: 1 }}>
              {turn.model}
            </Text>
          ) : null}
          {origin ? (
            <Text style={{ fontSize: 10, color: colors.fg.muted }}>· {origin}</Text>
          ) : null}
        </View>
        <View
          style={[
            styles.gapBadge,
            {
              backgroundColor: coldGap ? colors.status.attentionBg : colors.bg.canvas,
              borderRadius: radius.xs
            }
          ]}
        >
          <Text
            style={[
              styles.tabularSmall,
              {
                fontSize: 10,
                fontWeight: coldGap ? "700" : "500",
                color: coldGap ? colors.status.attention : colors.fg.secondary
              }
            ]}
          >
            {turn.prevTurnGapSec === null
              ? L("初回", "First")
              : `${coldGap ? ">1h " : ""}${formatGapDuration(turn.prevTurnGapSec)}`}
          </Text>
        </View>
      </View>

      {contextOnly ? (
        <View style={styles.turnMetricsRow}>
          <Text style={[styles.tabularSmall, { color: colors.fg.muted }]}>
            {L("コンテキストのみ", "Context-only")}
          </Text>
          <Text style={[styles.tabularSmall, { color: colors.fg.secondary }]}>
            Steps {turn.stepCount}
          </Text>
          <Text style={[styles.tabularSmall, { color: colors.fg.secondary }]}>
            Load {formatTokenCount(turn.sumStepContext)}
          </Text>
          {peakPct !== null ? (
            <Text
              style={[
                styles.tabularSmall,
                { color: peakPct >= 85 ? colors.status.attention : colors.fg.secondary }
              ]}
            >
              Ctx {peakPct}%
            </Text>
          ) : null}
        </View>
      ) : (
        <View style={styles.turnMetricsRow}>
          <Text
            style={[
              styles.tabularSmall,
              {
                fontWeight: "600",
                color:
                  turn.cacheHitRate !== null && turn.cacheHitRate < 0.5
                    ? colors.status.attention
                    : colors.fg.primary
              }
            ]}
          >
            Hit {formatCacheHitRate(turn.cacheHitRate)}
          </Text>
          <Text style={[styles.tabularSmall, { color: colors.fg.secondary }]}>
            Write {formatTokenCount(turn.cacheWriteTokens)}
            {(turn.cacheWrite1hTokens ?? 0) > 0 ? " (1h)" : ""}
          </Text>
          <Text style={[styles.tabularSmall, { color: colors.fg.secondary }]}>
            Load {formatTokenCount(turn.weightedTokens)}
          </Text>
          {peakPct !== null ? (
            <Text
              style={[
                styles.tabularSmall,
                { color: peakPct >= 85 ? colors.status.attention : colors.fg.secondary }
              ]}
            >
              Ctx {peakPct}%
            </Text>
          ) : null}
        </View>
      )}
    </View>
  );
}

function ThreadTurnBreakdown({
  host,
  conversationId,
  range,
  active,
  L
}: {
  host: HostConnection;
  conversationId: string;
  range: UsageAnalyticsRange;
  active: boolean;
  L: Localize;
}) {
  const { theme: { colors } } = useTheme();
  const detailQuery = useQuery({
    queryKey: usageAnalyticsThreadDetailKey(host, conversationId, range),
    enabled: active && Boolean(host.client),
    queryFn: () => host.client!.getThreadUsageAnalytics(conversationId, { range }),
    staleTime: 30_000,
    retry: false
  });

  if (detailQuery.isPending) {
    return (
      <View style={[styles.breakdownContainer, { borderTopColor: colors.border.subtle }]}>
        <View style={[styles.rowCenter, { gap: 8 }]}>
          <ActivityIndicator size="small" color={colors.fg.secondary} />
          <Text style={{ fontSize: 12, color: colors.fg.secondary }}>
            {L("ターン詳細を読み込み中…", "Loading turns…")}
          </Text>
        </View>
      </View>
    );
  }

  if (detailQuery.isError) {
    return (
      <View style={[styles.breakdownContainer, { borderTopColor: colors.border.subtle }]}>
        <Text style={{ fontSize: 12, color: colors.status.attention }}>
          {L("ターン詳細を取得できませんでした。", "Could not load turn breakdown.")}
        </Text>
      </View>
    );
  }

  const turns = detailQuery.data?.turns ?? [];
  return (
    <View style={[styles.breakdownContainer, { borderTopColor: colors.border.subtle }]}>
      <Text style={{ fontSize: 11, fontWeight: "600", color: colors.fg.secondary }}>
        {L(`ターン別内訳 (${turns.length})`, `Turn-by-Turn (${turns.length})`)}
      </Text>
      {turns.length === 0 ? (
        <Text style={{ fontSize: 12, color: colors.fg.muted }}>
          {L("この期間のターンはありません。", "No turns recorded in this range.")}
        </Text>
      ) : (
        <View>
          {turns.map((turn, idx) => (
            <TurnRow
              key={`${turn.backend}:${turn.backendSessionId}:${turn.turnId}`}
              turn={turn}
              index={idx}
              L={L}
            />
          ))}
        </View>
      )}
    </View>
  );
}

function ThreadCard({
  host,
  item,
  range,
  active,
  expanded,
  onToggle,
  locale,
  L
}: {
  host: HostConnection;
  item: ThreadUsageAnalyticsItem;
  range: UsageAnalyticsRange;
  active: boolean;
  expanded: boolean;
  onToggle: () => void;
  locale: Locale;
  L: Localize;
}) {
  const { theme: { colors, radius } } = useTheme();
  const load = formatPrimaryLoad(item.totals, locale);
  const peakPct = contextPeakPercent(item.totals.peakContextUsed, item.totals.contextWindow);
  const title = item.title?.trim() || L("無題スレッド", "Untitled");

  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: colors.bg.subtle,
          borderColor: expanded ? colors.accent.border : colors.border.subtle,
          borderRadius: radius.md
        }
      ]}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={onToggle}
        style={({ pressed }) => ({ gap: 6, opacity: pressed ? 0.85 : 1 })}
      >
        <View style={styles.cardHeader}>
          <Text numberOfLines={2} style={{ flex: 1, minWidth: 0, fontSize: 14, fontWeight: "700", color: colors.fg.primary }}>
            {title}
          </Text>
          {expanded ? (
            <ChevronUp size={16} color={colors.fg.secondary} />
          ) : (
            <ChevronDown size={16} color={colors.fg.muted} />
          )}
        </View>

        {/* Project / Bot tags + backends */}
        <View style={styles.tagRow}>
          {item.projectName ? (
            <Text
              numberOfLines={1}
              style={[
                styles.inlineTag,
                { color: colors.fg.secondary, backgroundColor: colors.bg.canvas, borderRadius: radius.xs }
              ]}
            >
              {item.projectName}
            </Text>
          ) : null}
          {item.botName ? (
            <Text
              numberOfLines={1}
              style={[
                styles.inlineTag,
                { color: colors.accent.text, backgroundColor: colors.accent.soft, borderRadius: radius.xs }
              ]}
            >
              {item.botName}
              {item.botRole ? ` · ${item.botRole === "home" ? "Home" : "Work"}` : ""}
            </Text>
          ) : null}
          {item.backends.map(backend => (
            <BackendName
              key={backend}
              backend={backend}
              variant="short"
              size={13}
              style={{ fontSize: 11, color: colors.fg.secondary }}
            />
          ))}
        </View>

        {/* Metrics summary */}
        <View style={styles.threadMetricsRow}>
          <Text style={[styles.tabularSmall, { fontWeight: "700", color: colors.fg.primary }]}>
            {load.kind === "context"
              ? `${L("Ctx負荷", "Ctx")} ${load.value}`
              : `${L("負荷", "Load")} ${load.value}`}
          </Text>
          {item.totals.exactTokenTurns > 0 ? (
            <Text style={[styles.tabularSmall, { color: colors.fg.secondary }]}>
              Hit {formatCacheHitRate(item.totals.cacheHitRate)}
            </Text>
          ) : (
            <Text style={[styles.tabularSmall, { color: colors.fg.muted }]}>
              Steps {item.totals.stepCount}
            </Text>
          )}
          {peakPct !== null ? (
            <Text
              style={[
                styles.tabularSmall,
                {
                  fontWeight: peakPct >= 80 ? "700" : "500",
                  color:
                    peakPct >= 90
                      ? colors.status.danger
                      : peakPct >= 80
                        ? colors.status.attention
                        : colors.fg.secondary
                }
              ]}
            >
              Peak {peakPct}%
            </Text>
          ) : null}
          <Text style={[styles.tabularSmall, { color: colors.fg.muted }]}>
            {item.totals.turns}t
            {item.totals.over1hTurns > 0 ? ` · >1h ${item.totals.over1hTurns}` : ""}
          </Text>
        </View>
      </Pressable>

      {expanded ? (
        <ThreadTurnBreakdown
          host={host}
          conversationId={item.conversationId}
          range={range}
          active={active}
          L={L}
        />
      ) : null}
    </View>
  );
}

export function UsageAnalyticsPane({
  host,
  active,
  refreshToken
}: {
  host: HostConnection | undefined;
  active: boolean;
  refreshToken?: number;
}) {
  const { theme: { colors, radius } } = useTheme();
  const { locale } = useI18n();
  const L: Localize = (ja, en) => (locale === "ja" ? ja : en);
  const queryClient = useQueryClient();

  const [range, setRange] = useState<UsageAnalyticsRange>("7d");
  const [section, setSection] = useState<AnalyticsSection>("overview");
  const [sort, setSort] = useState<UsageAnalyticsThreadSort>("weighted");
  const [expandedThreadId, setExpandedThreadId] = useState<string | null>(null);

  const lastRefreshToken = useRef(refreshToken);
  useEffect(() => {
    if (refreshToken === undefined || refreshToken === lastRefreshToken.current) return;
    lastRefreshToken.current = refreshToken;
    if (active && host?.client) {
      void queryClient.invalidateQueries({ queryKey: usageAnalyticsHostKey(host) });
    }
  }, [refreshToken, active, host, queryClient]);

  const canQuery = active && Boolean(host?.client);
  const hostId = host ?? { profile: { serverId: "none", deviceId: "none" }, epoch: 0 };

  const summaryQuery = useQuery({
    queryKey: usageAnalyticsSummaryKey(hostId, range),
    enabled: canQuery && section === "overview",
    queryFn: () => host!.client!.getUsageAnalyticsSummary({ range }),
    staleTime: 30_000,
    retry: false
  });

  const botsQuery = useQuery({
    queryKey: usageAnalyticsBotsKey(hostId, range),
    enabled: canQuery && section === "bots",
    queryFn: () => host!.client!.listBotUsageAnalytics({ range }),
    staleTime: 30_000,
    retry: false
  });

  const threadsQuery = useQuery({
    queryKey: usageAnalyticsThreadsKey(hostId, range, sort),
    enabled: canQuery && section === "threads",
    queryFn: () => host!.client!.listThreadUsageAnalytics({ range, sort, limit: 50 }),
    staleTime: 30_000,
    retry: false
  });

  if (!host) {
    return (
      <Text style={{ fontSize: 13, color: colors.fg.secondary, paddingVertical: 12 }}>
        {L("設定からホストを追加してください。", "Pair a host in Settings.")}
      </Text>
    );
  }

  if (!host.client) {
    return (
      <View
        style={[
          styles.stateCard,
          { backgroundColor: colors.bg.subtle, borderColor: colors.border.subtle, borderRadius: radius.md, marginTop: 8 }
        ]}
      >
        <Text style={{ fontSize: 13, color: colors.fg.secondary }}>
          {L(
            "ホストに接続されていません。設定から再ペアリングするか接続を確認してください。",
            "Host is offline. Check your connection or pair again in Settings."
          )}
        </Text>
      </View>
    );
  }

  const activeQuery =
    section === "overview" ? summaryQuery : section === "bots" ? botsQuery : threadsQuery;

  const inspectThread = (conversationId: string) => {
    setSection("threads");
    setExpandedThreadId(conversationId);
  };

  return (
    <View style={styles.root}>
      {/* Range pills */}
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={{ flexGrow: 0 }}
        contentContainerStyle={styles.pillBar}
      >
        {RANGE_OPTIONS.map(opt => {
          const selected = range === opt.id;
          return (
            <Pressable
              key={opt.id}
              accessibilityRole="button"
              accessibilityState={{ selected }}
              hitSlop={4}
              onPress={() => setRange(opt.id)}
              style={[
                styles.pill,
                {
                  borderRadius: radius.pill,
                  backgroundColor: selected ? colors.accent.soft : colors.bg.subtle,
                  borderColor: selected ? colors.accent.border : colors.border.subtle
                }
              ]}
            >
              <Text
                style={{
                  fontSize: 12,
                  fontWeight: selected ? "700" : "500",
                  color: selected ? colors.accent.text : colors.fg.secondary
                }}
              >
                {L(opt.ja, opt.en)}
              </Text>
            </Pressable>
          );
        })}
      </ScrollView>

      {/* Sub-section segmented toggle */}
      <View
        style={[
          styles.segmentBar,
          { backgroundColor: colors.bg.subtle, borderColor: colors.border.subtle, borderRadius: radius.sm }
        ]}
      >
        {SECTION_OPTIONS.map(opt => {
          const selected = section === opt.id;
          return (
            <Pressable
              key={opt.id}
              accessibilityRole="tab"
              accessibilityState={{ selected }}
              onPress={() => setSection(opt.id)}
              style={[
                styles.segmentButton,
                {
                  borderRadius: radius.xs + 2,
                  backgroundColor: selected ? colors.bg.canvas : "transparent"
                }
              ]}
            >
              <Text
                style={{
                  fontSize: 12,
                  fontWeight: selected ? "700" : "500",
                  color: selected ? colors.accent.text : colors.fg.secondary
                }}
              >
                {L(opt.ja, opt.en)}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {/* Thread Sort pills */}
      {section === "threads" ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={{ flexGrow: 0 }}
          contentContainerStyle={styles.pillBar}
        >
          {THREAD_SORT_OPTIONS.map(opt => {
            const selected = sort === opt.id;
            return (
              <Pressable
                key={opt.id}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                hitSlop={4}
                onPress={() => setSort(opt.id)}
                style={[
                  styles.sortPill,
                  {
                    borderRadius: radius.pill,
                    backgroundColor: selected ? colors.accent.soft : "transparent",
                    borderColor: selected ? colors.accent.border : colors.border.subtle
                  }
                ]}
              >
                <Text
                  style={{
                    fontSize: 11,
                    fontWeight: selected ? "700" : "500",
                    color: selected ? colors.accent.text : colors.fg.secondary
                  }}
                >
                  {L(opt.ja, opt.en)}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      ) : null}

      {/* Content */}
      {section === "skills" ? (
        <SkillUsageList host={host} active={active} range={range} queryKey={[...usageAnalyticsHostKey(host), "skills"]} />
      ) : activeQuery.isPending ? (
        <View style={styles.loadingBox}>
          <ActivityIndicator size="small" color={colors.fg.secondary} />
          <Text style={{ fontSize: 12, color: colors.fg.secondary }}>
            {L("分析データを読み込み中…", "Loading analytics…")}
          </Text>
        </View>
      ) : activeQuery.isError ? (
        <ErrorFallback
          error={activeQuery.error}
          L={L}
          onRetry={() => void activeQuery.refetch()}
        />
      ) : section === "overview" && summaryQuery.data ? (
        <OverviewView
          data={summaryQuery.data}
          locale={locale}
          L={L}
          onInspectThread={inspectThread}
        />
      ) : section === "bots" && botsQuery.data ? (
        botsQuery.data.items.length === 0 ? (
          <View
            style={[
              styles.stateCard,
              { backgroundColor: colors.bg.subtle, borderColor: colors.border.subtle, borderRadius: radius.md }
            ]}
          >
            <Text style={{ fontSize: 13, color: colors.fg.secondary }}>
              {L("この期間に活動した Bot はありません。", "No Bot activity in this range.")}
            </Text>
          </View>
        ) : (
          <View style={styles.tightStack}>
            {botsQuery.data.items.map(item => (
              <BotCard key={item.botId} item={item} locale={locale} L={L} />
            ))}
          </View>
        )
      ) : section === "threads" && threadsQuery.data ? (
        threadsQuery.data.items.length === 0 ? (
          <View
            style={[
              styles.stateCard,
              { backgroundColor: colors.bg.subtle, borderColor: colors.border.subtle, borderRadius: radius.md }
            ]}
          >
            <Text style={{ fontSize: 13, color: colors.fg.secondary }}>
              {L("この期間のスレッドはありません。", "No Threads in this range.")}
            </Text>
          </View>
        ) : (
          <View style={styles.tightStack}>
            {threadsQuery.data.items.map(item => (
              <ThreadCard
                key={item.conversationId}
                host={host}
                item={item}
                range={range}
                active={active}
                expanded={expandedThreadId === item.conversationId}
                onToggle={() =>
                  setExpandedThreadId(prev =>
                    prev === item.conversationId ? null : item.conversationId
                  )
                }
                locale={locale}
                L={L}
              />
            ))}
          </View>
        )
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { paddingTop: 10, gap: 12 },
  stack: { gap: 16 },
  tightStack: { gap: 10 },
  sectionBlock: { gap: 8 },
  sectionHeading: {
    flexDirection: "row",
    alignItems: "baseline",
    justifyContent: "space-between",
    gap: 8
  },
  sectionTitle: { fontSize: 12, fontWeight: "700", letterSpacing: 0.3 },
  pillBar: { flexDirection: "row", alignItems: "center", gap: 6 },
  pill: {
    minHeight: 34,
    paddingHorizontal: 12,
    justifyContent: "center",
    alignItems: "center",
    borderWidth: 1
  },
  sortPill: {
    minHeight: 30,
    paddingHorizontal: 10,
    justifyContent: "center",
    alignItems: "center",
    borderWidth: 1
  },
  segmentBar: {
    flexDirection: "row",
    padding: 3,
    gap: 3,
    borderWidth: StyleSheet.hairlineWidth
  },
  segmentButton: {
    flex: 1,
    minHeight: 36,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 8
  },
  loadingBox: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    paddingVertical: 28
  },
  stateCard: {
    borderWidth: StyleSheet.hairlineWidth,
    padding: 14,
    gap: 8
  },
  stateTitle: { fontSize: 14, fontWeight: "700", flexShrink: 1 },
  retryButton: {
    alignSelf: "flex-start",
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minHeight: 36,
    paddingHorizontal: 12,
    borderWidth: 1,
    marginTop: 2
  },
  kpiGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8
  },
  kpiCard: {
    width: "48.5%",
    flexGrow: 1,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 4
  },
  kpiLabel: { fontSize: 11, fontWeight: "600" },
  kpiValue: { fontSize: 20, fontWeight: "700", fontVariant: [...TABULAR_NUMS] },
  kpiSub: { fontSize: 11, fontVariant: [...TABULAR_NUMS] },
  insightCard: {
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 5
  },
  insightHeader: { flexDirection: "row", alignItems: "center", gap: 6 },
  insightTitle: { fontSize: 13, fontWeight: "700", flex: 1, minWidth: 0 },
  listCard: { borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  listRow: { paddingHorizontal: 12, paddingVertical: 10, gap: 6 },
  listRowTop: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8
  },
  rowCenter: { flexDirection: "row", alignItems: "center" },
  barTrack: { height: 5, borderRadius: 3, overflow: "hidden" },
  barFill: { height: "100%", borderRadius: 3 },
  tabularSmall: { fontSize: 11, fontVariant: [...TABULAR_NUMS] },
  tabularMed: { fontSize: 13, fontWeight: "700", fontVariant: [...TABULAR_NUMS] },
  card: {
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 12,
    gap: 10
  },
  cardHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8
  },
  metricsStrip: {
    flexDirection: "row",
    gap: 8
  },
  metricCell: { flex: 1, minWidth: 0, gap: 2 },
  metricCellLabel: { fontSize: 10, fontWeight: "600" },
  metricCellValue: { fontSize: 14, fontWeight: "700", fontVariant: [...TABULAR_NUMS] },
  splitRow: { flexDirection: "row", gap: 8 },
  splitBox: {
    flex: 1,
    minWidth: 0,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 2
  },
  subList: { borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 8, gap: 6 },
  botThreadRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8
  },
  tagRow: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 },
  inlineTag: { fontSize: 10, fontWeight: "600", paddingHorizontal: 6, paddingVertical: 2, overflow: "hidden" },
  threadMetricsRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 10
  },
  breakdownContainer: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 10,
    gap: 8
  },
  turnRow: { paddingVertical: 7, gap: 4 },
  gapBadge: { paddingHorizontal: 6, paddingVertical: 2 },
  turnMetricsRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 10
  }
});
