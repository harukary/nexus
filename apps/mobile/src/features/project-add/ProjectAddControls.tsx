import React from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View, type TextInputProps } from "react-native";
import { Check, ChevronRight } from "lucide-react-native";

import { useTheme } from "../../theme";

export function ProjectAddButton({ label, onPress, disabled = false, busy = false, secondary = false }: {
  label: string; onPress: () => void; disabled?: boolean; busy?: boolean; secondary?: boolean;
}) {
  const { theme: { colors, radius } } = useTheme();
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ disabled: disabled || busy, busy }}
      disabled={disabled || busy} onPress={onPress} style={({ pressed }) => [
        styles.button,
        { borderRadius: radius.md, backgroundColor: secondary ? colors.bg.subtle : colors.accent.solid },
        (pressed || disabled) && { opacity: disabled ? 0.5 : 0.8 }
      ]}>
      {busy ? <ActivityIndicator color={secondary ? colors.fg.primary : colors.fg.onAccent} /> : (
        <Text style={{ color: secondary ? colors.fg.primary : colors.fg.onAccent, fontSize: 15, fontWeight: "600" }}>{label}</Text>
      )}
    </Pressable>
  );
}

export function ProjectAddRow({ label, detail, onPress, disabled = false, selected, icon }: {
  label: string; detail?: string; onPress: () => void; disabled?: boolean; selected?: boolean; icon?: React.ReactNode;
}) {
  const { theme: { colors } } = useTheme();
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ disabled, selected }} disabled={disabled}
      onPress={onPress} style={({ pressed }) => [
        styles.row,
        { borderBottomColor: colors.border.subtle, backgroundColor: pressed ? colors.bg.pressed : "transparent" }
      ]}>
      {icon}
      <View style={{ flex: 1 }}>
        <Text style={{ color: disabled ? colors.fg.muted : colors.fg.primary, fontSize: 15 }}>{label}</Text>
        {detail ? <Text style={{ color: colors.fg.secondary, fontSize: 13, marginTop: 3 }}>{detail}</Text> : null}
      </View>
      {selected === true ? <Check size={18} color={colors.accent.text} /> :
        !disabled && selected === undefined ? <ChevronRight size={18} color={colors.fg.muted} /> : null}
    </Pressable>
  );
}

export function ProjectAddField({ label, ...input }: TextInputProps & { label: string }) {
  const { theme: { colors, radius } } = useTheme();
  return (
    <View style={{ gap: 7 }}>
      <Text style={{ color: colors.fg.secondary, fontSize: 13, fontWeight: "600" }}>{label}</Text>
      <TextInput {...input} accessibilityLabel={label} placeholderTextColor={colors.fg.muted}
        style={[styles.input, {
          color: colors.fg.primary, borderColor: colors.border.default,
          borderRadius: radius.md, backgroundColor: colors.bg.subtle
        }]} />
    </View>
  );
}

export function ProjectAddNote({ children, error = false }: { children: React.ReactNode; error?: boolean }) {
  const { theme: { colors } } = useTheme();
  return (
    <Text accessibilityLiveRegion={error ? "polite" : "none"}
      style={{ color: error ? colors.status.danger : colors.fg.secondary, fontSize: 14, lineHeight: 20 }}>
      {children}
    </Text>
  );
}

const styles = StyleSheet.create({
  button: { minHeight: 48, alignItems: "center", justifyContent: "center", paddingHorizontal: 16, paddingVertical: 11 },
  row: { minHeight: 48, flexDirection: "row", gap: 12, alignItems: "center", borderBottomWidth: StyleSheet.hairlineWidth, paddingVertical: 9 },
  input: { minHeight: 48, borderWidth: 1, paddingHorizontal: 12, paddingVertical: 9, fontSize: 15 }
});
