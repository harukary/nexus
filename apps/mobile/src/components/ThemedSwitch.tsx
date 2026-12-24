import React from "react";
import { Platform, Switch, type SwitchProps } from "react-native";
import { useTheme } from "../theme";

/** Theme-aware Switch so Android tracks/thumbs match the active preset (including Mono). */
export function ThemedSwitch({ trackColor, thumbColor, ios_backgroundColor, value, ...rest }: SwitchProps) {
  const { theme: { colors } } = useTheme();
  return (
    <Switch
      value={value}
      trackColor={trackColor ?? { false: colors.border.default, true: colors.accent.solid }}
      thumbColor={thumbColor ?? (Platform.OS === "android" ? (value ? colors.fg.onAccent : colors.bg.raised) : undefined)}
      ios_backgroundColor={ios_backgroundColor ?? colors.border.default}
      {...rest}
    />
  );
}
