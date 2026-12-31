import { roundUsd } from "./usage-pricing.js";
import type { UsageAnalyticsWindow } from "./usage-analytics-repository.js";

export type Dimension = "bot" | "project" | "thread" | "model";
export interface DashboardTarget { kind: Dimension | "quota"; id: string }
interface Identity { id: string; name: string }
export type DashboardOriginId = "human" | "cron" | "task" | "goal" | "other";
export interface DashboardFact extends Record<Exclude<Dimension, "bot">, Identity> {
  bot: Identity & { isBot: boolean };
  pool: string;
  time: number;
  tokens: number;
  cost: number | null;
  turns: number;
  botRole: "home" | "work" | null;
  origin: DashboardOriginId;
  cacheReadTokens: number;
  inputTokens: number;
  peakContextPercent: number | null;
}
export interface DashboardWindow extends Identity {
  pool: string;
  durationMinutes: number | null;
  resetsAt: string | null;
  measuredUsedPercent: number;
}
export interface DashboardUsageAmounts {
  turns: number;
  /** Turns without token counters. They are in neither the token counts nor the amount. */
  unmeasuredTurns: number;
  /** Measured turns without a price, missing from the amount. */
  unpricedTurns: number;
  /** Null when there were turns but none could be priced. */
  apiEquivalentCostUsd: number | null;
  /** Null when there were turns but none had token counters. */
  tokens: {
    cachedInput: number;
    uncachedInput: number;
    output: number;
    /** Null when no measured turn could report cache writes. */
    cacheWrite: number | null;
    cacheWriteUnknownTurns: number;
  } | null;
}
export interface DashboardUsage {
  total: DashboardUsageAmounts;
  daily: Array<DashboardUsageAmounts & { date: string }>;
}
/** One inferred Weekly reset cycle, before ledger amounts are attached. */
export interface DashboardQuotaCycle {
  startedAt: string;
  endedAt: string;
  usedPercent: number;
  wastedPercent: number | null;
  stalledMinutes: number;
  approximate: boolean;
  inProgress: boolean;
}
export interface DashboardQuotaPool {
  pool: string;
  cycles: DashboardQuotaCycle[];
  /** Observed at-cap intervals across the whole lookback, as epoch milliseconds. */
  capped: Array<[number, number]>;
}

const names = new Map([
  ["claude", "Claude"], ["antigravity:gemini", "Gemini"], ["codex", "Codex"],
  ["antigravity:3p", "Claude/GPT"], ["other", "Other"]
]);
const poolOrder = ["claude", "codex", "antigravity:gemini", "antigravity:3p"];
const origins: Array<[DashboardOriginId, string]> =
  [["human", "Human"], ["cron", "Cron"], ["task", "Task"], ["goal", "Goal"], ["other", "Other"]];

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

const round1 = (n: number) => Math.round(n * 10) / 10;
const tokens = (rows: DashboardFact[]) => rows.reduce((n, row) => n + row.tokens, 0);
const turns = (rows: DashboardFact[]) => rows.reduce((n, row) => n + row.turns, 0);
function cost(rows: DashboardFact[]) {
  if (rows.length && !rows.some(row => row.cost !== null)) return null;
  return roundUsd(rows.reduce((n, row) => n + (row.cost ?? 0), 0));
}
const perUnit = (amount: number | null, count: number) =>
  amount !== null && count > 0 ? roundUsd(amount / count) : null;
function cacheHit(rows: DashboardFact[]) {
  const input = rows.reduce((n, row) => n + row.inputTokens, 0);
  return input ? round1(100 * rows.reduce((n, row) => n + row.cacheReadTokens, 0) / input) : null;
}
const mean = (values: number[]) =>
  values.length ? round1(values.reduce((n, value) => n + value, 0) / values.length) : null;

/** API equivalent share where both sides are priced, otherwise token share. */
function share(mine: DashboardFact[], all: DashboardFact[]) {
  const total = cost(all);
  const own = cost(mine);
  if (total && own !== null) return 100 * own / total;
  const denominator = tokens(all);
  return denominator ? 100 * tokens(mine) / denominator : null;
}

type Periods = Map<string, DashboardFact[]>;

/** Each share is measured against its own pool's current reset period. Pools are never added together. */
function poolSharer(periods: Periods, key: (row: DashboardFact) => string) {
  const cache = new Map<string, Map<string, DashboardFact[]>>();
  return (id: string, items: DashboardFact[]) => [...new Set(items.map(item => item.pool))].map(pool => {
    const all = periods.get(pool) ?? [];
    let slices = cache.get(pool);
    if (!slices) cache.set(pool, slices = group(all, key));
    return { pool, name: poolName(pool), sharePercent: all.length ? share(slices.get(id) ?? [], all) : null };
  });
}

function metrics(rows: DashboardFact[], current: DashboardFact[], denominator: number) {
  return {
    tokens: tokens(rows), apiEquivalentCostUsd: cost(rows),
    sharePercent: denominator ? 100 * tokens(current) / denominator : null
  };
}

