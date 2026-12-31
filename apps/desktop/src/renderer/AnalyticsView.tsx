import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, Ellipsis, RefreshCw } from "lucide-react";
import {
  approx, count, cycleDate, dashboardJson, daySlots, detail, dimensions, equiv, formatDurationMinutes, heatmapGrid,
  highWaste, legend, modelHighlights, modelLabel, originBars, percent, poolChips, poolShare, priceHint, rangeLabel,
  ranges, shareHint, summaryView, usd, usdPerUnit, weekdays, workShare,
  type Dashboard, type DashboardBot, type DashboardRange, type DashboardSubscription, type DashboardTarget,
  type DashboardWeeklyCycle, type Pool, type Rank
} from "@nexus/client/dashboard";
import { formatTokenCount as tokens } from "@nexus/client/usageAnalytics";
import { unwrap, type HostStatus } from "../shared/bridge";
import { hostKey } from "./Navigation";
import { SkillUsageView } from "./SkillUsageView";

type Destination = DashboardTarget & { name: string };
type Drill = Destination | { kind: "subscription"; id: string; name: string };
type Tab = "model" | "bot" | "thread";
type Props = {
  hosts: HostStatus[];
  hostId: string;
  setHostId: (id: string) => void;
  picker: boolean;
  openThread: (host: HostStatus, id: string) => void;
};

const breakdownTabs: Tab[] = ["model", "bot", "thread"];

function Bar({ width }: { width: number }) {
  return <span className="dv-track" aria-hidden><i style={{ width: Math.min(100, width) + "%" }}/></span>;
}

function Stat({ label, value, tone }: { label: string; value: string; tone?: "attention" | "error" | undefined }) {
  return <span className="dv-stat" data-tone={tone}><small>{label}</small><b>{value}</b></span>;
}

function Chips({ row }: { row: Rank }) {
  return <span className="dv-chips">{poolChips(row).map(p =>
    <span key={p.pool} data-pool={p.name}>{p.name} {percent(p.sharePercent)}</span>)}</span>;
}

function Subscription({ item, open }: { item: DashboardSubscription; open: () => void }) {
  return <button className="dv-sub" data-pool={item.name} onClick={open}>
    <span className="dv-sub-head">
      <strong>{item.name}</strong>
      <Stat label="Used" value={percent(item.currentUsedPercent)}/>
      <Stat label="Wasted" value={approx(item.avgWastedPercent, item.approximate)}
        tone={highWaste(item.avgWastedPercent) ? "attention" : undefined}/>
      <Stat label="Stalled" value={formatDurationMinutes(item.stalledMinutes)} tone={item.stalledMinutes > 0 ? "error" : undefined}/>
      <ChevronRight size={16}/>
    </span>
    <Bar width={item.currentUsedPercent ?? 0}/>
    <span className="dv-stats">
      <Stat label="API equivalent" value={usd(item.apiEquivalentCostUsd)}/>
      <Stat label="$/1%" value={usd(item.usdPerPercent)}/>
      <Stat label="Turns" value={count(item.turns)}/>
      <Stat label="$/Turn" value={usd(item.usdPerTurn)}/>
    </span>
  </button>;
}

function Losses({ items }: { items: DashboardSubscription[] }) {
  return <section className="dv-box">
    <table className="dv-losses">
      <thead><tr><th scope="col">Subscription</th><th scope="col">Wasted</th><th scope="col">Limit stalled</th></tr></thead>
      <tbody>
        {!items.length && <tr><th scope="row">—</th><td>—</td><td>—</td></tr>}
        {items.map(item => <tr key={item.pool}>
          <th scope="row">{item.name}</th>
          <td data-tone={highWaste(item.avgWastedPercent) ? "attention" : undefined}>{approx(item.avgWastedPercent, item.approximate)}</td>
          <td data-tone={item.stalledMinutes > 0 ? "error" : undefined}>{formatDurationMinutes(item.stalledMinutes)}</td>
        </tr>)}
      </tbody>
    </table>
  </section>;
}

