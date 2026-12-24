import { BackendName } from "../../components/BackendIcon";
import React, { useEffect, useState } from "react";
import { View, Text, StyleSheet, useWindowDimensions } from "react-native";
import { type BackendKind, type UsageWindow } from "@nexus/client/types";
import { TABULAR_NUMS, useTheme } from "../../theme";
import { groupUsageRowsByProvider, usageRowForDisplay, type UsageRow } from "../../utils/usageGroups";
import { calendarDays, resetCalendarPosition, resetTimestamp } from "@nexus/client/usageCalendar";

import { GAUGE_SIZE, GAUGE_INSET, QuotaGauge, ResetText } from "../../components/QuotaIndicator";

function UnknownReset({available,unavailable}:{available:boolean;unavailable:boolean}){
  const {theme:{colors}}=useTheme();
  return <Text numberOfLines={1} style={{fontSize:11,color:colors.fg.muted,flexShrink:1}}>
    {available?"Not reported":unavailable?"Unavailable":"—"}
  </Text>;
}
function InlineQuota({ window, now, available=true, unavailable=false }: { window: UsageWindow|null; now: number; available?:boolean;unavailable?:boolean }) {
  return <View style={styles.inlineQuota}>
    <QuotaGauge window={window} />
    {window?<ResetText window={window} now={now} compact/>:<UnknownReset available={available} unavailable={unavailable}/>}
  </View>;
}

function WeeklyQuota({ window, now, available, unavailable }: { window: UsageWindow|null; now: number; available:boolean;unavailable:boolean }) {
  const { theme: { colors } } = useTheme();
  const position = window?resetCalendarPosition(resetTimestamp(window), now):null;
  const days = calendarDays(now);
  const current = (now - days[0]!.getTime()) / (days[1]!.getTime() - days[0]!.getTime()) / days.length * 100;

  return <View style={{gap:4}}>
    <View style={styles.timeline}>
      {position===null?<View style={{alignItems:"flex-start"}}><QuotaGauge window={window}/></View>:
      <View style={styles.axis}>
        <View style={[StyleSheet.absoluteFill, styles.days]}>
          {days.map((day, i) => <View key={day.getTime()} style={{
            flex: 1, borderLeftWidth: StyleSheet.hairlineWidth, borderLeftColor: colors.border.subtle,
            backgroundColor: i === 0 ? colors.accent.soft : "transparent",
          }} />)}
        </View>
        <View style={{ height: 1, backgroundColor: colors.border.default }} />
        <View style={{ position: "absolute", top: (GAUGE_SIZE + 6) / 2 - 1, left: `${current}%`, width: `${Math.max(0, position - current)}%`, height: 2, backgroundColor: colors.fg.secondary }} />
        <View style={{ position: "absolute", top: (GAUGE_SIZE + 6) / 2 - 2, left: `${current}%`, marginLeft: -2, width: 4, height: 4, borderRadius: 2, backgroundColor: colors.fg.secondary }} />
        <View style={{ position: "absolute", top: 3, left: `${position}%`, marginLeft: -GAUGE_INSET }}>
          <QuotaGauge window={window} />
        </View>
      </View>}
    </View>
    {window?<ResetText window={window} now={now} />:<UnknownReset available={available} unavailable={unavailable}/>}
  </View>;
}

