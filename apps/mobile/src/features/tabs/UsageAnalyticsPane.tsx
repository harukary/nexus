import React, { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, Ellipsis, RefreshCw } from "lucide-react-native";
import * as Clipboard from "expo-clipboard";
import {
  approx, count, cycleDate, dashboardJson, daySlots, detail, dimensions, equiv, formatDurationMinutes, getUsageDashboard,
  heatmapGrid, highWaste, legend, modelHighlights, modelLabel, originBars, percent, poolChips, poolShare, priceHint,
  rangeLabel, ranges, shareHint, summaryView, usd, usdPerUnit, weekdays, workShare,
  type Dashboard, type DashboardBot, type DashboardRange, type DashboardSubscription, type DashboardTarget,
  type DashboardWeeklyCycle, type Pool, type Rank
} from "@nexus/client/dashboard";
import { formatTokenCount as tokens } from "@nexus/client/usageAnalytics";
import type { HostConnection } from "../../state/authStore";
import { BottomSheetModal } from "../../components/BottomSheetModal";
import { MONO_FONT_FAMILY, useTheme } from "../../theme";
import { dashboardKey, poolColor, refreshUsageAnalytics, usageAnalyticsHostKey } from "./dashboardModel";
import { SkillUsageList } from "./SkillUsageList";

type Destination = DashboardTarget & { name: string };
type Drill = Destination | { kind: "subscription"; id: string; name: string };
type Tab = "model" | "bot" | "thread";
type Props = { hideTitle?: boolean; host: HostConnection | undefined; active: boolean; onOpenThread?: (id: string) => void };
type Sheet = Drill | "Skill usage" | "JSON export" | "Dashboard";

const breakdownTabs: Tab[] = ["model", "bot", "thread"];

function usePalette() {
  const { theme: { colors, radius } } = useTheme();
  return {
    colors,
    text: { color: colors.fg.primary, fontSize: 13, fontVariant: ["tabular-nums" as const] },
    quiet: { color: colors.fg.secondary, fontSize: 11, fontVariant: ["tabular-nums" as const] },
    box: { padding: 13, borderRadius: radius.lg, borderWidth: 1, borderColor: colors.border.subtle, gap: 10 },
    divider: { borderTopWidth: StyleSheet.hairlineWidth, borderColor: colors.border.subtle, paddingVertical: 9 }
  };
}

function Bar({ width, color, height = 4 }: { width: number; color: string; height?: number }) {
  const { colors } = usePalette();
  return <View style={[s.track, { height, backgroundColor: colors.bg.pressed }]}>
    <View style={{ width: `${Math.min(100, width)}%`, backgroundColor: color }}/>
  </View>;
}

function Stat({ label, value, tone, large }: { label: string; value: string; tone?: "attention" | "danger" | undefined; large?: boolean }) {
  const { colors, quiet, text } = usePalette();
  return <View style={s.fill}>
    <Text style={quiet}>{label}</Text>
    <Text style={[text, s.bold, large && { fontSize: 22 }, tone && { color: colors.status[tone] }]}>{value}</Text>
  </View>;
}

function Chips({ row }: { row: Rank }) {
  const { colors, quiet } = usePalette();
  return <View style={[s.line, { flexWrap: "wrap" }]}>
    {poolChips(row).map(p => <Text key={p.pool} style={[quiet, s.chip, { borderColor: colors.border.subtle }]}>
      {p.name} {percent(p.sharePercent)}</Text>)}
  </View>;
}

