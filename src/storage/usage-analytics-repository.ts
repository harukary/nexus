import { antigravityBucketPool, antigravityQuotaGroupId, usagePool } from "../backends/quota-groups.js";
import {
  buildDashboard,
  poolName,
  type DashboardOriginId,
  type DashboardQuotaCycle,
  type DashboardQuotaPool,
  type DashboardTarget,
  type DashboardWindow,
  type DashboardUsage,
  type DashboardUsageAmounts
} from "./usage-dashboard.js";
import { usageRecovery, type UsageRecoveryItem } from "./usage-recovery.js";
import type { DatabaseSync } from "node:sqlite";
import type { BackendKind } from "../backends/contract.js";
import type { BackendUsageDto } from "../backends/usage-service.js";
import { getNestedRecord, parseJsonObject, pickNestedString, pickString } from "../core/payload.js";
import {
  estimateTurnApiCost,
  isPlaceholderModel,
  roundUsd,
  USAGE_PRICING_NOTE,
  USAGE_PRICING_VERSION,
  type EstimatedUsdBreakdown,
  type PricingTables
} from "./usage-pricing.js";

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

export interface UsageAnalyticsQuery {
  workspaceId?: string;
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
  uncertainUsageTurns: number;
  exactTokenTurns: number;
  contextOnlyTurns: number;
  pricedTurns: number;
  unpricedModelTurns: number;
  unpricedModels: string[];
  estimatedUsd: number | null;
  estimatedUsdBreakdown: EstimatedUsdBreakdown | null;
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
  /** These observations do not indicate execution failures. */
  observedIntervals: UsageQuotaObservedInterval[];
  /** Number of observed runs at or above 99.5%. */
  capHitCount: number;
  capHitDates: string[];
  /** Adjacent readings before chart downsampling. Absent on older Hosts. */
  increases: UsageQuotaIncrease[];
  points: UsageQuotaHistoryPoint[];
}

export interface UsageQuotaHistoryBackend {
  backend: BackendKind;
  /** Provider-wide, including failures with no known quota window. */
  failures: UsageQuotaFailure[];
  windows: UsageQuotaWindowHistory[];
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

export interface UsageAnalyticsSummaryResponse {
  recovery: UsageRecoveryItem[];
  resumption: UsageResumption[];
  generatedAt: string;
  window: UsageAnalyticsWindow;
  pricingVersion: string;
  pricingSource: string;
  pricingNote: string;
  totals: UsageMetricsTotals;
  cacheGapBuckets: UsageCacheGapBucket[];
  byBackend: UsageBackendBreakdown[];
  byOrigin: UsageOriginBreakdown[];
  byProject: UsageProjectBreakdown[];
  byModel: UsageModelBreakdown[];
  attribution: UsageAttributionItem[];
  daily: UsageDailyPoint[];
  dailyByBackend: UsageDailyBackendPoint[];
  quotaHistory: UsageQuotaHistoryBackend[];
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
  totalCount: number;
  items: ThreadUsageAnalyticsItem[];
}

export interface ThreadUsageTurnItem {
  resumption: ResumptionKind;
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
  usageUncertain: boolean;
  resultCount: number | null;
  tokenMetricsKind: UsageTokenMetricsKind;
  pricingStatus: UsageTurnPricingStatus;
  estimatedUsd: number | null;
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

export interface RecordUsageBackendEventInput {
  backend: BackendKind;
  workspaceId: string;
  conversationId?: string | null;
  threadId?: string | null;
  turnId?: string | null;
  eventType: string;
  payloadJson: string;
  createdAt?: string | null;
}

interface CumulativeCounters {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
}

interface WatermarkRow {
  current_turn_id: string | null;
  baseline_input_tokens: number;
  baseline_cache_read_tokens: number;
  baseline_cache_write_tokens: number;
  baseline_output_tokens: number;
  baseline_reasoning_tokens: number;
  latest_input_tokens: number;
  latest_cache_read_tokens: number;
  latest_cache_write_tokens: number;
  latest_output_tokens: number;
  latest_reasoning_tokens: number;
}

interface ClaudeResult {
  segment: string | null;
  id: string | null;
  index: number | null;
  uncached: number;
  cacheRead: number;
  cw5m: number;
  cw1h: number;
  cwOther: number;
  output: number;
  reasoning: number;
}

// A result can be replayed. Multiple results within a single CLI process
// may be cumulative. Only separate processes have independent counters.
function observeClaudeResult(
  existing: LedgerRow | null,
  payload: Record<string, unknown>,
  usage: Record<string, unknown>
) {
  const uncached = nonNegInt(usage.input_tokens) ?? 0;
  const cacheRead = nonNegInt(usage.cache_read_input_tokens) ?? 0;
  const cacheCreation = getNestedRecord(usage, "cache_creation");
  const cw5m = nonNegInt(cacheCreation?.ephemeral_5m_input_tokens) ?? 0;
  const cw1h = nonNegInt(cacheCreation?.ephemeral_1h_input_tokens) ?? 0;
  const cwTotal = nonNegInt(usage.cache_creation_input_tokens) ?? cw5m + cw1h;
  const cwOther = Math.max(0, cwTotal - cw5m - cw1h);
  const output = nonNegInt(usage.output_tokens) ?? 0;
  const outputDetails = getNestedRecord(usage, "output_tokens_details");
  const reasoning = nonNegInt(outputDetails?.thinking_tokens) ?? 0;
  const segment = pickString(payload, ["segmentId"]);
  const id = pickString(payload, ["resultId"]);
  const index = nonNegInt(payload.resultIndex);
  const results: ClaudeResult[] = JSON.parse(existing?.claude_results_json ?? "[]");
  if (results.some(r => (id && r.id === id) ||
      (segment && index !== null && r.segment === segment && r.index === index))) return null;
  results.push({ segment, id, index, uncached, cacheRead, cw5m, cw1h, cwOther, output, reasoning });
  const last = new Map<string | null, ClaudeResult>();
  for (const result of results) {
    const previous = last.get(result.segment);
    if (previous?.index != null && result.index != null && previous.index > result.index) continue;
    last.set(result.segment, result);
  }
  const ambiguous = last.has(null) || last.size < results.length;
  const values = last.has(null) ? results.slice(-1) : [...last.values()];
  const sum = (key: Exclude<keyof ClaudeResult, "segment" | "index" | "id">) =>
    values.reduce((total, result) => total + result[key], 0);
  return {
    json: JSON.stringify(results),
    uncertain: ambiguous || existing?.usage_uncertain ? 1 : 0,
    uncached: sum("uncached"), cacheRead: sum("cacheRead"), cw5m: sum("cw5m"),
    cw1h: sum("cw1h"), cwOther: sum("cwOther"), output: sum("output"), reasoning: sum("reasoning")
  };
}

interface LedgerRow {
  claude_results_json: string | null;
  usage_uncertain: number;
  workspace_id: string;
  backend_kind: BackendKind;
  backend_session_id: string;
  turn_id: string;
  conversation_id: string | null;
  project_id: string | null;
  bot_id: string | null;
  bot_role: "home" | "work" | null;
  input_origin: string | null;
  causal_origin: string | null;
  model: string | null;
  reasoning_effort: string | null;
  started_at: string;
  updated_at: string;
  prev_turn_gap_sec: number | null;
  token_metrics_kind: UsageTokenMetricsKind;
  uncached_input_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_5m_tokens: number | null;
  cache_write_1h_tokens: number | null;
  cache_write_other_tokens: number | null;
  output_tokens: number | null;
  reasoning_tokens: number | null;
  weighted_tokens: number | null;
  step_count: number;
  peak_context_used: number | null;
  context_window: number | null;
  sum_step_context: number;
  tool_calls: number;
  has_cumulative_usage: number;
}

interface JoinedLedgerRow extends LedgerRow {
  resumption: ResumptionKind;
  live_title: string | null;
  resolved_bot_id: string | null;
  resolved_bot_role: "home" | "work" | null;
  resolved_project_id: string | null;
  live_project_name: string | null;
  live_bot_slug: string | null;
  live_bot_name: string | null;
  live_bot_status: string | null;
  live_bot_is_leader: number | null;
}

interface ResolvedDimensions {
  conversationId: string | null;
  projectId: string | null;
  botId: string | null;
  botRole: "home" | "work" | null;
  inputOrigin: string | null;
  causalOrigin: string | null;
  model: string | null;
  reasoningEffort: string | null;
  contextWindow: number | null;
}

const BACKFILL_VERSION = 1;
const GAP_BUCKET_ORDER: readonly UsageCacheGapBucketKey[] = ["first_turn", "within_5m", "5m_to_1h", "over_1h"];
const ZERO_COUNTERS: CumulativeCounters = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 };
const RANGE_DURATION_MS: Record<Exclude<UsageAnalyticsRange, "all">, number> = {
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000
};

const CODEX_TOOL_ITEM_TYPES = new Set([
  "commandExecution",
  "mcpToolCall",
  "toolCall",
  "functionCall",
  "dynamicToolCall"
]);

function nonNegInt(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.round(value);
  }
  return null;
}

function positiveInt(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Math.round(value);
  }
  return null;
}