function Models({ rows, data, open }: { rows: Rank[]; data: Dashboard; open: (target: Destination) => void }) {
  const best = modelHighlights(rows);
  const max = Math.max(0, ...rows.map(row => row.apiEquivalentCostUsd ?? 0));
  return <>
    <section className="dv-box">
      <div className="dv-model dv-head"><span>Model</span><span title={shareHint}>Pool %</span><span>Turns</span>
        <span title={priceHint}>API equivalent</span><span>$/Turn</span></div>
      {rows.map(row => <button key={(row.pool ?? "") + row.id} className="dv-model"
        onClick={() => open({ kind: "model", id: row.id, name: row.name })}>
        <span><code>{row.name}</code>{equiv(row.name) && <span className="sr-only"> {priceHint}</span>}
          <small>{modelLabel(row)}</small><Bar width={max ? 100 * (row.apiEquivalentCostUsd ?? 0) / max : 0}/></span>
        <span>{percent(poolShare(row))}</span><span>{count(row.turns)}</span><b>{usd(row.apiEquivalentCostUsd)}</b>
        <span>{usd(row.usdPerTurn ?? null)}</span>
      </button>)}
      <div className="dv-model dv-total"><span>Total</span><span/><span>{count(data.turns)}</span>
        <b>{usd(data.apiEquivalentCostUsd)}</b><span>{usdPerUnit(data.apiEquivalentCostUsd, data.turns)}</span></div>
    </section>
    <div className="dv-tiles">
      <section className="dv-box"><Stat label="Lowest $/Turn" value={usd(best.cheapest?.usdPerTurn ?? null)}/>
        <small>{best.cheapest?.name}</small></section>
      <section className="dv-box"><Stat label="Highest Cache" value={percent(best.cached?.cacheHitPercent ?? null)}/>
        <small>{best.cached?.name}</small></section>
    </div>
  </>;
}

function Bot({ bot, open }: { bot: DashboardBot; open: (target: Destination) => void }) {
  const work = workShare(bot);
  return <button className="dv-box dv-bot" onClick={() => open({ kind: "bot", id: bot.id, name: bot.name })}>
    <span className="dv-bot-head"><strong>{bot.name}</strong>
      <Stat label="API equivalent" value={usd(bot.apiEquivalentCostUsd)}/>
      <Stat label="Turns" value={count(bot.turns)}/>
      <Stat label="$/Turn" value={usd(bot.usdPerTurn ?? null)}/>
      <ChevronRight size={16}/></span>
    <Chips row={bot}/>
    <span className="dv-ratio" aria-hidden>{work !== null && <><i style={{ width: 100 - work + "%" }}/><i style={{ width: work + "%" }}/></>}</span>
    <span className="dv-lanes">
      {(["home", "work"] as const).map(name => {
        const lane = bot[name];
        return <span key={name}>
          <strong>{name === "home" ? "Home" : "Work"}</strong>
          {name === "home" ? <Stat label="cron" value={count(lane?.cronTurns)}/>
            : <Stat label="of Bot $" value={percent(work === null ? null : Math.round(work))}/>}
          <Stat label="API equivalent" value={usd(lane?.apiEquivalentCostUsd ?? null)}/>
          <Stat label="Turns" value={count(lane?.turns)}/>
          <Stat label="$/Turn" value={usd(lane?.usdPerTurn ?? null)}/>
        </span>;
      })}
    </span>
  </button>;
}

function Threads({ rows, open }: { rows: Rank[]; open: (target: Destination) => void }) {
  return <section className="dv-box">
    {!rows.length && <p className="meta">No direct Threads in this range</p>}
    {rows.map(row => <button key={row.id} className="dv-thread" onClick={() => open({ kind: "thread", id: row.id, name: row.name })}>
      <span><span>{row.name}</span><Chips row={row}/></span>
      <Stat label="Ctx" value={percent(row.peakContextPercent ?? null)}/>
      <Stat label="API equivalent" value={usd(row.apiEquivalentCostUsd)}/>
      <Stat label="Turns" value={count(row.turns)}/>
      <Stat label="$/Turn" value={usd(row.usdPerTurn ?? null)}/>
      <ChevronRight size={16}/>
    </button>)}
  </section>;
}

