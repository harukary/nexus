import { useEffect, useState } from "react";
import { BACKEND_LABELS, type BackendUsageSummary } from "@nexus/client/types";
import { calendarDays, countdown, remainingPercent, resetCalendarPosition, resetLabel, resetTimestamp } from "@nexus/client/usageCalendar";
import { BackendIcon } from "./BackendIcon";

export function useNow() {
  const [now, setNow] = useState(Date.now);
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 60000); return () => clearInterval(timer); }, []);
  return now;
}

/** Weekly quota resets of every backend on one eight-day axis. */
export function UsageCalendar({ backends, now }: { backends: BackendUsageSummary[]; now: number }) {
  const rows = backends.flatMap(item => item.windows.filter(window => (window.durationMinutes ?? 0) >= 7 * 1440 || /week/i.test(window.label))
    .map(window => ({ item, window })));
  if (!rows.length) return null;
  const days = calendarDays(now);
  return <section className="ui-card usage-calendar" aria-label="Weekly reset calendar">
    <div className="calendar-row calendar-head"><span /><span className="calendar-track">{days.map((day, i) => <span key={i}>{i === 0 ? "Today" : day.toLocaleDateString("en-US", { weekday: "short" })}<small>{day.getDate()}</small></span>)}</span></div>
    {rows.map(({ item, window }, i) => {
      const position = resetCalendarPosition(resetTimestamp(window), now), left = remainingPercent(window);
      const title = [resetLabel(window, now), countdown(resetTimestamp(window), now)].filter(Boolean).join(" · ");
      return <div className="calendar-row" key={item.backend + i} title={title}>
        <span className="calendar-name"><BackendIcon backend={item.backend} />{window.quotaGroupLabel ?? BACKEND_LABELS[item.backend].full}<strong>{left === null ? "—" : Math.round(left) + "%"}</strong></span>
        <span className="calendar-track">{days.map((_, d) => <span key={d} />)}{position !== null && <i style={{ left: position + "%" }} aria-label={"Resets " + title} role="img" />}</span>
      </div>;
    })}
  </section>;
}
