import type { UsageAnalyticsWindow } from "./usageAnalytics";

export const dimensions = { bot: "Bots", project: "Projects", thread: "Threads", model: "Models" };
export type Dimension = keyof typeof dimensions;
export const tabs = Object.keys(dimensions) as Dimension[];
export const ranges = ["24h", "7d", "30d"] as const;
export type DashboardRange = typeof ranges[number];
export type DashboardTarget = { kind: Dimension | "quota"; id: string };
export type DashboardQuery = { range: DashboardRange; target?: DashboardTarget; tzOffsetMinutes?: number };
type Amount = { tokens: number; apiEquivalentCostUsd: number | null };
type Identity = { id: string; name: string };
type Measurement = Identity & {
  pool: string;
  durationMinutes: number | null;
  measuredUsedPercent: number;
  resetsAt: string | null;
};
export type Quota = Measurement & Amount;
export type PoolShare = { pool: string; name: string; sharePercent: number | null };
export type Rank = Identity & Amount & {
  sharePercent: number | null;
  models: string[];
  // Absent on older Hosts.
  turns?: number;
  usdPerTurn?: number | null;
  cacheHitPercent?: number | null;
  peakContextPercent?: number | null;
  isBot?: boolean;
  poolShares?: PoolShare[];
  pool?: string;
};
export type DashboardBotLane = {
  turns: number;
  apiEquivalentCostUsd: number | null;
  usdPerTurn: number | null;
  cacheHitPercent: number | null;
  cronTurns: number;
};
export type DashboardBot = Rank & { home?: DashboardBotLane; work?: DashboardBotLane };
export type DashboardOrigin = {
  id: "human" | "cron" | "task" | "goal" | "other";
  name: string;
  turns: number;
  apiEquivalentCostUsd: number | null;
  sharePercent: number | null;
};
export type DashboardHeatmapCell = {
  weekday: number;
  slot: number;
  tokens: number;
  apiEquivalentCostUsd: number | null;
  turns: number;
};
export type DashboardWeeklyCycle = {
  startedAt: string;
  endedAt: string;
  usedPercent: number;
  wastedPercent: number | null;
  stalledMinutes: number;
  approximate: boolean;
  inProgress: boolean;
  turns: number;
  apiEquivalentCostUsd: number | null;
  usdPerPercent: number | null;
  usdPerTurn: number | null;
};
export type DashboardSubscription = {
  pool: string;
  name: string;
  currentUsedPercent: number | null;
  lastCompletedUsedPercent: number | null;
  lastCompletedWastedPercent: number | null;
  avgUsedPercent: number | null;
  avgWastedPercent: number | null;
  stalledMinutes: number;
  apiEquivalentCostUsd: number | null;
  turns: number;
  usdPerPercent: number | null;
  usdPerTurn: number | null;
  approximate: boolean;
  cycles: DashboardWeeklyCycle[];
  origins: DashboardOrigin[];
  heatmap: DashboardHeatmapCell[];
};
export type DashboardUsageAmounts = {
  turns: number;
  unmeasuredTurns: number;
  unpricedTurns: number;
  apiEquivalentCostUsd: number | null;
  tokens: {
    cachedInput: number;
    uncachedInput: number;
    output: number;
    cacheWrite: number | null;
    cacheWriteUnknownTurns: number;
  } | null;
};
export type DashboardUsageDay = DashboardUsageAmounts & { date: string };
export type DashboardUsage = { total: DashboardUsageAmounts; daily: DashboardUsageDay[] };
type Breakdown = Record<Dimension, Rank[]>;
export type Pool = Identity & Amount & { sharePercent: number | null; quota: Measurement | null; breakdown?: Breakdown };
export interface Dashboard {
  view: "dashboard";
  window: UsageAnalyticsWindow;
  apiEquivalentCostUsd: number | null;
  quotas: Quota[];
  pools: Pool[];
  breakdown: Breakdown;
  // Absent on older Hosts.
  turns?: number;
  subscriptions?: DashboardSubscription[];
  models?: Rank[];
  bots?: DashboardBot[];
  directThreads?: Rank[];
  origins?: DashboardOrigin[];
  heatmap?: DashboardHeatmapCell[];
  /** Overview only. */
  usage?: DashboardUsage;
}

