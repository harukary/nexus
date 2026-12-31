import React, { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, Ellipsis, RefreshCw } from "lucide-react-native";
import * as Clipboard from "expo-clipboard";
import {
  priceHint, quotaHint, quotaLabel, rangeLabel, shareHint, windowsLabel,
  dashboardJson, detail, dimensions, equiv, getUsageDashboard, legend, percent, quotaRows, ranges, resetTime, tabs, usd,
  type Dashboard, type DashboardRange, type DashboardTarget, type Dimension, type Pool, type Quota
} from "@nexus/client/dashboard";
import { formatTokenCount as tokens } from "@nexus/client/usageAnalytics";
import type { HostConnection } from "../../state/authStore";
import { BottomSheetModal } from "../../components/BottomSheetModal";
import { MONO_FONT_FAMILY, useTheme } from "../../theme";
import { dashboardKey, poolColor, refreshUsageAnalytics, usageAnalyticsHostKey } from "./dashboardModel";
import { SkillUsageList } from "./SkillUsageList";

type Destination = DashboardTarget & { name: string };
type Props = { hideTitle?: boolean; host: HostConnection | undefined; active: boolean; onOpenThread?: (id: string) => void };
type Sheet = Destination | "Skill usage" | "JSON export" | "Dashboard";

function usePalette() {
  const { theme: { colors, radius } } = useTheme();
  return {
    colors,
    text: { color: colors.fg.primary, fontSize: 13, fontVariant: ["tabular-nums" as const] },
    quiet: { color: colors.fg.secondary, fontSize: 11 },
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

function Hero({ data }: { data: Dashboard }) {
  const { colors, quiet, text, box } = usePalette();
  const parts = legend(data);
  return <View style={box}>
    <View style={[s.line, { flexWrap: "wrap", justifyContent: "space-between" }]}>
      <Text style={quiet} accessibilityLabel={priceHint}>API equivalent</Text>
      <Text style={[text, s.figure]}>{usd(data.apiEquivalentCostUsd)}</Text>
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

function Quotas({ data, open }: { data: Dashboard; open: (page: Destination) => void }) {
  const { colors, quiet, text, box, divider } = usePalette();
  const [expanded, setExpanded] = useState(false);
  const { active, collapsed } = quotaRows(data);
  const render = (q: Quota) => {
    const color = q.measuredUsedPercent >= 80 ? colors.status.attention : colors.accent.text;
    return <Pressable key={q.id} accessibilityRole="button" accessibilityLabel={quotaLabel(q)} style={[divider, { gap: 6 }]}
      onPress={() => open({ kind: "quota", id: q.id, name: q.name })}>
      <View style={s.line}>
        <Text style={[text, s.fill, s.bold]}>{q.name}</Text>
        <Text style={[text, s.bold, { color }]}>{percent(q.measuredUsedPercent)}</Text>
        <ChevronRight color={colors.fg.secondary} size={15}/>
      </View>
      <Bar width={q.measuredUsedPercent} height={8} color={color}/>
      <View style={s.line}><Text style={[quiet, s.fill]}>Resets {resetTime(q)}</Text>
        <Text style={text}>{usd(q.apiEquivalentCostUsd)}</Text></View>
    </Pressable>;
  };
  return <View style={box}>
    <Text style={[text, s.title]}>Quotas</Text>
    {!data.quotas.length && <Text style={quiet}>No current quotas</Text>}
    {active.map(render)}
    {!!collapsed.length && <Pressable accessibilityRole="button" accessibilityLabel={windowsLabel(collapsed.length)} accessibilityState={{ expanded }}
      style={s.action} onPress={() => setExpanded(!expanded)}>
      <Text style={quiet}>5h &amp; unused ({collapsed.length}) {expanded ? "⌄" : "›"}</Text>
    </Pressable>}
    {expanded && collapsed.map(render)}
  </View>;
}

function Breakdown({ data, open }: { data: Dashboard; open: (page: Destination) => void }) {
  const { colors, quiet, text, box, divider } = usePalette();
  const [tab, setTab] = useState<Dimension>("bot");
  const [limit, setLimit] = useState(20);
  const rows = data.breakdown[tab];
  return <View style={box}>
    <View style={[s.segment, { backgroundColor: colors.bg.subtle }]}>
      {tabs.map(d => <Pressable key={d} accessibilityRole="tab" accessibilityLabel={`${dimensions[d]} breakdown`} accessibilityState={{ selected: tab === d }}
        onPress={() => { setTab(d); setLimit(20); }}
        style={[s.choice, s.fill, tab === d && { backgroundColor: colors.bg.raised }]}>
        <Text style={[tab === d ? text : quiet, { fontSize: 12 }]}>{dimensions[d]}</Text>
      </Pressable>)}
    </View>
    {!rows.length && <Text style={quiet}>No activity in this range</Text>}
    {rows.slice(0, limit).map(row => <Pressable key={row.id} accessibilityRole="button"
      onPress={() => open({ kind: tab, id: row.id, name: row.name })} style={[divider, { gap: 7 }]}>
      <View style={s.line}>
        <Text style={[text, s.fill]} numberOfLines={2}>{row.name}</Text><Text style={[text, s.bold]}>{usd(row.apiEquivalentCostUsd)}</Text>
        <ChevronRight size={15} color={colors.fg.secondary}/>
      </View>
      <Bar width={100 * (row.apiEquivalentCostUsd ?? 0) / (data.apiEquivalentCostUsd || 1)} color={colors.accent.solid}/>
    </Pressable>)}
    {rows.length > limit && <Pressable accessibilityRole="button" style={s.action} onPress={() => setLimit(limit + 20)}>
      <Text style={text}>Show more</Text></Pressable>}
  </View>;
}

function Models({ pool }: { pool: Pool }) {
  const { colors, quiet, text, box, divider } = usePalette();
  return <View style={box}>
    <View style={s.line}>
      <Text style={[text, s.bold, s.fill]}>{pool.quota?.name ?? pool.name}
        {pool.quota && <Text style={quiet}> {percent(pool.quota.measuredUsedPercent)} used</Text>}</Text>
      <Text style={text} accessibilityLabel={`Token share ${percent(pool.sharePercent)}, API equivalent ${usd(pool.apiEquivalentCostUsd)}`}>
        {percent(pool.sharePercent)} · {usd(pool.apiEquivalentCostUsd)}
      </Text>
    </View>
    <View style={s.line}>
      <Text style={[quiet, s.fill]}>Model</Text><Text style={[quiet, s.share]} accessibilityLabel={shareHint}>Share</Text>
      <Text style={[quiet, s.cost]} accessibilityLabel={priceHint}>$</Text><Text style={[quiet, s.count]}>Tokens</Text>
    </View>
    {pool.breakdown?.model.map(row => <View key={row.id} style={[divider, { gap: 7 }]}>
      <View style={s.line}>
        <Text style={[text, s.fill, { fontFamily: MONO_FONT_FAMILY, fontSize: 12 }]}
          accessibilityLabel={equiv(row.name) ? row.name + ". " + priceHint : undefined}>{row.name}</Text>
        <Text style={[text, s.share]}>{percent(row.sharePercent)}</Text>
        <Text style={[text, s.cost]}>{usd(row.apiEquivalentCostUsd)}</Text>
        <Text style={[text, s.count]}>{tokens(row.tokens)}</Text>
      </View>
      <Bar height={3} width={row.sharePercent ?? 100 * row.tokens / (pool.tokens || 1)} color={poolColor(pool.name, colors)}/>
    </View>)}
  </View>;
}

function Detail({ data, target }: { data: Dashboard; target: Destination }) {
  const { colors, quiet, text, box, divider } = usePalette();
  const [pool, setPool] = useState<string>();
  const { quota, selected, groups, cards, breakdown } = detail(data, target, pool);
  const color = quota && quota.measuredUsedPercent >= 80 ? colors.status.attention : colors.accent.text;
  if (target.kind === "quota" && !quota) return <Text style={quiet}>Quota window unavailable</Text>;
  return <View style={s.stack}>
    {quota ? <View style={box}>
      <Text style={text}>Resets {resetTime(quota)}</Text>
      <View style={s.line}>
        <Text style={[text, s.figure, { color }]} accessibilityLabel={`${quotaHint} ${percent(quota.measuredUsedPercent)}`}>
          {percent(quota.measuredUsedPercent)} <Text style={[quiet, { letterSpacing: 0 }]}>used</Text>
        </Text>
        <Text style={[text, s.fill, { textAlign: "right" }]}>{usd(quota.apiEquivalentCostUsd)} · {tokens(quota.tokens)} tokens</Text>
      </View>
      <Bar width={quota.measuredUsedPercent} height={8} color={color}/>
    </View> : <>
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
      {groups.map(p => <Models pool={p} key={p.id}/>)}
    </>}
    {quota && <Text style={[text, s.title]} accessibilityRole="header" accessibilityLabel={shareHint}>Token share</Text>}
    {cards.map(d => <View key={d} style={box}>
      <Text style={[text, s.title]} accessibilityRole="header" accessibilityLabel={d === "thread" ? "Top Threads" : dimensions[d]}>{dimensions[d]}</Text>
      {!breakdown[d].length && <Text style={quiet}>No activity</Text>}
      {breakdown[d].slice(0, 6).map(row => <View key={row.id} style={[divider, { gap: 4 }]}>
        <View style={s.line}>
          <Text style={[text, s.fill]} accessibilityLabel={d === "model" && equiv(row.name) ? row.name + ". " + priceHint : undefined}>{row.name}</Text>
          {(quota || selected) && <Text style={[text, s.share]} accessibilityLabel={`Token share ${percent(row.sharePercent)}`}>{percent(row.sharePercent)}</Text>}
          <Text style={[text, s.bold, s.cost]}>{usd(row.apiEquivalentCostUsd)}</Text>
        </View>
        {!quota && <View style={s.line}><Text style={[quiet, s.fill]}>{row.models.join(" · ")}</Text>
          {selected && <Text style={quiet}>{tokens(row.tokens)} tokens</Text>}</View>}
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

export function UsageAnalyticsPane({ host, active, onOpenThread, hideTitle }: Props) {
  const { colors, text, quiet } = usePalette();
  const client = useQueryClient();
  const [range, setRange] = useState<DashboardRange>("7d");
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const target = typeof sheet === "object" && sheet ? { kind: sheet.kind, id: sheet.id } : undefined;
  const home = useQuery({
    queryKey: host ? dashboardKey(host, range) : ["usage-analytics", "none"],
    queryFn: ({ signal }) => getUsageDashboard(host!.client!, { range }, signal),
    enabled: active && !!host?.client, staleTime: 30_000, retry: false
  });
  const drill = useQuery({
    queryKey: host && target ? dashboardKey(host, range, target) : ["usage-analytics", "closed"],
    queryFn: ({ signal }) => getUsageDashboard(host!.client!, { range, target }, signal),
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
      <Hero data={home.data}/><Quotas data={home.data} open={setSheet}/><Breakdown data={home.data} open={setSheet}/>
    </>}
    {sheet && <BottomSheetModal visible title={typeof sheet === "string" ? sheet : sheet.name}
      expanded={sheet !== "Dashboard"} onClose={close} scrollResetKey={target?.id ?? String(sheet)}>
      {sheet === "Dashboard" ? (["Skill usage", "JSON export"] as const).map(item =>
        <Pressable key={item} accessibilityRole="button" style={s.action} onPress={() => setSheet(item)}><Text style={text}>{item}</Text></Pressable>)
        : sheet === "Skill usage" ? <SkillUsageList host={host} active={active} range={range} queryKey={[...usageAnalyticsHostKey(host), "skills"]}/>
        : sheet === "JSON export" ? home.data ? <Export data={home.data}/> : state(home)
        : <>
          {state(drill)}
          {drill.data && <Detail data={drill.data} target={sheet}/>}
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
  fill: { flex: 1, minWidth: 0 },
  bold: { fontWeight: "600" },
  title: { fontWeight: "600", fontSize: 16 },
  figure: { fontWeight: "600", fontSize: 32, letterSpacing: -1 },
  segment: { flexDirection: "row", padding: 3, borderRadius: 11 },
  choice: { alignItems: "center", justifyContent: "center", minWidth: 40, minHeight: 40, borderRadius: 9 },
  action: { minHeight: 44, justifyContent: "center" },
  track: { borderRadius: 4, overflow: "hidden", flexDirection: "row" },
  share: { width: 48, textAlign: "right" },
  cost: { width: 66, textAlign: "right" },
  count: { width: 52, textAlign: "right" }
});
