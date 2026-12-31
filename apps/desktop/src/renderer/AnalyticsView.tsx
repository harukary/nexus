import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, Ellipsis, RefreshCw } from "lucide-react";
import {
  priceHint, quotaHint, quotaLabel, rangeLabel, shareHint, windowsLabel,
  dashboardJson, detail, dimensions, equiv, legend, percent, quotaRows, ranges, resetTime, tabs, usd,
  type Dashboard, type DashboardRange, type DashboardTarget, type Dimension, type Pool, type Quota
} from "@nexus/client/dashboard";
import { formatTokenCount as tokens } from "@nexus/client/usageAnalytics";
import { unwrap, type HostStatus } from "../shared/bridge";
import { hostKey } from "./Navigation";
import { SkillUsageView } from "./SkillUsageView";

type Destination = DashboardTarget & { name: string };
type Props = {
  hosts: HostStatus[];
  hostId: string;
  setHostId: (id: string) => void;
  picker: boolean;
  openThread: (host: HostStatus, id: string) => void;
};

function Bar({ width }: { width: number }) {
  return <span className="dv-track" aria-hidden><i style={{ width: Math.min(100, width) + "%" }}/></span>;
}

function Home({ data, tab, setTab, open }: {
  data: Dashboard; tab: Dimension; setTab: (tab: Dimension) => void; open: (target: Destination) => void;
}) {
  const { active, collapsed } = quotaRows(data);
  const parts = legend(data);
  const rows = data.breakdown[tab];
  const quota = (q: Quota) => <button className="dv-quota" key={q.id} data-high={q.measuredUsedPercent >= 80}
    aria-label={quotaLabel(q)} title={quotaLabel(q)}
    onClick={() => open({ kind: "quota", id: q.id, name: q.name })}>
    <span><strong>{q.name}</strong><small>Resets {resetTime(q)}</small></span>
    <Bar width={q.measuredUsedPercent}/><b>{percent(q.measuredUsedPercent)}</b>
    <span>{usd(q.apiEquivalentCostUsd)}</span><ChevronRight size={16}/>
  </button>;
  return <>
    <section className="dv-box dv-hero">
      <div><h2 title={priceHint}>API equivalent</h2><strong>{usd(data.apiEquivalentCostUsd)}</strong></div>
      <div>
        <div className="dv-track">{parts.map(p => <i key={p.name} data-pool={p.name} style={{ width: p.width + "%" }}/>)}</div>
        <div className="dv-legend">{parts.map(p => <span key={p.name} data-pool={p.name}>{p.name} <b>{usd(p.amount)}</b></span>)}</div>
      </div>
    </section>
    <section className="dv-box">
      <h2>Quotas</h2>
      {active.map(quota)}
      {!data.quotas.length && <p className="meta">No current quotas</p>}
      {!!collapsed.length && <details><summary aria-label={windowsLabel(collapsed.length)} title={windowsLabel(collapsed.length)}>5h &amp; unused ({collapsed.length})</summary>{collapsed.map(quota)}</details>}
    </section>
    <section className="dv-box">
      <div className="dv-line">
        <div className="ui-segmented" role="group" aria-label="Breakdown dimension">{tabs.map(d =>
          <button key={d} aria-pressed={d === tab} onClick={() => setTab(d)}>{dimensions[d]}</button>)}</div>
      </div>
      {!rows.length && <p className="meta">No activity in this range</p>}
      {rows.map(row => <button key={row.id} className="dv-rank" onClick={() => open({ kind: tab, id: row.id, name: row.name })}>
        <span>{row.name}</span><Bar width={100 * (row.apiEquivalentCostUsd ?? 0) / (data.apiEquivalentCostUsd || 1)}/>
        <b>{usd(row.apiEquivalentCostUsd)}</b><ChevronRight size={16}/>
      </button>)}
    </section>
  </>;
}

function ModelName({ name }: { name: string }) {
  return equiv(name) ? <span title={priceHint}>{name}<span className="sr-only"> {priceHint}</span></span> : name;
}