export const weekdays = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
export const daySlots = ["00–04", "04–08", "08–12", "12–16", "16–20", "20–24"];
export const highWaste = (percentValue: number | null | undefined) => (percentValue ?? 0) >= 20;

export function formatDurationMinutes(minutes: number | null | undefined) {
  if (minutes === null || minutes === undefined) return "—";
  const total = Math.round(minutes);
  const hours = Math.floor(total / 60);
  return !hours ? `${total}m` : total % 60 ? `${hours}h ${total % 60}m` : `${hours}h`;
}
export const usdPerUnit = (amount: number | null | undefined, count: number | null | undefined) =>
  amount === null || amount === undefined || !count ? "—" : usd(amount / count);
export const count = (value: number | null | undefined) => value === null || value === undefined ? "—" : value.toLocaleString("en-US");
export const approx = (value: number | null | undefined, approximate: boolean) =>
  value === null || value === undefined ? "—" : (approximate ? "~" : "") + percent(value);
export const cycleDate = (cycle: DashboardWeeklyCycle) =>
  new Date(cycle.startedAt).toLocaleDateString("en-US", { month: "short", day: "numeric" });

/** Overview fields with empty fallbacks, so an older Host renders as unknown rather than zero. */
export function summaryView(data: Dashboard) {
  return {
    turns: data.turns ?? null,
    subscriptions: data.subscriptions ?? [],
    models: data.models ?? data.breakdown.model,
    bots: data.bots ?? data.breakdown.bot.filter(row => row.id !== "direct"),
    threads: data.directThreads ?? []
  };
}

export const poolShare = (row: Rank) => row.poolShares?.find(p => p.pool === row.pool)?.sharePercent ?? null;
export const poolChips = (row: Rank) => (row.poolShares ?? []).filter(p => p.sharePercent !== null);
export const modelLabel = (row: Rank) => [
  row.poolShares?.find(p => p.pool === row.pool)?.name,
  row.cacheHitPercent === null || row.cacheHitPercent === undefined ? undefined : `Cache ${Math.round(row.cacheHitPercent)}%`
].filter(Boolean).join(" · ");

export function modelHighlights(rows: Rank[]) {
  const priced = rows.filter(row => row.usdPerTurn !== null && row.usdPerTurn !== undefined);
  const cached = rows.filter(row => row.cacheHitPercent !== null && row.cacheHitPercent !== undefined);
  return {
    cheapest: priced.sort((a, b) => a.usdPerTurn! - b.usdPerTurn!)[0],
    cached: cached.sort((a, b) => b.cacheHitPercent! - a.cacheHitPercent!)[0]
  };
}

/** Work's part of a Bot's Home + Work cost. */
export function workShare(bot: DashboardBot) {
  const home = bot.home?.apiEquivalentCostUsd;
  const work = bot.work?.apiEquivalentCostUsd;
  if (home === null || home === undefined || work === null || work === undefined || !(home + work)) return null;
  return 100 * work / (home + work);
}

/** Seven weekdays by six slots. Level 0 is idle and 4 is the busiest cell. */
export function heatmapGrid(cells: DashboardHeatmapCell[]) {
  const max = Math.max(0, ...cells.map(c => c.tokens));
  return weekdays.map((day, weekday) => daySlots.map((time, slot) => {
    const cell = cells.find(c => c.weekday === weekday && c.slot === slot);
    return {
      weekday, slot, level: cell && max ? Math.max(1, Math.ceil(4 * cell.tokens / max)) : 0,
      label: `${day} ${time}: ${count(cell?.turns ?? 0)} turns, ${usd(cell ? cell.apiEquivalentCostUsd : 0)}`
    };
  }));
}

export const originBars = (rows: DashboardOrigin[]) => rows.filter(row => row.id !== "other" || row.turns > 0);

