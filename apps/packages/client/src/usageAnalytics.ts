import { BACKEND_DISPLAY_ORDER } from "./types";
import type { BackendKind, SharedSkillMode } from "./types";

export type UsageAnalyticsRange = "24h" | "7d" | "30d" | "all";
export type UsageAnalyticsThreadSort =
  | "cost"
  | "weighted"
  | "cache_write"
  | "cache_read"
  | "context_load"
  | "turns"
  | "recent";
export type UsageTokenMetricsKind = "exact" | "context_only";
export type UsageTurnPricingStatus = "priced" | "unpriced_model" | "context_only";
export type UsageCacheGapBucketKey = "first_turn" | "within_5m" | "5m_to_1h" | "over_1h";
export type UsageInsightSeverity = "info" | "warn";
export type UsageAttributionKind = "bot" | "project" | "unassigned";
export type SkillAnalyticsScope = "common" | "user" | "repository" | "unlisted";
export type SkillAnalyticsFlag = "zero_use" | "rare_use" | "heavy_frontmatter" | "monolithic" | "unused_references";

export interface EstimatedUsdBreakdown {
  uncachedInput: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
}

export interface UsageAnalyticsQuery {
  range?: UsageAnalyticsRange;
  from?: string;
  to?: string;
  backend?: BackendKind;
  projectId?: string;
  botId?: string;
  origin?: string;
}

export interface ThreadUsageAnalyticsQuery extends UsageAnalyticsQuery {
  sort?: UsageAnalyticsThreadSort;
  limit?: number;
}

export interface UsageAnalyticsWindow {
  range: UsageAnalyticsRange;
  from: string | null;
  to: string | null;
}

export interface UsageMetricsTotals {
  turns: number;
  uncertainUsageTurns?: number;
  exactTokenTurns: number;
  contextOnlyTurns: number;
  pricedTurns?: number;
  unpricedModelTurns?: number;
  unpricedModels?: string[];
  estimatedUsd?: number | null;
  estimatedUsdBreakdown?: EstimatedUsdBreakdown | null;
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheWrite5mTokens: number;
  cacheWrite1hTokens: number;
  cacheWriteOtherTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  weightedTokens: number | null;
  cacheHitRate: number | null;
  over1hTurns: number;
  stepCount: number;
  peakContextUsed: number | null;
  contextWindow: number | null;
  sumStepContext: number;
  toolCalls: number;
}

export interface UsageCacheGapBucket {
  bucket: UsageCacheGapBucketKey;
  turns: number;
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheWrite5mTokens: number;
  cacheWrite1hTokens: number;
  outputTokens: number;
  cacheHitRate: number | null;
  avgCacheWritePerTurn: number | null;
}

export interface UsageBackendBreakdown {
  backend: BackendKind;
  totals: UsageMetricsTotals;
}

export interface UsageOriginBreakdown {
  origin: string;
  totals: UsageMetricsTotals;
}

export interface UsageProjectBreakdown {
  projectId: string | null;
  projectName: string;
  totals: UsageMetricsTotals;
}

export interface UsageModelBreakdown {
  backend: BackendKind;
  model: string | null;
  priced: boolean;
  totals: UsageMetricsTotals;
}

export interface UsageAttributionItem {
  kind: UsageAttributionKind;
  id: string | null;
  label: string;
  slug: string | null;
  threadCount: number;
  backends: BackendKind[];
  totals: UsageMetricsTotals;
}

export interface UsageDailyPoint {
  date: string;
  turns: number;
  exactTokenTurns: number;
  contextOnlyTurns: number;
  pricedTurns?: number;
  unpricedModelTurns?: number;
  estimatedUsd?: number | null;
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  weightedTokens: number;
  sumStepContext: number;
}

export interface UsageDailyBackendPoint {
  date: string;
  backend: BackendKind;
  turns: number;
  exactTokenTurns: number;
  contextOnlyTurns: number;
  pricedTurns: number;
  unpricedModelTurns: number;
  estimatedUsd: number | null;
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  weightedTokens: number;
  sumStepContext: number;
}