function Models({ pool }: { pool: Pool }) {
  return <section className="dv-box" data-pool={pool.name}>
    <div className="dv-line">
      <h2>{pool.quota?.name ?? pool.name} {pool.quota && <small title={quotaHint}>{percent(pool.quota.measuredUsedPercent)} used</small>}</h2>
      <strong><span title={shareHint}><span className="sr-only">Token share </span>{percent(pool.sharePercent)}</span> · {usd(pool.apiEquivalentCostUsd)}</strong>
    </div>
    <div className="dv-grid dv-head"><span>Model</span><span title={shareHint}>Share<span className="sr-only">. {shareHint}</span></span><span title={priceHint}>$<span className="sr-only"> {priceHint}</span></span><span>Tokens</span></div>
    {pool.breakdown?.model.map(row => <div className="dv-grid" key={row.id}>
      <span><code><ModelName name={row.name}/></code>
        <Bar width={row.sharePercent ?? (100 * row.tokens / (pool.tokens || 1))}/></span>
      <span title={shareHint}><span className="sr-only">Token share </span>{percent(row.sharePercent)}</span><b>{usd(row.apiEquivalentCostUsd)}</b><span>{tokens(row.tokens)}</span>
    </div>)}
  </section>;
}

function Detail({ data, target }: { data: Dashboard; target: Destination }) {
  const [pool, setPool] = useState<string>();
  const { quota, selected, groups, breakdown, cards } = detail(data, target, pool);
  if (target.kind === "quota" && !quota) return <p>Quota window unavailable</p>;
  return <>
    {quota ? <section className="dv-box dv-meter" data-high={quota.measuredUsedPercent >= 80}>
      <div className="dv-line"><span>Resets {resetTime(quota)} · {usd(quota.apiEquivalentCostUsd)} · {tokens(quota.tokens)} tokens</span>
        <strong title={quotaHint}>{percent(quota.measuredUsedPercent)} <small>used</small></strong></div>
      <Bar width={quota.measuredUsedPercent}/>
    </section> : <>
      <div className="dv-line dv-summary">
        <div title={rangeLabel(data)}>
          <span className="meta" aria-hidden>{data.window.range}</span>
          <span className="sr-only">{rangeLabel(data)}. API equivalent </span>
          <strong title={priceHint}>{usd(data.apiEquivalentCostUsd)}</strong>
        </div>
        <div className="filter-chips" role="group" aria-label="Quota pool">
          <button aria-pressed={!selected} onClick={() => setPool(undefined)}>All</button>
          {data.pools.map(p => <button key={p.id} aria-pressed={p === selected} onClick={() => setPool(p.id)}>{p.name}</button>)}
        </div>
      </div>
      {groups.map(p => <Models pool={p} key={p.id}/>)}
    </>}
    {quota && <h2 className="dv-share" title={shareHint}>Token share<span className="sr-only">. {shareHint}</span></h2>}
    <div className="dv-cards">{cards.map(d => <section key={d} className="dv-box">
      <h2>{d === "thread" && <span className="sr-only">Top </span>}{dimensions[d]}</h2>
      {!breakdown[d].length && <span className="meta">No activity</span>}
      {breakdown[d].slice(0, 6).map(row => <div key={row.id} className="dv-mini">
        <span>{d === "model" ? <ModelName name={row.name}/> : row.name}
          {!quota && <small>{row.models.join(" · ")}</small>}</span>
        {(quota || selected) && <span title={shareHint}><span className="sr-only">Token share </span>{percent(row.sharePercent)}</span>}
        <b>{usd(row.apiEquivalentCostUsd)}</b>{selected && <small>{tokens(row.tokens)}</small>}
      </div>)}
    </section>)}</div>
  </>;
}

function Export({ data }: { data: Dashboard }) {
  const [detailed, setDetailed] = useState(false);
  const [status, setStatus] = useState("");
  const json = dashboardJson(data, detailed);
  return <section className="dv-box">
    <div className="dv-line">
      <label><input type="checkbox" aria-label="Include details with identifiers" checked={detailed} onChange={e => { setDetailed(e.target.checked); setStatus(""); }}/> Include IDs and details</label>
      <button className="secondary" onClick={() => void navigator.clipboard.writeText(json)
        .then(() => setStatus("Copied"), () => setStatus("Copy failed"))}>Copy JSON</button>
    </div>
    <p role="status">{status}</p><pre>{json}</pre>
  </section>;
}