function Home({ data, tab, setTab, open }: {
  data: Dashboard; tab: Tab; setTab: (tab: Tab) => void; open: (target: Drill) => void;
}) {
  const view = summaryView(data);
  const parts = legend(data);
  const empty = <p className="meta">No activity in this range</p>;
  return <>
    <section className="dv-box dv-hero">
      <div className="dv-figures">
        <div><h2 title={priceHint}>API equivalent</h2><strong>{usd(data.apiEquivalentCostUsd)}</strong></div>
        <div><h2>Turns</h2><strong>{count(view.turns)}</strong></div>
      </div>
      <div>
        <div className="dv-track">{parts.map(p => <i key={p.name} data-pool={p.name} style={{ width: p.width + "%" }}/>)}</div>
        <div className="dv-legend">{parts.map(p => <span key={p.name} data-pool={p.name}>{p.name} <b>{usd(p.amount)}</b></span>)}</div>
      </div>
    </section>
    <Losses items={view.subscriptions}/>
    <section className="dv-box">
      <h2>Subscriptions (Weekly)</h2>
      {!view.subscriptions.length && <p className="meta">—</p>}
      {view.subscriptions.map(item => <Subscription key={item.pool} item={item}
        open={() => open({ kind: "subscription", id: item.pool, name: item.name })}/>)}
    </section>
    <div className="ui-segmented dv-tabs" role="group" aria-label="Breakdown dimension">{breakdownTabs.map(d =>
      <button key={d} aria-pressed={d === tab} onClick={() => setTab(d)}>{dimensions[d]}</button>)}</div>
    {tab === "model" ? view.models.length ? <Models rows={view.models} data={data} open={open}/> : empty
      : tab === "bot" ? view.bots.length ? view.bots.map(bot => <Bot key={bot.id} bot={bot} open={open}/>) : empty
      : <Threads rows={view.threads} open={open}/>}
  </>;
}

function CycleChart({ cycles }: { cycles: DashboardWeeklyCycle[] }) {
  if (!cycles.length) return <p className="meta">No Weekly cycle observed</p>;
  return <svg className="dv-chart" viewBox="0 0 320 172" role="img" aria-label={cycles.map(cycle =>
    `${cycleDate(cycle)}: used ${percent(cycle.usedPercent)}, wasted ${percent(cycle.wastedPercent)}, stalled ${formatDurationMinutes(cycle.stalledMinutes)}`).join(". ")}>
    {cycles.map((cycle, i) => {
      const x = i * 80 + 20;
      const used = 110 * cycle.usedPercent / 100;
      return <g key={cycle.startedAt}>
        <text x={x + 20} y={12}>{approx(cycle.usedPercent, cycle.approximate)}</text>
        <rect className="dv-rest" x={x} y={20} width={40} height={110} rx={3}/>
        {cycle.wastedPercent !== null && <rect className="dv-waste" data-high={highWaste(cycle.wastedPercent)}
          x={x} y={20} width={40} height={110 - used}/>}
        <rect className="dv-used" x={x} y={130 - used} width={40} height={used}/>
        <text x={x + 20} y={148}>{cycle.inProgress ? "Now" : cycleDate(cycle)}</text>
        <text x={x + 20} y={165} className={cycle.stalledMinutes > 0 ? "dv-stalled" : undefined}>
          {formatDurationMinutes(cycle.stalledMinutes)}</text>
      </g>;
    })}
  </svg>;
}

function Heatmap({ cells }: { cells: DashboardSubscription["heatmap"] }) {
  return <svg className="dv-heat" viewBox="0 0 336 172" role="img" aria-label="Activity by weekday and time of day">
    {daySlots.map((slot, i) => <text key={slot} x={36 + i * 50 + 24} y={11}>{slot}</text>)}
    {heatmapGrid(cells).map((row, day) => <g key={day}>
      <text x={14} y={18 + day * 22 + 14}>{weekdays[day]}</text>
      {row.map(cell => <rect key={cell.slot} x={36 + cell.slot * 50} y={18 + day * 22} width={48} height={20} rx={3}
        data-level={cell.level}><title>{cell.label}</title></rect>)}
    </g>)}
  </svg>;
}