function Hero({ data }: { data: Dashboard }) {
  const { colors, quiet, text, box } = usePalette();
  const parts = legend(data);
  const view = summaryView(data);
  return <View style={box}>
    <View style={[s.line, { flexWrap: "wrap", justifyContent: "space-between", columnGap: 20 }]}>
      <View>
        <Text style={quiet} accessibilityLabel={priceHint}>API equivalent</Text>
        <Text style={[text, s.figure]}>{usd(data.apiEquivalentCostUsd)}</Text>
      </View>
      <View>
        <Text style={quiet}>Turns</Text>
        <Text style={[text, s.figure]}>{count(view.turns)}</Text>
      </View>
    </View>
    <View style={[s.track, { height: 7, backgroundColor: colors.bg.pressed }]}>
      {parts.map(p => <View key={p.name} style={{ width: `${p.width}%`, backgroundColor: poolColor(p.name, colors) }}/>)}
    </View>
    <View style={[s.line, { flexWrap: "wrap" }]}>
      {parts.map(p => <View key={p.name} style={[s.line, { width: "47%" }]}>
        <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: poolColor(p.name, colors) }}/>
        <Text style={[quiet, s.fill]}>{p.name}</Text><Text style={text}>{usd(p.amount)}</Text>
      </View>)}
    </View>
  </View>;
}

function Losses({ data }: { data: Dashboard }) {
  const { colors, quiet, text, box, divider } = usePalette();
  const items = summaryView(data).subscriptions;
  const value = [text, s.bold, s.loss];
  return <View style={[box, { gap: 0 }]}>
    <View style={[s.line, { paddingBottom: 6 }]}>
      <Text style={[quiet, s.fill]}>Subscription</Text>
      <Text style={[quiet, s.loss]}>Wasted</Text>
      <Text style={[quiet, s.loss]}>Limit stalled</Text>
    </View>
    {!items.length && <Text style={[quiet, divider]}>—</Text>}
    {items.map(item => <View key={item.pool} accessible style={[s.line, divider]}
      accessibilityLabel={`${item.name}: wasted ${approx(item.avgWastedPercent, item.approximate)}, limit stalled ${formatDurationMinutes(item.stalledMinutes)}`}>
      <Text style={[text, s.bold, s.fill]} numberOfLines={1}>{item.name}</Text>
      <Text style={[value, highWaste(item.avgWastedPercent) && { color: colors.status.attention }]}>
        {approx(item.avgWastedPercent, item.approximate)}</Text>
      <Text style={[value, item.stalledMinutes > 0 && { color: colors.status.danger }]}>
        {formatDurationMinutes(item.stalledMinutes)}</Text>
    </View>)}
  </View>;
}

function Subscriptions({ data, open }: { data: Dashboard; open: (page: Drill) => void }) {
  const { colors, quiet, text, box, divider } = usePalette();
  const items = summaryView(data).subscriptions;
  return <View style={box}>
    <Text style={[text, s.title]} accessibilityRole="header">Subscriptions (Weekly)</Text>
    {!items.length && <Text style={quiet}>—</Text>}
    {items.map(item => <Pressable key={item.pool} accessibilityRole="button" style={[divider, s.action, { gap: 7 }]}
      onPress={() => open({ kind: "subscription", id: item.pool, name: item.name })}>
      <View style={s.line}>
        <Text style={[text, s.bold, s.fill]} numberOfLines={1}>{item.name}</Text>
        <ChevronRight size={15} color={colors.fg.secondary}/>
      </View>
      <View style={s.line}>
        <Stat label="Used" value={percent(item.currentUsedPercent)}/>
        <Stat label="Wasted" value={approx(item.avgWastedPercent, item.approximate)}
          tone={highWaste(item.avgWastedPercent) ? "attention" : undefined}/>
        <Stat label="Stalled" value={formatDurationMinutes(item.stalledMinutes)} tone={item.stalledMinutes > 0 ? "danger" : undefined}/>
      </View>
      <Bar width={item.currentUsedPercent ?? 0} height={8} color={poolColor(item.name, colors)}/>
      <View style={s.line}>
        <Stat label="API equivalent" value={usd(item.apiEquivalentCostUsd)}/>
        <Stat label="$/1%" value={usd(item.usdPerPercent)}/>
        <Stat label="Turns" value={count(item.turns)}/>
        <Stat label="$/Turn" value={usd(item.usdPerTurn)}/>
      </View>
    </Pressable>)}
  </View>;
}

