import type { AccountRateLimitsResponse } from "../backends/contract.js";
import { antigravityBucketPool, antigravityModelPool, antigravityQuotaGroupId } from "../backends/quota-groups.js";
import type { AntigravityUsage } from "../backends/usage-readers.js";

export const DEFAULT_GOAL_MIN_USAGE_REMAINING_PERCENT = 10;

export type GoalUsageBoundary = { resetAt: number; limitId: string | null };
export type GoalUsageDecision =
  | { allowed: true; boundary: GoalUsageBoundary }
  | { allowed: false; reason: string };

type AntigravityGoalUsageDecision = GoalUsageDecision | { allowed: true; boundary: null };

/** Native quota groups are separate; only compare the pool used by the selected model. */
export function checkAntigravityGoalUsage(input: {
  usage: AntigravityUsage;
  model: string | null;
  minimumRemainingPercent: number;
  boundary?: GoalUsageBoundary;
  nowSeconds: number;
}): AntigravityGoalUsageDecision {
  const prefix = antigravityModelPool(input.model);
  if (!prefix) return { allowed: false, reason: "Antigravity model quota group is unknown" };
  const limitId = antigravityQuotaGroupId(prefix);
  const { boundary, nowSeconds } = input;
  if (boundary && boundary.limitId !== limitId) {
    return { allowed: false, reason: "Antigravity quota group changed; explicit resume required" };
  }
  if (boundary && nowSeconds >= boundary.resetAt) {
    return { allowed: false, reason: "Antigravity quota reset deadline reached; explicit resume required" };
  }
  const group = input.usage.groups.find(group => group.buckets.some(bucket => antigravityBucketPool(bucket.id) === prefix));
  const windows = group?.buckets.filter(bucket => antigravityBucketPool(bucket.id) === prefix && !bucket.disabled) ?? [];
  if (!windows.length || windows.some(window => !Number.isFinite(window.remainingFraction) || window.remainingFraction < 0 || window.remainingFraction > 1)) {
    return { allowed: false, reason: "Antigravity quota windows are unavailable or invalid" };
  }
  const remaining = Math.min(...windows.map(window => window.remainingFraction * 100));
  if (remaining <= input.minimumRemainingPercent) {
    return { allowed: false, reason: `Antigravity usage remaining ${remaining}% is at or below the ${input.minimumRemainingPercent}% threshold` };
  }
  const resetTimes: number[] = [];
  for (const window of windows) {
    // Before the first use of a full quota window, the native CLI reports no reset.
    if (window.resetsAt === null && window.remainingFraction === 1) continue;
    const reset = Date.parse(window.resetsAt ?? "") / 1000;
    if (!Number.isFinite(reset) || reset <= nowSeconds) {
      return { allowed: false, reason: "Antigravity quota reset deadline is unavailable or stale" };
    }
    resetTimes.push(reset);
  }
  const resetAt = Math.min(boundary?.resetAt ?? Infinity, ...resetTimes);
  return { allowed: true, boundary: Number.isFinite(resetAt) ? { resetAt, limitId } : null };
}

export function checkGoalUsage(input: {
  usage: AccountRateLimitsResponse;
  minimumRemainingPercent: number;
  boundary?: GoalUsageBoundary;
  nowSeconds: number;
}): GoalUsageDecision {
  const { boundary, usage, nowSeconds } = input;
  if (boundary && nowSeconds >= boundary.resetAt) {
    return { allowed: false, reason: "Codex quota reset deadline reached; explicit resume required" };
  }
  const snapshot = boundary?.limitId && usage.rateLimitsByLimitId
    ? usage.rateLimitsByLimitId[boundary.limitId]
    : usage.rateLimits;
  if (!snapshot || (boundary?.limitId && snapshot.limitId !== boundary.limitId)) {
    return { allowed: false, reason: "Codex monitored quota bucket is unavailable or changed" };
  }
  const windows = [snapshot.primary, snapshot.secondary].filter(window => window !== null);
  if (!windows.length || windows.some(window => !Number.isFinite(window.usedPercent) || window.usedPercent < 0 || window.usedPercent > 100)) {
    return { allowed: false, reason: "Codex quota windows are unavailable or invalid" };
  }
  const remaining = Math.min(...windows.map(window => 100 - window.usedPercent));
  if (remaining <= input.minimumRemainingPercent) {
    return { allowed: false, reason: `Codex usage remaining ${remaining}% is at or below the ${input.minimumRemainingPercent}% threshold` };
  }
  if (boundary) return { allowed: true, boundary };
  if (windows.some(window => window.resetsAt === null || !Number.isFinite(window.resetsAt) || window.resetsAt <= nowSeconds)) {
    return { allowed: false, reason: "Codex quota reset deadline is unavailable or stale" };
  }
  return {
    allowed: true,
    boundary: { resetAt: Math.min(...windows.map(window => window.resetsAt!)), limitId: snapshot.limitId ?? null }
  };
}
