import React from "react";
import Svg, { Path } from "react-native-svg";
import { NEXUS_PRIMARY_PATH, NEXUS_SECONDARY_PATH } from "./nexusMarkPaths";

export function NexusMark({ size = 20, color }: { size?: number; color: string }) {
  return (
    <Svg width={size} height={size} viewBox="9 9 46 46" accessible={false}>
      <Path d={NEXUS_PRIMARY_PATH} fill={color} />
      <Path d={NEXUS_SECONDARY_PATH} fill={color} fillOpacity={0.72} />
    </Svg>
  );
}