function ModelRows({ rows, data, open }: { rows: Rank[]; data: Dashboard; open: (page: Drill) => void }) {
  const { colors, quiet, text, box, divider } = usePalette();
  const best = modelHighlights(rows);
  const max = Math.max(0, ...rows.map(row => row.apiEquivalentCostUsd ?? 0));
  const cell = [text, { fontSize: 12, textAlign: "right" as const }];
  return <View style={s.stack}>
    <View style={[box, { gap: 0 }]}>
      <View style={s.columns}>
        <Text style={[quiet, s.fill]}>Model</Text>
        <Text style={[quiet, s.pool]} accessibilityLabel={shareHint}>Pool %</Text>
        <Text style={[quiet, s.turns]}>Turns</Text>
        <Text style={[quiet, s.cost]} accessibilityLabel="API equivalent">API eq.</Text>
        <Text style={[quiet, s.unit]}>$/Turn</Text>
      </View>
      {rows.map(row => <Pressable key={(row.pool ?? "") + row.id} accessibilityRole="button" style={[divider, s.action, { gap: 5 }]}
        onPress={() => open({ kind: "model", id: row.id, name: row.name })}>
        <View style={s.columns}>
          <View style={s.fill}>
            <Text style={[text, { fontFamily: MONO_FONT_FAMILY, fontSize: 12 }]} numberOfLines={1}
              accessibilityLabel={equiv(row.name) ? row.name + ". " + priceHint : undefined}>{row.name}</Text>
            <Text style={quiet} numberOfLines={1} adjustsFontSizeToFit>{modelLabel(row)}</Text>
          </View>
          <Text style={[cell, s.pool]}>{percent(poolShare(row))}</Text>
          <Text style={[cell, s.turns]}>{count(row.turns)}</Text>
          <Text style={[cell, s.cost, s.bold]}>{usd(row.apiEquivalentCostUsd)}</Text>
          <Text style={[cell, s.unit]}>{usd(row.usdPerTurn ?? null)}</Text>
        </View>
        <Bar height={3} width={max ? 100 * (row.apiEquivalentCostUsd ?? 0) / max : 0} color={colors.accent.solid}/>
      </Pressable>)}
      <View style={[s.columns, divider]}>
        <Text style={[text, s.fill, s.bold]}>Total</Text>
        <Text style={[cell, s.pool]}/>
        <Text style={[cell, s.turns]}>{count(data.turns)}</Text>
        <Text style={[cell, s.cost, s.bold]}>{usd(data.apiEquivalentCostUsd)}</Text>
        <Text style={[cell, s.unit]}>{usdPerUnit(data.apiEquivalentCostUsd, data.turns)}</Text>
      </View>
    </View>
    <View style={[s.line, { alignItems: "stretch", gap: 10 }]}>
      <View style={[box, s.fill, { gap: 3 }]}>
        <Stat large label="Lowest $/Turn" value={usd(best.cheapest?.usdPerTurn ?? null)}/>
        <Text style={quiet} numberOfLines={1}>{best.cheapest?.name}</Text>
      </View>
      <View style={[box, s.fill, { gap: 3 }]}>
        <Stat large label="Highest Cache" value={percent(best.cached?.cacheHitPercent ?? null)}/>
        <Text style={quiet} numberOfLines={1}>{best.cached?.name}</Text>
      </View>
    </View>
  </View>;
}