export const shareHint = "Share of Nexus tokens this reset, excluding model weights and outside use.";
export const priceHint = "API equivalent at paid rates, including free models.";
export const rangeLabel = (data: Dashboard) =>
  `${data.window.range} · ${data.pools.length} pools · ${data.breakdown.model.length} models`;
export const usd = (amount: number | null) => amount === null ? "—"
  : amount > 0 && amount < 0.01 ? "<$0.01" : "$" + amount.toFixed(2);
export const percent = (n: number | null) => n === null ? "—" : n > 0 && n < 0.1 ? "<0.1%" : Number(n.toFixed(1)) + "%";
export const equiv = (model: string) => /[:-]free$/i.test(model);
export const resetTime = (q: Quota) => q.resetsAt ? new Date(q.resetsAt).toLocaleString(undefined, {
  month: "short", day: "numeric", hour: "2-digit", minute: "2-digit"
}) : "—";

export function quotaRows(data: Dashboard) {
  const secondary = (q: Quota) => q.durationMinutes === 300 || !q.measuredUsedPercent;
  return { active: data.quotas.filter(q => !secondary(q)), collapsed: data.quotas.filter(secondary) };
}

export function legend(data: Dashboard) {
  return ["Claude", "Gemini", "Codex", "Other"].map(name => {
    const pools = data.pools.filter(p => (p.name === "Claude/GPT" ? "Claude" : p.name) === name);
    const value = pools.reduce((n, p) => n + (p.apiEquivalentCostUsd ?? 0), 0);
    return { name, amount: pools.length && pools.every(p => p.apiEquivalentCostUsd === null) ? null : value,
      width: data.apiEquivalentCostUsd ? value * 100 / data.apiEquivalentCostUsd : 0 };
  });
}

export function detail(data: Dashboard, target: DashboardTarget, poolId?: string) {
  const quota = target.kind === "quota" ? data.quotas.find(q => q.id === target.id) : undefined;
  const selected = data.pools.find(p => p.id === poolId);
  const breakdown = selected?.breakdown ?? data.breakdown;
  const cards: Dimension[] = target.kind === "quota" ? ["model", "bot", "project", "thread"]
    : target.kind === "thread" ? [] : (["bot", "project", "thread"] as const).filter(d => d !== target.kind);
  return { quota, selected, cards, breakdown, groups: selected ? [selected] : data.pools };
}

export function dashboardJson(data: Dashboard, detailed: boolean) {
  // Totals only: nothing that names or identifies a Bot, Thread or Project. Unknown fields stay omitted.
  return JSON.stringify(detailed ? data : {
    window: data.window, apiEquivalentCostUsd: data.apiEquivalentCostUsd,
    pools: legend(data).map(({ name, amount }) => ({ name, apiEquivalentCostUsd: amount })),
    turns: data.turns,
    subscriptions: data.subscriptions, origins: data.origins, heatmap: data.heatmap
  }, null, 2);
}

/** Use the paired client's bounded same-origin transport for this opt-in JSON projection. */
export async function getUsageDashboard(
  client: Pick<import("./client").NexusApiClient, "fetchAuthenticatedBinary">,
  { range, target, tzOffsetMinutes }: DashboardQuery,
  signal?: AbortSignal
): Promise<Dashboard> {
  const read = (offset: number | undefined) => {
    const params = new URLSearchParams({ range, view: "dashboard" });
    if (offset !== undefined) params.set("tzOffsetMinutes", String(offset));
    if (target) {
      params.set("kind", target.kind);
      params.set("id", target.id);
    }
    return client.fetchAuthenticatedBinary("/api/monitoring/analytics/summary?" + params, signal ? { signal } : {});
  };
  // An older Host rejects the unknown offset parameter.
  const { bytes } = await read(tzOffsetMinutes).catch((error: { statusCode?: number }) => {
    if (tzOffsetMinutes === undefined || error.statusCode !== 400) throw error;
    return read(undefined);
  });
  const data = JSON.parse(new TextDecoder().decode(bytes)) as Dashboard;
  if (data?.view !== "dashboard") throw new Error("Update the Host to use this Dashboard.");
  return data;
}