export interface UsageQuotaHistoryPoint {
  observedAt: string;
  usedPercent: number;
  resetsAt: string | null;
}

/** Inclusive first and last samples in a run, scoped to the containing window. */
export interface UsageQuotaObservedInterval {
  thresholdPercent: 90 | 99.5;
  firstObservedAt: string;
  lastObservedAt: string;
  peakUsedPercent: number;
}

export interface UsageQuotaWork {
  conversationId: string;
  title: string | null;
  bot: string | null;
  model: string | null;
  startedAt: string;
}

export interface UsageQuotaIncrease {
  from: string;
  to: string;
  fromPercent: number;
  toPercent: number;
  longGap: boolean;
  candidates: UsageQuotaWork[];
}

export interface UsageQuotaFailure {
  failedAt: string;
  reason: "usage_limit" | "five_hour_limit" | "weekly_limit" | "workspace_credits_depleted" | "model_quota";
  evidence: "code" | "message" | "adapter";
  work: UsageQuotaWork;
}

export interface UsageQuotaWindowHistory {
  windowKey: string;
  label: string;
  quotaGroupId: string | null;
  quotaGroupLabel: string | null;
  bucketId: string | null;
  durationMinutes: number | null;
  latestUsedPercent: number | null;
  latestResetsAt: string | null;
  latestObservedAt: string | null;
  peakUsedPercent: number | null;
  consumedDeltaPercent: number | null;
  resetEvents: string[];
  /** Absent on older Hosts. These observations do not indicate execution failures. */
  observedIntervals?: UsageQuotaObservedInterval[];
  /** Number of observed runs at or above 99.5%. */
  capHitCount: number;
  capHitDates: string[];
  /** Adjacent readings before chart downsampling. Absent on older Hosts. */
  increases?: UsageQuotaIncrease[];
  points: UsageQuotaHistoryPoint[];
}

export interface UsageQuotaHistoryBackend {
  backend: BackendKind;
  /** Provider-wide, including failures with no known quota window. */
  failures?: UsageQuotaFailure[];
  windows: UsageQuotaWindowHistory[];
}

/** Providers may report quota even when the ledger contains no turns in range. */
export function quotaOnlyProviders(summary: UsageAnalyticsSummaryResponse) {
  return (summary.quotaHistory ?? []).filter(entry =>
    (entry.windows.length > 0 || !!entry.failures?.length) && !summary.byBackend.some(row => row.backend === entry.backend)
  );
}

/** Host timestamps are normalized to UTC. Keep chart bounds and event times in that zone. */
export function quotaTime(iso: string): string {
  return iso.slice(0, 19).replace("T", " ");
}

/** Shared 300 x 100 plot, with a fixed 0–100% scale and elapsed time on the x axis. */
export function quotaTrend(win: UsageQuotaWindowHistory) {
  const { points } = win;
  const first = points[0];
  const last = points[points.length - 1];
  if (!first || !last) return null;
  const start = Date.parse(first.observedAt);
  const span = Date.parse(last.observedAt) - start;
  const resets = new Set(win.resetEvents);
  const markers: number[] = [];
  const line = points.map(point => {
    const x = span > 0 ? 300 * (Date.parse(point.observedAt) - start) / span : 150;
    if (resets.has(point.observedAt)) markers.push(x);
    return `${x.toFixed(2)},${100 - Math.min(100, Math.max(0, point.usedPercent))}`;
  });
  return {
    line: line.join(" "),
    markers,
    from: quotaTime(first.observedAt).slice(0, 16),
    to: quotaTime(last.observedAt).slice(0, 16),
    single: points.length === 1 ? 100 - first.usedPercent : null
  };
}

export function quotaActivityNote(locale: "ja" | "en") {
  return locale === "ja"
    ? "同じプロバイダーの稼働候補です。アカウントや対象枠の一致は未確認です。外部利用・反映遅延・観測の空白があり得るため、仕事別の消費量は算出していません。"
    : "Candidates overlap in time on this provider. Account and quota group may differ. External use, reporting delays and gaps are possible. No usage is assigned to individual turns.";
}