function Bot({ bot, open }: { bot: DashboardBot; open: (page: Drill) => void }) {
  const { colors, text, box } = usePalette();
  const work = workShare(bot);
  return <Pressable accessibilityRole="button" style={box} onPress={() => open({ kind: "bot", id: bot.id, name: bot.name })}>
    <View style={s.line}>
      <Text style={[text, s.bold, s.fill]} numberOfLines={2}>{bot.name}</Text>
      <ChevronRight size={15} color={colors.fg.secondary}/>
    </View>
    <View style={s.line}>
      <Stat label="API equivalent" value={usd(bot.apiEquivalentCostUsd)}/>
      <Stat label="Turns" value={count(bot.turns)}/>
      <Stat label="$/Turn" value={usd(bot.usdPerTurn ?? null)}/>
    </View>
    <Chips row={bot}/>
    <View style={[s.track, { height: 3, backgroundColor: colors.bg.pressed }]}>
      {work !== null && <><View style={{ width: `${100 - work}%`, backgroundColor: colors.fg.muted }}/>
        <View style={{ width: `${work}%`, backgroundColor: colors.accent.solid }}/></>}
    </View>
    <View style={[s.line, { alignItems: "flex-start", gap: 12 }]}>
      {(["home", "work"] as const).map(name => {
        const lane = bot[name];
        return <View key={name} style={[s.fill, { gap: 6 }]}>
          <Text style={[text, s.bold]}>{name === "home" ? "Home" : "Work"}</Text>
          <View style={s.line}>
            {name === "home" ? <Stat label="cron" value={count(lane?.cronTurns)}/>
              : <Stat label="of Bot $" value={percent(work === null ? null : Math.round(work))}/>}
            <Stat label="API equivalent" value={usd(lane?.apiEquivalentCostUsd ?? null)}/>
          </View>
          <View style={s.line}>
            <Stat label="Turns" value={count(lane?.turns)}/>
            <Stat label="$/Turn" value={usd(lane?.usdPerTurn ?? null)}/>
          </View>
        </View>;
      })}
    </View>
  </Pressable>;
}

function Threads({ rows, open }: { rows: Rank[]; open: (page: Drill) => void }) {
  const { colors, quiet, text, box, divider } = usePalette();
  return <View style={[box, { gap: 0 }]}>
    {!rows.length && <Text style={quiet}>No direct Threads in this range</Text>}
    {rows.map(row => <Pressable key={row.id} accessibilityRole="button" style={[divider, s.action, { gap: 6 }]}
      onPress={() => open({ kind: "thread", id: row.id, name: row.name })}>
      <View style={s.line}>
        <Text style={[text, s.fill]} numberOfLines={2}>{row.name}</Text>
        <ChevronRight size={15} color={colors.fg.secondary}/>
      </View>
      <Chips row={row}/>
      <View style={s.line}>
        <Stat label="Ctx" value={percent(row.peakContextPercent ?? null)}/>
        <Stat label="API equivalent" value={usd(row.apiEquivalentCostUsd)}/>
        <Stat label="Turns" value={count(row.turns)}/>
        <Stat label="$/Turn" value={usd(row.usdPerTurn ?? null)}/>
      </View>
    </Pressable>)}
  </View>;
}

function Breakdown({ data, open }: { data: Dashboard; open: (page: Drill) => void }) {
  const { colors, quiet, text } = usePalette();
  const [tab, setTab] = useState<Tab>("model");
  const [limit, setLimit] = useState(20);
  const view = summaryView(data);
  const rows = tab === "model" ? view.models : tab === "bot" ? view.bots : view.threads;
  return <View style={s.stack}>
    <View style={[s.segment, { backgroundColor: colors.bg.subtle }]}>
      {breakdownTabs.map(d => <Pressable key={d} accessibilityRole="tab" accessibilityLabel={`${dimensions[d]} breakdown`} accessibilityState={{ selected: tab === d }}
        onPress={() => { setTab(d); setLimit(20); }}
        style={[s.choice, s.fill, tab === d && { backgroundColor: colors.bg.raised }]}>
        <Text style={[tab === d ? text : quiet, { fontSize: 12 }]}>{dimensions[d]}</Text>
      </Pressable>)}
    </View>
    {tab !== "thread" && !rows.length && <Text style={quiet}>No activity in this range</Text>}
    {tab === "model" ? !!rows.length && <ModelRows rows={view.models.slice(0, limit)} data={data} open={open}/>
      : tab === "bot" ? view.bots.slice(0, limit).map(bot => <Bot key={bot.id} bot={bot} open={open}/>)
      : <Threads rows={view.threads.slice(0, limit)} open={open}/>}
    {rows.length > limit && <Pressable accessibilityRole="button" style={s.action} onPress={() => setLimit(limit + 20)}>
      <Text style={text}>Show more</Text></Pressable>}
  </View>;
}

