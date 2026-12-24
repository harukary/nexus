import React from "react";
import { Image, Text, View, type StyleProp, type TextStyle } from "react-native";
import Svg, { Path } from "react-native-svg";
import { BACKEND_LABELS, type BackendKind } from "@nexus/client/types";
import { useTheme } from "../theme";
import { CLAUDE_PATH, CODEX_PATH, OPENCODE_FRAME_PATH, OPENCODE_INNER_PATH } from "@nexus/client/brandPaths";

const ANTIGRAVITY = require("../../assets/brand/antigravity.png");

/** `decorative` hides the mark from screen readers when the name is already announced. */
export function BackendIcon({ backend, size = 16, decorative = false }: { backend: BackendKind; size?: number; decorative?: boolean }) {
  const { theme } = useTheme();
  const dark = theme.colorScheme === "dark";
  // A newer host may report a backend this build does not know.
  if (!BACKEND_LABELS[backend]) return null;
  return (
    <View
      style={{ width: size, height: size, flexShrink: 0 }}
      accessible={!decorative}
      accessibilityRole={decorative ? undefined : "image"}
      accessibilityLabel={decorative ? undefined : BACKEND_LABELS[backend].full}
      accessibilityElementsHidden={decorative}
      importantForAccessibility={decorative ? "no-hide-descendants" : "auto"}
    >
      {backend === "antigravity" ? <Image source={ANTIGRAVITY} style={{ width: size, height: size }} resizeMode="contain" />
        : backend === "claude" ? <Svg width={size} height={size} viewBox="0 0 94 94"><Path d={CLAUDE_PATH} fill="#D97757" /></Svg>
        : backend === "codex" ? <Svg width={size} height={size} viewBox="175 175 366 366"><Path d={CODEX_PATH} fill={dark ? "#FFFFFF" : "#000000"} /></Svg>
        : <Svg width={size} height={size} viewBox="-30 0 300 300">
            <Path d={OPENCODE_INNER_PATH} fill={dark ? "#4B4B4B" : "#D2D2D2"} />
            <Path d={OPENCODE_FRAME_PATH} fill={dark ? "#EEEEEE" : "#1F1F1F"} />
          </Svg>}
    </View>
  );
}

export function BackendName({ backend, variant = "full", size = 16, style, suffix }: {
  backend: BackendKind; variant?: "full" | "short"; size?: number; style?: StyleProp<TextStyle>; suffix?: string;
}) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1 }}>
      <BackendIcon backend={backend} size={size} decorative />
      <Text style={[{ flexShrink: 1 }, style]}>{(BACKEND_LABELS[backend]?.[variant] ?? backend) + (suffix ?? "")}</Text>
    </View>
  );
}