export function quotaWorkLabel(work: UsageQuotaWork, locale: "ja" | "en") {
  return [
    work.bot && `Bot · ${work.bot}`, work.title || work.conversationId,
    work.model ?? (locale === "ja" ? "モデル不明" : "Unknown model"), quotaTime(work.startedAt)
  ].filter(Boolean).join(" · ");
}

export function quotaFailureCounts(failures: UsageQuotaFailure[], locale: "ja" | "en") {
  const credits = failures.filter(f => f.reason === "workspace_credits_depleted").length;
  const limits = failures.length - credits;
  return locale === "ja"
    ? `上限による失敗 ${limits}件 · 残高不足 ${credits}件`
    : `Limit failures · ${limits} / Credit failures · ${credits}`;
}

export function quotaFailureLabel(failure: UsageQuotaFailure, locale: "ja" | "en") {
  const ja = locale === "ja";
  const reason = {
    usage_limit: ja ? "利用上限（枠不明）" : "Usage limit (window unknown)",
    five_hour_limit: ja ? "5時間上限" : "5h limit",
    weekly_limit: ja ? "週間上限" : "Weekly limit",
    workspace_credits_depleted: ja ? "ワークスペースのクレジット不足" : "Workspace out of credits",
    model_quota: ja ? "モデル上限" : "Model quota"
  }[failure.reason];
  const evidence = {
    code: ja ? "エラーコード" : "Provider code",
    message: ja ? "文面から判定" : "Message match",
    adapter: ja ? "アダプター判定" : "Adapter match"
  }[failure.evidence];
  return `${quotaTime(failure.failedAt)} · ${reason} · ${evidence}`;
}

export function quotaIncreaseLabel(interval: UsageQuotaIncrease, locale: "ja" | "en") {
  const ja = locale === "ja";
  const { from, to, fromPercent, toPercent, candidates, longGap } = interval;
  const count = candidates.length;
  const overlap = count === 0 ? (ja ? "候補なし" : "No matching turns")
    : count === 1 ? (ja ? "単独候補" : "One candidate")
    : (ja ? `候補 ${count} ターン` : `${count} candidate turns`);
  const gain = Number((toPercent - fromPercent).toFixed(4)) || "<0.0001";
  return [
    `${quotaTime(from)} – ${quotaTime(to).slice(from.slice(0, 10) === to.slice(0, 10) ? 11 : 0)}`,
    `${ja ? "アカウント使用率" : "Account usage"} ${fromPercent}% → ${toPercent}% (+${gain}pt)`,
    overlap, longGap && (ja ? "観測間隔が30分超" : "Gap over 30 min")
  ].filter(Boolean).join(" · ");
}

export function quotaHistoryLines(win: UsageQuotaWindowHistory, locale: "ja" | "en") {
  const ja = locale === "ja";
  const lines: string[] = [];
  if (win.latestResetsAt) {
    lines.push(`${ja ? "リセット予定" : "Scheduled reset"} · ${quotaTime(win.latestResetsAt)}`);
  }
  const resets = ja ? "推定リセット（観測時刻）" : "Inferred resets";
  lines.push(`${resets} · ${win.resetEvents.length}`);
  for (const time of [...win.resetEvents].reverse()) lines.push(quotaTime(time));

  if (!win.observedIntervals) {
    lines.push(ja ? "このホストは到達区間を未提供" : "Observation intervals unavailable on this Host");
    return lines;
  }
  for (const threshold of [90, 99.5]) {
    const runs = win.observedIntervals.filter(run => run.thresholdPercent === threshold);
    const label = threshold === 90 ? "≥90%" : "100% (≥99.5%)";
    lines.push(`${label} ${ja ? "観測区間" : "observed runs"} · ${runs.length}`);
    for (const run of runs.reverse()) {
      const end = run.lastObservedAt === run.firstObservedAt ? "" : " – " + quotaTime(run.lastObservedAt);
      lines.push(`${quotaTime(run.firstObservedAt)}${end} · ${ja ? "最大" : "peak"} ${run.peakUsedPercent}%`);
    }
  }
  return lines;
}