function CycleChart({ cycles, color }: { cycles: DashboardWeeklyCycle[]; color: string }) {
  const { colors, quiet, text } = usePalette();
  if (!cycles.length) return <Text style={quiet}>No Weekly cycle observed</Text>;
  return <View style={[s.line, { alignItems: "flex-end", gap: 10 }]}>
    {cycles.map(cycle => <View key={cycle.startedAt} accessible style={s.column}
      accessibilityLabel={`${cycleDate(cycle)}: used ${percent(cycle.usedPercent)}, wasted ${percent(cycle.wastedPercent)}, stalled ${formatDurationMinutes(cycle.stalledMinutes)}`}>
      <Text style={quiet}>{approx(cycle.usedPercent, cycle.approximate)}</Text>
      <View style={[s.stacked, { backgroundColor: colors.bg.pressed }]}>
        {cycle.wastedPercent !== null && <View style={{
          height: `${cycle.wastedPercent}%`, opacity: 0.35,
          backgroundColor: highWaste(cycle.wastedPercent) ? colors.status.attention : colors.fg.muted
        }}/>}
        <View style={{ height: `${cycle.usedPercent}%`, backgroundColor: color, marginTop: "auto" }}/>
      </View>
      <Text style={quiet}>{cycle.inProgress ? "Now" : cycleDate(cycle)}</Text>
      <Text style={[text, { fontSize: 11 }, cycle.stalledMinutes > 0 && { color: colors.status.danger }]}>
        {formatDurationMinutes(cycle.stalledMinutes)}</Text>
    </View>)}
  </View>;
}

function Heatmap({ cells, color }: { cells: DashboardSubscription["heatmap"]; color: string }) {
  const { colors, quiet } = usePalette();
  return <View style={{ gap: 2 }}>
    <View style={s.heatRow}>
      <View style={s.weekday}/>
      {daySlots.map(slot => <Text key={slot} style={[quiet, s.fill, { fontSize: 9, textAlign: "center" }]} numberOfLines={1}>{slot}</Text>)}
    </View>
    {heatmapGrid(cells).map((row, day) => <View key={day} style={s.heatRow}>
      <Text style={[quiet, s.weekday]}>{weekdays[day]}</Text>
      {row.map(cell => <View key={cell.slot} accessible accessibilityLabel={cell.label}
        style={[s.heatCell, { backgroundColor: colors.bg.pressed }]}>
        {cell.level > 0 && <View style={[StyleSheet.absoluteFill, { backgroundColor: color, opacity: cell.level / 4 }]}/>}
      </View>)}
    </View>)}
  </View>;
}

function SubscriptionDetail({ item }: { item: DashboardSubscription }) {
  const { colors, quiet, text, box } = usePalette();
  const color = poolColor(item.name, colors);
  return <View style={s.stack}>
    <View style={box}>
      <Text style={[text, s.title]} accessibilityRole="header">Weekly cycles</Text>
      <CycleChart cycles={item.cycles} color={color}/>
      <View style={s.line}>
        <View style={[s.swatch, { backgroundColor: color }]}/><Text style={quiet}>Used</Text>
        <View style={[s.swatch, { backgroundColor: colors.fg.muted, opacity: 0.35 }]}/><Text style={quiet}>Wasted</Text>
        <Text style={quiet}>Bottom: stalled</Text>
      </View>
    </View>
    <View style={box}>
      <Text style={[text, s.title]} accessibilityRole="header">Activity</Text>
      <Heatmap cells={item.heatmap} color={color}/>
    </View>
    <View style={box}>
      <Text style={[text, s.title]} accessibilityRole="header">By origin</Text>
      {originBars(item.origins).map(row => <View key={row.id} style={s.line}>
        <Text style={[text, { width: 50 }]}>{row.name}</Text>
        <View style={s.fill}><Bar width={row.sharePercent ?? 0} color={color}/></View>
        <Text style={[text, s.cost]}>{usd(row.apiEquivalentCostUsd)}</Text>
        <Text style={[quiet, s.pool]}>{percent(row.sharePercent)}</Text>
      </View>)}
    </View>
  </View>;
}

