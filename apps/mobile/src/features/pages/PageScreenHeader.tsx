import React from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { ArrowLeft } from "lucide-react-native";
import { useTheme } from "../../theme";
import { useI18n } from "../../i18n/I18nProvider";

export function PageScreenHeader({ title, subtitle, onBack, children }: { title: string; subtitle?: string; onBack: () => void; children?: React.ReactNode }) {
  const { theme: { colors } } = useTheme();
  const { locale } = useI18n();
  return <View style={[styles.header, { borderColor: colors.border.subtle }]}>
    <Pressable accessibilityRole="button" accessibilityLabel={locale === "ja" ? "戻る" : "Back"} onPress={onBack} style={styles.action}><ArrowLeft size={21} color={colors.fg.primary} /></Pressable>
    <View style={{ flex: 1, minWidth: 0 }}>
      <Text accessibilityRole="header" numberOfLines={1} style={{ fontSize: 16, fontWeight: "600", color: colors.fg.primary }}>{title}</Text>
      {subtitle ? <Text numberOfLines={1} style={{ fontSize: 12, color: colors.fg.secondary }}>{subtitle}</Text> : null}
    </View>
    {children}
  </View>;
}

const styles = StyleSheet.create({
  header: { minHeight: 52, flexDirection: "row", alignItems: "center", borderBottomWidth: StyleSheet.hairlineWidth },
  action: { width: 48, height: 48, alignItems: "center", justifyContent: "center" }
});