export interface UsageAnalyticsInsight {
  code: "over_1h_cache_writes" | "low_cache_hit_bot" | "long_context_thread" | "high_auto_share";
  severity: UsageInsightSeverity;
  title: string;
  detail: string;
  conversationId?: string;
  botId?: string;
}

export type ResumptionKind = "same_session" | "backend_change" | "new_session" | "after_compaction" | "unknown";
export interface UsageResumption {
  kind: ResumptionKind;
  turns: number;
  tokenTurns: number;
  uncachedInputTokens: number | null;
  cacheWriteTokens: number | null;
  toolCalls: number;
  over1hTurns: number;
}

export interface UsageRecoveryItem {
  title: string | null;
  backend: BackendKind;
  conversationId: string;
  status: "running" | "quota_stopped";
  updatedAt: string;
  model: string | null;
  toolCalls: number | null;
  lastCompletedAt: string | null;
  resetAt: string | null;
}

export interface UsageAnalyticsSummaryResponse {
  recovery?: UsageRecoveryItem[];
  resumption?: UsageResumption[];
  generatedAt: string;
  window: UsageAnalyticsWindow;
  pricingVersion?: string;
  pricingSource?: string;
  pricingNote?: string;
  totals: UsageMetricsTotals;
  cacheGapBuckets: UsageCacheGapBucket[];
  byBackend: UsageBackendBreakdown[];
  byOrigin: UsageOriginBreakdown[];
  byProject: UsageProjectBreakdown[];
  byModel?: UsageModelBreakdown[];
  attribution?: UsageAttributionItem[];
  daily: UsageDailyPoint[];
  dailyByBackend?: UsageDailyBackendPoint[];
  quotaHistory?: UsageQuotaHistoryBackend[];
  insights: UsageAnalyticsInsight[];
}

export interface BotThreadUsageSummary {
  conversationId: string;
  title: string;
  botRole: "home" | "work" | null;
  backends: BackendKind[];
  totals: UsageMetricsTotals;
  lastActivityAt: string;
}

export interface BotUsageAnalyticsItem {
  botId: string;
  slug: string;
  name: string;
  status: string;
  isLeader: boolean;
  wakeCount: number;
  totals: UsageMetricsTotals;
  home: UsageMetricsTotals;
  work: UsageMetricsTotals;
  threads: BotThreadUsageSummary[];
}

export interface BotUsageAnalyticsResponse {
  generatedAt: string;
  window: UsageAnalyticsWindow;
  items: BotUsageAnalyticsItem[];
}

export interface ThreadUsageAnalyticsItem {
  conversationId: string;
  title: string;
  projectId: string | null;
  projectName: string | null;
  botId: string | null;
  botSlug: string | null;
  botName: string | null;
  botRole: "home" | "work" | null;
  backends: BackendKind[];
  models: string[];
  totals: UsageMetricsTotals;
  lastActivityAt: string;
}

export interface ThreadUsageAnalyticsListResponse {
  generatedAt: string;
  window: UsageAnalyticsWindow;
  sort: UsageAnalyticsThreadSort;
  totalCount?: number;
  items: ThreadUsageAnalyticsItem[];
}

export interface ThreadUsageTurnItem {
  resumption?: ResumptionKind;
  backend: BackendKind;
  backendSessionId: string;
  turnId: string;
  model: string | null;
  reasoningEffort: string | null;
  inputOrigin: string | null;
  causalOrigin: string | null;
  startedAt: string;
  updatedAt: string;
  prevTurnGapSec: number | null;
  usageUncertain?: boolean;
  resultCount?: number | null;
  tokenMetricsKind: UsageTokenMetricsKind;
  pricingStatus?: UsageTurnPricingStatus;
  estimatedUsd?: number | null;
  uncachedInputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  cacheWrite5mTokens: number | null;
  cacheWrite1hTokens: number | null;
  cacheWriteOtherTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  weightedTokens: number | null;
  cacheHitRate: number | null;
  stepCount: number;
  peakContextUsed: number | null;
  contextWindow: number | null;
  sumStepContext: number;
  toolCalls: number;
}

