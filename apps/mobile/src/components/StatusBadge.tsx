import React from "react";
import { StyleSheet, Text, View } from "react-native";
import {
  AlertCircle,
  ArrowRightLeft,
  Check,
  GitBranch,
  HelpCircle,
  RefreshCw,
  ShieldAlert,
  WifiOff,
  XCircle
} from "lucide-react-native";
import { useTheme } from "../theme";

export type StatusKind =
  | "running"
  | "attention"
  | "danger"
  | "success"
  | "neutral"
  | "native_fork"
  | "context_handoff"
  | "offline"
  | "uncertain"
  | "revoked";

export function StatusBadge({
  kind,
  label,
  compact = false
}: {
  kind: StatusKind;
  label: string;
  compact?: boolean;
}) {
  const { theme } = useTheme();
  const { status } = theme.colors;

  const palette = (() => {
    switch (kind) {
      case "running":
        return { fg: status.running, bg: status.runningBg, Icon: RefreshCw };
      case "attention":
        return { fg: status.attention, bg: status.attentionBg, Icon: AlertCircle };
      case "uncertain":
        return { fg: status.attention, bg: status.attentionBg, Icon: HelpCircle };
      case "context_handoff":
        return { fg: status.attention, bg: status.attentionBg, Icon: ArrowRightLeft };
      case "danger":
        return { fg: status.danger, bg: status.dangerBg, Icon: XCircle };
      case "revoked":
        return { fg: status.danger, bg: status.dangerBg, Icon: ShieldAlert };
      case "success":
        return { fg: status.success, bg: status.successBg, Icon: Check };
      case "native_fork":
        return { fg: status.neutral, bg: status.neutralBg, Icon: GitBranch };
      case "offline":
        return { fg: status.neutral, bg: status.neutralBg, Icon: WifiOff };
      default:
        return { fg: status.neutral, bg: status.neutralBg, Icon: null };
    }
  })();

  const Icon = palette.Icon;

  return (
    <View
      accessibilityRole="text"
      accessibilityLabel={label}
      style={[
        styles.pill,
        {
          backgroundColor: palette.bg,
          borderRadius: theme.radius.pill,
          paddingHorizontal: compact ? 8 : 10,
          paddingVertical: compact ? 3 : 4
        }
      ]}
    >
      {Icon ? <Icon size={compact ? 12 : 14} color={palette.fg} strokeWidth={1.75} /> : null}
      <Text
        numberOfLines={1}
        maxFontSizeMultiplier={1.35}
        style={[
          styles.label,
          {
            color: palette.fg,
            fontSize: compact ? 11 : 12
          }
        ]}
      >
        {label}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  pill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    alignSelf: "flex-start"
  },
  label: {
    fontWeight: "500"
  }
});
