import type { UsageAnalyticsWindow } from "./usageAnalytics";

export const dimensions = { bot: "Bots", project: "Projects", thread: "Threads", model: "Models" };
export type Dimension = keyof typeof dimensions;
export const tabs = Object.keys(dimensions) as Dimension[];
export const ranges = ["24h", "7d", "30d"] as const;
export type DashboardRange = typeof ranges[number];
export type DashboardTarget = { kind: Dimension | "quota"; id: string };
export type DashboardQuery = { range: DashboardRange; target?: DashboardTarget };
type Amount = { tokens: number; apiEquivalentCostUsd: number | null };
type Identity = { id: string; name: string };
type Measurement = Identity & {
  pool: string;
  durationMinutes: number | null;
  measuredUsedPercent: number;
  resetsAt: string | null;
};
export type Quota = Measurement & Amount;
export type Rank = Identity & Amount & { sharePercent: number | null; models: string[] };
type Breakdown = Record<Dimension, Rank[]>;
export type Pool = Identity & Amount & { sharePercent: number | null; quota: Measurement | null; breakdown?: Breakdown };
export interface Dashboard {
  view: "dashboard";
  window: UsageAnalyticsWindow;
  apiEquivalentCostUsd: number | null;
  quotas: Quota[];
  pools: Pool[];
  breakdown: Breakdown;
}

export const shareHint = "Share of Nexus tokens this reset, excluding model weights and outside use.";
export const priceHint = "API equivalent at paid rates, including free models.";
export const quotaHint = "Measured account usage";
export const windowsLabel = (count: number) => `5-hour and unused quota windows (${count})`;
export const rangeLabel = (data: Dashboard) =>
  `${data.window.range} · ${data.pools.length} pools · ${data.breakdown.model.length} models`;
export const quotaLabel = (q: Quota) =>
  `${q.name}, ${quotaHint} ${percent(q.measuredUsedPercent)}, resets ${resetTime(q)}, API equivalent ${usd(q.apiEquivalentCostUsd)}`;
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
  return JSON.stringify(detailed ? data : {
    window: data.window, apiEquivalentCostUsd: data.apiEquivalentCostUsd,
    pools: legend(data).map(({ name, amount }) => ({ name, apiEquivalentCostUsd: amount }))
  }, null, 2);
}

/** Use the paired client's bounded same-origin transport for this opt-in JSON projection. */
export async function getUsageDashboard(
  client: Pick<import("./client").NexusApiClient, "fetchAuthenticatedBinary">,
  { range, target }: DashboardQuery,
  signal?: AbortSignal
): Promise<Dashboard> {
  const params = new URLSearchParams({ range, view: "dashboard" });
  if (target) {
    params.set("kind", target.kind);
    params.set("id", target.id);
  }
  const { bytes } = await client.fetchAuthenticatedBinary("/api/monitoring/analytics/summary?" + params,
    signal ? { signal } : {});
  const data = JSON.parse(new TextDecoder().decode(bytes)) as Dashboard;
  if (data?.view !== "dashboard") throw new Error("Update the Host to use this Dashboard.");
  return data;
}