function rank(rows: DashboardFact[], key: (row: DashboardFact) => string, dimension: Dimension,
  current: DashboardFact[], denominator: number, periods: Periods) {
  const slices = group(current, key);
  const shares = poolSharer(periods, key);
  return Array.from(group(rows, key), ([id, items]) => {
    const amount = cost(items);
    const peaks = items.flatMap(item => item.peakContextPercent === null ? [] : [item.peakContextPercent]);
    return {
      ...items[0]![dimension],
      ...metrics(items, slices.get(id) ?? [], denominator),
      models: dimension === "model" ? [] : [...new Set(items.map(item => item.model.name))].slice(0, 3),
      turns: turns(items),
      usdPerTurn: perUnit(amount, turns(items)),
      cacheHitPercent: cacheHit(items),
      peakContextPercent: peaks.length ? peaks.reduce((a, b) => Math.max(a, b)) : null,
      poolShares: shares(id, items)
    };
  }).sort((a, b) => (b.apiEquivalentCostUsd ?? -1) - (a.apiEquivalentCostUsd ?? -1) || b.tokens - a.tokens);
}

function breakdown(rows: DashboardFact[], current: DashboardFact[], denominator: number, periods: Periods) {
  const by = (dimension: Dimension) =>
    rank(rows, row => row[dimension].id, dimension, current, denominator, periods);
  return { bot: by("bot"), project: by("project"), thread: by("thread"), model: by("model") };
}

function lane(rows: DashboardFact[]) {
  const amount = cost(rows);
  return {
    turns: turns(rows), apiEquivalentCostUsd: amount, usdPerTurn: perUnit(amount, turns(rows)),
    cacheHitPercent: cacheHit(rows), cronTurns: turns(rows.filter(row => row.origin === "cron"))
  };
}

function originRows(rows: DashboardFact[]) {
  return origins.map(([id, name]) => {
    const items = rows.filter(row => row.origin === id);
    const percent = share(items, rows);
    return {
      id, name, turns: turns(items), apiEquivalentCostUsd: cost(items),
      sharePercent: percent === null ? null : round1(percent)
    };
  });
}

/** Weekday 0 is Monday and slot 0 is 00:00-04:00 in the viewer's offset. Only used cells are returned. */
function heatmap(rows: DashboardFact[], tzOffsetMinutes: number) {
  const cells = group(rows, row => {
    const local = new Date(row.time + tzOffsetMinutes * 60_000);
    return `${(local.getUTCDay() + 6) % 7}:${Math.floor(local.getUTCHours() / 4)}`;
  });
  return Array.from(cells, ([key, items]) => {
    const [weekday, slot] = key.split(":").map(Number) as [number, number];
    return { weekday, slot, tokens: tokens(items), apiEquivalentCostUsd: cost(items), turns: turns(items) };
  }).sort((a, b) => a.weekday - b.weekday || a.slot - b.slot);
}

function subscription(quota: DashboardQuotaPool, facts: DashboardFact[], selected: DashboardFact[],
  from: number, to: number, tzOffsetMinutes: number) {
  const mine = facts.filter(row => row.pool === quota.pool);
  const range = selected.filter(row => row.pool === quota.pool);
  // Additional Codex limit groups have no ledger attribution, so their amounts are unknown.
  const attributable = !quota.pool.startsWith("codex:");
  let percentCost = 0;
  let percentUsed = 0;
  const cycles = quota.cycles.map(cycle => {
    const start = Date.parse(cycle.startedAt);
    const end = Date.parse(cycle.endedAt);
    const items = mine.filter(row => row.time >= start && row.time < end);
    const amount = attributable ? cost(items) : null;
    const count = turns(items);
    if (count && amount !== null && cycle.usedPercent > 0) {
      percentCost += amount;
      percentUsed += cycle.usedPercent;
    }
    return {
      ...cycle, turns: count, apiEquivalentCostUsd: amount,
      usdPerPercent: count ? perUnit(amount, cycle.usedPercent) : null,
      usdPerTurn: perUnit(amount, count)
    };
  });
  const completed = cycles.filter(cycle => !cycle.inProgress);
  const current = cycles.find(cycle => cycle.inProgress);
  const last = completed[completed.length - 1];
  const amount = attributable ? cost(range) : null;
  const stalled = quota.capped.reduce((n, [start, end]) =>
    n + Math.max(0, Math.min(end, to) - Math.max(start, from)), 0);
  return {
    pool: quota.pool, name: poolName(quota.pool),
    currentUsedPercent: current?.usedPercent ?? null,
    lastCompletedUsedPercent: last?.usedPercent ?? null,
    lastCompletedWastedPercent: last?.wastedPercent ?? null,
    avgUsedPercent: mean(completed.map(cycle => cycle.usedPercent)) ?? current?.usedPercent ?? null,
    avgWastedPercent: mean(completed.map(cycle => cycle.wastedPercent!)),
    stalledMinutes: Math.round(stalled / 60_000),
    apiEquivalentCostUsd: amount, turns: turns(range),
    usdPerPercent: perUnit(percentCost, percentUsed),
    usdPerTurn: perUnit(amount, turns(range)),
    approximate: cycles.some(cycle => cycle.approximate),
    cycles,
    origins: originRows(range),
    heatmap: heatmap(range, tzOffsetMinutes)
  };
}