export interface ThreadUsageAnalyticsDetailResponse {
  generatedAt: string;
  window: UsageAnalyticsWindow;
  thread: ThreadUsageAnalyticsItem | null;
  turns: ThreadUsageTurnItem[];
}

export interface SkillUsageAnalyticsQuery {
  projectId?: string;
  range?: UsageAnalyticsRange;
  from?: string;
  to?: string;
  backend?: BackendKind;
  scope?: SkillAnalyticsScope;
  mode?: SharedSkillMode;
  unusedOnly?: boolean;
}

export interface SkillReferenceUsageItem {
  path: string;
  readCount: number;
  lastReadAt: string | null;
}

export interface SkillUsageAnalyticsItem {
  name: string;
  packageId: string | null;
  scope: SkillAnalyticsScope;
  mode: SharedSkillMode | null;
  mutable: boolean;
  readCount: number;
  explicitCount: number;
  conversationCount: number;
  referenceReadCount: number;
  lastUsedAt: string | null;
  backends: BackendKind[];
  frontmatterBytes: number | null;
  bodyBytes: number | null;
  totalBytes: number | null;
  lines: number | null;
  refCount: number;
  refBytes: number;
  topReferences: SkillReferenceUsageItem[];
  flags: SkillAnalyticsFlag[];
}

export interface SkillCatalogTaxSummary {
  totalSkills: number;
  autoSkillCount: number;
  manualSkillCount: number;
  disabledSkillCount: number;
  totalAutoFrontmatterBytes: number;
  activeAutoCount: number;
  activeAutoFrontmatterBytes: number;
  rareAutoCount: number;
  rareAutoFrontmatterBytes: number;
  zeroUseAutoCount: number;
  zeroUseAutoFrontmatterBytes: number;
  monolithicSkillCount: number;
  heavyFrontmatterCount: number;
}

export interface SkillUsageInsight {
  code: "unused_auto_skills" | "heavy_frontmatter" | "monolithic_skill" | "unused_heavy_references";
  severity: UsageInsightSeverity;
  title: string;
  detail: string;
  skillName?: string;
}

export interface SkillUsageAnalyticsResponse {
  generatedAt: string;
  window: UsageAnalyticsWindow;
  catalogRevision: string | null;
  catalogTax: SkillCatalogTaxSummary;
  items: SkillUsageAnalyticsItem[];
  insights: SkillUsageInsight[];
}

export function formatByteSize(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return "—";
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
  if (bytes >= 10_000) return `${(bytes / 1_000).toFixed(0)} KB`;
  if (bytes >= 1_000) return `${(bytes / 1_000).toFixed(1)} KB`;
  return `${Math.round(bytes)} B`;
}

export function computeCacheHitRate(input: {
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}): number | null {
  const denom = input.uncachedInputTokens + input.cacheReadTokens + input.cacheWriteTokens;
  if (denom <= 0) return null;
  return input.cacheReadTokens / denom;
}

export function formatTokenCount(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  const abs = Math.abs(value);
  if (abs >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${(value / 1_000_000).toFixed(value >= 100_000_000 ? 0 : 1)}M`;
  if (abs >= 10_000) return `${(value / 1_000).toFixed(0)}k`;
  if (abs >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(Math.round(value));
}

export function formatCacheHitRate(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return "—";
  return `${(rate * 100).toFixed(1)}%`;
}

export function formatGapDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return "—";
  if (seconds < 60) return `${Math.round(seconds)}s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  const hours = seconds / 3600;
  if (hours < 24) return `${hours.toFixed(hours >= 10 ? 0 : 1)}h`;
  return `${(hours / 24).toFixed(1)}d`;
}

export function contextPeakPercent(peak: number | null | undefined, windowSize: number | null | undefined): number | null {
  if (!peak || !windowSize || windowSize <= 0) return null;
  return Math.min(100, Math.round((peak / windowSize) * 100));
}

export function formatEstimatedUsd(value: number | null | undefined, options?: { partial?: boolean }): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  const abs = Math.abs(value);
  const formatted =
    abs === 0
      ? "$0.00"
      : abs < 0.01
        ? `$${value.toFixed(4)}`
        : abs < 100
          ? `$${value.toFixed(2)}`
          : `$${value.toFixed(1)}`;
  return options?.partial ? `${formatted}*` : formatted;
}

