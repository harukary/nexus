import React from "react";
import Svg, { G, Path } from "react-native-svg";
import { NEXUS_PRIMARY_PATH, NEXUS_SECONDARY_PATH } from "./nexusMarkPaths";
import { useTheme } from "../theme";

/** Original [N]exus SVG wordmark (Handoff Motif: N's diagonal cut echoed in x). */
export function NexusWordmark({ height = 22 }: { height?: number }) {
  const { theme: { colors } } = useTheme();
  const width = Math.round((154 / 42) * height);
  const fg = colors.fg.primary;
  const accent = colors.accent.text;
  return (
    <Svg
      width={width}
      height={height}
      viewBox="12 12 154 42"
      accessible
      accessibilityRole="image"
      accessibilityLabel="Nexus"
    >
      <Path d={NEXUS_PRIMARY_PATH} fill={fg} />
      <Path d={NEXUS_SECONDARY_PATH} fill={accent} />
      <G fill="none" stroke={fg} strokeWidth={6} strokeLinecap="round" strokeLinejoin="round">
        <Path d="M58.8 37.25 H76.8 A9.0 9.0 0 1 0 74.2 43.8" />
        <Path d="M87.2 28.2 L102.8 46.3" />
        <Path d="M91.8 40.9 L87.2 46.3" />
        <Path d="M114.2 28.2 V38.5 A7.8 7.8 0 0 0 129.8 38.5 V28.2 M129.8 28.2 V46.3" />
        <Path d="M155.8 30.8 C153.8 28.0 148.8 27.6 145.2 28.7 C141.4 29.8 140.8 33.4 143.6 35.2 C146.2 36.9 152.4 37.1 155.2 39.1 C157.9 40.9 157.0 45.1 152.8 46.1 C148.8 47.0 143.8 46.2 141.6 43.6" />
      </G>
      <Path d="M102.8 28.2 L98.2 33.6" fill="none" stroke={accent} strokeWidth={6} strokeLinecap="round" />
    </Svg>
  );
}
