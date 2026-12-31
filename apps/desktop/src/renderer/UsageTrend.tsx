import {
  count, legend, priceHint, summaryView, usd,
  type Dashboard, type DashboardUsageAmounts, type DashboardUsageDay
} from "@nexus/client/dashboard";
import { formatTokenCount as tokens } from "@nexus/client/usageAnalytics";

export type Unit = "usd" | "tokens";
const units: Array<[Unit, string]> = [["usd", "API equivalent"], ["tokens", "Tokens"]];
// Stacking order, bottom first. Colors are assigned by these keys in styles.
const kinds = [
  ["cachedInput", "Cached input"], ["uncachedInput", "Uncached input"],
  ["cacheWrite", "Cache write"], ["output", "Output"]
] as const;

const total = (item: DashboardUsageAmounts) => item.tokens &&
  kinds.reduce((n, [key]) => n + (item.tokens![key] ?? 0), 0);
const value = (item: DashboardUsageAmounts, unit: Unit) => unit === "usd" ? item.apiEquivalentCostUsd : total(item);
const amount = (n: number | null, unit: Unit) => unit === "usd" ? usd(n) : tokens(n);
const missing = (item: DashboardUsageAmounts, unit: Unit) =>
  item.unmeasuredTurns + (unit === "usd" ? item.unpricedTurns : 0);
const turnCount = (n: number) => count(n) + (n === 1 ? " turn" : " turns");
const dayLabel = (date: string) =>
  new Date(date + "T00:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

// Visible text carries no missing-data wording; `*` and `—` do. Screen readers get it from `spoken`.
function describe(day: DashboardUsageDay, unit: Unit, spoken = false) {
  const main = value(day, unit);
  const parts = unit === "tokens" && day.tokens && day.turns
    ? kinds.map(([key, name]) => `${name} ${count(day.tokens![key])}`) : [];
  return [
    `${dayLabel(day.date)}: ${main === null ? spoken ? "not measured" : "—"
      : unit === "usd" ? usd(main) : count(main) + " tokens"}`,
    ...parts, turnCount(day.turns),
    spoken && main !== null && missing(day, unit) ? "some turns missing" : ""
  ].filter(Boolean).join(" · ");
}

function Chart({ days, unit }: { days: DashboardUsageDay[]; unit: Unit }) {
  const known = days.flatMap(day => value(day, unit) ?? []);
  const max = Math.max(0, ...known);
  // A label under every bar stops fitting past about ten days.
  const step = Math.ceil(days.length / 8);
  return <figure className="dv-trend">
    <figcaption className="dv-line">
      <span>Daily</span>
      <span>Max {amount(known.length ? max : null, unit)}</span>
    </figcaption>
    <ul aria-label={`Daily ${unit === "usd" ? "API equivalent" : "tokens"}`}>
      {days.map((day, i) => {
        const main = value(day, unit);
        return <li key={day.date} tabIndex={0} aria-label={describe(day, unit, true)} title={describe(day, unit)}
          data-state={main === null ? "unmeasured" : missing(day, unit) ? "partial" : "complete"}>
          <span className="dv-plot" aria-hidden>
            {main === null ? <em>—</em> : <>
              {missing(day, unit) > 0 && <em>*</em>}
              {main > 0 && <span className="dv-bar" style={{ height: 100 * main / max + "%" }}>
                {unit === "usd" ? <i data-kind="usd" style={{ flexGrow: 1 }}/>
                  : kinds.map(([key]) => !!day.tokens![key] &&
                    <i key={key} data-kind={key} style={{ flexGrow: day.tokens![key]! }}/>)}
              </span>}
            </>}
          </span>
          <small aria-hidden>{(days.length - 1 - i) % step === 0 ? dayLabel(day.date) : ""}</small>
        </li>;
      })}
    </ul>
  </figure>;
}

function Breakdown({ item }: { item: DashboardUsageAmounts }) {
  return <dl className="dv-kinds">{kinds.map(([key, name]) => {
    const n = item.tokens?.[key] ?? null;
    return <div key={key}>
      <dt data-kind={key}>{name}</dt>
      <dd title={n === null ? undefined : count(n) + " tokens"}>{count(n)}</dd>
    </div>;
  })}</dl>;
}

/** Period total and daily trend. Older Hosts send no usage, so only the amount they know is shown. */
export function UsageTrend({ data, unit: selected, setUnit }: {
  data: Dashboard; unit: Unit; setUnit: (unit: Unit) => void;
}) {
  const usage = data.usage;
  const unit = usage ? selected : "usd";
  const view = summaryView(data);
  const parts = legend(data);
  const sum = usage ? value(usage.total, unit) : data.apiEquivalentCostUsd;
  return <section className="dv-box dv-usage">
    {usage && <div className="ui-segmented" role="group" aria-label="Unit">{units.map(([id, name]) =>
      <button key={id} aria-pressed={unit === id} onClick={() => setUnit(id)}>{name}</button>)}</div>}
    <div className="dv-hero">
      <div className="dv-figures">
        <div>
          {unit === "usd" ? <h2 title={priceHint}>API equivalent <span>(estimate)</span></h2> : <h2>Tokens</h2>}
          <strong title={unit === "tokens" && sum !== null ? count(sum) + " tokens" : undefined}>{amount(sum, unit)}</strong>
        </div>
        <div><h2>Turns</h2><strong>{count(view.turns)}</strong></div>
      </div>
      {usage && unit === "tokens" ? <Breakdown item={usage.total}/> : <div>
        <div className="dv-track">{parts.map(p => <i key={p.name} data-pool={p.name} style={{ width: p.width + "%" }}/>)}</div>
        <div className="dv-legend">{parts.map(p => <span key={p.name} data-pool={p.name}>{p.name} <b>{usd(p.amount)}</b></span>)}</div>
      </div>}
    </div>
    {usage ? <>
      {usage.total.turns ? <Chart days={usage.daily} unit={unit}/>
        : <p className="meta">No activity in this range</p>}
    </> : <p className="meta">Update this Host to see the daily trend and token breakdown.</p>}
  </section>;
}