function SubscriptionDetail({ item }: { item: DashboardSubscription }) {
  return <>
    <section className="dv-box" data-pool={item.name}>
      <h2>Weekly cycles</h2>
      <CycleChart cycles={item.cycles}/>
      <div className="dv-legend dv-key"><span data-key="used">Used</span><span data-key="waste">Wasted</span><span>Bottom: stalled</span></div>
    </section>
    <section className="dv-box" data-pool={item.name}>
      <h2>Activity</h2>
      <Heatmap cells={item.heatmap}/>
    </section>
    <section className="dv-box" data-pool={item.name}>
      <h2>By origin</h2>
      {originBars(item.origins).map(row => <div key={row.id} className="dv-origin">
        <span>{row.name}</span><Bar width={row.sharePercent ?? 0}/>
        <b>{usd(row.apiEquivalentCostUsd)}</b><span>{percent(row.sharePercent)}</span>
      </div>)}
    </section>
  </>;
}

function ModelName({ name }: { name: string }) {
  return equiv(name) ? <span title={priceHint}>{name}<span className="sr-only"> {priceHint}</span></span> : name;
}

function PoolModels({ pool }: { pool: Pool }) {
  return <section className="dv-box" data-pool={pool.name}>
    <div className="dv-line">
      <h2>{pool.name}</h2>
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
  const { selected, groups, breakdown, cards } = detail(data, target, pool);
  return <>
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
    {groups.map(p => <PoolModels pool={p} key={p.id}/>)}
    <div className="dv-cards">{cards.map(d => <section key={d} className="dv-box">
      <h2>{d === "thread" && <span className="sr-only">Top </span>}{dimensions[d]}</h2>
      {!breakdown[d].length && <span className="meta">No activity</span>}
      {breakdown[d].slice(0, 6).map(row => <div key={row.id} className="dv-mini">
        <span>{d === "model" ? <ModelName name={row.name}/> : row.name}<small>{row.models.join(" · ")}</small></span>
        {selected && <span title={shareHint}><span className="sr-only">Token share </span>{percent(row.sharePercent)}</span>}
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
  const [tab, setTab] = useState<Tab>("model");
  const [page, setPage] = useState<Drill | "Skill usage" | "JSON export" | null>(null);
  const [menu, setMenu] = useState(false);
  // A subscription drilldown is already part of the overview response.
  const target = typeof page === "object" && page && page.kind !== "subscription"
    ? { kind: page.kind, id: page.id } : undefined;
  const prefix = [...hostKey(host), "usage-analytics"];
  const query = useQuery({
    queryKey: [...prefix, "dashboard", range, target],
    enabled: page !== "Skill usage", staleTime: 30_000, retry: false,
    queryFn: () => window.nexus.call(host.serverId, "getUsageDashboard",
      { range, target, tzOffsetMinutes: -new Date().getTimezoneOffset() }).then(unwrap)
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
  const subscription = typeof page === "object" && page?.kind === "subscription"
    ? data?.subscriptions?.find(s => s.pool === page.id) : undefined;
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
    <div className="dv-body" key={typeof page === "string" || !page ? String(page) : page.id}>
      {page === "Skill usage" ? <SkillUsageView host={host} range={range}/> : <>
        {query.isError && <p role="status">{data ? "Refresh failed. Showing saved data." : query.error.message}
          <button onClick={() => void query.refetch()}>Retry</button></p>}
        {!data && query.isLoading && <p>Loading…</p>}
        {data && (page === "JSON export" ? <Export data={data}/>
          : page?.kind === "subscription" ? subscription ? <SubscriptionDetail item={subscription}/> : <p className="meta">—</p>
          : page ? <Detail data={data} target={page as Destination}/>
          : <Home data={data} tab={tab} setTab={setTab} open={setPage}/>)}
      </>}
    </div>
  </div>;
}
