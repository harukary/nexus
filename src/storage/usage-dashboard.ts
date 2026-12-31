import { roundUsd } from "./usage-pricing.js";
import type { UsageAnalyticsWindow } from "./usage-analytics-repository.js";

export type Dimension = "bot" | "project" | "thread" | "model";
export interface DashboardTarget { kind: Dimension | "quota"; id: string }
interface Identity { id: string; name: string }
export interface DashboardFact extends Record<Dimension, Identity> {
  pool: string;
  time: number;
  tokens: number;
  cost: number | null;
}
export interface DashboardWindow extends Identity {
  pool: string;
  durationMinutes: number | null;
  resetsAt: string | null;
  measuredUsedPercent: number;
}

const names = new Map([
  ["claude", "Claude"], ["antigravity:gemini", "Gemini"], ["codex", "Codex"],
  ["antigravity:3p", "Claude/GPT"], ["other", "Other"]
]);

export function poolName(pool: string) {
  return names.get(pool) ?? pool;
}

function group(rows: DashboardFact[], key: (row: DashboardFact) => string) {
  const result = new Map<string, DashboardFact[]>();
  for (const row of rows) {
    const id = key(row);
    const bucket = result.get(id);
    if (bucket) bucket.push(row);
    else result.set(id, [row]);
  }
  return result;
}

const tokens = (rows: DashboardFact[]) => rows.reduce((n, row) => n + row.tokens, 0);
function cost(rows: DashboardFact[]) {
  if (rows.length && !rows.some(row => row.cost !== null)) return null;
  return roundUsd(rows.reduce((n, row) => n + (row.cost ?? 0), 0));
}

function metrics(rows: DashboardFact[], current: DashboardFact[], denominator: number) {
  return {
    tokens: tokens(rows), apiEquivalentCostUsd: cost(rows),
    sharePercent: denominator ? 100 * tokens(current) / denominator : null
  };
}

function rank(rows: DashboardFact[], dimension: Dimension, current: DashboardFact[], denominator: number) {
  const slices = group(current, row => row[dimension].id);
  return Array.from(group(rows, row => row[dimension].id), ([id, items]) => ({
    ...items[0]![dimension],
    ...metrics(items, slices.get(id) ?? [], denominator),
    models: dimension === "model" ? [] : [...new Set(items.map(item => item.model.name))].slice(0, 3)
  })).sort((a, b) => (b.apiEquivalentCostUsd ?? -1) - (a.apiEquivalentCostUsd ?? -1) || b.tokens - a.tokens);
}

function breakdown(rows: DashboardFact[], current: DashboardFact[] = [], denominator = 0) {
  return {
    bot: rank(rows, "bot", current, denominator),
    project: rank(rows, "project", current, denominator),
    thread: rank(rows, "thread", current, denominator),
    model: rank(rows, "model", current, denominator)
  };
}

/** Amounts follow the selected range. Shares always use the entire current reset period. */
export function buildDashboard(window: UsageAnalyticsWindow, facts: DashboardFact[], windows: DashboardWindow[],
  target?: DashboardTarget) {
  const tracked = new Set(windows.map(w => w.pool));
  const rows = facts.map(row => tracked.has(row.pool) ? row : { ...row, pool: "other" });
  const from = window.from ? Date.parse(window.from) : -Infinity;
  const to = window.to ? Date.parse(window.to) : Infinity;
  const periods = windows.map(w => {
    const end = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
    const start = w.durationMinutes ? end - w.durationMinutes * 60_000 : NaN;
    const current = rows.filter(row => row.pool === w.pool && row.time >= start && row.time < end);
    return { w, current, denominator: tokens(current) };
  });
  const quotas = periods.map(({ w, current }) => ({
    ...w, tokens: tokens(current), apiEquivalentCostUsd: w.resetsAt && w.durationMinutes ? cost(current) : null
  }));
  const quota = target?.kind === "quota" ? periods.find(p => p.w.id === target.id) : undefined;
  const matches = (row: DashboardFact) => !target || target.kind === "quota" || row[target.kind].id === target.id;
  const selected = target?.kind === "quota" ? quota?.current ?? []
    : rows.filter(row => row.time >= from && row.time <= to && matches(row));
  const pools = Array.from(group(selected, row => row.pool), ([pool, items]) => {
    // A weekly and a short window may overlap. Assign each range dollar only once.
    const period = quota ?? periods.filter(p => p.w.pool === pool)
      .sort((a, b) => (b.w.durationMinutes ?? 0) - (a.w.durationMinutes ?? 0))[0];
    const current = period?.current.filter(matches) ?? [];
    const denominator = period?.denominator ?? 0;
    return {
      id: pool, name: poolName(pool), quota: period?.w ?? null,
      ...metrics(items, current, denominator),
      ...(target && !quota ? { breakdown: breakdown(items, current, denominator) } : {})
    };
  });
  return {
    view: "dashboard" as const, window, quotas, pools,
    apiEquivalentCostUsd: cost(selected),
    breakdown: breakdown(selected, quota?.current, quota?.denominator)
  };
}