function PoolModels({ pool }: { pool: Pool }) {
  const { colors, quiet, text, box, divider } = usePalette();
  return <View style={box}>
    <View style={s.line}>
      <Text style={[text, s.bold, s.fill]}>{pool.name}</Text>
      <Text style={text} accessibilityLabel={`Token share ${percent(pool.sharePercent)}, API equivalent ${usd(pool.apiEquivalentCostUsd)}`}>
        {percent(pool.sharePercent)} · {usd(pool.apiEquivalentCostUsd)}
      </Text>
    </View>
    <View style={s.line}>
      <Text style={[quiet, s.fill]}>Model</Text><Text style={[quiet, s.share]} accessibilityLabel={shareHint}>Share</Text>
      <Text style={[quiet, s.cost]} accessibilityLabel={priceHint}>$</Text><Text style={[quiet, s.tokens]}>Tokens</Text>
    </View>
    {pool.breakdown?.model.map(row => <View key={row.id} style={[divider, { gap: 7 }]}>
      <View style={s.line}>
        <Text style={[text, s.fill, { fontFamily: MONO_FONT_FAMILY, fontSize: 12 }]}
          accessibilityLabel={equiv(row.name) ? row.name + ". " + priceHint : undefined}>{row.name}</Text>
        <Text style={[text, s.share]}>{percent(row.sharePercent)}</Text>
        <Text style={[text, s.cost]}>{usd(row.apiEquivalentCostUsd)}</Text>
        <Text style={[text, s.tokens]}>{tokens(row.tokens)}</Text>
      </View>
      <Bar height={3} width={row.sharePercent ?? 100 * row.tokens / (pool.tokens || 1)} color={poolColor(pool.name, colors)}/>
    </View>)}
  </View>;
}

function Detail({ data, target }: { data: Dashboard; target: Destination }) {
  const { colors, quiet, text, box, divider } = usePalette();
  const [pool, setPool] = useState<string>();
  const { selected, groups, cards, breakdown } = detail(data, target, pool);
  return <View style={s.stack}>
    <View style={s.line}>
      <Text style={quiet} accessibilityLabel={rangeLabel(data)}>{data.window.range}</Text>
      <Text style={[text, s.title]} accessibilityLabel={`API equivalent ${usd(data.apiEquivalentCostUsd)}`}>{usd(data.apiEquivalentCostUsd)}</Text>
    </View>
    <View style={[s.line, { flexWrap: "wrap" }]}>
      {[undefined, ...data.pools].map(p => <Pressable key={p?.id ?? "all"} accessibilityRole="button"
        accessibilityState={{ selected: selected === p }} onPress={() => setPool(p?.id)}
        style={[s.choice, { paddingHorizontal: 10, borderRadius: 22, backgroundColor: selected === p ? colors.accent.solid : colors.bg.subtle }]}>
        <Text style={[text, selected === p && { color: colors.fg.onAccent }]}>{p?.name ?? "All"}</Text>
      </Pressable>)}
    </View>
    {groups.map(p => <PoolModels pool={p} key={p.id}/>)}
    {cards.map(d => <View key={d} style={box}>
      <Text style={[text, s.title]} accessibilityRole="header" accessibilityLabel={d === "thread" ? "Top Threads" : dimensions[d]}>{dimensions[d]}</Text>
      {!breakdown[d].length && <Text style={quiet}>No activity</Text>}
      {breakdown[d].slice(0, 6).map(row => <View key={row.id} style={[divider, { gap: 4 }]}>
        <View style={s.line}>
          <Text style={[text, s.fill]} accessibilityLabel={d === "model" && equiv(row.name) ? row.name + ". " + priceHint : undefined}>{row.name}</Text>
          {selected && <Text style={[text, s.share]} accessibilityLabel={`Token share ${percent(row.sharePercent)}`}>{percent(row.sharePercent)}</Text>}
          <Text style={[text, s.bold, s.cost]}>{usd(row.apiEquivalentCostUsd)}</Text>
        </View>
        <View style={s.line}><Text style={[quiet, s.fill]}>{row.models.join(" · ")}</Text>
          {selected && <Text style={quiet}>{tokens(row.tokens)} tokens</Text>}</View>
      </View>)}
    </View>)}
  </View>;
}

