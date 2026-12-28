import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { SharedSkillMode } from "@nexus/client/types";
import { formatByteSize, type SkillUsageAnalyticsItem, type UsageAnalyticsRange } from "@nexus/client/usageAnalytics";
import { unwrap, type HostStatus } from "../shared/bridge";
import { hostKey } from "./Navigation";
import type { UsageAnalyticsBackendFilter } from "./UsageAnalyticsPane";

type Filter = "all" | "zero" | "rare";
const FILTERS: readonly [Filter, string][] = [["all", "All"], ["zero", "No use"], ["rare", "Rare"]];
const matches = (item: SkillUsageAnalyticsItem, filter: Filter) =>
  filter === "all" || item.flags.includes(filter === "zero" ? "zero_use" : "rare_use");

export function SkillUsageView({ host, range, backend }: { host: HostStatus; range: UsageAnalyticsRange; backend: UsageAnalyticsBackendFilter }) {
  const queryClient = useQueryClient();
  const [filter, setFilter] = useState<Filter>("all");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const key = [...hostKey(host), "usage-analytics", "skills"];
  const skills = useQuery({
    queryKey: [...key, range, backend],
    enabled: host.state === "connected",
    retry: false,
    queryFn: () => window.nexus.call(host.serverId, "listSkillUsageAnalytics", { range, ...(backend === "all" ? {} : { backend }) }).then(unwrap)
  });
  const data = skills.data;

  const changeMode = async (item: SkillUsageAnalyticsItem, mode: SharedSkillMode) => {
    if (!data?.catalogRevision || !item.packageId) return;
    setSaving(true);
    setError("");
    try {
      const result = unwrap(await window.nexus.call(host.serverId, "updateSharedSkill", item.packageId, data.catalogRevision, mode));
      if (!result.lifecycle.published) throw new Error("Saved, but publication failed.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not change the Skill mode.");
    } finally {
      await queryClient.invalidateQueries({ queryKey: key });
      setSaving(false);
    }
  };

  if (!data) return <p className={skills.isError ? "error" : "meta"}>{skills.isError ? "Skill usage unavailable." : "Loading Skill usage…"}</p>;
  const tax = data.catalogTax;
  const items = data.items.filter(item => matches(item, filter));
  return <div className="usage-analytics-stack">
    <p className="meta">
      {tax.autoSkillCount} auto Skills list {formatByteSize(tax.totalAutoFrontmatterBytes)} of descriptions in each session.
      No use: {tax.zeroUseAutoCount} ({formatByteSize(tax.zeroUseAutoFrontmatterBytes)}) · Rare: {tax.rareAutoCount} ({formatByteSize(tax.rareAutoFrontmatterBytes)}).
      Older history can miss reads.
    </p>
    <div className="filter-chips usage-analytics-chips-tight" role="group" aria-label="Filter Skills">
      {FILTERS.map(([id, label]) => <button key={id} aria-pressed={filter === id} onClick={() => setFilter(id)}>{label}</button>)}
    </div>
    {error && <p className="error" role="alert">{error}</p>}
    <section className="ui-card"><div className="ui-card-body is-flush"><div className="ui-list">
      {items.map(item => <div key={item.packageId ?? item.name} className="inspector-record">
        <span className="completion-row">
          <span>
            <strong>{item.name}</strong>
            <small>{item.readCount} reads · {item.explicitCount} mentions · {item.referenceReadCount} reference reads · {item.conversationCount} threads</small>
            <small>{item.scope}{item.totalBytes === null ? "" : ` · description ${formatByteSize(item.frontmatterBytes)} · SKILL.md ${formatByteSize(item.totalBytes)}`}{item.lastUsedAt ? " · last " + new Date(item.lastUsedAt).toLocaleDateString() : ""}</small>
          </span>
        </span>
        {item.mode && <select aria-label={"Mode for " + item.name} value={item.mode} disabled={saving || !item.mutable}
          onChange={event => void changeMode(item, event.target.value as SharedSkillMode)}>
          <option value="auto">Auto</option><option value="manual">Manual</option><option value="disabled">Disabled</option>
        </select>}
      </div>)}
      {!items.length && <div className="ui-empty">No Skills match this filter.</div>}
    </div></div></section>
  </div>;
}