function parseTimestampMs(value: string | null | undefined): number | null {
  if (!value) {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  const normalized = trimmed.includes("T") ? trimmed : `${trimmed.replace(" ", "T")}Z`;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}

function normalizeIsoTimestamp(value: string | null | undefined, fallbackMs = Date.now()): string {
  const ms = parseTimestampMs(value);
  return new Date(ms ?? fallbackMs).toISOString();
}

function realModel(model: string | null | undefined): string | null {
  return model && !isPlaceholderModel(model) ? model : null;
}

export function computeWeightedTokens(tokens: {
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheWrite5mTokens: number;
  cacheWrite1hTokens: number;
  cacheWriteOtherTokens: number;
  outputTokens: number;
}): number {
  return Math.round(
    tokens.uncachedInputTokens +
      1.25 * tokens.cacheWrite5mTokens +
      2.0 * tokens.cacheWrite1hTokens +
      1.25 * tokens.cacheWriteOtherTokens +
      0.1 * tokens.cacheReadTokens +
      5.0 * tokens.outputTokens
  );
}

export function computeCacheHitRate(input: {
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}): number | null {
  const denom = input.uncachedInputTokens + input.cacheReadTokens + input.cacheWriteTokens;
  if (denom <= 0) {
    return null;
  }
  return input.cacheReadTokens / denom;
}

function classifyGapBucket(gapSec: number | null): UsageCacheGapBucketKey {
  if (gapSec === null) {
    return "first_turn";
  }
  if (gapSec <= 300) {
    return "within_5m";
  }
  if (gapSec <= 3600) {
    return "5m_to_1h";
  }
  return "over_1h";
}

function createEmptyTotals(): UsageMetricsTotals {
  return {
    turns: 0,
    exactTokenTurns: 0,
    uncertainUsageTurns: 0,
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

function estimateRowCost(row: LedgerRow, tables: PricingTables) {
  if (row.token_metrics_kind !== "exact") return null;
  return estimateTurnApiCost({
    model: row.model,
    backend: row.backend_kind,
    uncachedInputTokens: row.uncached_input_tokens ?? 0,
    cacheReadTokens: row.cache_read_tokens ?? 0,
    cacheWrite5mTokens: row.cache_write_5m_tokens ?? 0,
    cacheWrite1hTokens: row.cache_write_1h_tokens ?? 0,
    cacheWriteOtherTokens: row.cache_write_other_tokens ?? 0,
    outputTokens: row.output_tokens ?? 0,
    reasoningTokens: row.reasoning_tokens ?? 0,
    peakPromptTokens: row.peak_context_used
  }, tables);
}

function aggregateTotals(rows: readonly LedgerRow[], tables: PricingTables): UsageMetricsTotals {
  if (rows.length === 0) {
    return createEmptyTotals();
  }
  let turns = 0;
  let exactTokenTurns = 0;
  let uncertainUsageTurns = 0;
  let contextOnlyTurns = 0;
  let pricedTurns = 0;
  let unpricedModelTurns = 0;
  const unpricedModelSet = new Set<string>();
  let usdTotal = 0;
  let usdUncachedInput = 0;
  let usdCacheRead = 0;
  let usdCacheWrite = 0;
  let usdOutput = 0;
  let usdReasoning = 0;
  let uncachedInputTokens = 0;
  let cacheReadTokens = 0;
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

  for (const row of rows) {
    turns += 1;
    uncertainUsageTurns += row.usage_uncertain;
    if (row.token_metrics_kind === "exact") {
      exactTokenTurns += 1;
      uncachedInputTokens += row.uncached_input_tokens ?? 0;
      cacheReadTokens += row.cache_read_tokens ?? 0;
      cacheWrite5mTokens += row.cache_write_5m_tokens ?? 0;
      cacheWrite1hTokens += row.cache_write_1h_tokens ?? 0;
      cacheWriteOtherTokens += row.cache_write_other_tokens ?? 0;
      outputTokens += row.output_tokens ?? 0;
      reasoningTokens += row.reasoning_tokens ?? 0;
      weightedSum += row.weighted_tokens ?? 0;

      const cost = estimateRowCost(row, tables);
      if (cost) {
        pricedTurns += 1;
        usdTotal += cost.totalUsd;
        usdUncachedInput += cost.breakdown.uncachedInput;
        usdCacheRead += cost.breakdown.cacheRead;
        usdCacheWrite += cost.breakdown.cacheWrite;
        usdOutput += cost.breakdown.output;
        usdReasoning += cost.breakdown.reasoning;
      } else if (!isPlaceholderModel(row.model)) {
        unpricedModelTurns += 1;
        unpricedModelSet.add(row.model?.trim() ? row.model.trim() : `${row.backend_kind}/unknown`);
      }
    } else {
      contextOnlyTurns += 1;
    }
    if (row.prev_turn_gap_sec !== null && row.prev_turn_gap_sec > 3600) {
      over1hTurns += 1;
    }
    stepCount += row.step_count;
    if (row.peak_context_used !== null) {
      peakContextUsed = peakContextUsed === null ? row.peak_context_used : Math.max(peakContextUsed, row.peak_context_used);
    }
    if (row.context_window !== null) {
      contextWindow = contextWindow === null ? row.context_window : Math.max(contextWindow, row.context_window);
    }
    sumStepContext += row.sum_step_context;
    toolCalls += row.tool_calls;
  }

  const cacheWriteTokens = cacheWrite5mTokens + cacheWrite1hTokens + cacheWriteOtherTokens;
  const weightedTokens = exactTokenTurns > 0 ? weightedSum : null;
  const cacheHitRate = exactTokenTurns > 0
    ? computeCacheHitRate({ uncachedInputTokens, cacheReadTokens, cacheWriteTokens })
    : null;
  const estimatedUsd = pricedTurns > 0 ? roundUsd(usdTotal) : null;
  const estimatedUsdBreakdown: EstimatedUsdBreakdown | null =
    pricedTurns > 0
      ? {
          uncachedInput: roundUsd(usdUncachedInput),
          cacheRead: roundUsd(usdCacheRead),
          cacheWrite: roundUsd(usdCacheWrite),
          output: roundUsd(usdOutput),
          reasoning: roundUsd(usdReasoning)
        }
      : null;

  return {
    turns,
    exactTokenTurns,
    uncertainUsageTurns,
    contextOnlyTurns,
    pricedTurns,
    unpricedModelTurns,
    unpricedModels: [...unpricedModelSet].sort(),
    estimatedUsd,
    estimatedUsdBreakdown,
    uncachedInputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    cacheWrite5mTokens,
    cacheWrite1hTokens,
    cacheWriteOtherTokens,
    outputTokens,
    reasoningTokens,
    weightedTokens,
    cacheHitRate,
    over1hTurns,
    stepCount,
    peakContextUsed,
    contextWindow,
    sumStepContext,
    toolCalls
  };
}

function resolveOrigin(row: Pick<LedgerRow, "input_origin" | "causal_origin">): string {
  return row.input_origin ?? row.causal_origin ?? "unknown";
}

function compareLoadDesc(a: UsageMetricsTotals, b: UsageMetricsTotals): number {
  const aw = a.weightedTokens ?? -1;
  const bw = b.weightedTokens ?? -1;
  if (bw !== aw) {
    return bw - aw;
  }
  if (b.sumStepContext !== a.sumStepContext) {
    return b.sumStepContext - a.sumStepContext;
  }
  return b.turns - a.turns;
}

function compareCostOrLoadDesc(a: UsageMetricsTotals, b: UsageMetricsTotals): number {
  const au = a.estimatedUsd ?? -1;
  const bu = b.estimatedUsd ?? -1;
  if (bu !== au) {
    return bu - au;
  }
  return compareLoadDesc(a, b);
}

const QUOTA_HEARTBEAT_MS = 30 * 60_000;
const QUOTA_RESET_ADVANCE_MS = 10 * 60_000;
const QUOTA_DROP_RESET_THRESHOLD = 15;
const QUOTA_CAP_HIT_THRESHOLD = 99.5;
const QUOTA_MAX_SERIES_POINTS = 120;

interface QuotaHistoryRow {
  backend_kind: BackendKind;
  account_scope_id: string;
  window_key: string;
  window_label: string;
  quota_group_id: string | null;
  quota_group_label: string | null;
  bucket_id: string | null;
  duration_minutes: number | null;
  used_percent: number;
  resets_at: string | null;
  observed_at: string;
}

type FailureReason = Pick<UsageQuotaFailure, "reason" | "evidence">;

function classifyFailure(backend: BackendKind, raw: string): FailureReason | null {
  const event = parseJsonObject(raw);
  const turn = getNestedRecord(event, "turn");
  if (!event || event.willRetry === true || (turn?.status && turn.status !== "failed")) return null;
  const error = getNestedRecord(turn, "error") ?? getNestedRecord(event, "error");
  const message = pickString(error, ["message"]) ?? pickString(event, ["errorMessage", "message"]) ?? "";
  if (backend === "codex") {
    // Codex also uses usageLimitExceeded for exhausted workspace credits.
    if ([error?.code, error?.reason, error?.codexErrorInfo, event.code, event.reason, error?.additionalDetails]
      .includes("workspace_owner_credits_depleted")) {
      return { reason: "workspace_credits_depleted", evidence: "code" };
    }
    if (/^(?:Your workspace is out of credits|workspace_owner_credits_depleted)\b/i.test(message)) {
      return { reason: "workspace_credits_depleted", evidence: "message" };
    }
    if (error?.codexErrorInfo === "usageLimitExceeded") return { reason: "usage_limit", evidence: "code" };
    if (/^You've hit your usage limit\b/i.test(message)) return { reason: "usage_limit", evidence: "message" };
  }
  if (backend === "claude") {
    if (/^You['’]ve hit your 5-hour limit\b/i.test(message)) return { reason: "five_hour_limit", evidence: "message" };
    if (/^You['’]ve hit your weekly limit\b/i.test(message)) return { reason: "weekly_limit", evidence: "message" };
    if (/^(?:You['’]ve hit your (?:usage )?limit|Usage limit reached)\b/i.test(message)) {
      return { reason: "usage_limit", evidence: "message" };
    }
  }
  if (backend === "opencode" && event.quotaExceeded === true) return { reason: "usage_limit", evidence: "adapter" };
  if (backend === "antigravity" &&
      /^(?:Model (?:usage )?quota exceeded|You have exhausted your (?:capacity|quota) (?:on|for) this model)\b/i.test(message)) {
    return { reason: "model_quota", evidence: "message" };
  }
  return null;
}

interface QuotaActivity {
  turns: Array<{ start: number; end: number; work: UsageQuotaWork }>;
  failures: UsageQuotaFailure[];
}

function quotaActivity(db: DatabaseSync, workspace: string, window: UsageAnalyticsWindow, backend?: BackendKind) {
  const rows = db.prepare(`
    SELECT t.backend_kind AS backend, t.backend_session_id AS sessionId, t.turn_id AS turnId,
           t.conversation_id AS conversationId, t.status, t.started_at AS started, t.updated_at AS updated,
           c.title, COALESCE(b.name, b.slug, c.bot_id, l.bot_id) AS bot,
           l.model, t.requested_model AS requestedModel
    FROM conversation_turns t
    LEFT JOIN conversations c ON c.workspace_id=t.workspace_id AND c.conversation_id=t.conversation_id
    LEFT JOIN usage_turn_ledger l ON l.workspace_id=t.workspace_id AND l.backend_kind=t.backend_kind
      AND l.backend_session_id=t.backend_session_id AND l.turn_id=t.turn_id AND l.conversation_id=t.conversation_id
    LEFT JOIN bots b ON b.workspace_id=t.workspace_id AND b.id=COALESCE(c.bot_id,l.bot_id)
    WHERE t.workspace_id=? AND (? IS NULL OR t.backend_kind=?)
      AND (? IS NULL OR julianday(t.started_at)<=julianday(?))
      AND (? IS NULL OR t.status='running' OR julianday(t.updated_at)>=julianday(?))
    ORDER BY julianday(t.started_at), t.rowid
  `).all(workspace, backend ?? null, backend ?? null, window.to, window.to, window.from, window.from) as unknown as Array<
    Pick<UsageQuotaWork, "conversationId" | "title" | "bot" | "model"> & {
      backend: BackendKind; sessionId: string; turnId: string; status: string;
      started: string; updated: string; requestedModel: string | null;
    }
  >;

  // One indexed lookup per failed turn. A terminal event supersedes earlier stream errors.
  const sources = {
    codex: ["event_method", "'turn/completed','error'"],
    claude: ["event_type", "'backend.claude.turn_failed'"],
    opencode: ["event_type", "'backend.opencode.turn_failed'"],
    antigravity: ["event_type", "'turn/failed'"]
  } as const;
  const statements = new Map<BackendKind, ReturnType<DatabaseSync["prepare"]>>();
  const result = new Map<BackendKind, QuotaActivity>();
  const until = parseTimestampMs(window.to) ?? Infinity;
  for (const row of rows) {
    const start = parseTimestampMs(row.started);
    const end = row.status === "running" ? Infinity : parseTimestampMs(row.updated);
    if (start === null || end === null || end < start) continue;
    const work = {
      conversationId: row.conversationId, title: row.title, bot: row.bot,
      model: realModel(row.model) ?? realModel(row.requestedModel), startedAt: new Date(start).toISOString()
    };
    const activity: QuotaActivity = result.get(row.backend) ?? { turns: [], failures: [] };
    result.set(row.backend, activity);
    activity.turns.push({ start, end, work });
    if (row.status !== "failed" || end > until || !Object.hasOwn(sources, row.backend)) continue;
    let statement = statements.get(row.backend);
    if (!statement) {
      const [kind, types] = sources[row.backend];
      statement = db.prepare(`SELECT payload_json FROM ${row.backend}_backend_events
        WHERE workspace_id=? AND thread_id=? AND turn_id=? AND (conversation_id=? OR conversation_id IS NULL)
          AND ${kind} IN (${types}) ORDER BY (${kind}='error'), id DESC LIMIT 1`);
      statements.set(row.backend, statement);
    }
    const event = statement.get(workspace, row.sessionId, row.turnId, row.conversationId);
    const failure = event && classifyFailure(row.backend, String(event.payload_json));
    if (failure) activity.failures.push({ ...failure, failedAt: new Date(end).toISOString(), work });
  }
  return result;
}

// Sweep ordered turns once per window. Match (previous, current] even for a same-second turn.
function quotaIncreases(rows: QuotaHistoryRow[], turns: QuotaActivity["turns"]): UsageQuotaIncrease[] {
  const increases: UsageQuotaIncrease[] = [];
  let cursor = 0;
  let active: QuotaActivity["turns"] = [];
  for (let i = 1; i < rows.length; i++) {
    const prev = rows[i - 1]!;
    const curr = rows[i]!;
    if (curr.used_percent <= prev.used_percent) continue;
    const from = parseTimestampMs(prev.observed_at);
    const to = parseTimestampMs(curr.observed_at);
    if (from === null || to === null || to <= from) continue;
    while (cursor < turns.length && turns[cursor]!.start <= to) active.push(turns[cursor++]!);
    active = active.filter(turn => turn.end > from);
    increases.push({
      from: prev.observed_at, to: curr.observed_at, fromPercent: prev.used_percent, toPercent: curr.used_percent,
      longGap: to - from > QUOTA_HEARTBEAT_MS, candidates: active.map(turn => turn.work)
    });
  }
  return increases.reverse();
}

function quotaWindowKey(window: {
  label: string;
  quotaGroupId: string | null;
  quotaGroupLabel: string | null;
  bucketId: string | null;
  durationMinutes: number | null;
}): string {
  const group = window.quotaGroupId ?? window.quotaGroupLabel ?? "";
  const period =
    window.bucketId ??
    (window.durationMinutes !== null ? `${window.durationMinutes}m` : window.label.trim().toLowerCase());
  return `${group}::${period}`;
}

function sameResetTarget(a: string | null, b: string | null): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (a === b) return true;
  const aMs = parseTimestampMs(a);
  const bMs = parseTimestampMs(b);
  if (aMs === null || bMs === null) return false;
  return Math.abs(aMs - bMs) <= 60_000;
}

function isObservedReset(prev: QuotaHistoryRow, curr: QuotaHistoryRow): boolean {
  const drop = prev.used_percent - curr.used_percent;
  if (drop <= 0) return false;
  if (drop >= QUOTA_DROP_RESET_THRESHOLD) return true;
  const before = parseTimestampMs(prev.resets_at);
  const after = parseTimestampMs(curr.resets_at);
  return before !== null && after !== null && after - before > QUOTA_RESET_ADVANCE_MS;
}

function observedRuns(
  rows: readonly QuotaHistoryRow[],
  thresholdPercent: UsageQuotaObservedInterval["thresholdPercent"],
  keep: Set<number>
): UsageQuotaObservedInterval[] {
  const runs: UsageQuotaObservedInterval[] = [];
  for (let start = 0; start < rows.length; start++) {
    if (rows[start]!.used_percent < thresholdPercent) continue;
    let end = start;
    let peak = start;
    while (end + 1 < rows.length && rows[end + 1]!.used_percent >= thresholdPercent) {
      end++;
      if (rows[end]!.used_percent > rows[peak]!.used_percent) peak = end;
    }
    // Include the adjacent low samples so short dips between runs stay visible.
    if (start > 0) keep.add(start - 1);
    keep.add(start);
    keep.add(peak);
    keep.add(end);
    if (end + 1 < rows.length) keep.add(end + 1);
    runs.push({
      thresholdPercent,
      firstObservedAt: rows[start]!.observed_at,
      lastObservedAt: rows[end]!.observed_at,
      peakUsedPercent: rows[peak]!.used_percent
    });
    start = end;
  }
  return runs;
}

function downsampleQuotaPoints(rows: readonly QuotaHistoryRow[], keep: Set<number>): UsageQuotaHistoryPoint[] {
  // A soft budget: never discard event boundaries to meet the regular sample target.
  const budget = Math.max(0, QUOTA_MAX_SERIES_POINTS - keep.size);
  const remaining = rows.length - keep.size;
  let accumulator = 0;
  const points: UsageQuotaHistoryPoint[] = [];
  rows.forEach((row, i) => {
    if (!keep.has(i)) {
      // Spread the remaining budget evenly over non-event samples.
      accumulator += budget;
      if (accumulator < remaining) return;
      accumulator -= remaining;
    }
    points.push({ observedAt: row.observed_at, usedPercent: row.used_percent, resetsAt: row.resets_at });
  });
  return points;
}

const WEEKLY_WINDOW_MINUTES = 10_080;
const WEEKLY_CYCLE_LOOKBACK_MS = 35 * 86_400_000;
const WEEKLY_CYCLE_LIMIT = 4;
/** A heartbeat plus polling slack. A longer silence is treated as unobserved. */
const QUOTA_STALE_MS = 35 * 60_000;

function quotaPool(row: QuotaHistoryRow): string {
  const backend = row.backend_kind;
  if (backend === "antigravity") {
    const bucket = antigravityBucketPool(row.bucket_id ?? "");
    return bucket ? antigravityQuotaGroupId(bucket) : row.quota_group_id ?? row.window_key;
  }
  if (backend === "codex" && row.quota_group_id && row.quota_group_id !== "codex") {
    return "codex:" + row.quota_group_id;
  }
  return backend;
}

function isWeeklyWindow(row: QuotaHistoryRow): boolean {
  return row.duration_minutes === WEEKLY_WINDOW_MINUTES ||
    (row.duration_minutes === null && /week/i.test(`${row.window_label} ${row.window_key}`));
}

/** When a new cycle starts between two observations, the moment the old one ended. */
function cycleBoundary(prev: QuotaHistoryRow, curr: QuotaHistoryRow): number | null {
  const reset = parseTimestampMs(prev.resets_at);
  const next = parseTimestampMs(curr.resets_at);
  const at = Date.parse(curr.observed_at);
  const expired = reset !== null && reset <= at && next !== null && next - reset > QUOTA_RESET_ADVANCE_MS;
  if (!expired && !isObservedReset(prev, curr)) return null;
  return reset !== null && reset > Date.parse(prev.observed_at) && reset <= at ? reset : at;
}

/** At-cap runs that never bridge an unobserved gap. A single sample lasts zero minutes. */
function cappedIntervals(rows: readonly QuotaHistoryRow[]): Array<[number, number]> {
  const result: Array<[number, number]> = [];
  let start = 0;
  for (let i = 1; i <= rows.length; i++) {
    if (i < rows.length && Date.parse(rows[i]!.observed_at) - Date.parse(rows[i - 1]!.observed_at) <= QUOTA_STALE_MS) {
      continue;
    }
    for (const run of observedRuns(rows.slice(start, i), QUOTA_CAP_HIT_THRESHOLD, new Set())) {
      result.push([Date.parse(run.firstObservedAt), Date.parse(run.lastObservedAt)]);
    }
    start = i;
  }
  return result;
}

const minutesOf = (intervals: Array<[number, number]>) =>
  Math.round(intervals.reduce((n, [start, end]) => n + end - start, 0) / 60_000);

function weeklyCycles(rows: readonly QuotaHistoryRow[], now: number): DashboardQuotaCycle[] {
  const segments: Array<{ rows: QuotaHistoryRow[]; boundary: number | null }> = [];
  let segment: QuotaHistoryRow[] = [];
  for (const row of rows) {
    const previous = segment[segment.length - 1];
    const boundary = previous ? cycleBoundary(previous, row) : null;
    if (boundary !== null) {
      segments.push({ rows: segment, boundary });
      segment = [];
    }
    segment.push(row);
  }
  if (segment.length) segments.push({ rows: segment, boundary: null });

  let previousEnd: number | null = null;
  return segments.map(({ rows: items, boundary }) => {
    const first = items[0]!;
    const last = items[items.length - 1]!;
    const observed = Date.parse(last.observed_at);
    const reset = parseTimestampMs(last.resets_at);
    const duration = (last.duration_minutes ?? WEEKLY_WINDOW_MINUTES) * 60_000;
    let end = boundary;
    let expired = false;
    if (end === null && reset !== null && reset <= now) end = reset;
    if (end === null && reset === null && now - observed > duration) {
      end = observed;
      expired = true;
    }
    const inProgress = end === null;
    const endedAt = end ?? reset ?? now;
    const known = Math.max(previousEnd ?? -Infinity, reset === null ? -Infinity : reset - duration);
    const startedAt = Number.isFinite(known) && known < endedAt ? known : Date.parse(first.observed_at);
    previousEnd = endedAt;
    const usedPercent = Math.round(Math.min(100, Math.max(0, last.used_percent)) * 10) / 10;
    return {
      startedAt: new Date(startedAt).toISOString(),
      endedAt: new Date(endedAt).toISOString(),
      usedPercent,
      // Unelapsed quota is not waste.
      wastedPercent: inProgress ? null : Math.round((100 - usedPercent) * 10) / 10,
      stalledMinutes: minutesOf(cappedIntervals(items)),
      approximate: expired || (inProgress ? now : endedAt) - observed > QUOTA_STALE_MS,
      inProgress
    };
  });
}

/** The active rate tables and where they came from. */
export interface UsagePricingSnapshot {
  version: string;
  source: string;
  tables: PricingTables;
}

const BUILTIN_PRICING: UsagePricingSnapshot = { version: USAGE_PRICING_VERSION, source: "builtin", tables: {} };

export interface AntigravityTurnWindow {
  turnId: string;
  startMs: number;
  endMs: number;
  contextOnly: boolean;
  /** Existing exact token totals when already recorded; used only to guard against double-counting. */
  recordedTotals?: { inputTokens: number; cacheReadTokens: number; outputTokens: number };
}

export interface AntigravityTokenUsage {
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  model: string | null;
}

/**
 * Totals the Dashboard can vouch for. A turn without token counters (context-only telemetry, or an
 * exact row that never received a result) is reported as unmeasured, never as zero.
 */
function dashboardAmounts(rows: readonly LedgerRow[], tables: PricingTables): DashboardUsageAmounts {
  const measured = rows.filter(row => row.token_metrics_kind === "exact" && (row.uncached_input_tokens ?? 0) +
    (row.cache_read_tokens ?? 0) + (row.cache_write_5m_tokens ?? 0) + (row.cache_write_1h_tokens ?? 0) +
    (row.cache_write_other_tokens ?? 0) + (row.output_tokens ?? 0) > 0);
  const totals = aggregateTotals(measured, tables);
  // Antigravity transcripts have no cache-write field. Codex and OpenCode store an absent field as 0,
  // so only a positive count proves that it was reported.
  const writes = measured.filter(row => row.backend_kind === "claude" || (row.backend_kind !== "antigravity" &&
    (row.cache_write_other_tokens ?? 0) > 0));
  // OpenCode reports reasoning outside output.
  const reasoning = measured.reduce((n, row) =>
    n + (row.backend_kind === "opencode" ? row.reasoning_tokens ?? 0 : 0), 0);
  return {
    turns: rows.length,
    unmeasuredTurns: rows.length - measured.length,
    unpricedTurns: measured.length - totals.pricedTurns,
    apiEquivalentCostUsd: rows.length ? totals.estimatedUsd : 0,
    tokens: rows.length && !measured.length ? null : {
      cachedInput: totals.cacheReadTokens,
      uncachedInput: totals.uncachedInputTokens,
      output: totals.outputTokens + reasoning,
      cacheWrite: measured.length && !writes.length ? null : aggregateTotals(writes, tables).cacheWriteTokens,
      cacheWriteUnknownTurns: measured.length - writes.length
    }
  };
}

/** Totals and one entry per calendar day of the window in the viewer's offset, idle days included. */
function dashboardUsage(rows: readonly LedgerRow[], tables: PricingTables, from: string, to: string,
  tzOffsetMinutes: number): DashboardUsage {
  const day = (time: number) => new Date(time + tzOffsetMinutes * 60_000).toISOString().slice(0, 10);
  const inRange = rows.filter(row => row.updated_at >= from && row.updated_at <= to);
  const byDay = new Map<string, LedgerRow[]>();
  for (const row of inRange) {
    const date = day(Date.parse(row.updated_at));
    const list = byDay.get(date);
    if (list) list.push(row);
    else byDay.set(date, [row]);
  }
  const daily: DashboardUsage["daily"] = [];
  const last = day(Date.parse(to));
  for (let time = Date.parse(from), date = day(time); date <= last; time += 86_400_000, date = day(time)) {
    daily.push({ date, ...dashboardAmounts(byDay.get(date) ?? [], tables) });
  }
  return { total: dashboardAmounts(inRange, tables), daily };
}

export class UsageAnalyticsRepository {
  private pricingProvider: () => UsagePricingSnapshot = () => BUILTIN_PRICING;
  private readonly pendingTurnMeta = new Map<string, { model?: string; effort?: string }>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly executeWithRetry: <T>(operation: () => T, operationName?: string) => T
  ) {}

  setPricingProvider(provider: () => UsagePricingSnapshot): void {
    this.pricingProvider = provider;
  }

  private hasAnalyticsTables(): boolean {
    const row = this.db
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'usage_turn_ledger'")
      .get() as { ok: number } | undefined;
    return Boolean(row?.ok);
  }

  private hasQuotaHistoryTable(): boolean {
    const row = this.db
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'usage_quota_history'")
      .get() as { ok: number } | undefined;
    return Boolean(row?.ok);
  }

  /** Persist observed quota percentages with deduplication (same percent + same reset within 30m skipped). */
  recordQuotaObservation(usage: BackendUsageDto, observedAtIso?: string): number {
    if (!usage.available || usage.windows.length === 0) return 0;
    try {
      if (!this.hasQuotaHistoryTable()) return 0;
      const observedAt = normalizeIsoTimestamp(observedAtIso ?? usage.fetchedAt);
      const observedMs = parseTimestampMs(observedAt) ?? Date.now();
      const accountScopeId = usage.accountScopeId?.trim() ?? "";

      return this.executeWithRetry(() => {
        const latestStmt = this.db.prepare(
          `SELECT used_percent, resets_at, observed_at
           FROM usage_quota_history
           WHERE backend_kind = ? AND account_scope_id = ? AND window_key = ?
           ORDER BY observed_at DESC, id DESC
           LIMIT 1`
        );
        const insertStmt = this.db.prepare(
          `INSERT INTO usage_quota_history (
             backend_kind, account_scope_id, window_key, window_label,
             quota_group_id, quota_group_label, bucket_id, duration_minutes,
             used_percent, resets_at, observed_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        );
        let inserted = 0;
        for (const win of usage.windows) {
          if (win.usedPercent === null || !Number.isFinite(win.usedPercent)) continue;
          const usedPercent = Math.round(win.usedPercent * 10) / 10;
          const resetsAt = win.resetsAt ? normalizeIsoTimestamp(win.resetsAt) : null;
          const windowKey = quotaWindowKey(win);
          const prev = latestStmt.get(usage.backend, accountScopeId, windowKey) as
            | { used_percent: number; resets_at: string | null; observed_at: string }
            | undefined;
          if (prev) {
            const prevMs = parseTimestampMs(prev.observed_at);
            const unchangedPercent = Math.abs(prev.used_percent - usedPercent) < 0.05;
            const unchangedReset = sameResetTarget(prev.resets_at, resetsAt);
            if (unchangedPercent && unchangedReset && prevMs !== null && observedMs - prevMs < QUOTA_HEARTBEAT_MS) {
              continue;
            }
          }
          insertStmt.run(
            usage.backend,
            accountScopeId,
            windowKey,
            win.label,
            win.quotaGroupId ?? null,
            win.quotaGroupLabel ?? null,
            win.bucketId ?? null,
            win.durationMinutes ?? null,
            usedPercent,
            resetsAt,
            observedAt
          );
          inserted += 1;
        }
        return inserted;
      }, "recordQuotaObservation");
    } catch {
      return 0;
    }
  }

  getQuotaHistory(window: UsageAnalyticsWindow, backend?: BackendKind, workspace = "default"): UsageQuotaHistoryBackend[] {
    if (!this.hasQuotaHistoryTable()) return [];
    const where: string[] = [];
    const params: Array<string> = [];
    if (window.from) {
      where.push("observed_at >= ?");
      params.push(window.from);
    }
    if (window.to) {
      where.push("observed_at <= ?");
      params.push(window.to);
    }
    if (backend) {
      where.push("backend_kind = ?");
      params.push(backend);
    }
    const sql = `
      SELECT backend_kind, account_scope_id, window_key, window_label,
             quota_group_id, quota_group_label, bucket_id, duration_minutes,
             used_percent, resets_at, observed_at
      FROM usage_quota_history
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY observed_at ASC, id ASC
    `;
    const rows = this.db.prepare(sql).all(...params) as unknown as QuotaHistoryRow[];
    const activity = quotaActivity(this.db, workspace, window, backend);

    // Group by (backend, account_scope_id, window_key), keeping latest account scope per (backend, window_key).
    const latestScopeByWindow = new Map<string, string>();
    for (const row of rows) {
      latestScopeByWindow.set(`${row.backend_kind}::${row.window_key}`, row.account_scope_id);
    }

    const grouped = new Map<BackendKind, Map<string, QuotaHistoryRow[]>>();
    for (const row of rows) {
      const latestScope = latestScopeByWindow.get(`${row.backend_kind}::${row.window_key}`);
      if (row.account_scope_id !== latestScope) continue;
      let byWin = grouped.get(row.backend_kind);
      if (!byWin) {
        byWin = new Map();
        grouped.set(row.backend_kind, byWin);
      }
      const list = byWin.get(row.window_key) ?? [];
      list.push(row);
      byWin.set(row.window_key, list);
    }

    for (const [bk, entry] of activity) {
      if (entry.failures.length && !grouped.has(bk)) grouped.set(bk, new Map());
    }
    const result: UsageQuotaHistoryBackend[] = [];
    for (const [bk, byWin] of grouped.entries()) {
      const windows: UsageQuotaWindowHistory[] = [];
      for (const [windowKey, wRows] of byWin.entries()) {
        const last = wRows[wRows.length - 1]!;
        const keep = new Set([0, wRows.length - 1]);
        let peakIndex = 0;
        let consumedDelta = 0;
        let cyclePeak = wRows[0]!.used_percent;
        const resetEvents: string[] = [];
        for (let i = 1; i < wRows.length; i++) {
          const curr = wRows[i]!;
          if (curr.used_percent > wRows[peakIndex]!.used_percent) peakIndex = i;
          if (isObservedReset(wRows[i - 1]!, curr)) {
            resetEvents.push(curr.observed_at);
            keep.add(i - 1);
            keep.add(i);
            cyclePeak = 0;
          }
          // Recovering from a small correction must not charge the same usage twice.
          if (curr.used_percent > cyclePeak) {
            consumedDelta += curr.used_percent - cyclePeak;
            cyclePeak = curr.used_percent;
          }
        }
        keep.add(peakIndex);
        const high = observedRuns(wRows, 90, keep);
        const capped = observedRuns(wRows, QUOTA_CAP_HIT_THRESHOLD, keep);
        const points = downsampleQuotaPoints(wRows, keep);

        windows.push({
          windowKey,
          label: last.window_label,
          quotaGroupId: last.quota_group_id,
          quotaGroupLabel: last.quota_group_label,
          bucketId: last.bucket_id,
          durationMinutes: last.duration_minutes,
          latestUsedPercent: last.used_percent,
          latestResetsAt: last.resets_at,
          latestObservedAt: last.observed_at,
          peakUsedPercent: wRows[peakIndex]!.used_percent,
          consumedDeltaPercent: wRows.length >= 2 ? Math.round(consumedDelta * 10) / 10 : null,
          resetEvents,
          observedIntervals: [...high, ...capped].sort((a, b) => a.firstObservedAt.localeCompare(b.firstObservedAt)),
          capHitCount: capped.length,
          capHitDates: [...new Set(capped.map(run => run.firstObservedAt.slice(0, 10)))],
          increases: quotaIncreases(wRows, activity.get(bk)?.turns ?? []),
          points
        });
      }
      windows.sort((a, b) => (a.durationMinutes ?? 999999) - (b.durationMinutes ?? 999999) || a.label.localeCompare(b.label));
      const failures = activity.get(bk)?.failures ?? [];
      result.push({ backend: bk, windows, failures: failures.sort((a, b) => b.failedAt.localeCompare(a.failedAt)) });
    }
    return result.sort((a, b) => a.backend.localeCompare(b.backend));
  }

  private rememberPendingMeta(key: string, meta: { model?: string; effort?: string }): void {
    const existing = this.pendingTurnMeta.get(key) ?? {};
    this.pendingTurnMeta.set(key, {
      ...(existing.model ? { model: existing.model } : {}),
      ...(existing.effort ? { effort: existing.effort } : {}),
      ...(meta.model ? { model: meta.model } : {}),
      ...(meta.effort ? { effort: meta.effort } : {})
    });
    if (this.pendingTurnMeta.size > 1000) {
      const oldestKey = this.pendingTurnMeta.keys().next().value;
      if (oldestKey !== undefined) {
        this.pendingTurnMeta.delete(oldestKey);
      }
    }
  }

  /** Peak context of the Thread's most recent measured turn; a turn still unmeasured
   * does not hide it. Null when none was measured. */
  latestPeakContext(workspaceId: string, conversationId: string): number | null {
    const row = this.db.prepare(`SELECT peak_context_used AS peak FROM usage_turn_ledger
      WHERE workspace_id=? AND conversation_id=? AND peak_context_used IS NOT NULL
      ORDER BY started_at DESC, updated_at DESC, rowid DESC LIMIT 1`)
      .get(workspaceId, conversationId) as { peak: number | null } | undefined;
    return row?.peak ?? null;
  }

  /** Size of the Thread's most recent turn so far. */
  latestTurnLoad(workspaceId: string, conversationId: string): { turnId: string; stepCount: number; peakContextUsed: number | null } | null {
    const row = this.db.prepare(`SELECT turn_id AS turnId,step_count AS stepCount,peak_context_used AS peakContextUsed
      FROM usage_turn_ledger WHERE workspace_id=? AND conversation_id=? ORDER BY started_at DESC, updated_at DESC, rowid DESC LIMIT 1`)
      .get(workspaceId, conversationId) as { turnId: string; stepCount: number; peakContextUsed: number | null } | undefined;
    return row ?? null;
  }

  recordBackendEvent(input: RecordUsageBackendEventInput): void {
    try {
      if (!this.hasAnalyticsTables()) {
        return;
      }
      this.recordBackendEventInternal(input);
    } catch {
      // Never allow malformed payloads or analytics failures to break backend event ingestion.
    }
  }

  private recordBackendEventInternal(input: RecordUsageBackendEventInput): void {
    const payload = parseJsonObject(input.payloadJson);
    if (!payload) {
      return;
    }

    const backendSessionId = this.extractSessionId(input, payload);
    if (!backendSessionId) {
      return;
    }

    let turnId = this.extractTurnId(input, payload);
    if (!turnId) {
      const wm = this.getWatermark(input.workspaceId, input.backend, backendSessionId);
      turnId = wm?.current_turn_id ?? null;
    }
    if (!turnId) {
      return;
    }

    const timestamp = normalizeIsoTimestamp(input.createdAt);
    const pendingKey = `${input.workspaceId}:${input.backend}:${backendSessionId}:${turnId}`;

    switch (input.backend) {
      case "claude":
        this.handleClaudeEvent(input, payload, backendSessionId, turnId, timestamp, pendingKey);
        return;
      case "codex":
        this.handleCodexEvent(input, payload, backendSessionId, turnId, timestamp, pendingKey);
        return;
      case "opencode":
        this.handleOpencodeEvent(input, payload, backendSessionId, turnId, timestamp, pendingKey);
        return;
      case "antigravity":
        this.handleAntigravityEvent(input, payload, backendSessionId, turnId, timestamp, pendingKey);
        return;
    }
  }

  private extractSessionId(input: RecordUsageBackendEventInput, payload: Record<string, unknown>): string | null {
    if (input.threadId && input.threadId.trim().length > 0) {
      return input.threadId.trim();
    }
    return (
      pickString(payload, ["threadId", "thread_id", "sessionId", "session_id", "sessionID"]) ??
      pickNestedString(payload, "properties", ["sessionID"]) ??
      pickNestedString(getNestedRecord(payload, "properties"), "info", ["sessionID"])
    );
  }

  private extractTurnId(input: RecordUsageBackendEventInput, payload: Record<string, unknown>): string | null {
    if (input.turnId && input.turnId.trim().length > 0) {
      return input.turnId.trim();
    }
    return (
      pickString(payload, ["turnId", "turn_id"]) ??
      pickNestedString(payload, "turn", ["id"])
    );
  }

  private handleClaudeEvent(
    input: RecordUsageBackendEventInput,
    payload: Record<string, unknown>,
    backendSessionId: string,
    turnId: string,
    timestamp: string,
    pendingKey: string
  ): void {
    if (input.eventType === "backend.claude.turn_started") {
      const effort = pickString(payload, ["effort", "reasoningEffort"]);
      if (effort) {
        this.rememberPendingMeta(pendingKey, { effort });
        this.updateExistingTurnMetadata(input.workspaceId, "claude", backendSessionId, turnId, { reasoningEffort: effort });
      }
      return;
    }

    if (input.eventType === "backend.claude.assistant_usage") {
      const usage = getNestedRecord(payload, "usage");
      const model = pickString(payload, ["model"]);
      if (model) {
        this.rememberPendingMeta(pendingKey, { model });
      }
      const inputTokens = nonNegInt(usage?.input_tokens);
      const cacheRead = nonNegInt(usage?.cache_read_input_tokens);
      const cacheWrite = nonNegInt(usage?.cache_creation_input_tokens);
      const hasContext = inputTokens !== null || cacheRead !== null || cacheWrite !== null;
      const stepContext = hasContext ? (inputTokens ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0) : null;

      const existing = this.getLedgerRow(input.workspaceId, "claude", backendSessionId, turnId);
      const dims = this.resolveDimensions({
        workspaceId: input.workspaceId,
        backend: "claude",
        backendSessionId,
        turnId,
        conversationIdHint: input.conversationId ?? pickString(payload, ["conversationId", "conversation_id"]),
        modelHint: model,
        effortHint: null,
        contextWindowHint: null,
        pendingKey
      });

      if (!existing) {
        const prevGapSec = this.computePrevTurnGapSec(
          input.workspaceId,
          dims.conversationId,
          "claude",
          backendSessionId,
          turnId,
          timestamp
        );
        this.insertLedgerRow({
          workspaceId: input.workspaceId,
          backend: "claude",
          backendSessionId,
          turnId,
          dims,
          startedAt: timestamp,
          updatedAt: timestamp,
          prevTurnGapSec: prevGapSec,
          tokenMetricsKind: "exact",
          uncachedInputTokens: 0,
          cacheReadTokens: 0,
          cacheWrite5mTokens: 0,
          cacheWrite1hTokens: 0,
          cacheWriteOtherTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          weightedTokens: 0,
          stepCount: 1,
          peakContextUsed: stepContext,
          contextWindow: dims.contextWindow,
          sumStepContext: stepContext ?? 0,
          toolCalls: 0,
          hasCumulativeUsage: 0
        });
      } else {
        const nextPeak =
          stepContext === null
            ? existing.peak_context_used
            : existing.peak_context_used === null
              ? stepContext
              : Math.max(existing.peak_context_used, stepContext);
        const nextGap =
          existing.prev_turn_gap_sec ??
          this.computePrevTurnGapSec(
            input.workspaceId,
            dims.conversationId,
            "claude",
            backendSessionId,
            turnId,
            existing.started_at
          );
        this.db
          .prepare(
            `UPDATE usage_turn_ledger
             SET conversation_id = COALESCE(?, conversation_id),
                 project_id = COALESCE(?, project_id),
                 bot_id = COALESCE(?, bot_id),
                 bot_role = COALESCE(?, bot_role),
                 input_origin = COALESCE(?, input_origin),
                 causal_origin = COALESCE(?, causal_origin),
                 model = COALESCE(?, model),
                 reasoning_effort = COALESCE(?, reasoning_effort),
                 context_window = COALESCE(?, context_window),
                 prev_turn_gap_sec = COALESCE(prev_turn_gap_sec, ?),
                 step_count = step_count + 1,
                 peak_context_used = ?,
                 sum_step_context = sum_step_context + ?,
                 updated_at = CASE WHEN ? > updated_at THEN ? ELSE updated_at END
             WHERE workspace_id = ? AND backend_kind = 'claude' AND backend_session_id = ? AND turn_id = ?`
          )
          .run(
            dims.conversationId,
            dims.projectId,
            dims.botId,
            dims.botRole,
            dims.inputOrigin,
            dims.causalOrigin,
            model ?? dims.model,
            dims.reasoningEffort,
            dims.contextWindow,
            nextGap,
            nextPeak,
            stepContext ?? 0,
            timestamp,
            timestamp,
            input.workspaceId,
            backendSessionId,
            turnId
          );
      }
      return;
    }

    if (input.eventType === "backend.claude.model_windows") {
      const windows = getNestedRecord(payload, "modelWindows");
      if (!windows) {
        return;
      }
      const existing = this.getLedgerRow(input.workspaceId, "claude", backendSessionId, turnId);
      if (!existing) {
        return;
      }
      let resolvedWindow: number | null = null;
      if (existing.model && Object.hasOwn(windows, existing.model)) {
        resolvedWindow = positiveInt(windows[existing.model]);
      }
      if (resolvedWindow === null) {
        const entries = Object.values(windows)
          .map((value) => positiveInt(value))
          .filter((value): value is number => value !== null);
        if (entries.length === 1) {
          resolvedWindow = entries[0]!;
        }
      }
      if (resolvedWindow !== null) {
        this.db
          .prepare(
            `UPDATE usage_turn_ledger
             SET context_window = ?
             WHERE workspace_id = ? AND backend_kind = 'claude' AND backend_session_id = ? AND turn_id = ?`
          )
          .run(resolvedWindow, input.workspaceId, backendSessionId, turnId);
      }
      return;
    }

    if (input.eventType === "backend.claude.usage") {
      const usage = getNestedRecord(payload, "usage");
      if (!usage) {
        return;
      }
      const existing = this.getLedgerRow(input.workspaceId, "claude", backendSessionId, turnId);
      const observation = observeClaudeResult(existing, payload, usage);
      if (!observation) return;
      const { uncached, cacheRead, cw5m, cw1h, cwOther, output, reasoning } = observation;
      const weighted = computeWeightedTokens({
        uncachedInputTokens: uncached,
        cacheReadTokens: cacheRead,
        cacheWrite5mTokens: cw5m,
        cacheWrite1hTokens: cw1h,
        cacheWriteOtherTokens: cwOther,
        outputTokens: output
      });

      const dims = this.resolveDimensions({
        workspaceId: input.workspaceId,
        backend: "claude",
        backendSessionId,
        turnId,
        conversationIdHint: input.conversationId ?? pickString(payload, ["conversationId", "conversation_id"]),
        modelHint: pickString(payload, ["model"]),
        effortHint: null,
        contextWindowHint: null,
        pendingKey
      });

      if (!existing) {
        const prevGapSec = this.computePrevTurnGapSec(
          input.workspaceId,
          dims.conversationId,
          "claude",
          backendSessionId,
          turnId,
          timestamp
        );
        this.insertLedgerRow({
          workspaceId: input.workspaceId,
          backend: "claude",
          backendSessionId,
          turnId,
          dims,
          startedAt: timestamp,
          updatedAt: timestamp,
          prevTurnGapSec: prevGapSec,
          tokenMetricsKind: "exact",
          uncachedInputTokens: uncached,
          cacheReadTokens: cacheRead,
          cacheWrite5mTokens: cw5m,
          cacheWrite1hTokens: cw1h,
          cacheWriteOtherTokens: cwOther,
          outputTokens: output,
          reasoningTokens: reasoning,
          weightedTokens: weighted,
          stepCount: 0,
          peakContextUsed: null,
          contextWindow: dims.contextWindow,
          sumStepContext: 0,
          toolCalls: 0,
          claudeResultsJson: observation.json,
          usageUncertain: observation.uncertain,
          hasCumulativeUsage: 1
        });
      } else {
        const nextGap =
          existing.prev_turn_gap_sec ??
          this.computePrevTurnGapSec(
            input.workspaceId,
            dims.conversationId,
            "claude",
            backendSessionId,
            turnId,
            existing.started_at
          );
        this.db
          .prepare(
            `UPDATE usage_turn_ledger
             SET conversation_id = COALESCE(?, conversation_id),
                 project_id = COALESCE(?, project_id),
                 bot_id = COALESCE(?, bot_id),
                 bot_role = COALESCE(?, bot_role),
                 input_origin = COALESCE(?, input_origin),
                 causal_origin = COALESCE(?, causal_origin),
                 model = COALESCE(?, model),
                 reasoning_effort = COALESCE(?, reasoning_effort),
                 context_window = COALESCE(?, context_window),
                 prev_turn_gap_sec = COALESCE(prev_turn_gap_sec, ?),
                 claude_results_json = ?, usage_uncertain = ?,
                 token_metrics_kind = 'exact',
                 uncached_input_tokens = ?,
                 cache_read_tokens = ?,
                 cache_write_5m_tokens = ?,
                 cache_write_1h_tokens = ?,
                 cache_write_other_tokens = ?,
                 output_tokens = ?,
                 reasoning_tokens = ?,
                 weighted_tokens = ?,
                 has_cumulative_usage = 1,
                 updated_at = CASE WHEN ? > updated_at THEN ? ELSE updated_at END
             WHERE workspace_id = ? AND backend_kind = 'claude' AND backend_session_id = ? AND turn_id = ?`
          )
          .run(
            dims.conversationId,
            dims.projectId,
            dims.botId,
            dims.botRole,
            dims.inputOrigin,
            dims.causalOrigin,
            dims.model,
            dims.reasoningEffort,
            dims.contextWindow,
            nextGap,
            observation.json, observation.uncertain,
            uncached,
            cacheRead,
            cw5m,
            cw1h,
            cwOther,
            output,
            reasoning,
            weighted,
            timestamp,
            timestamp,
            input.workspaceId,
            backendSessionId,
            turnId
          );
      }
      return;
    }

    if (input.eventType === "backend.claude.work_item") {
      const status = pickString(payload, ["status"]) ?? pickNestedString(payload, "item", ["status"]);
      const kind = pickString(payload, ["kind"]) ?? pickNestedString(payload, "item", ["kind"]);
      if (kind === "tool" && status === "in_progress") {
        this.incrementToolCallsIfTurnExists(input.workspaceId, "claude", backendSessionId, turnId);
      }
    }
  }

  private handleCodexEvent(
    input: RecordUsageBackendEventInput,
    payload: Record<string, unknown>,
    backendSessionId: string,
    turnId: string,
    timestamp: string,
    pendingKey: string
  ): void {
    if (input.eventType === "turn/started") {
      const turn = getNestedRecord(payload, "turn");
      const model = pickString(payload, ["model"]) ?? pickString(turn, ["model"]);
      const effort = pickString(payload, ["reasoningEffort"]) ?? pickString(turn, ["reasoningEffort"]);
      if (model || effort) {
        this.rememberPendingMeta(pendingKey, { ...(model ? { model } : {}), ...(effort ? { effort } : {}) });
        this.updateExistingTurnMetadata(input.workspaceId, "codex", backendSessionId, turnId, {
          ...(model ? { model } : {}),
          ...(effort ? { reasoningEffort: effort } : {})
        });
      }
      return;
    }

    if (input.eventType === "item/started") {
      const itemType = pickNestedString(payload, "item", ["type"]);
      if (itemType && CODEX_TOOL_ITEM_TYPES.has(itemType)) {
        this.incrementToolCallsIfTurnExists(input.workspaceId, "codex", backendSessionId, turnId);
      }
      return;
    }

    if (input.eventType !== "thread/tokenUsage/updated") {
      return;
    }

    const tokenUsage = getNestedRecord(payload, "tokenUsage");
    const total = getNestedRecord(tokenUsage, "total");
    if (!total) {
      return;
    }

    const latest: CumulativeCounters = {
      input: nonNegInt(total.inputTokens) ?? 0,
      cacheRead: nonNegInt(total.cachedInputTokens) ?? 0,
      cacheWrite: nonNegInt(total.cacheWriteInputTokens) ?? 0,
      output: nonNegInt(total.outputTokens) ?? 0,
      reasoning: nonNegInt(total.reasoningOutputTokens) ?? 0
    };

    const { delta, isDuplicateSnapshot } = this.advanceSessionWatermark(
      input.workspaceId,
      "codex",
      backendSessionId,
      turnId,
      latest,
      timestamp
    );

    const uncachedInput = Math.max(0, delta.input - delta.cacheRead);
    const cacheRead = delta.cacheRead;
    const cacheWriteOther = delta.cacheWrite;
    const output = delta.output;
    const reasoning = delta.reasoning;
    const weighted = computeWeightedTokens({
      uncachedInputTokens: uncachedInput,
      cacheReadTokens: cacheRead,
      cacheWrite5mTokens: 0,
      cacheWrite1hTokens: 0,
      cacheWriteOtherTokens: cacheWriteOther,
      outputTokens: output
    });

    const last = getNestedRecord(tokenUsage, "last");
    const lastContextUsed = nonNegInt(last?.totalTokens);
    const contextWindow = positiveInt(tokenUsage?.modelContextWindow);

    const existing = this.getLedgerRow(input.workspaceId, "codex", backendSessionId, turnId);
    const dims = this.resolveDimensions({
      workspaceId: input.workspaceId,
      backend: "codex",
      backendSessionId,
      turnId,
      conversationIdHint: input.conversationId ?? pickString(payload, ["conversationId", "conversation_id"]),
      modelHint: null,
      effortHint: null,
      contextWindowHint: contextWindow,
      pendingKey
    });

    if (!existing) {
      const prevGapSec = this.computePrevTurnGapSec(
        input.workspaceId,
        dims.conversationId,
        "codex",
        backendSessionId,
        turnId,
        timestamp
      );
      this.insertLedgerRow({
        workspaceId: input.workspaceId,
        backend: "codex",
        backendSessionId,
        turnId,
        dims,
        startedAt: timestamp,
        updatedAt: timestamp,
        prevTurnGapSec: prevGapSec,
        tokenMetricsKind: "exact",
        uncachedInputTokens: uncachedInput,
        cacheReadTokens: cacheRead,
        cacheWrite5mTokens: 0,
        cacheWrite1hTokens: 0,
        cacheWriteOtherTokens: cacheWriteOther,
        outputTokens: output,
        reasoningTokens: reasoning,
        weightedTokens: weighted,
        stepCount: 1,
        peakContextUsed: lastContextUsed,
        contextWindow: contextWindow ?? dims.contextWindow,
        sumStepContext: lastContextUsed ?? 0,
        toolCalls: 0,
        hasCumulativeUsage: 1
      });
    } else {
      const nextStepInc = isDuplicateSnapshot ? 0 : 1;
      const nextContextAdd = isDuplicateSnapshot ? 0 : (lastContextUsed ?? 0);
      const nextPeak =
        lastContextUsed === null
          ? existing.peak_context_used
          : existing.peak_context_used === null
            ? lastContextUsed
            : Math.max(existing.peak_context_used, lastContextUsed);
      const nextGap =
        existing.prev_turn_gap_sec ??
        this.computePrevTurnGapSec(
          input.workspaceId,
          dims.conversationId,
          "codex",
          backendSessionId,
          turnId,
          existing.started_at
        );
      this.db
        .prepare(
          `UPDATE usage_turn_ledger
           SET conversation_id = COALESCE(?, conversation_id),
               project_id = COALESCE(?, project_id),
               bot_id = COALESCE(?, bot_id),
               bot_role = COALESCE(?, bot_role),
               input_origin = COALESCE(?, input_origin),
               causal_origin = COALESCE(?, causal_origin),
               model = COALESCE(?, model),
               reasoning_effort = COALESCE(?, reasoning_effort),
               context_window = COALESCE(?, context_window),
               prev_turn_gap_sec = COALESCE(prev_turn_gap_sec, ?),
               token_metrics_kind = 'exact',
               uncached_input_tokens = ?,
               cache_read_tokens = ?,
               cache_write_5m_tokens = 0,
               cache_write_1h_tokens = 0,
               cache_write_other_tokens = ?,
               output_tokens = ?,
               reasoning_tokens = ?,
               weighted_tokens = ?,
               step_count = step_count + ?,
               peak_context_used = ?,
               sum_step_context = sum_step_context + ?,
               has_cumulative_usage = 1,
               updated_at = CASE WHEN ? > updated_at THEN ? ELSE updated_at END
           WHERE workspace_id = ? AND backend_kind = 'codex' AND backend_session_id = ? AND turn_id = ?`
        )
        .run(
          dims.conversationId,
          dims.projectId,
          dims.botId,
          dims.botRole,
          dims.inputOrigin,
          dims.causalOrigin,
          dims.model,
          dims.reasoningEffort,
          contextWindow ?? dims.contextWindow,
          nextGap,
          uncachedInput,
          cacheRead,
          cacheWriteOther,
          output,
          reasoning,
          weighted,
          nextStepInc,
          nextPeak,
          nextContextAdd,
          timestamp,
          timestamp,
          input.workspaceId,
          backendSessionId,
          turnId
        );
    }
  }

  private handleOpencodeEvent(
    input: RecordUsageBackendEventInput,
    payload: Record<string, unknown>,
    backendSessionId: string,
    turnId: string,
    timestamp: string,
    pendingKey: string
  ): void {
    if (input.eventType === "backend.opencode.step_started") {
      const modelRaw = payload.model;
      let model: string | null = null;
      let effort: string | null = null;
      if (typeof modelRaw === "string" && modelRaw.trim().length > 0) {
        model = modelRaw.trim();
      } else {
        const modelObj = getNestedRecord(payload, "model");
        const provider = pickString(modelObj, ["providerID"]);
        const id = pickString(modelObj, ["id", "modelID"]);
        if (provider && id) {
          model = `${provider}/${id}`;
        } else if (id) {
          model = id;
        }
        effort = pickString(modelObj, ["variant"]);
      }
      if (model || effort) {
        this.rememberPendingMeta(pendingKey, { ...(model ? { model } : {}), ...(effort ? { effort } : {}) });
        this.updateExistingTurnMetadata(input.workspaceId, "opencode", backendSessionId, turnId, {
          ...(model ? { model } : {}),
          ...(effort ? { reasoningEffort: effort } : {})
        });
      }
      return;
    }

    if (input.eventType === "backend.opencode.model_window") {
      const windowSize = positiveInt(payload.window);
      if (windowSize !== null) {
        this.db
          .prepare(
            `UPDATE usage_turn_ledger
             SET context_window = ?
             WHERE workspace_id = ? AND backend_kind = 'opencode' AND backend_session_id = ? AND turn_id = ?`
          )
          .run(windowSize, input.workspaceId, backendSessionId, turnId);
      }
      return;
    }

    if (input.eventType === "backend.opencode.usage") {
      const tokens = getNestedRecord(payload, "tokens");
      if (!tokens) {
        return;
      }
      const cache = getNestedRecord(tokens, "cache");
      const latest: CumulativeCounters = {
        input: nonNegInt(tokens.input) ?? 0,
        cacheRead: nonNegInt(cache?.read) ?? 0,
        cacheWrite: nonNegInt(cache?.write) ?? 0,
        output: nonNegInt(tokens.output) ?? 0,
        reasoning: nonNegInt(tokens.reasoning) ?? 0
      };

      const { delta } = this.advanceSessionWatermark(
        input.workspaceId,
        "opencode",
        backendSessionId,
        turnId,
        latest,
        timestamp
      );

      const weighted = computeWeightedTokens({
        uncachedInputTokens: delta.input,
        cacheReadTokens: delta.cacheRead,
        cacheWrite5mTokens: 0,
        cacheWrite1hTokens: 0,
        cacheWriteOtherTokens: delta.cacheWrite,
        outputTokens: delta.output
      });

      const existing = this.getLedgerRow(input.workspaceId, "opencode", backendSessionId, turnId);
      const dims = this.resolveDimensions({
        workspaceId: input.workspaceId,
        backend: "opencode",
        backendSessionId,
        turnId,
        conversationIdHint: input.conversationId ?? pickString(payload, ["conversationId", "conversation_id"]),
        modelHint: null,
        effortHint: null,
        contextWindowHint: null,
        pendingKey
      });

      if (!existing) {
        const prevGapSec = this.computePrevTurnGapSec(
          input.workspaceId,
          dims.conversationId,
          "opencode",
          backendSessionId,
          turnId,
          timestamp
        );
        this.insertLedgerRow({
          workspaceId: input.workspaceId,
          backend: "opencode",
          backendSessionId,
          turnId,
          dims,
          startedAt: timestamp,
          updatedAt: timestamp,
          prevTurnGapSec: prevGapSec,
          tokenMetricsKind: "exact",
          uncachedInputTokens: delta.input,
          cacheReadTokens: delta.cacheRead,
          cacheWrite5mTokens: 0,
          cacheWrite1hTokens: 0,
          cacheWriteOtherTokens: delta.cacheWrite,
          outputTokens: delta.output,
          reasoningTokens: delta.reasoning,
          weightedTokens: weighted,
          stepCount: 0,
          peakContextUsed: null,
          contextWindow: dims.contextWindow,
          sumStepContext: 0,
          toolCalls: 0,
          hasCumulativeUsage: 1
        });
      } else {
        const nextGap =
          existing.prev_turn_gap_sec ??
          this.computePrevTurnGapSec(
            input.workspaceId,
            dims.conversationId,
            "opencode",
            backendSessionId,
            turnId,
            existing.started_at
          );
        this.db
          .prepare(
            `UPDATE usage_turn_ledger
             SET conversation_id = COALESCE(?, conversation_id),
                 project_id = COALESCE(?, project_id),
                 bot_id = COALESCE(?, bot_id),
                 bot_role = COALESCE(?, bot_role),
                 input_origin = COALESCE(?, input_origin),
                 causal_origin = COALESCE(?, causal_origin),
                 model = COALESCE(?, model),
                 reasoning_effort = COALESCE(?, reasoning_effort),
                 context_window = COALESCE(?, context_window),
                 prev_turn_gap_sec = COALESCE(prev_turn_gap_sec, ?),
                 token_metrics_kind = 'exact',
                 uncached_input_tokens = ?,
                 cache_read_tokens = ?,
                 cache_write_5m_tokens = 0,
                 cache_write_1h_tokens = 0,
                 cache_write_other_tokens = ?,
                 output_tokens = ?,
                 reasoning_tokens = ?,
                 weighted_tokens = ?,
                 has_cumulative_usage = 1,
                 updated_at = CASE WHEN ? > updated_at THEN ? ELSE updated_at END
             WHERE workspace_id = ? AND backend_kind = 'opencode' AND backend_session_id = ? AND turn_id = ?`
          )
          .run(
            dims.conversationId,
            dims.projectId,
            dims.botId,
            dims.botRole,
            dims.inputOrigin,
            dims.causalOrigin,
            dims.model,
            dims.reasoningEffort,
            dims.contextWindow,
            nextGap,
            delta.input,
            delta.cacheRead,
            delta.cacheWrite,
            delta.output,
            delta.reasoning,
            weighted,
            timestamp,
            timestamp,
            input.workspaceId,
            backendSessionId,
            turnId
          );
      }
      return;
    }

    if (input.eventType === "backend.opencode.step_ended") {
      const tokens = getNestedRecord(payload, "tokens");
      if (!tokens) {
        return;
      }
      const cache = getNestedRecord(tokens, "cache");
      const stepInput = nonNegInt(tokens.input) ?? 0;
      const stepCacheRead = nonNegInt(cache?.read) ?? 0;
      const stepCacheWrite = nonNegInt(cache?.write) ?? 0;
      const stepOutput = nonNegInt(tokens.output) ?? 0;
      const stepReasoning = nonNegInt(tokens.reasoning) ?? 0;
      const stepContext = stepInput + stepCacheRead + stepCacheWrite;

      const existing = this.getLedgerRow(input.workspaceId, "opencode", backendSessionId, turnId);
      const dims = this.resolveDimensions({
        workspaceId: input.workspaceId,
        backend: "opencode",
        backendSessionId,
        turnId,
        conversationIdHint: input.conversationId ?? pickString(payload, ["conversationId", "conversation_id"]),
        modelHint: null,
        effortHint: null,
        contextWindowHint: null,
        pendingKey
      });

      if (!existing) {
        const weighted = computeWeightedTokens({
          uncachedInputTokens: stepInput,
          cacheReadTokens: stepCacheRead,
          cacheWrite5mTokens: 0,
          cacheWrite1hTokens: 0,
          cacheWriteOtherTokens: stepCacheWrite,
          outputTokens: stepOutput
        });
        const prevGapSec = this.computePrevTurnGapSec(
          input.workspaceId,
          dims.conversationId,
          "opencode",
          backendSessionId,
          turnId,
          timestamp
        );
        this.insertLedgerRow({
          workspaceId: input.workspaceId,
          backend: "opencode",
          backendSessionId,
          turnId,
          dims,
          startedAt: timestamp,
          updatedAt: timestamp,
          prevTurnGapSec: prevGapSec,
          tokenMetricsKind: "exact",
          uncachedInputTokens: stepInput,
          cacheReadTokens: stepCacheRead,
          cacheWrite5mTokens: 0,
          cacheWrite1hTokens: 0,
          cacheWriteOtherTokens: stepCacheWrite,
          outputTokens: stepOutput,
          reasoningTokens: stepReasoning,
          weightedTokens: weighted,
          stepCount: 1,
          peakContextUsed: stepContext,
          contextWindow: dims.contextWindow,
          sumStepContext: stepContext,
          toolCalls: 0,
          hasCumulativeUsage: 0
        });
      } else {
        const nextPeak =
          existing.peak_context_used === null ? stepContext : Math.max(existing.peak_context_used, stepContext);
        const nextGap =
          existing.prev_turn_gap_sec ??
          this.computePrevTurnGapSec(
            input.workspaceId,
            dims.conversationId,
            "opencode",
            backendSessionId,
            turnId,
            existing.started_at
          );
        if (existing.has_cumulative_usage === 0) {
          const nextUncached = (existing.uncached_input_tokens ?? 0) + stepInput;
          const nextCacheRead = (existing.cache_read_tokens ?? 0) + stepCacheRead;
          const nextCacheWriteOther = (existing.cache_write_other_tokens ?? 0) + stepCacheWrite;
          const nextOutput = (existing.output_tokens ?? 0) + stepOutput;
          const nextReasoning = (existing.reasoning_tokens ?? 0) + stepReasoning;
          const nextWeighted = computeWeightedTokens({
            uncachedInputTokens: nextUncached,
            cacheReadTokens: nextCacheRead,
            cacheWrite5mTokens: 0,
            cacheWrite1hTokens: 0,
            cacheWriteOtherTokens: nextCacheWriteOther,
            outputTokens: nextOutput
          });
          this.db
            .prepare(
              `UPDATE usage_turn_ledger
               SET conversation_id = COALESCE(?, conversation_id),
                   project_id = COALESCE(?, project_id),
                   bot_id = COALESCE(?, bot_id),
                   bot_role = COALESCE(?, bot_role),
                   input_origin = COALESCE(?, input_origin),
                   causal_origin = COALESCE(?, causal_origin),
                   model = COALESCE(?, model),
                   reasoning_effort = COALESCE(?, reasoning_effort),
                   context_window = COALESCE(?, context_window),
                   prev_turn_gap_sec = COALESCE(prev_turn_gap_sec, ?),
                   uncached_input_tokens = ?,
                   cache_read_tokens = ?,
                   cache_write_other_tokens = ?,
                   output_tokens = ?,
                   reasoning_tokens = ?,
                   weighted_tokens = ?,
                   step_count = step_count + 1,
                   peak_context_used = ?,
                   sum_step_context = sum_step_context + ?,
                   updated_at = CASE WHEN ? > updated_at THEN ? ELSE updated_at END
               WHERE workspace_id = ? AND backend_kind = 'opencode' AND backend_session_id = ? AND turn_id = ?`
            )
            .run(
              dims.conversationId,
              dims.projectId,
              dims.botId,
              dims.botRole,
              dims.inputOrigin,
              dims.causalOrigin,
              dims.model,
              dims.reasoningEffort,
              dims.contextWindow,
              nextGap,
              nextUncached,
              nextCacheRead,
              nextCacheWriteOther,
              nextOutput,
              nextReasoning,
              nextWeighted,
              nextPeak,
              stepContext,
              timestamp,
              timestamp,
              input.workspaceId,
              backendSessionId,
              turnId
            );
        } else {
          this.db
            .prepare(
              `UPDATE usage_turn_ledger
               SET conversation_id = COALESCE(?, conversation_id),
                   project_id = COALESCE(?, project_id),
                   bot_id = COALESCE(?, bot_id),
                   bot_role = COALESCE(?, bot_role),
                   input_origin = COALESCE(?, input_origin),
                   causal_origin = COALESCE(?, causal_origin),
                   model = COALESCE(?, model),
                   reasoning_effort = COALESCE(?, reasoning_effort),
                   context_window = COALESCE(?, context_window),
                   prev_turn_gap_sec = COALESCE(prev_turn_gap_sec, ?),
                   step_count = step_count + 1,
                   peak_context_used = ?,
                   sum_step_context = sum_step_context + ?,
                   updated_at = CASE WHEN ? > updated_at THEN ? ELSE updated_at END
               WHERE workspace_id = ? AND backend_kind = 'opencode' AND backend_session_id = ? AND turn_id = ?`
            )
            .run(
              dims.conversationId,
              dims.projectId,
              dims.botId,
              dims.botRole,
              dims.inputOrigin,
              dims.causalOrigin,
              dims.model,
              dims.reasoningEffort,
              dims.contextWindow,
              nextGap,
              nextPeak,
              stepContext,
              timestamp,
              timestamp,
              input.workspaceId,
              backendSessionId,
              turnId
            );
        }
      }
    }
  }

  private handleAntigravityEvent(
    input: RecordUsageBackendEventInput,
    payload: Record<string, unknown>,
    backendSessionId: string,
    turnId: string,
    timestamp: string,
    pendingKey: string
  ): void {
    if (input.eventType === "turn/started") {
      const model = pickString(payload, ["model"]);
      const effort = pickString(payload, ["reasoningEffort"]);
      if (model || effort) {
        this.rememberPendingMeta(pendingKey, { ...(model ? { model } : {}), ...(effort ? { effort } : {}) });
        this.updateExistingTurnMetadata(input.workspaceId, "antigravity", backendSessionId, turnId, {
          ...(model ? { model } : {}),
          ...(effort ? { reasoningEffort: effort } : {})
        });
      }
      return;
    }

    if (input.eventType === "backend.antigravity.tool_call") {
      this.incrementToolCallsIfTurnExists(input.workspaceId, "antigravity", backendSessionId, turnId);
      return;
    }

    if (input.eventType === "backend.antigravity.token_usage") {
      const inputTokens = nonNegInt(payload.inputTokens);
      const cacheReadTokens = nonNegInt(payload.cacheReadTokens);
      const outputTokens = nonNegInt(payload.outputTokens);
      if (inputTokens === null || cacheReadTokens === null || outputTokens === null) {
        return;
      }
      if (!this.getLedgerRow(input.workspaceId, "antigravity", backendSessionId, turnId)) {
        const dims = this.resolveDimensions({
          workspaceId: input.workspaceId,
          backend: "antigravity",
          backendSessionId,
          turnId,
          conversationIdHint: input.conversationId ?? pickString(payload, ["conversationId", "conversation_id"]),
          modelHint: null,
          effortHint: null,
          contextWindowHint: null,
          pendingKey
        });
        this.insertLedgerRow({
          workspaceId: input.workspaceId,
          backend: "antigravity",
          backendSessionId,
          turnId,
          dims,
          startedAt: timestamp,
          updatedAt: timestamp,
          prevTurnGapSec: this.computePrevTurnGapSec(
            input.workspaceId, dims.conversationId, "antigravity", backendSessionId, turnId, timestamp
          ),
          tokenMetricsKind: "context_only",
          uncachedInputTokens: null,
          cacheReadTokens: null,
          cacheWrite5mTokens: null,
          cacheWrite1hTokens: null,
          cacheWriteOtherTokens: null,
          outputTokens: null,
          reasoningTokens: null,
          weightedTokens: null,
          stepCount: 0,
          peakContextUsed: null,
          contextWindow: dims.contextWindow,
          sumStepContext: 0,
          toolCalls: 0,
          hasCumulativeUsage: 0
        });
      }
      this.applyAntigravityTokenUsage(input.workspaceId, backendSessionId, turnId, {
        inputTokens,
        cacheReadTokens,
        outputTokens,
        model: pickString(payload, ["model"])
      });
      return;
    }

    if (input.eventType !== "backend.antigravity.usage_update") {
      return;
    }

    const used = nonNegInt(payload.used);
    const size = positiveInt(payload.size);
    if (used === null && size === null) {
      return;
    }

    const existing = this.getLedgerRow(input.workspaceId, "antigravity", backendSessionId, turnId);
    const dims = this.resolveDimensions({
      workspaceId: input.workspaceId,
      backend: "antigravity",
      backendSessionId,
      turnId,
      conversationIdHint: input.conversationId ?? pickString(payload, ["conversationId", "conversation_id"]),
      modelHint: null,
      effortHint: null,
      contextWindowHint: size,
      pendingKey
    });

    if (!existing) {
      const prevGapSec = this.computePrevTurnGapSec(
        input.workspaceId,
        dims.conversationId,
        "antigravity",
        backendSessionId,
        turnId,
        timestamp
      );
      this.insertLedgerRow({
        workspaceId: input.workspaceId,
        backend: "antigravity",
        backendSessionId,
        turnId,
        dims,
        startedAt: timestamp,
        updatedAt: timestamp,
        prevTurnGapSec: prevGapSec,
        tokenMetricsKind: "context_only",
        uncachedInputTokens: null,
        cacheReadTokens: null,
        cacheWrite5mTokens: null,
        cacheWrite1hTokens: null,
        cacheWriteOtherTokens: null,
        outputTokens: null,
        reasoningTokens: null,
        weightedTokens: null,
        stepCount: 1,
        peakContextUsed: used,
        contextWindow: size ?? dims.contextWindow,
        sumStepContext: used ?? 0,
        toolCalls: 0,
        hasCumulativeUsage: 0
      });
    } else {
      const nextPeak =
        used === null
          ? existing.peak_context_used
          : existing.peak_context_used === null
            ? used
            : Math.max(existing.peak_context_used, used);
      const nextGap =
        existing.prev_turn_gap_sec ??
        this.computePrevTurnGapSec(
          input.workspaceId,
          dims.conversationId,
          "antigravity",
          backendSessionId,
          turnId,
          existing.started_at
        );
      this.db
        .prepare(
          `UPDATE usage_turn_ledger
           SET conversation_id = COALESCE(?, conversation_id),
               project_id = COALESCE(?, project_id),
               bot_id = COALESCE(?, bot_id),
               bot_role = COALESCE(?, bot_role),
               input_origin = COALESCE(?, input_origin),
               causal_origin = COALESCE(?, causal_origin),
               model = COALESCE(?, model),
               reasoning_effort = COALESCE(?, reasoning_effort),
               context_window = COALESCE(?, context_window),
               prev_turn_gap_sec = COALESCE(prev_turn_gap_sec, ?),
               step_count = step_count + 1,
               peak_context_used = ?,
               sum_step_context = sum_step_context + ?,
               updated_at = CASE WHEN ? > updated_at THEN ? ELSE updated_at END
           WHERE workspace_id = ? AND backend_kind = 'antigravity' AND backend_session_id = ? AND turn_id = ?`
        )
        .run(
          dims.conversationId,
          dims.projectId,
          dims.botId,
          dims.botRole,
          dims.inputOrigin,
          dims.causalOrigin,
          dims.model,
          dims.reasoningEffort,
          size ?? dims.contextWindow,
          nextGap,
          nextPeak,
          used ?? 0,
          timestamp,
          timestamp,
          input.workspaceId,
          backendSessionId,
          turnId
        );
    }
  }

  /**
   * Replace (never add to) a turn's token counts with the totals read from the Antigravity transcript.
   * The transcript has no cache-write or separate reasoning fields, so both are recorded as 0.
   */
  applyAntigravityTokenUsage(
    workspaceId: string,
    backendSessionId: string,
    turnId: string,
    usage: AntigravityTokenUsage
  ): void {
    const weighted = computeWeightedTokens({
      uncachedInputTokens: usage.inputTokens,
      cacheReadTokens: usage.cacheReadTokens,
      cacheWrite5mTokens: 0,
      cacheWrite1hTokens: 0,
      cacheWriteOtherTokens: 0,
      outputTokens: usage.outputTokens
    });
    this.executeWithRetry(() => this.db
      .prepare(
        `UPDATE usage_turn_ledger
         SET token_metrics_kind = 'exact',
             uncached_input_tokens = ?,
             cache_read_tokens = ?,
             cache_write_5m_tokens = 0,
             cache_write_1h_tokens = 0,
             cache_write_other_tokens = 0,
             output_tokens = ?,
             reasoning_tokens = 0,
             weighted_tokens = ?,
             model = COALESCE(model, ?)
         WHERE workspace_id = ? AND backend_kind = 'antigravity' AND backend_session_id = ? AND turn_id = ?`
      )
      .run(usage.inputTokens, usage.cacheReadTokens, usage.outputTokens, weighted, realModel(usage.model),
        workspaceId, backendSessionId, turnId), "applyAntigravityTokenUsage");
  }

  repairAntigravityPair(
    workspaceId: string, sessionId: string, neighborId: string, neighbor: AntigravityTokenUsage,
    targetId: string, target: AntigravityTokenUsage
  ): void {
    this.executeWithRetry(() => {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.applyAntigravityTokenUsage(workspaceId, sessionId, neighborId, neighbor);
        this.applyAntigravityTokenUsage(workspaceId, sessionId, targetId, target);
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    }, "repairAntigravityPair");
  }

  listAntigravityContextOnlySessions(): Array<{ workspaceId: string; backendSessionId: string }> {
    if (!this.hasAnalyticsTables()) return [];
    return this.db
      .prepare(
        `SELECT DISTINCT workspace_id AS workspaceId, backend_session_id AS backendSessionId
         FROM usage_turn_ledger
         WHERE backend_kind = 'antigravity' AND token_metrics_kind = 'context_only'`
      )
      .all() as Array<{ workspaceId: string; backendSessionId: string }>;
  }

  /** Time span of every recorded turn of one session, from the ledger and the retained turn events. */
  listAntigravityTurnWindows(workspaceId: string, backendSessionId: string): AntigravityTurnWindow[] {
    const rows = this.db
      .prepare(
        `SELECT turn_id AS turnId, started_at AS startedAt, updated_at AS updatedAt,
                token_metrics_kind AS kind,
                uncached_input_tokens AS inputTokens,
                cache_read_tokens AS cacheReadTokens,
                output_tokens AS outputTokens
         FROM usage_turn_ledger
         WHERE workspace_id = ? AND backend_kind = 'antigravity' AND backend_session_id = ?`
      )
      .all(workspaceId, backendSessionId) as Array<{
      turnId: string;
      startedAt: string;
      updatedAt: string;
      kind: string;
      inputTokens: number | null;
      cacheReadTokens: number | null;
      outputTokens: number | null;
    }>;
    const events = this.db.prepare(
      `SELECT created_at AS createdAt FROM antigravity_backend_events
       WHERE workspace_id = ? AND thread_id = ? AND turn_id = ? AND event_type IN ('turn/started','turn/completed')`
    );
    return rows.flatMap((row) => {
      const times = [
        row.startedAt,
        row.updatedAt,
        ...(events.all(workspaceId, backendSessionId, row.turnId) as Array<{ createdAt: string }>).map((e) => e.createdAt)
      ].map((value) => parseTimestampMs(value)).filter((value): value is number => value !== null);
      if (!times.length) return [];
      const contextOnly = row.kind === "context_only";
      const recordedTotals =
        !contextOnly &&
        row.inputTokens !== null &&
        row.cacheReadTokens !== null &&
        row.outputTokens !== null
          ? {
              inputTokens: row.inputTokens,
              cacheReadTokens: row.cacheReadTokens,
              outputTokens: row.outputTokens
            }
          : undefined;
      return [{
        turnId: row.turnId,
        startMs: Math.min(...times),
        endMs: Math.max(...times),
        contextOnly,
        ...(recordedTotals ? { recordedTotals } : {})
      }];
    });
  }

  /**
   * Restore the model of turns that were stored under a placeholder such as "<synthetic>",
   * using the other Claude events of the same turn. Without one the model becomes unknown.
   */
  repairPlaceholderModels(): number {
    if (!this.hasAnalyticsTables()) return 0;
    const rows = this.db
      .prepare(
        `SELECT workspace_id AS workspaceId, backend_session_id AS sessionId, turn_id AS turnId
         FROM usage_turn_ledger
         WHERE backend_kind = 'claude' AND model LIKE '<%>'`
      )
      .all() as Array<{ workspaceId: string; sessionId: string; turnId: string }>;
    if (!rows.length) return 0;
    const events = this.db.prepare(
      `SELECT payload_json AS payloadJson FROM claude_backend_events
       WHERE workspace_id = ? AND turn_id = ?
         AND event_type IN ('backend.claude.turn_started','backend.claude.assistant_usage')
       ORDER BY id DESC`
    );
    const update = this.db.prepare(
      `UPDATE usage_turn_ledger SET model = ?
       WHERE workspace_id = ? AND backend_kind = 'claude' AND backend_session_id = ? AND turn_id = ?`
    );
    for (const row of rows) {
      let model: string | null = null;
      for (const event of events.all(row.workspaceId, row.turnId) as Array<{ payloadJson: string }>) {
        model = realModel(pickString(parseJsonObject(event.payloadJson), ["model"]));
        if (model) break;
      }
      this.executeWithRetry(() => update.run(model, row.workspaceId, row.sessionId, row.turnId), "repairPlaceholderModels");
    }
    return rows.length;
  }

  private getWatermark(workspaceId: string, backend: BackendKind, backendSessionId: string): WatermarkRow | null {
    const row = this.db
      .prepare(
        `SELECT current_turn_id,
                baseline_input_tokens,
                baseline_cache_read_tokens,
                baseline_cache_write_tokens,
                baseline_output_tokens,
                baseline_reasoning_tokens,
                latest_input_tokens,
                latest_cache_read_tokens,
                latest_cache_write_tokens,
                latest_output_tokens,
                latest_reasoning_tokens
         FROM usage_session_watermarks
         WHERE workspace_id = ? AND backend_kind = ? AND backend_session_id = ?`
      )
      .get(workspaceId, backend, backendSessionId) as WatermarkRow | undefined;
    return row ?? null;
  }

  private advanceSessionWatermark(
    workspaceId: string,
    backend: BackendKind,
    backendSessionId: string,
    turnId: string,
    latest: CumulativeCounters,
    timestamp: string
  ): { delta: CumulativeCounters; isDuplicateSnapshot: boolean } {
    const existing = this.getWatermark(workspaceId, backend, backendSessionId);
    const sameTurn = existing !== null && existing.current_turn_id === turnId;
    const isDuplicateSnapshot =
      sameTurn &&
      existing.latest_input_tokens === latest.input &&
      existing.latest_cache_read_tokens === latest.cacheRead &&
      existing.latest_cache_write_tokens === latest.cacheWrite &&
      existing.latest_output_tokens === latest.output &&
      existing.latest_reasoning_tokens === latest.reasoning;

    let base: CumulativeCounters;
    if (!existing) {
      base = { ...ZERO_COUNTERS };
    } else if (sameTurn) {
      base = {
        input: existing.baseline_input_tokens,
        cacheRead: existing.baseline_cache_read_tokens,
        cacheWrite: existing.baseline_cache_write_tokens,
        output: existing.baseline_output_tokens,
        reasoning: existing.baseline_reasoning_tokens
      };
    } else {
      base = {
        input: existing.latest_input_tokens,
        cacheRead: existing.latest_cache_read_tokens,
        cacheWrite: existing.latest_cache_write_tokens,
        output: existing.latest_output_tokens,
        reasoning: existing.latest_reasoning_tokens
      };
    }

    // Detect monotonic counter reset (for example after process restart or session reset).
    if (
      latest.input < base.input ||
      latest.output < base.output ||
      latest.cacheRead < base.cacheRead ||
      latest.cacheWrite < base.cacheWrite ||
      latest.reasoning < base.reasoning
    ) {
      base = { ...ZERO_COUNTERS };
    }

    const delta: CumulativeCounters = {
      input: Math.max(0, latest.input - base.input),
      cacheRead: Math.max(0, latest.cacheRead - base.cacheRead),
      cacheWrite: Math.max(0, latest.cacheWrite - base.cacheWrite),
      output: Math.max(0, latest.output - base.output),
      reasoning: Math.max(0, latest.reasoning - base.reasoning)
    };

    this.db
      .prepare(
        `INSERT INTO usage_session_watermarks (
           workspace_id, backend_kind, backend_session_id, current_turn_id,
           baseline_input_tokens, baseline_cache_read_tokens, baseline_cache_write_tokens,
           baseline_output_tokens, baseline_reasoning_tokens,
           latest_input_tokens, latest_cache_read_tokens, latest_cache_write_tokens,
           latest_output_tokens, latest_reasoning_tokens, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id, backend_kind, backend_session_id)
         DO UPDATE SET
           current_turn_id = excluded.current_turn_id,
           baseline_input_tokens = excluded.baseline_input_tokens,
           baseline_cache_read_tokens = excluded.baseline_cache_read_tokens,
           baseline_cache_write_tokens = excluded.baseline_cache_write_tokens,
           baseline_output_tokens = excluded.baseline_output_tokens,
           baseline_reasoning_tokens = excluded.baseline_reasoning_tokens,
           latest_input_tokens = excluded.latest_input_tokens,
           latest_cache_read_tokens = excluded.latest_cache_read_tokens,
           latest_cache_write_tokens = excluded.latest_cache_write_tokens,
           latest_output_tokens = excluded.latest_output_tokens,
           latest_reasoning_tokens = excluded.latest_reasoning_tokens,
           updated_at = excluded.updated_at`
      )
      .run(
        workspaceId,
        backend,
        backendSessionId,
        turnId,
        base.input,
        base.cacheRead,
        base.cacheWrite,
        base.output,
        base.reasoning,
        latest.input,
        latest.cacheRead,
        latest.cacheWrite,
        latest.output,
        latest.reasoning,
        timestamp
      );

    return { delta, isDuplicateSnapshot };
  }

  private getLedgerRow(
    workspaceId: string,
    backend: BackendKind,
    backendSessionId: string,
    turnId: string
  ): LedgerRow | null {
    const row = this.db
      .prepare(
        `SELECT *
         FROM usage_turn_ledger
         WHERE workspace_id = ? AND backend_kind = ? AND backend_session_id = ? AND turn_id = ?`
      )
      .get(workspaceId, backend, backendSessionId, turnId) as LedgerRow | undefined;
    return row ?? null;
  }

  private insertLedgerRow(input: {
    workspaceId: string;
    backend: BackendKind;
    backendSessionId: string;
    turnId: string;
    dims: ResolvedDimensions;
    startedAt: string;
    updatedAt: string;
    prevTurnGapSec: number | null;
    tokenMetricsKind: UsageTokenMetricsKind;
    uncachedInputTokens: number | null;
    cacheReadTokens: number | null;
    cacheWrite5mTokens: number | null;
    cacheWrite1hTokens: number | null;
    cacheWriteOtherTokens: number | null;
    outputTokens: number | null;
    reasoningTokens: number | null;
    weightedTokens: number | null;
    stepCount: number;
    peakContextUsed: number | null;
    contextWindow: number | null;
    sumStepContext: number;
    toolCalls: number;
    claudeResultsJson?: string;
    usageUncertain?: number;
    hasCumulativeUsage: number;
  }): void {
    this.db
      .prepare(
        `INSERT INTO usage_turn_ledger (
           workspace_id, backend_kind, backend_session_id, turn_id,
           conversation_id, project_id, bot_id, bot_role,
           input_origin, causal_origin, model, reasoning_effort,
           started_at, updated_at, prev_turn_gap_sec, token_metrics_kind,
           uncached_input_tokens, cache_read_tokens,
           cache_write_5m_tokens, cache_write_1h_tokens, cache_write_other_tokens,
           output_tokens, reasoning_tokens, weighted_tokens,
           step_count, peak_context_used, context_window, sum_step_context,
           tool_calls, has_cumulative_usage, claude_results_json, usage_uncertain
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.workspaceId,
        input.backend,
        input.backendSessionId,
        input.turnId,
        input.dims.conversationId,
        input.dims.projectId,
        input.dims.botId,
        input.dims.botRole,
        input.dims.inputOrigin,
        input.dims.causalOrigin,
        input.dims.model,
        input.dims.reasoningEffort,
        input.startedAt,
        input.updatedAt,
        input.prevTurnGapSec,
        input.tokenMetricsKind,
        input.uncachedInputTokens,
        input.cacheReadTokens,
        input.cacheWrite5mTokens,
        input.cacheWrite1hTokens,
        input.cacheWriteOtherTokens,
        input.outputTokens,
        input.reasoningTokens,
        input.weightedTokens,
        input.stepCount,
        input.peakContextUsed,
        input.contextWindow,
        input.sumStepContext,
        input.toolCalls,
        input.hasCumulativeUsage,
        input.claudeResultsJson ?? null,
        input.usageUncertain ?? 0
      );
  }

  private updateExistingTurnMetadata(
    workspaceId: string,
    backend: BackendKind,
    backendSessionId: string,
    turnId: string,
    meta: { model?: string; reasoningEffort?: string }
  ): void {
    if (!meta.model && !meta.reasoningEffort) {
      return;
    }
    this.db
      .prepare(
        `UPDATE usage_turn_ledger
         SET model = COALESCE(?, model),
             reasoning_effort = COALESCE(?, reasoning_effort)
         WHERE workspace_id = ? AND backend_kind = ? AND backend_session_id = ? AND turn_id = ?`
      )
      .run(realModel(meta.model), meta.reasoningEffort ?? null, workspaceId, backend, backendSessionId, turnId);
  }

  private incrementToolCallsIfTurnExists(
    workspaceId: string,
    backend: BackendKind,
    backendSessionId: string,
    turnId: string
  ): void {
    this.db
      .prepare(
        `UPDATE usage_turn_ledger
         SET tool_calls = tool_calls + 1
         WHERE workspace_id = ? AND backend_kind = ? AND backend_session_id = ? AND turn_id = ?`
      )
      .run(workspaceId, backend, backendSessionId, turnId);
  }

  private computePrevTurnGapSec(
    workspaceId: string,
    conversationId: string | null,
    backend: BackendKind,
    backendSessionId: string,
    turnId: string,
    startedAt: string
  ): number | null {
    if (!conversationId) {
      return null;
    }
    const prev = this.db
      .prepare(
        `SELECT MAX(updated_at) AS prev_at
         FROM usage_turn_ledger
         WHERE workspace_id = ?
           AND conversation_id = ?
           AND NOT (backend_kind = ? AND backend_session_id = ? AND turn_id = ?)
           AND started_at <= ?`
      )
      .get(workspaceId, conversationId, backend, backendSessionId, turnId, startedAt) as
      | { prev_at: string | null }
      | undefined;
    if (!prev?.prev_at) {
      return null;
    }
    const currentMs = parseTimestampMs(startedAt);
    const prevMs = parseTimestampMs(prev.prev_at);
    if (currentMs === null || prevMs === null) {
      return null;
    }
    return Math.max(0, Math.round((currentMs - prevMs) / 1000));
  }

  private resolveDimensions(input: {
    workspaceId: string;
    backend: BackendKind;
    backendSessionId: string;
    turnId: string;
    conversationIdHint: string | null;
    modelHint: string | null;
    effortHint: string | null;
    contextWindowHint: number | null;
    pendingKey: string;
  }): ResolvedDimensions {
    let conversationId = input.conversationIdHint;
    if (!conversationId) {
      const session = this.db
        .prepare(
          `SELECT conversation_id AS conversationId
           FROM conversation_backend_sessions
           WHERE workspace_id = ? AND backend_kind = ? AND backend_session_id = ?
           ORDER BY updated_at DESC
           LIMIT 1`
        )
        .get(input.workspaceId, input.backend, input.backendSessionId) as { conversationId: string } | undefined;
      conversationId = session?.conversationId ?? null;
    }

    let botId: string | null = null;
    let botRole: "home" | "work" | null = null;
    let projectId: string | null = null;
    if (conversationId) {
      const conv = this.db
        .prepare(
          `SELECT bot_id AS botId, bot_role AS botRole
           FROM conversations
           WHERE workspace_id = ? AND conversation_id = ?`
        )
        .get(input.workspaceId, conversationId) as
        | { botId: string | null; botRole: "home" | "work" | null }
        | undefined;
      botId = conv?.botId ?? null;
      botRole = conv?.botRole ?? null;

      const binding = this.db
        .prepare(
          `SELECT project_id AS projectId
           FROM conversation_project_bindings
           WHERE workspace_id = ? AND conversation_id = ?`
        )
        .get(input.workspaceId, conversationId) as { projectId: string } | undefined;
      projectId = binding?.projectId ?? null;
    }

    let inputOrigin: string | null = null;
    let causalOrigin: string | null = null;
    if (conversationId) {
      const convInput = this.db
        .prepare(
          `SELECT origin, causal_origin AS causalOrigin
           FROM conversation_inputs
           WHERE workspace_id = ? AND conversation_id = ? AND turn_id = ?
           ORDER BY id ASC
           LIMIT 1`
        )
        .get(input.workspaceId, conversationId, input.turnId) as
        | { origin: string | null; causalOrigin: string | null }
        | undefined;
      inputOrigin = convInput?.origin ?? null;
      causalOrigin = convInput?.causalOrigin ?? convInput?.origin ?? null;
    }
    if (!inputOrigin) {
      const sessionInput = this.db
        .prepare(
          `SELECT origin, causal_origin AS causalOrigin
           FROM conversation_inputs
           WHERE workspace_id = ? AND backend_kind = ? AND backend_session_id = ? AND turn_id = ?
           ORDER BY id ASC
           LIMIT 1`
        )
        .get(input.workspaceId, input.backend, input.backendSessionId, input.turnId) as
        | { origin: string | null; causalOrigin: string | null }
        | undefined;
      inputOrigin = sessionInput?.origin ?? null;
      causalOrigin = sessionInput?.causalOrigin ?? sessionInput?.origin ?? null;
    }

    const pending = this.pendingTurnMeta.get(input.pendingKey);
    let model = realModel(input.modelHint) ?? realModel(pending?.model);
    let reasoningEffort = input.effortHint ?? pending?.effort ?? null;
    let contextWindow = input.contextWindowHint;

    if (!model || !reasoningEffort) {
      const dim = this.db
        .prepare(
          `SELECT model, reasoning_effort AS reasoningEffort
           FROM monitoring_turn_dimensions
           WHERE workspace_id = ? AND backend_kind = ? AND thread_id = ? AND turn_id = ?
           LIMIT 1`
        )
        .get(input.workspaceId, input.backend, input.backendSessionId, input.turnId) as
        | { model: string | null; reasoningEffort: string | null }
        | undefined;
      model = model ?? realModel(dim?.model);
      reasoningEffort = reasoningEffort ?? dim?.reasoningEffort ?? null;
    }

    if (!model || !reasoningEffort || contextWindow === null) {
      const turnRow = this.db
        .prepare(
          `SELECT requested_model AS requestedModel,
                  requested_effort AS requestedEffort,
                  metadata_json AS metadataJson
           FROM conversation_turns
           WHERE workspace_id = ? AND backend_kind = ? AND backend_session_id = ? AND turn_id = ?
           LIMIT 1`
        )
        .get(input.workspaceId, input.backend, input.backendSessionId, input.turnId) as
        | { requestedModel: string | null; requestedEffort: string | null; metadataJson: string | null }
        | undefined;
      if (turnRow) {
        const meta = typeof turnRow.metadataJson === "string" ? parseJsonObject(turnRow.metadataJson) : null;
        model = model ?? realModel(pickString(meta, ["model", "contextModel"])) ?? realModel(turnRow.requestedModel);
        reasoningEffort = reasoningEffort ?? pickString(meta, ["effort"]) ?? turnRow.requestedEffort ?? null;
        contextWindow = contextWindow ?? positiveInt(meta?.contextWindowTokens);
      }
    }

    return {
      conversationId,
      projectId,
      botId,
      botRole,
      inputOrigin,
      causalOrigin,
      model,
      reasoningEffort,
      contextWindow
    };
  }

  ensureBackfilled(): { ran: boolean; processedEvents: number } {
    if (!this.hasAnalyticsTables()) {
      return { ran: false, processedEvents: 0 };
    }
    const existing = this.db
      .prepare("SELECT version FROM usage_analytics_backfill_state WHERE version = ?")
      .get(BACKFILL_VERSION) as { version: number } | undefined;
    if (existing) {
      return { ran: false, processedEvents: 0 };
    }

    return this.executeWithRetry(() => {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const inside = this.db
          .prepare("SELECT version FROM usage_analytics_backfill_state WHERE version = ?")
          .get(BACKFILL_VERSION) as { version: number } | undefined;
        if (inside) {
          this.db.exec("COMMIT");
          return { ran: false, processedEvents: 0 };
        }

        type BackfillEventRow = {
          backend: BackendKind;
          tableOrder: number;
          id: number;
          workspaceId: string;
          conversationId: string | null;
          threadId: string | null;
          turnId: string | null;
          eventType: string;
          payloadJson: string;
          createdAt: string;
          tsMs: number;
        };

        const collected: BackfillEventRow[] = [];

        const pushRows = (
          backend: BackendKind,
          tableOrder: number,
          rows: Array<Record<string, unknown>>
        ): void => {
          for (const row of rows) {
            const createdAt = String(row.createdAt ?? "");
            collected.push({
              backend,
              tableOrder,
              id: Number(row.id),
              workspaceId: String(row.workspaceId),
              conversationId: typeof row.conversationId === "string" ? row.conversationId : null,
              threadId: typeof row.threadId === "string" ? row.threadId : null,
              turnId: typeof row.turnId === "string" ? row.turnId : null,
              eventType: String(row.eventType),
              payloadJson: String(row.payloadJson),
              createdAt,
              tsMs: parseTimestampMs(createdAt) ?? 0
            });
          }
        };

        pushRows(
          "claude",
          0,
          this.db
            .prepare(
              `SELECT id, workspace_id AS workspaceId, conversation_id AS conversationId,
                      thread_id AS threadId, turn_id AS turnId, event_type AS eventType,
                      payload_json AS payloadJson, created_at AS createdAt
               FROM claude_backend_events
               WHERE event_type IN (
                 'backend.claude.turn_started',
                 'backend.claude.assistant_usage',
                 'backend.claude.model_windows',
                 'backend.claude.usage',
                 'backend.claude.work_item'
               )
               ORDER BY id ASC`
            )
            .all() as Array<Record<string, unknown>>
        );

        pushRows(
          "codex",
          1,
          this.db
            .prepare(
              `SELECT id, workspace_id AS workspaceId, conversation_id AS conversationId,
                      thread_id AS threadId, turn_id AS turnId, event_method AS eventType,
                      payload_json AS payloadJson, created_at AS createdAt
               FROM codex_backend_events
               WHERE event_method IN (
                 'turn/started',
                 'thread/tokenUsage/updated',
                 'item/started'
               )
               ORDER BY id ASC`
            )
            .all() as Array<Record<string, unknown>>
        );

        pushRows(
          "opencode",
          2,
          this.db
            .prepare(
              `SELECT id, workspace_id AS workspaceId, conversation_id AS conversationId,
                      thread_id AS threadId, turn_id AS turnId, event_type AS eventType,
                      payload_json AS payloadJson, created_at AS createdAt
               FROM opencode_backend_events
               WHERE event_type IN (
                 'backend.opencode.step_started',
                 'backend.opencode.step_ended',
                 'backend.opencode.usage',
                 'backend.opencode.model_window'
               )
               ORDER BY id ASC`
            )
            .all() as Array<Record<string, unknown>>
        );

        pushRows(
          "antigravity",
          3,
          this.db
            .prepare(
              `SELECT id, workspace_id AS workspaceId, conversation_id AS conversationId,
                      thread_id AS threadId, turn_id AS turnId, event_type AS eventType,
                      payload_json AS payloadJson, created_at AS createdAt
               FROM antigravity_backend_events
               WHERE event_type IN (
                 'turn/started',
                 'backend.antigravity.usage_update',
                 'backend.antigravity.token_usage',
                 'backend.antigravity.tool_call'
               )
               ORDER BY id ASC`
            )
            .all() as Array<Record<string, unknown>>
        );

        collected.sort((a, b) => {
          if (a.tsMs !== b.tsMs) {
            return a.tsMs - b.tsMs;
          }
          if (a.tableOrder !== b.tableOrder) {
            return a.tableOrder - b.tableOrder;
          }
          return a.id - b.id;
        });

        for (const event of collected) {
          this.recordBackendEvent({
            backend: event.backend,
            workspaceId: event.workspaceId,
            conversationId: event.conversationId,
            threadId: event.threadId,
            turnId: event.turnId,
            eventType: event.eventType,
            payloadJson: event.payloadJson,
            createdAt: event.createdAt
          });
        }

        this.db
          .prepare(
            `INSERT INTO usage_analytics_backfill_state (version, completed_at, processed_events)
             VALUES (?, ?, ?)`
          )
          .run(BACKFILL_VERSION, new Date().toISOString(), collected.length);

        this.db.exec("COMMIT");
        return { ran: true, processedEvents: collected.length };
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    }, "ensureUsageAnalyticsBackfilled");
  }

  private resolveWindow(query: UsageAnalyticsQuery, nowMs = Date.now()): UsageAnalyticsWindow {
    const range: UsageAnalyticsRange = query.range ?? "7d";
    const explicitFrom = query.from ? normalizeIsoTimestamp(query.from, nowMs) : null;
    const explicitTo = query.to ? normalizeIsoTimestamp(query.to, nowMs) : null;

    if (explicitFrom || explicitTo) {
      return {
        range,
        from: explicitFrom,
        to: explicitTo
      };
    }

    if (range === "all") {
      return { range, from: null, to: null };
    }

    return {
      range,
      from: new Date(nowMs - RANGE_DURATION_MS[range]).toISOString(),
      to: new Date(nowMs).toISOString()
    };
  }

  private queryJoinedLedgerRows(
    query: UsageAnalyticsQuery,
    window: UsageAnalyticsWindow,
    conversationIdFilter?: string,
    includeResumption = false
  ): JoinedLedgerRow[] {
    const workspaceId = query.workspaceId ?? "default";
    const where: string[] = ["l.workspace_id = ?"];
    const params: Array<string | number> = [workspaceId];

    if (window.from) {
      where.push("l.updated_at >= ?");
      params.push(window.from);
    }
    if (window.to) {
      where.push("l.updated_at <= ?");
      params.push(window.to);
    }
    if (query.backend) {
      where.push("l.backend_kind = ?");
      params.push(query.backend);
    }
    if (query.projectId) {
      where.push("COALESCE(cpb.project_id, l.project_id) = ?");
      params.push(query.projectId);
    }
    if (query.botId) {
      where.push("COALESCE(c.bot_id, l.bot_id) = ?");
      params.push(query.botId);
    }
    if (query.origin) {
      where.push("COALESCE(l.input_origin, l.causal_origin, 'unknown') = ?");
      params.push(query.origin);
    }
    if (conversationIdFilter) {
      where.push("l.conversation_id = ?");
      params.push(conversationIdFilter);
    }

    const sql = `
      SELECT
        l.*,
        ${includeResumption ? `CASE
          WHEN prev.turn_id IS NULL OR prev.updated_at > l.started_at THEN 'unknown'
          WHEN prev.backend_kind <> l.backend_kind THEN 'backend_change'
          WHEN prev.backend_session_id <> l.backend_session_id THEN 'new_session'
          WHEN prev.backend_kind = 'codex' AND EXISTS (
            SELECT 1 FROM codex_backend_events e WHERE e.workspace_id = prev.workspace_id
              AND e.thread_id = prev.backend_session_id AND e.turn_id = prev.turn_id
              AND (e.event_method = 'thread/compacted' OR (e.event_method = 'item/completed'
                AND CASE WHEN json_valid(e.payload_json) THEN json_extract(e.payload_json, '$.item.type') END = 'contextCompaction'))
          ) THEN 'after_compaction'
          WHEN prev.backend_kind = 'claude' AND EXISTS (
            SELECT 1 FROM claude_backend_events e WHERE e.workspace_id = prev.workspace_id
              AND e.thread_id = prev.backend_session_id AND e.turn_id = prev.turn_id
              AND e.event_type = 'backend.claude.compaction_completed'
          ) THEN 'after_compaction'
          WHEN prev.backend_kind = 'opencode' AND EXISTS (
            SELECT 1 FROM opencode_backend_events e WHERE e.workspace_id = prev.workspace_id
              AND e.thread_id = prev.backend_session_id AND e.turn_id = prev.turn_id
              AND e.event_type = 'backend.opencode.compaction_completed'
          ) THEN 'after_compaction'
          ELSE 'same_session' END` : "'unknown'"} AS resumption,
        c.title AS live_title,
        COALESCE(c.bot_id, l.bot_id) AS resolved_bot_id,
        COALESCE(c.bot_role, l.bot_role) AS resolved_bot_role,
        COALESCE(cpb.project_id, l.project_id) AS resolved_project_id,
        p.name AS live_project_name,
        b.slug AS live_bot_slug,
        b.name AS live_bot_name,
        b.status AS live_bot_status,
        b.is_leader AS live_bot_is_leader
      FROM usage_turn_ledger l
      ${includeResumption ? `LEFT JOIN usage_turn_ledger prev ON prev.rowid = (
        SELECT h.rowid FROM usage_turn_ledger h
        WHERE h.workspace_id = l.workspace_id AND h.conversation_id = l.conversation_id
          AND h.started_at < l.started_at
        ORDER BY h.started_at DESC, h.rowid DESC LIMIT 1
      )` : ""}
      LEFT JOIN conversations c
        ON c.workspace_id = l.workspace_id AND c.conversation_id = l.conversation_id
      LEFT JOIN conversation_project_bindings cpb
        ON cpb.workspace_id = l.workspace_id AND cpb.conversation_id = l.conversation_id
      LEFT JOIN projects p
        ON p.workspace_id = l.workspace_id AND p.id = COALESCE(cpb.project_id, l.project_id)
      LEFT JOIN bots b
        ON b.workspace_id = l.workspace_id AND b.id = COALESCE(c.bot_id, l.bot_id)
      WHERE ${where.join(" AND ")}
      ORDER BY l.started_at ASC, l.updated_at ASC, l.turn_id ASC
    `;

    return this.db.prepare(sql).all(...params) as unknown as JoinedLedgerRow[];
  }

  private buildThreadItem(conversationId: string, rows: readonly JoinedLedgerRow[]): ThreadUsageAnalyticsItem {
    const latest = rows[rows.length - 1]!;
    const backends = [...new Set(rows.map((row) => row.backend_kind))].sort();
    const models = [...new Set(rows.map((row) => row.model).filter((m): m is string => Boolean(m)))].sort();
    let lastActivityAt = rows[0]!.updated_at;
    for (const row of rows) {
      if (row.updated_at > lastActivityAt) {
        lastActivityAt = row.updated_at;
      }
    }
    const title = latest.live_title && latest.live_title.trim().length > 0 ? latest.live_title : conversationId;
    return {
      conversationId,
      title,
      projectId: latest.resolved_project_id ?? null,
      projectName: latest.live_project_name ?? null,
      botId: latest.resolved_bot_id ?? null,
      botSlug: latest.live_bot_slug ?? null,
      botName: latest.live_bot_name ?? null,
      botRole: latest.resolved_bot_role ?? null,
      backends,
      models,
      totals: aggregateTotals(rows, this.pricingProvider().tables),
      lastActivityAt
    };
  }

  private dashboardWindows(now: number): DashboardWindow[] {
    if (!this.hasQuotaHistoryTable()) return [];
    // The last observation of each window in the provider's latest account scope.
    const latest = this.db.prepare(`
      WITH samples AS (
        SELECT *, first_value(account_scope_id) OVER (
          PARTITION BY backend_kind ORDER BY observed_at DESC, id DESC
        ) AS active_scope,
        row_number() OVER (
          PARTITION BY backend_kind, account_scope_id, window_key ORDER BY observed_at DESC, id DESC
        ) AS rank
        FROM usage_quota_history WHERE observed_at <= ?
      )
      SELECT * FROM samples WHERE rank = 1 AND account_scope_id = active_scope
    `).all(new Date(now).toISOString()) as unknown as QuotaHistoryRow[];
    return latest.flatMap(row => {
      if (row.resets_at && Date.parse(row.resets_at) <= now) return [];
      if (!row.resets_at && now - Date.parse(row.observed_at) > (row.duration_minutes ?? 1440) * 60_000) return [];
      const backend = row.backend_kind;
      const pool = quotaPool(row);
      const duration = row.duration_minutes;
      const label = duration === 10080 ? (backend === "codex" ? "7d" : "Weekly")
        : duration === 300 ? "5h" : row.window_label;
      return [{
        id: backend + "/" + row.window_key, pool, name: poolName(pool) + " · " + label,
        durationMinutes: duration, resetsAt: row.resets_at, measuredUsedPercent: row.used_percent
      }];
    });
  }

  /** Weekly reset cycles of each subscription pool in its backend's latest account scope. */
  private dashboardQuotaPools(now: number): DashboardQuotaPool[] {
    if (!this.hasQuotaHistoryTable()) return [];
    const rows = this.db.prepare(`SELECT * FROM usage_quota_history
      WHERE observed_at >= ? AND observed_at <= ? ORDER BY observed_at ASC, id ASC`)
      .all(new Date(now - WEEKLY_CYCLE_LOOKBACK_MS).toISOString(), new Date(now).toISOString()) as unknown as QuotaHistoryRow[];
    const scopes = new Map(rows.map(row => [row.backend_kind, row.account_scope_id]));
    const pools = new Map<string, QuotaHistoryRow[]>();
    for (const row of rows) {
      if (row.account_scope_id !== scopes.get(row.backend_kind) || !isWeeklyWindow(row)) continue;
      const pool = quotaPool(row);
      const list = pools.get(pool);
      if (list) list.push(row);
      else pools.set(pool, [row]);
    }
    return Array.from(pools, ([pool, items]) => {
      // A pool follows one window: the most recently observed.
      const key = items[items.length - 1]!.window_key;
      const series = items.filter(row => row.window_key === key);
      return { pool, cycles: weeklyCycles(series, now).slice(-WEEKLY_CYCLE_LIMIT), capped: cappedIntervals(series) };
    });
  }

  getDashboard(query: Pick<UsageAnalyticsQuery, "workspaceId" | "range"> & { tzOffsetMinutes?: number } = {},
    target?: DashboardTarget) {
    this.ensureBackfilled();
    const now = Date.now();
    const window = this.resolveWindow(query, now);
    const windows = this.dashboardWindows(now);
    const quotaPools = this.dashboardQuotaPools(now);
    const earliest = Math.min(now,
      ...windows.flatMap(w => w.resetsAt && w.durationMinutes
        ? [Date.parse(w.resetsAt) - w.durationMinutes * 60_000] : []),
      ...quotaPools.flatMap(q => q.cycles.map(cycle => Date.parse(cycle.startedAt))));
    const from = window.from && earliest < Date.parse(window.from) ? new Date(earliest).toISOString() : window.from;
    const rows = this.queryJoinedLedgerRows(query, { ...window, from });
    const { tables } = this.pricingProvider();
    const facts = rows.filter(row => row.token_metrics_kind === "exact").map(row => {
      const model = realModel(row.model) ?? "Unknown";
      const bot = row.resolved_bot_id;
      const project = row.resolved_project_id;
      const thread = row.conversation_id;
      const inputTokens = (row.uncached_input_tokens ?? 0) + (row.cache_read_tokens ?? 0) +
        (row.cache_write_5m_tokens ?? 0) + (row.cache_write_1h_tokens ?? 0) + (row.cache_write_other_tokens ?? 0);
      const origin = row.input_origin;
      const originId: DashboardOriginId = origin === "human" || origin === "cron" || origin === "task" || origin === "goal"
        ? origin : "other";
      return {
        pool: usagePool(row.backend_kind, model), time: Date.parse(row.updated_at),
        cost: estimateRowCost(row, tables)?.totalUsd ?? null,
        tokens: inputTokens + (row.output_tokens ?? 0) +
          (row.backend_kind === "opencode" ? row.reasoning_tokens ?? 0 : 0),
        // The ledger holds one row per turn.
        turns: 1,
        botRole: bot ? row.resolved_bot_role : null,
        origin: originId,
        cacheReadTokens: row.cache_read_tokens ?? 0,
        inputTokens,
        peakContextPercent: row.peak_context_used !== null && row.context_window
          ? Math.round(Math.min(100, (row.peak_context_used / row.context_window) * 100) * 10) / 10 : null,
        model: { id: model, name: model },
        bot: { id: bot ?? "direct", name: row.live_bot_name || row.live_bot_slug || bot || "Direct", isBot: Boolean(bot) },
        project: { id: project ?? "unassigned", name: row.live_project_name || project || "Unassigned" },
        thread: { id: thread ?? "unassigned", name: row.live_title || thread || "Unassigned" }
      };
    });
    const tzOffsetMinutes = query.tzOffsetMinutes ?? 0;
    const dashboard: ReturnType<typeof buildDashboard> & { usage?: DashboardUsage } =
      buildDashboard(window, facts, windows, { target, quotaPools, tzOffsetMinutes });
    // Only the overview draws the series.
    if (!target && window.from && window.to) {
      dashboard.usage = dashboardUsage(rows, tables, window.from, window.to, tzOffsetMinutes);
    }
    return dashboard;
  }

  getSummary(query: UsageAnalyticsQuery = {}): UsageAnalyticsSummaryResponse {
    this.ensureBackfilled();
    const nowMs = Date.now();
    const window = this.resolveWindow(query, nowMs);
    const rows = this.queryJoinedLedgerRows(query, window, undefined, true);
    const resumed = new Map<ResumptionKind, UsageResumption>();
    for (const row of rows) {
      const group = resumed.get(row.resumption) ?? {
        kind: row.resumption, turns: 0, tokenTurns: 0, toolCalls: 0,
        uncachedInputTokens: null, cacheWriteTokens: null, over1hTurns: 0
      };
      group.turns++;
      group.toolCalls += row.tool_calls;
      if ((row.prev_turn_gap_sec ?? 0) > 3600) group.over1hTurns++;
      if (row.token_metrics_kind === "exact") {
        group.tokenTurns++;
        group.uncachedInputTokens = (group.uncachedInputTokens ?? 0) + (row.uncached_input_tokens ?? 0);
        group.cacheWriteTokens = (group.cacheWriteTokens ?? 0) + (row.cache_write_5m_tokens ?? 0)
          + (row.cache_write_1h_tokens ?? 0) + (row.cache_write_other_tokens ?? 0);
      }
      resumed.set(row.resumption, group);
    }
    const totals = aggregateTotals(rows, this.pricingProvider().tables);

    // Cache gap buckets (exact turns only so cache hit rate and avg cache write stay honest).
    const bucketRows = new Map<UsageCacheGapBucketKey, JoinedLedgerRow[]>(
      GAP_BUCKET_ORDER.map((bucket) => [bucket, []])
    );
    for (const row of rows) {
      if (row.token_metrics_kind !== "exact") {
        continue;
      }
      const key = classifyGapBucket(row.prev_turn_gap_sec);
      bucketRows.get(key)!.push(row);
    }

    const cacheGapBuckets: UsageCacheGapBucket[] = GAP_BUCKET_ORDER.map((bucket) => {
      const items = bucketRows.get(bucket)!;
      const agg = aggregateTotals(items, this.pricingProvider().tables);
      return {
        bucket,
        turns: agg.exactTokenTurns,
        uncachedInputTokens: agg.uncachedInputTokens,
        cacheReadTokens: agg.cacheReadTokens,
        cacheWriteTokens: agg.cacheWriteTokens,
        cacheWrite5mTokens: agg.cacheWrite5mTokens,
        cacheWrite1hTokens: agg.cacheWrite1hTokens,
        outputTokens: agg.outputTokens,
        cacheHitRate: agg.cacheHitRate,
        avgCacheWritePerTurn: agg.exactTokenTurns > 0 ? Math.round(agg.cacheWriteTokens / agg.exactTokenTurns) : null
      };
    });

    // Breakdown by backend
    const backendGroups = new Map<BackendKind, JoinedLedgerRow[]>();
    for (const row of rows) {
      const list = backendGroups.get(row.backend_kind) ?? [];
      list.push(row);
      backendGroups.set(row.backend_kind, list);
    }
    const byBackend: UsageBackendBreakdown[] = [...backendGroups.entries()]
      .map(([backend, groupRows]) => ({
        backend,
        totals: aggregateTotals(groupRows, this.pricingProvider().tables)
      }))
      .sort((a, b) => compareLoadDesc(a.totals, b.totals) || a.backend.localeCompare(b.backend));

    // Breakdown by origin
    const originGroups = new Map<string, JoinedLedgerRow[]>();
    for (const row of rows) {
      const origin = resolveOrigin(row);
      const list = originGroups.get(origin) ?? [];
      list.push(row);
      originGroups.set(origin, list);
    }
    const byOrigin: UsageOriginBreakdown[] = [...originGroups.entries()]
      .map(([origin, groupRows]) => ({
        origin,
        totals: aggregateTotals(groupRows, this.pricingProvider().tables)
      }))
      .sort((a, b) => compareLoadDesc(a.totals, b.totals) || a.origin.localeCompare(b.origin));

    // Breakdown by project
    const projectGroups = new Map<string, { projectId: string | null; projectName: string; rows: JoinedLedgerRow[] }>();
    for (const row of rows) {
      const key = row.resolved_project_id ?? "__unassigned__";
      const existing = projectGroups.get(key);
      if (existing) {
        existing.rows.push(row);
        if (!existing.projectName && row.live_project_name) {
          existing.projectName = row.live_project_name;
        }
      } else {
        projectGroups.set(key, {
          projectId: row.resolved_project_id ?? null,
          projectName: row.live_project_name ?? (row.resolved_project_id ?? "Unassigned"),
          rows: [row]
        });
      }
    }
    const byProject: UsageProjectBreakdown[] = [...projectGroups.values()]
      .map((group) => ({
        projectId: group.projectId,
        projectName: group.projectName,
        totals: aggregateTotals(group.rows, this.pricingProvider().tables)
      }))
      .sort((a, b) => compareLoadDesc(a.totals, b.totals) || a.projectName.localeCompare(b.projectName));

    // Breakdown by model
    const modelGroups = new Map<string, { backend: BackendKind; model: string | null; rows: JoinedLedgerRow[] }>();
    for (const row of rows) {
      const normalizedModel = row.model?.trim() ? row.model.trim() : null;
      const key = `${row.backend_kind}::${normalizedModel ?? ""}`;
      const existing = modelGroups.get(key);
      if (existing) {
        existing.rows.push(row);
      } else {
        modelGroups.set(key, {
          backend: row.backend_kind,
          model: normalizedModel,
          rows: [row]
        });
      }
    }
    const byModel: UsageModelBreakdown[] = [...modelGroups.values()]
      .map((group) => {
        const agg = aggregateTotals(group.rows, this.pricingProvider().tables);
        return {
          backend: group.backend,
          model: group.model,
          priced: agg.pricedTurns > 0,
          totals: agg
        };
      })
      .sort(
        (a, b) =>
          compareCostOrLoadDesc(a.totals, b.totals) ||
          a.backend.localeCompare(b.backend) ||
          (a.model ?? "").localeCompare(b.model ?? "")
      );

    // MECE attribution: Bots (Home + Work combined) / non-Bot Projects / non-Bot Unassigned
    const attributionGroups = new Map<
      string,
      {
        kind: UsageAttributionKind;
        id: string | null;
        label: string;
        slug: string | null;
        conversations: Set<string>;
        backends: Set<BackendKind>;
        rows: JoinedLedgerRow[];
      }
    >();
    for (const row of rows) {
      let key: string;
      let kind: UsageAttributionKind;
      let id: string | null;
      let label: string;
      let slug: string | null = null;
      if (row.resolved_bot_id) {
        kind = "bot";
        id = row.resolved_bot_id;
        slug = row.live_bot_slug ?? null;
        label = row.live_bot_name ?? row.live_bot_slug ?? row.resolved_bot_id;
        key = `bot:${id}`;
      } else if (row.resolved_project_id) {
        kind = "project";
        id = row.resolved_project_id;
        label = row.live_project_name ?? row.resolved_project_id;
        key = `project:${id}`;
      } else {
        kind = "unassigned";
        id = null;
        label = "No project";
        key = "unassigned";
      }
      let existing = attributionGroups.get(key);
      if (!existing) {
        existing = {
          kind,
          id,
          label,
          slug,
          conversations: new Set<string>(),
          backends: new Set<BackendKind>(),
          rows: []
        };
        attributionGroups.set(key, existing);
      }
      if (row.conversation_id) existing.conversations.add(row.conversation_id);
      existing.backends.add(row.backend_kind);
      existing.rows.push(row);
    }
    const attribution: UsageAttributionItem[] = [...attributionGroups.values()]
      .map((group) => ({
        kind: group.kind,
        id: group.id,
        label: group.label,
        slug: group.slug,
        threadCount: group.conversations.size,
        backends: [...group.backends].sort(),
        totals: aggregateTotals(group.rows, this.pricingProvider().tables)
      }))
      .sort((a, b) => compareCostOrLoadDesc(a.totals, b.totals) || a.label.localeCompare(b.label));

    // Daily trend points (aggregate + per-backend breakdown)
    const dailyGroups = new Map<string, JoinedLedgerRow[]>();
    const dailyBackendGroups = new Map<string, { date: string; backend: BackendKind; rows: JoinedLedgerRow[] }>();
    for (const row of rows) {
      const date = row.updated_at.slice(0, 10);
      const list = dailyGroups.get(date) ?? [];
      list.push(row);
      dailyGroups.set(date, list);

      const dbKey = `${date}::${row.backend_kind}`;
      const existing = dailyBackendGroups.get(dbKey);
      if (existing) {
        existing.rows.push(row);
      } else {
        dailyBackendGroups.set(dbKey, { date, backend: row.backend_kind, rows: [row] });
      }
    }
    const daily: UsageDailyPoint[] = [...dailyGroups.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, dayRows]) => {
        const agg = aggregateTotals(dayRows, this.pricingProvider().tables);
        return {
          date,
          turns: agg.turns,
          exactTokenTurns: agg.exactTokenTurns,
          contextOnlyTurns: agg.contextOnlyTurns,
          pricedTurns: agg.pricedTurns,
          unpricedModelTurns: agg.unpricedModelTurns,
          estimatedUsd: agg.estimatedUsd,
          uncachedInputTokens: agg.uncachedInputTokens,
          cacheReadTokens: agg.cacheReadTokens,
          cacheWriteTokens: agg.cacheWriteTokens,
          outputTokens: agg.outputTokens,
          weightedTokens: agg.weightedTokens ?? 0,
          sumStepContext: agg.sumStepContext
        };
      });

    const dailyByBackend: UsageDailyBackendPoint[] = [...dailyBackendGroups.values()]
      .sort((a, b) => a.date.localeCompare(b.date) || a.backend.localeCompare(b.backend))
      .map(({ date, backend, rows: groupRows }) => {
        const agg = aggregateTotals(groupRows, this.pricingProvider().tables);
        return {
          date,
          backend,
          turns: agg.turns,
          exactTokenTurns: agg.exactTokenTurns,
          contextOnlyTurns: agg.contextOnlyTurns,
          pricedTurns: agg.pricedTurns,
          unpricedModelTurns: agg.unpricedModelTurns,
          estimatedUsd: agg.estimatedUsd,
          uncachedInputTokens: agg.uncachedInputTokens,
          cacheReadTokens: agg.cacheReadTokens,
          cacheWriteTokens: agg.cacheWriteTokens,
          outputTokens: agg.outputTokens,
          weightedTokens: agg.weightedTokens ?? 0,
          sumStepContext: agg.sumStepContext
        };
      });

    const quotaHistory = this.getQuotaHistory(window, query.backend, query.workspaceId);

    return {
      generatedAt: new Date(nowMs).toISOString(),
      window,
      pricingVersion: this.pricingProvider().version,
      pricingSource: this.pricingProvider().source,
      recovery: usageRecovery(this.db, query, window),
      resumption: [...resumed.values()],
      pricingNote: USAGE_PRICING_NOTE,
      totals,
      cacheGapBuckets,
      byBackend,
      byOrigin,
      byProject,
      byModel,
      attribution,
      daily,
      dailyByBackend,
      quotaHistory,
      insights: []
    };
  }

  listBots(query: UsageAnalyticsQuery = {}): BotUsageAnalyticsResponse {
    this.ensureBackfilled();
    const nowMs = Date.now();
    const window = this.resolveWindow(query, nowMs);
    const workspaceId = query.workspaceId ?? "default";
    const rows = this.queryJoinedLedgerRows(query, window);

    const rowsByBot = new Map<string, JoinedLedgerRow[]>();
    for (const row of rows) {
      if (!row.resolved_bot_id) {
        continue;
      }
      const list = rowsByBot.get(row.resolved_bot_id) ?? [];
      list.push(row);
      rowsByBot.set(row.resolved_bot_id, list);
    }

    // Load bot metadata for this workspace
    const botWhere: string[] = ["workspace_id = ?"];
    const botParams: Array<string> = [workspaceId];
    if (query.botId) {
      botWhere.push("id = ?");
      botParams.push(query.botId);
    }
    const botMetaRows = this.db
      .prepare(
        `SELECT id, slug, name, status, is_leader AS isLeader
         FROM bots
         WHERE ${botWhere.join(" AND ")}`
      )
      .all(...botParams) as Array<{
      id: string;
      slug: string;
      name: string;
      status: string;
      isLeader: number;
    }>;

    const botMetaMap = new Map(botMetaRows.map((bot) => [bot.id, bot]));
    const hasTurnLevelFilter = Boolean(query.backend || query.projectId || query.origin);

    const candidateBotIds = new Set<string>();
    for (const botId of rowsByBot.keys()) {
      candidateBotIds.add(botId);
    }
    if (!hasTurnLevelFilter) {
      for (const bot of botMetaRows) {
        if (bot.status !== "deleted") {
          candidateBotIds.add(bot.id);
        }
      }
    }

    // Query wake counts in the same time window
    const wakeCounts = new Map<string, number>();
    if (candidateBotIds.size > 0) {
      const wakeWhere: string[] = [
        `bot_id IN (${[...candidateBotIds].map(() => "?").join(", ")})`
      ];
      const wakeParams: Array<string> = [...candidateBotIds];
      if (window.from) {
        wakeWhere.push("julianday(created_at) >= julianday(?)");
        wakeParams.push(window.from);
      }
      if (window.to) {
        wakeWhere.push("julianday(created_at) <= julianday(?)");
        wakeParams.push(window.to);
      }
      const wakeRows = this.db
        .prepare(
          `SELECT bot_id AS botId, COUNT(*) AS wakeCount
           FROM bot_wakes
           WHERE ${wakeWhere.join(" AND ")}
           GROUP BY bot_id`
        )
        .all(...wakeParams) as Array<{ botId: string; wakeCount: number }>;
      for (const row of wakeRows) {
        wakeCounts.set(row.botId, Number(row.wakeCount));
      }
    }

    const items: BotUsageAnalyticsItem[] = [...candidateBotIds].map((botId) => {
      const meta = botMetaMap.get(botId);
      const botLedgerRows = rowsByBot.get(botId) ?? [];
      const homeRows = botLedgerRows.filter((row) => row.resolved_bot_role === "home");
      const workRows = botLedgerRows.filter((row) => row.resolved_bot_role === "work");

      const threadsMap = new Map<string, JoinedLedgerRow[]>();
      for (const row of botLedgerRows) {
        if (!row.conversation_id) {
          continue;
        }
        const list = threadsMap.get(row.conversation_id) ?? [];
        list.push(row);
        threadsMap.set(row.conversation_id, list);
      }

      const threads: BotThreadUsageSummary[] = [...threadsMap.entries()]
        .map(([conversationId, threadRows]) => {
          const latest = threadRows[threadRows.length - 1]!;
          const backends = [...new Set(threadRows.map((row) => row.backend_kind))].sort();
          let lastActivityAt = threadRows[0]!.updated_at;
          for (const row of threadRows) {
            if (row.updated_at > lastActivityAt) {
              lastActivityAt = row.updated_at;
            }
          }
          const title =
            latest.live_title && latest.live_title.trim().length > 0 ? latest.live_title : conversationId;
          return {
            conversationId,
            title,
            botRole: latest.resolved_bot_role ?? null,
            backends,
            totals: aggregateTotals(threadRows, this.pricingProvider().tables),
            lastActivityAt
          };
        })
        .sort(
          (a, b) =>
            compareLoadDesc(a.totals, b.totals) ||
            b.lastActivityAt.localeCompare(a.lastActivityAt) ||
            a.conversationId.localeCompare(b.conversationId)
        );

      return {
        botId,
        slug: meta?.slug ?? botId,
        name: meta?.name ?? botId,
        status: meta?.status ?? "deleted",
        isLeader: Boolean(meta?.isLeader),
        wakeCount: wakeCounts.get(botId) ?? 0,
        totals: aggregateTotals(botLedgerRows, this.pricingProvider().tables),
        home: aggregateTotals(homeRows, this.pricingProvider().tables),
        work: aggregateTotals(workRows, this.pricingProvider().tables),
        threads
      };
    });

    items.sort(
      (a, b) =>
        compareLoadDesc(a.totals, b.totals) ||
        b.wakeCount - a.wakeCount ||
        a.name.localeCompare(b.name)
    );

    return {
      generatedAt: new Date(nowMs).toISOString(),
      window,
      items
    };
  }

  listThreads(query: ThreadUsageAnalyticsQuery = {}): ThreadUsageAnalyticsListResponse {
    this.ensureBackfilled();
    const nowMs = Date.now();
    const window = this.resolveWindow(query, nowMs);
    const sort: UsageAnalyticsThreadSort = query.sort ?? "weighted";
    const limit = Math.max(1, Math.min(query.limit ?? 50, 200));
    const rows = this.queryJoinedLedgerRows(query, window);

    const byConversation = new Map<string, JoinedLedgerRow[]>();
    for (const row of rows) {
      if (!row.conversation_id) {
        continue;
      }
      const list = byConversation.get(row.conversation_id) ?? [];
      list.push(row);
      byConversation.set(row.conversation_id, list);
    }

    const items = [...byConversation.entries()].map(([conversationId, groupRows]) =>
      this.buildThreadItem(conversationId, groupRows)
    );

    items.sort((a, b) => {
      switch (sort) {
        case "cost":
          return (
            compareCostOrLoadDesc(a.totals, b.totals) ||
            b.lastActivityAt.localeCompare(a.lastActivityAt) ||
            a.conversationId.localeCompare(b.conversationId)
          );
        case "weighted":
          return (
            compareLoadDesc(a.totals, b.totals) ||
            b.lastActivityAt.localeCompare(a.lastActivityAt) ||
            a.conversationId.localeCompare(b.conversationId)
          );
        case "cache_write":
          return (
            b.totals.cacheWriteTokens - a.totals.cacheWriteTokens ||
            compareLoadDesc(a.totals, b.totals) ||
            b.lastActivityAt.localeCompare(a.lastActivityAt)
          );
        case "cache_read":
          return (
            b.totals.cacheReadTokens - a.totals.cacheReadTokens ||
            compareLoadDesc(a.totals, b.totals) ||
            b.lastActivityAt.localeCompare(a.lastActivityAt)
          );
        case "context_load":
          return (
            b.totals.sumStepContext - a.totals.sumStepContext ||
            (b.totals.peakContextUsed ?? -1) - (a.totals.peakContextUsed ?? -1) ||
            compareLoadDesc(a.totals, b.totals) ||
            b.lastActivityAt.localeCompare(a.lastActivityAt)
          );
        case "turns":
          return (
            b.totals.turns - a.totals.turns ||
            compareLoadDesc(a.totals, b.totals) ||
            b.lastActivityAt.localeCompare(a.lastActivityAt)
          );
        case "recent":
          return (
            b.lastActivityAt.localeCompare(a.lastActivityAt) ||
            compareLoadDesc(a.totals, b.totals) ||
            a.conversationId.localeCompare(b.conversationId)
          );
      }
    });

    return {
      generatedAt: new Date(nowMs).toISOString(),
      window,
      sort,
      totalCount: items.length,
      items: items.slice(0, limit)
    };
  }

  getThreadDetail(
    conversationId: string,
    query: UsageAnalyticsQuery = {}
  ): ThreadUsageAnalyticsDetailResponse {
    this.ensureBackfilled();
    const nowMs = Date.now();
    const window = this.resolveWindow(query, nowMs);
    const workspaceId = query.workspaceId ?? "default";
    const rows = this.queryJoinedLedgerRows(query, window, conversationId, true);

    const turns: ThreadUsageTurnItem[] = rows.map((row) => {
      const isExact = row.token_metrics_kind === "exact";
      const uncached = isExact ? (row.uncached_input_tokens ?? 0) : null;
      const cacheRead = isExact ? (row.cache_read_tokens ?? 0) : null;
      const cw5m = isExact ? (row.cache_write_5m_tokens ?? 0) : null;
      const cw1h = isExact ? (row.cache_write_1h_tokens ?? 0) : null;
      const cwOther = isExact ? (row.cache_write_other_tokens ?? 0) : null;
      const cacheWrite = isExact ? (cw5m! + cw1h! + cwOther!) : null;
      const output = isExact ? (row.output_tokens ?? 0) : null;
      const reasoning = isExact ? (row.reasoning_tokens ?? 0) : null;
      const weighted = isExact ? (row.weighted_tokens ?? 0) : null;
      const cacheHitRate = isExact
        ? computeCacheHitRate({
            uncachedInputTokens: uncached!,
            cacheReadTokens: cacheRead!,
            cacheWriteTokens: cacheWrite!
          })
        : null;
      const cost = estimateRowCost(row, this.pricingProvider().tables);
      const pricingStatus: UsageTurnPricingStatus = !isExact
        ? "context_only"
        : cost
          ? "priced"
          : "unpriced_model";

      return {
        backend: row.backend_kind,
        backendSessionId: row.backend_session_id,
        turnId: row.turn_id,
        model: row.model,
        reasoningEffort: row.reasoning_effort,
        inputOrigin: row.input_origin,
        causalOrigin: row.causal_origin,
        startedAt: row.started_at,
        updatedAt: row.updated_at,
        prevTurnGapSec: row.prev_turn_gap_sec,
        resumption: row.resumption,
        usageUncertain: !!row.usage_uncertain,
        resultCount: row.claude_results_json ? JSON.parse(row.claude_results_json).length : null,
        tokenMetricsKind: row.token_metrics_kind,
        pricingStatus,
        estimatedUsd: cost ? cost.totalUsd : null,
        uncachedInputTokens: uncached,
        cacheReadTokens: cacheRead,
        cacheWriteTokens: cacheWrite,
        cacheWrite5mTokens: cw5m,
        cacheWrite1hTokens: cw1h,
        cacheWriteOtherTokens: cwOther,
        outputTokens: output,
        reasoningTokens: reasoning,
        weightedTokens: weighted,
        cacheHitRate,
        stepCount: row.step_count,
        peakContextUsed: row.peak_context_used,
        contextWindow: row.context_window,
        sumStepContext: row.sum_step_context,
        toolCalls: row.tool_calls
      };
    });

    let thread: ThreadUsageAnalyticsItem | null = null;
    if (rows.length > 0) {
      thread = this.buildThreadItem(conversationId, rows);
    } else {
      const conv = this.db
        .prepare(
          `SELECT
             c.conversation_id AS conversationId,
             c.title AS title,
             c.updated_at AS updatedAt,
             c.bot_id AS botId,
             c.bot_role AS botRole,
             cpb.project_id AS projectId,
             p.name AS projectName,
             b.slug AS botSlug,
             b.name AS botName
           FROM conversations c
           LEFT JOIN conversation_project_bindings cpb
             ON cpb.workspace_id = c.workspace_id AND cpb.conversation_id = c.conversation_id
           LEFT JOIN projects p
             ON p.workspace_id = c.workspace_id AND p.id = cpb.project_id
           LEFT JOIN bots b
             ON b.workspace_id = c.workspace_id AND b.id = c.bot_id
           WHERE c.workspace_id = ? AND c.conversation_id = ?`
        )
        .get(workspaceId, conversationId) as
        | {
            conversationId: string;
            title: string | null;
            updatedAt: string;
            botId: string | null;
            botRole: "home" | "work" | null;
            projectId: string | null;
            projectName: string | null;
            botSlug: string | null;
            botName: string | null;
          }
        | undefined;
      if (conv) {
        thread = {
          conversationId: conv.conversationId,
          title: conv.title && conv.title.trim().length > 0 ? conv.title : conv.conversationId,
          projectId: conv.projectId ?? null,
          projectName: conv.projectName ?? null,
          botId: conv.botId ?? null,
          botSlug: conv.botSlug ?? null,
          botName: conv.botName ?? null,
          botRole: conv.botRole ?? null,
          backends: [],
          models: [],
          totals: createEmptyTotals(),
          lastActivityAt: normalizeIsoTimestamp(conv.updatedAt, nowMs)
        };
      }
    }

    return {
      generatedAt: new Date(nowMs).toISOString(),
      window,
      thread,
      turns
    };
  }
}