function Export({ data }: { data: Dashboard }) {
  const { text, quiet } = usePalette();
  const [detailed, setDetailed] = useState(false);
  const [status, setStatus] = useState("");
  const json = dashboardJson(data, detailed);
  return <View style={s.stack}>
    <Pressable accessibilityRole="checkbox" accessibilityLabel="Include details with identifiers" accessibilityState={{ checked: detailed }}
      style={s.action} onPress={() => { setDetailed(!detailed); setStatus(""); }}>
      <Text style={text}>{detailed ? "☑" : "☐"} Include IDs and details</Text>
    </Pressable>
    <Pressable accessibilityRole="button" style={s.action} onPress={() => void Clipboard.setStringAsync(json)
      .then(ok => setStatus(ok ? "Copied" : "Copy failed"), () => setStatus("Copy failed"))}>
      <Text style={text}>Copy JSON {status}</Text>
    </Pressable>
    <Text selectable style={[quiet, { fontFamily: MONO_FONT_FAMILY }]}>{json}</Text>
  </View>;
}

const tzOffsetMinutes = () => -new Date().getTimezoneOffset();

export function UsageAnalyticsPane({ host, active, onOpenThread, hideTitle }: Props) {
  const { colors, text, quiet } = usePalette();
  const client = useQueryClient();
  const [range, setRange] = useState<DashboardRange>("7d");
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  // A subscription drilldown is already part of the overview response.
  const target = typeof sheet === "object" && sheet && sheet.kind !== "subscription"
    ? { kind: sheet.kind, id: sheet.id } : undefined;
  const home = useQuery({
    queryKey: host ? dashboardKey(host, range) : ["usage-analytics", "none"],
    queryFn: ({ signal }) => getUsageDashboard(host!.client!, { range, tzOffsetMinutes: tzOffsetMinutes() }, signal),
    enabled: active && !!host?.client, staleTime: 30_000, retry: false
  });
  const drill = useQuery({
    queryKey: host && target ? dashboardKey(host, range, target) : ["usage-analytics", "closed"],
    queryFn: ({ signal }) => getUsageDashboard(host!.client!, { range, target, tzOffsetMinutes: tzOffsetMinutes() }, signal),
    enabled: active && !!host?.client && !!target, staleTime: 30_000, retry: false
  });
  if (!host?.client) return <Text style={quiet}>Connect a host to view usage.</Text>;
  const refresh = async () => {
    setRefreshing(true);
    try { await refreshUsageAnalytics(client, host); } finally { setRefreshing(false); }
  };
  const state = (query: typeof home) => query.isError ?
    <Pressable accessibilityRole="button" style={s.action} onPress={() => void query.refetch()}>
      <Text style={quiet}>{query.data ? "Refresh failed. Showing saved data." : query.error.message} · Retry</Text>
    </Pressable> : !query.data ? <Text style={quiet}>Loading…</Text> : null;
  const close = () => setSheet(null);
  const subscription = typeof sheet === "object" && sheet?.kind === "subscription"
    ? home.data?.subscriptions?.find(item => item.pool === sheet.id) : undefined;
  return <View style={s.stack}>
    <View style={[s.line, { flexWrap: "wrap" }]}>
      {!hideTitle && <Text accessibilityRole="header" style={[text, s.title, { flexGrow: 1 }]}>Dashboard</Text>}
      <View style={[s.segment, { backgroundColor: colors.bg.subtle }]}>
        {ranges.map(r => <Pressable key={r} accessibilityRole="tab" accessibilityState={{ selected: range === r }}
          style={[s.choice, range === r && { backgroundColor: colors.bg.raised }]} onPress={() => setRange(r)}>
          <Text style={text}>{r}</Text>
        </Pressable>)}
      </View>
      <Pressable accessibilityRole="button" accessibilityLabel="Refresh dashboard" style={s.choice} disabled={refreshing} onPress={refresh}>
        <RefreshCw size={17} color={colors.fg.secondary}/>
      </Pressable>
      <Pressable accessibilityRole="button" accessibilityLabel="More options" style={s.choice} onPress={() => setSheet("Dashboard")}>
        <Ellipsis size={19} color={colors.fg.primary}/>
      </Pressable>
    </View>
    {state(home)}
    {home.data && <>
      <Hero data={home.data}/><Losses data={home.data}/>
      <Subscriptions data={home.data} open={setSheet}/><Breakdown data={home.data} open={setSheet}/>
    </>}
    {sheet && <BottomSheetModal visible title={typeof sheet === "string" ? sheet : sheet.name}
      expanded={sheet !== "Dashboard"} onClose={close} scrollResetKey={typeof sheet === "string" ? sheet : sheet.id}>
      {sheet === "Dashboard" ? (["Skill usage", "JSON export"] as const).map(item =>
        <Pressable key={item} accessibilityRole="button" style={s.action} onPress={() => setSheet(item)}><Text style={text}>{item}</Text></Pressable>)
        : sheet === "Skill usage" ? <SkillUsageList host={host} active={active} range={range} queryKey={[...usageAnalyticsHostKey(host), "skills"]}/>
        : sheet === "JSON export" ? home.data ? <Export data={home.data}/> : state(home)
        : sheet.kind === "subscription" ? subscription ? <SubscriptionDetail item={subscription}/> : <Text style={quiet}>—</Text>
        : <>
          {state(drill)}
          {drill.data && <Detail data={drill.data} target={sheet as Destination}/>}
          {sheet.kind === "thread" && sheet.id !== "unassigned" && onOpenThread &&
            <Pressable accessibilityRole="button" style={s.action} onPress={() => { close(); onOpenThread(sheet.id); }}>
              <Text style={text}>Open thread ›</Text>
            </Pressable>}
        </>}
    </BottomSheetModal>}
  </View>;
}

