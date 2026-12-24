import React from "react";
import { View, Text, StyleSheet } from "react-native";
import Svg, { Circle } from "react-native-svg";
import type { UsageWindow } from "@nexus/client/types";
import { TABULAR_NUMS, useTheme } from "../theme";
import { countdown, remainingPercent, resetLabel, resetTimestamp } from "@nexus/client/usageCalendar";

export const GAUGE_SIZE = 38;
const GAUGE_RADIUS = 16;
export const GAUGE_INSET = GAUGE_SIZE / 2;
const CIRCUMFERENCE = 2 * Math.PI * GAUGE_RADIUS;

export function QuotaGauge({ window }: { window: UsageWindow|null }) {
  const { theme: { colors } } = useTheme();
  const remaining = window?remainingPercent(window):null;
  const color = remaining === null ? colors.fg.muted
    : remaining === 0 ? colors.status.danger
    : remaining <= 15 ? colors.status.attention : colors.accent.solid;
  const label = remaining === null ? "—" : (remaining > 0 && remaining < 1 ? "<1" : Math.round(remaining)) + "%";

  return <View accessible accessibilityLabel={remaining === null ? "Remaining quota unavailable" : label + " remaining"} style={[styles.gauge, { backgroundColor: colors.bg.canvas }]}>
    <Svg width={GAUGE_SIZE} height={GAUGE_SIZE} viewBox="0 0 38 38" accessible={false}>
      <Circle cx={19} cy={19} r={GAUGE_RADIUS} fill="none" stroke={colors.border.default} strokeWidth={3.5} />
      {remaining !== null && remaining > 0 ? <Circle cx={19} cy={19} r={GAUGE_RADIUS} fill="none" stroke={color} strokeWidth={3.5}
        strokeLinecap="round" strokeDasharray={remaining === 100 ? undefined : [CIRCUMFERENCE * remaining / 100, CIRCUMFERENCE]}
        rotation={-90} originX={19} originY={19} /> : null}
    </Svg>
    <View style={styles.gaugeLabel} pointerEvents="none">
      <Text allowFontScaling={false} style={{ fontSize: 11, fontWeight: "700", color, fontVariant: [...TABULAR_NUMS] }}>{label}</Text>
    </View>
  </View>;
}

export function ResetText({ window, now, compact = false, countdownOnly = false }: { window: UsageWindow; now: number; compact?: boolean; countdownOnly?: boolean }) {
  const { theme: { colors } } = useTheme();
  const time = resetTimestamp(window);
  const left = countdown(time, now);
  const label = resetLabel(window, now);
  const dateLabel = compact && time !== null
    ? label.replace(/^Today /, "").replace(/^Tomorrow /, "Tomorrow\n")
    : label;
  const remainingLabel = left ? left + (time !== null && time <= now ? " · Refresh" : "") : "";
  if (countdownOnly) return <Text numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.85} style={{fontSize:11,color:time !== null && time <= now ? colors.status.attention : colors.fg.secondary,fontVariant:[...TABULAR_NUMS]}}>{(remainingLabel || dateLabel).replace(/ /g, "\u00a0")}</Text>;
  return <View style={{ minWidth: 0, flexShrink: 1 }}>
    <Text numberOfLines={compact ? 3 : 2} style={{ fontSize: 11, color: colors.fg.secondary, fontVariant: [...TABULAR_NUMS] }}>
      {dateLabel}
      {remainingLabel && !(compact && dateLabel.includes("\n")) ? <>{"\n"}<Text style={{ fontSize: 11, color: time !== null && time <= now ? colors.status.attention : colors.fg.secondary }}>{remainingLabel.replace(/ /g, "\u00a0")}</Text></> : null}
    </Text>
  </View>;
}


const styles = StyleSheet.create({
  gauge: { width: GAUGE_SIZE, height: GAUGE_SIZE, borderRadius: GAUGE_INSET, flexShrink: 0 },
  gaugeLabel: { ...StyleSheet.absoluteFill, alignItems: "center", justifyContent: "center" },
});
