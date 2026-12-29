import { useEffect, useState } from "react";
import { useQueries } from "@tanstack/react-query";
import { ChevronDown } from "lucide-react";
import { BACKEND_LABELS } from "@nexus/client/types";
import { countdown, remainingPercent, resetLabel, resetTimestamp } from "@nexus/client/usageCalendar";
import { BackendIcon } from "./BackendIcon";
import { unwrap, type HostStatus } from "../shared/bridge";

export const quotaTone = (left: number) => left < 20 ? "is-low" : left < 50 ? "is-warn" : "";

/** Usage of every connected host that reports it; one query per host, shared by its readers. */
function useHostUsage(hosts: HostStatus[]) {
  const available = hosts.filter(host => host.state === "connected" && host.info?.capabilities.usage === true);
  const results = useQueries({ queries: available.map(host => ({
    queryKey: ["host", host.serverId, host.deviceId, "usage"], retry: false, refetchInterval: 60000,
    queryFn: () => window.nexus.call(host.serverId, "getUnifiedUsage").then(unwrap)
  })) });
  return { available, results };
}

/** The window closest to running out across hosts, for the status bar. */
export function useLowestQuota(hosts: HostStatus[]) {
  const { available, results } = useHostUsage(hosts);
  const known = available.flatMap((host, index) => results[index]!.isError ? [] : (results[index]!.data?.backends ?? [])
    .filter(item => !item.error).flatMap(item => item.windows.flatMap(window => {
      const left = remainingPercent(window);
      return left === null ? [] : [{ host, backend: item.backend, label: window.label, left }];
    })));
  return known.length ? known.reduce((low, row) => row.left < low.left ? row : low) : null;
}

/** Remaining quota of each connected host, at the foot of the Providers navigator. */
export function SidebarUsage({ hosts, open }: { hosts: HostStatus[]; open: (host: HostStatus) => void }) {
  // One line per provider by default: the window closest to running out.
  const [expanded, setExpanded] = useState(() => localStorage.getItem("nexus.desktop.usage-expanded") === "1");
  const [now, setNow] = useState(Date.now);
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 60000); return () => clearInterval(timer); }, []);
  const { available, results } = useHostUsage(hosts);
  if (!available.length) return null;
  const toggle = () => { localStorage.setItem("nexus.desktop.usage-expanded", expanded ? "0" : "1"); setExpanded(!expanded); };
  return <section className="sidebar-usage" aria-label="Provider usage">
    <button className="disclosure" aria-expanded={expanded} onClick={toggle}><ChevronDown size={13} className={expanded ? "" : "collapsed"} />Usage</button>
    {available.map((host, index) => {
      const result = results[index]!;
      const backends = (result.data?.backends ?? []).filter(item => item.windows.length);
      return <div key={host.serverId}>
        {hosts.length > 1 && <div className="usage-host">{host.name}</div>}
        {backends.map(item => {
          const rows = item.windows.map((window, i) => {
            const left = result.isError || item.error ? null : remainingPercent(window);
            const reset = resetTimestamp(window);
            const title = [BACKEND_LABELS[item.backend].full, window.quotaGroupLabel, window.label, left === null ? "Unknown" : Math.round(left) + "% left", resetLabel(window, now), countdown(reset, now)].filter(Boolean).join(" · ");
            return { key: (window.bucketId ?? window.label) + i, label: window.label, left, title };
          });
          const lowest = rows.reduce((a, b) => b.left !== null && (a.left === null || b.left < a.left) ? b : a);
          const gauge = (left: number | null) => <span className="ui-gauge"><span className={"ui-gauge-fill " + quotaTone(left ?? 100)} style={{ width: (left ?? 0) + "%" }} /></span>;
          const percent = (left: number | null) => left === null ? "—" : Math.round(left) + "%";
          return <button className={"usage-backend" + (expanded ? " expanded" : "")} key={item.backend} onClick={() => open(host)} title={expanded ? undefined : lowest.title} aria-label={BACKEND_LABELS[item.backend].full + " usage on " + host.name}>
            <BackendIcon backend={item.backend} />
            {expanded ? <span className="usage-bars">{rows.map(row => <span className="usage-bar" key={row.key} title={row.title}>
              <small>{row.label}</small><small className="usage-left">{percent(row.left)} left</small>{gauge(row.left)}
            </span>)}</span> : <span className="usage-line">{gauge(lowest.left)}<small className="usage-left">{percent(lowest.left)} left</small></span>}
          </button>;
        })}
        {!backends.length && <p className="empty-small">{result.isLoading ? "Loading…" : result.isError ? "Usage unavailable" : "No quota reported"}</p>}
      </div>;
    })}
  </section>;
}