const s = StyleSheet.create({
  stack: { gap: 14 },
  line: { flexDirection: "row", alignItems: "center", gap: 6 },
  columns: { flexDirection: "row", alignItems: "center", gap: 4 },
  fill: { flex: 1, minWidth: 0 },
  bold: { fontWeight: "600" },
  title: { fontWeight: "600", fontSize: 16 },
  figure: { fontWeight: "600", fontSize: 32, letterSpacing: -1 },
  chip: { borderWidth: 1, borderRadius: 999, paddingHorizontal: 7, paddingVertical: 1 },
  segment: { flexDirection: "row", padding: 3, borderRadius: 11 },
  choice: { alignItems: "center", justifyContent: "center", minWidth: 44, minHeight: 44, borderRadius: 9 },
  action: { minHeight: 44, justifyContent: "center" },
  track: { borderRadius: 4, overflow: "hidden", flexDirection: "row" },
  loss: { width: 88, textAlign: "right" },
  share: { width: 48, textAlign: "right" },
  pool: { width: 40, textAlign: "right" },
  turns: { width: 34, textAlign: "right" },
  cost: { width: 58, textAlign: "right" },
  unit: { width: 46, textAlign: "right" },
  tokens: { width: 52, textAlign: "right" },
  column: { flex: 1, maxWidth: 72, alignItems: "center", gap: 3 },
  stacked: { width: 36, height: 110, borderRadius: 4, overflow: "hidden" },
  swatch: { width: 8, height: 8, borderRadius: 2 },
  heatRow: { flexDirection: "row", alignItems: "center", gap: 2 },
  weekday: { width: 28 },
  heatCell: { flex: 1, height: 20, borderRadius: 3, overflow: "hidden" }
});