/** Amounts follow the selected range. Shares always use the entire current reset period. */
export function buildDashboard(window: UsageAnalyticsWindow, facts: DashboardFact[], windows: DashboardWindow[],
  { target, quotaPools = [], tzOffsetMinutes = 0 }: {
    target?: DashboardTarget | undefined; quotaPools?: DashboardQuotaPool[]; tzOffsetMinutes?: number;
  } = {}) {
  const tracked = new Set([...windows.map(w => w.pool), ...quotaPools.map(q => q.pool)]);
  const rows = facts.map(row => tracked.has(row.pool) ? row : { ...row, pool: "other" });
  const from = window.from ? Date.parse(window.from) : -Infinity;
  const to = window.to ? Date.parse(window.to) : Infinity;
  const periods = windows.map(w => {
    const end = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
    const start = w.durationMinutes ? end - w.durationMinutes * 60_000 : NaN;
    const current = rows.filter(row => row.pool === w.pool && row.time >= start && row.time < end);
    return { w, current, denominator: tokens(current) };
  });
  // A weekly and a short window may overlap. The longest one represents the pool.
  const longest = (pool: string) => periods.filter(p => p.w.pool === pool)
    .sort((a, b) => (b.w.durationMinutes ?? 0) - (a.w.durationMinutes ?? 0))[0];
  const poolPeriods: Periods = new Map([...tracked].map(pool => [pool, longest(pool)?.current ?? []]));
  const quotas = periods.map(({ w, current }) => ({
    ...w, tokens: tokens(current), apiEquivalentCostUsd: w.resetsAt && w.durationMinutes ? cost(current) : null
  }));
  const quota = target?.kind === "quota" ? periods.find(p => p.w.id === target.id) : undefined;
  const matches = (row: DashboardFact) => !target || target.kind === "quota" || row[target.kind].id === target.id;
  const inRange = (row: DashboardFact) => row.time >= from && row.time <= to;
  const selected = target?.kind === "quota" ? quota?.current ?? []
    : rows.filter(row => inRange(row) && matches(row));
  const pools = Array.from(group(selected, row => row.pool), ([pool, items]) => {
    // Assign each range dollar only once.
    const period = quota ?? longest(pool);
    const current = period?.current.filter(matches) ?? [];
    const denominator = period?.denominator ?? 0;
    return {
      id: pool, name: poolName(pool), quota: period?.w ?? null,
      ...metrics(items, current, denominator),
      ...(target && !quota ? { breakdown: breakdown(items, current, denominator, poolPeriods) } : {})
    };
  });
  const botRows = selected.filter(row => row.bot.isBot);
  const botSlices = group(botRows, row => row.bot.id);
  const bots = rank(botRows, row => row.bot.id, "bot", quota?.current ?? [], quota?.denominator ?? 0, poolPeriods)
    .map(row => ({
      ...row,
      home: lane(botSlices.get(row.id)!.filter(item => item.botRole === "home")),
      work: lane(botSlices.get(row.id)!.filter(item => item.botRole === "work"))
    }));
  const directThreads = rank(selected.filter(row => !row.bot.isBot), row => row.thread.id, "thread",
    quota?.current ?? [], quota?.denominator ?? 0, poolPeriods);
  // One row per pool and model, so a model served by two subscriptions stays two rows.
  const models = [...group(selected, row => row.pool)].flatMap(([pool, items]) =>
    rank(items, row => row.model.id, "model", [], 0, poolPeriods).map(row => ({ ...row, pool })))
    .sort((a, b) => (b.apiEquivalentCostUsd ?? -1) - (a.apiEquivalentCostUsd ?? -1) || b.tokens - a.tokens);
  const order = (pool: string) => (poolOrder.indexOf(pool) + 1) || poolOrder.length + 1;
  const subscriptions = quotaPools
    .map(q => subscription(q, rows, rows.filter(inRange), from, to, tzOffsetMinutes))
    .sort((a, b) => order(a.pool) - order(b.pool) || a.pool.localeCompare(b.pool));
  return {
    view: "dashboard" as const, window, quotas, pools,
    apiEquivalentCostUsd: cost(selected),
    breakdown: breakdown(selected, quota?.current ?? [], quota?.denominator ?? 0, poolPeriods),
    turns: turns(selected),
    subscriptions, models, bots, directThreads,
    origins: originRows(selected),
    heatmap: heatmap(selected, tzOffsetMinutes)
  };
}