function CalendarHeader({ now }: { now: number }) {
  const { theme: { colors } } = useTheme();
  const { width, fontScale } = useWindowDimensions();
  const shortDays = width < 380 || fontScale > 1.15;
  return <View style={styles.days}>
    {calendarDays(now).map((day, i) => {
      const weekday = day.toLocaleDateString("en-US", { weekday: "short" });
      const color = i === 0 ? colors.accent.text : colors.fg.secondary;
      return <View key={day.getTime()} accessible accessibilityLabel={day.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" }) + (i === 0 ? ", today" : "")}
        style={[styles.day, { backgroundColor: i === 0 ? colors.accent.soft : "transparent" }]}>
        <Text allowFontScaling={false} style={{ color, fontSize: 10, fontWeight: i === 0 ? "700" : "400" }}>{shortDays ? weekday.slice(0, 2) : weekday}</Text>
        <Text allowFontScaling={false} style={{ color: i === 0 ? colors.accent.text : colors.fg.primary, fontSize: 12, fontWeight: "600", fontVariant: [...TABULAR_NUMS] }}>{day.getDate()}</Text>
      </View>;
    })}
  </View>;
}

function QuotaRow({ row, now, showHosts, provider }: { row: UsageRow; now: number; showHosts: boolean; provider?: BackendKind }) {
  const { theme: { colors } } = useTheme();
  const display=usageRowForDisplay(row,now);
  const {group,available,unavailable}=display;
  const providerNameStyle = { fontSize: 14, fontWeight: "700" as const, color: colors.fg.primary };
  const hasCommon = group.fiveHour !== null || group.weekly !== null;
  const hasOther = group.other.length > 0;
  const metadata=[showHosts?display.hostNames.join(" · "):"",display.stale&&available?"Last known":""].filter(Boolean).join(" · ");
  return <View style={styles.quotaRow}>
    {provider ? (
      <View style={{flexDirection:"row",alignItems:"baseline",minHeight:20,gap:8}}>
        <View style={{flex:1,flexDirection:"row"}}><BackendName backend={provider} style={providerNameStyle}/></View>
        {metadata ? <Text numberOfLines={1} style={{fontSize:11,color:colors.fg.muted}}>{metadata}</Text> : null}
      </View>
    ) : null}
    {group.name ? (
      <View style={{flexDirection:"row",alignItems:"baseline",gap:8}}>
        <Text style={{flex:1,fontSize:11,fontWeight:"600",color:colors.fg.secondary}}>{group.name}</Text>
        {!provider && metadata ? <Text numberOfLines={1} style={{fontSize:11,color:colors.fg.muted}}>{metadata}</Text> : null}
      </View>
    ) : null}
    {hasCommon || (row.backend !== "opencode" && !hasOther) ? <View style={[styles.columns,{alignItems:"flex-start"}]}>
      <View style={[styles.shortColumn,{paddingTop:3}]}>
        <InlineQuota window={group.fiveHour} now={now} available={available} unavailable={unavailable}/>
      </View>
      <View style={styles.weeklyColumn}>
        <WeeklyQuota window={group.weekly} now={now} available={available} unavailable={unavailable}/>
      </View>
    </View> : !hasOther ? <Text style={{fontSize:12,color:colors.fg.muted}}>{available?"No common quota":unavailable?"Usage unavailable":"—"}</Text>:null}
    {group.other.map((window,index)=><View key={JSON.stringify([window.bucketId??window.label,index])} style={styles.otherQuota}>
      <Text style={{fontSize:12,color:colors.fg.secondary,flex:1}}>{window.label}</Text>
      <View style={styles.weeklyColumn}><InlineQuota window={window} now={now}/></View>
    </View>)}
  </View>;
}

export function UsageSummary({ rows, showHosts }: { rows: UsageRow[]; showHosts: boolean }) {
  const { theme: { colors } } = useTheme();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(id);
  }, []);
  const providers = groupUsageRowsByProvider(rows);
  if (!providers.length) return <Text style={{ color: colors.fg.muted, fontSize: 12, paddingVertical: 12 }}>No usage data.</Text>;
  const heading = { fontSize: 11, fontWeight: "600" as const, letterSpacing: 0.5, color: colors.fg.secondary };
  return <View>
    <View style={[styles.columns, { paddingBottom: 8 }]}>
      <View style={styles.shortColumn}><Text style={heading}>5-HOUR</Text></View>
      <View style={styles.weeklyColumn}>
        <Text style={heading}>WEEKLY</Text>
        <View style={{ marginHorizontal: GAUGE_INSET, marginTop: 6 }}><CalendarHeader now={now} /></View>
      </View>
    </View>
    {providers.map(({ backend, rows: providerRows }) => <View key={backend} style={[styles.provider, { borderBottomColor: colors.border.subtle }]}>
      {providerRows.map((row, index) => <QuotaRow key={row.key} row={row} now={now} showHosts={showHosts} provider={index === 0 ? backend : undefined} />)}
    </View>)}
    <Text style={{ fontSize: 11, color: colors.fg.muted, paddingTop: 8 }}>Ring: remaining · Position: next reset · Local time</Text>
  </View>;
}

const styles = StyleSheet.create({
  columns: { flexDirection: "row", alignItems: "center", gap: 8 },
  shortColumn: { width: 112, minWidth: 0 },
  weeklyColumn: { flex: 1, minWidth: 0 },
  provider: { gap: 8, paddingTop: 8, paddingBottom: 8, borderBottomWidth: StyleSheet.hairlineWidth },
  quotaRow: { gap: 5 },
  inlineQuota: { minHeight: GAUGE_SIZE, flexDirection: "row", alignItems: "center", gap: 5 },
  timeline: { height: GAUGE_SIZE + 6, justifyContent: "center" },
  axis: { height: "100%", marginHorizontal: GAUGE_INSET, justifyContent: "center" },
  days: { flexDirection: "row" },
  day: { flex: 1, alignItems: "center", paddingVertical: 4, gap: 1, borderRadius: 4 },
  otherQuota: { flexDirection: "row", alignItems: "center", gap: 8 },
});