export function AnalyticsView(props: Props) {
  const hosts = props.hosts.filter(h => h.state === "connected");
  const host = hosts.find(h => h.serverId === props.hostId) ?? hosts[0];
  if (!host) return <div className="page-view"><header className="page-header"><h1>Dashboard</h1></header>
    <p className="ui-empty">Connect a host to view usage.</p></div>;
  return <DashboardPage {...props} hosts={hosts} host={host} key={JSON.stringify(hostKey(host))}/>;
}

function DashboardPage({ host, picker, setHostId, hosts, openThread }: Props & { host: HostStatus }) {
  const client = useQueryClient();
  const [range, setRange] = useState<DashboardRange>("7d");
  const [tab, setTab] = useState<Dimension>("bot");
  const [page, setPage] = useState<Destination | "Skill usage" | "JSON export" | null>(null);
  const [menu, setMenu] = useState(false);
  const target = typeof page === "object" && page ? { kind: page.kind, id: page.id } : undefined;
  const prefix = [...hostKey(host), "usage-analytics"];
  const query = useQuery({
    queryKey: [...prefix, "dashboard", range, target],
    enabled: page !== "Skill usage", staleTime: 30_000, retry: false,
    queryFn: () => window.nexus.call(host.serverId, "getUsageDashboard", { range, target }).then(unwrap)
  });
  const [refreshing, setRefreshing] = useState(false);
  async function refresh() {
    setRefreshing(true);
    try {
      if (page !== "Skill usage") await window.nexus.call(host.serverId, "getUnifiedUsage").catch(() => undefined);
      await client.invalidateQueries({ queryKey: prefix });
    } finally { setRefreshing(false); }
  }
  useEffect(() => {
    const back = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (menu) setMenu(false);
      else setPage(null);
    };
    window.addEventListener("keydown", back);
    return () => window.removeEventListener("keydown", back);
  }, [menu]);
  const data = query.data;
  return <div className="page-view dashboard-view">
    <header className="page-header">
      {page && <button aria-label="Back to overview" title="Back to overview" onClick={() => setPage(null)}><ChevronLeft size={18}/></button>}
      <h1>{typeof page === "string" ? page : page?.name ?? "Dashboard"}</h1>
      {picker && hosts.length > 1 && <select aria-label="Dashboard host" value={host.serverId} onChange={e => setHostId(e.target.value)}>
        {hosts.map(h => <option key={h.serverId} value={h.serverId}>{h.name}</option>)}
      </select>}
      {!page && <div className="ui-segmented" role="group" aria-label="Time range">
        {ranges.map(r => <button key={r} aria-pressed={range === r} onClick={() => setRange(r)}>{r}</button>)}
      </div>}
      {target?.kind === "thread" && target.id !== "unassigned" &&
        <button className="secondary" onClick={() => openThread(host, target.id)}>Open thread</button>}
      <button aria-label="Refresh dashboard" title="Refresh dashboard" disabled={refreshing || query.isFetching} onClick={() => void refresh()}><RefreshCw size={16}/></button>
      {!page && <div className="dv-more" onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setMenu(false); }}>
        <button aria-label="More options" title="More options" aria-expanded={menu} onClick={() => setMenu(!menu)}><Ellipsis size={18}/></button>
        {menu && <div>{(["Skill usage", "JSON export"] as const).map(action =>
          <button key={action} onClick={() => { setMenu(false); setPage(action); }}>{action}</button>)}</div>}
      </div>}
    </header>
    <div className="dv-body" key={target?.id ?? String(page)}>
      {page === "Skill usage" ? <SkillUsageView host={host} range={range}/> : <>
        {query.isError && <p role="status">{data ? "Refresh failed. Showing saved data." : query.error.message}
          <button onClick={() => void query.refetch()}>Retry</button></p>}
        {!data && query.isLoading && <p>Loading…</p>}
        {data && (page === "JSON export" ? <Export data={data}/> : page ? <Detail data={data} target={page}/>
          : <Home data={data} tab={tab} setTab={setTab} open={setPage}/>)}
      </>}
    </div>
  </div>;
}