export function pricingCoveragePercent(
  totals: Pick<UsageMetricsTotals, "turns" | "pricedTurns">
): number | null {
  if (!totals.turns || totals.turns <= 0 || totals.pricedTurns === undefined) return null;
  return Math.max(0, Math.min(100, Math.round((totals.pricedTurns / totals.turns) * 1000) / 10));
}

export function totalExactTokens(
  totals: Pick<
    UsageMetricsTotals,
    "uncachedInputTokens" | "cacheReadTokens" | "cacheWriteTokens" | "outputTokens"
  >
): number {
  return (
    totals.uncachedInputTokens +
    totals.cacheReadTokens +
    totals.cacheWriteTokens +
    totals.outputTokens
  );
}

export function tokenCompositionShares(
  totals: Pick<
    UsageMetricsTotals,
    "uncachedInputTokens" | "cacheReadTokens" | "cacheWriteTokens" | "outputTokens"
  >
): { cacheRead: number; cacheWrite: number; uncachedInput: number; output: number } | null {
  const sum = totalExactTokens(totals);
  if (sum <= 0) return null;
  return {
    cacheRead: totals.cacheReadTokens / sum,
    cacheWrite: totals.cacheWriteTokens / sum,
    uncachedInput: totals.uncachedInputTokens / sum,
    output: totals.outputTokens / sum
  };
}

// Overview shares and the privacy boundary for clipboard exports are shared by both clients.
export function breakdownShareMetric(grand: UsageMetricsTotals): "usd" | "turns" {
  return (grand.estimatedUsd ?? 0) > 0 ? "usd" : "turns";
}

export function shareForItem(item: UsageMetricsTotals, grand: UsageMetricsTotals) {
  const useUsd = breakdownShareMetric(grand) === "usd";
  const total = useUsd ? grand.estimatedUsd : grand.turns;
  const value = useUsd ? item.estimatedUsd : item.turns;
  const sharePercent = total && value != null ? Math.round(value / total * 1000) / 10 : null;
  return { sharePercent, barPercent: Math.max(0, Math.min(100, sharePercent ?? 0)) };
}

export function aggregateTotals(totals: UsageMetricsTotals) {
  const keys = [
    "turns", "exactTokenTurns", "contextOnlyTurns", "pricedTurns", "unpricedModelTurns", "uncertainUsageTurns",
    "estimatedUsd", "uncachedInputTokens", "cacheReadTokens", "cacheWriteTokens",
    "cacheWrite5mTokens", "cacheWrite1hTokens", "cacheWriteOtherTokens", "outputTokens",
    "reasoningTokens", "weightedTokens", "cacheHitRate", "over1hTurns", "stepCount",
    "peakContextUsed", "contextWindow", "sumStepContext", "toolCalls"
  ] as const;
  return Object.fromEntries(keys.map(key => {
    const value = totals[key];
    return [key, typeof value === "number" && Number.isFinite(value) ? value : null];
  }));
}

function safeTimestamp(value: string | null) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)
    ? value
    : null;
}

export function exportPeriod({ range, from, to }: UsageAnalyticsWindow) {
  return {
    range: ["24h", "7d", "30d", "all"].includes(range) ? range : null,
    from: safeTimestamp(from),
    to: safeTimestamp(to)
  };
}

export function buildNeutralTelemetryJson(summary: UsageAnalyticsSummaryResponse) {
  return {
    window: exportPeriod(summary.window),
    totals: aggregateTotals(summary.totals),
    byBackend: BACKEND_DISPLAY_ORDER.flatMap(backend => {
      const entry = summary.byBackend.find(item => item.backend === backend);
      return entry ? [{ backend, totals: aggregateTotals(entry.totals) }] : [];
    })
  };
}
