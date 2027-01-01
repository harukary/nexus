import React, { useRef, useState } from "react";
import { ActivityIndicator, Modal, Pressable, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { Check, ChevronDown } from "lucide-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { SharedSkill, SharedSkillMode } from "@nexus/client/types";
import { useI18n } from "../../i18n/I18nProvider";
import type { MessageKey } from "../../i18n/messages";
import { useTheme } from "../../theme";

const MODES = [
  { value: "auto", label: "skillModeAuto" },
  { value: "manual", label: "skillModeManual" },
  { value: "disabled", label: "skillModeOff" },
] as const satisfies ReadonlyArray<{ value: SharedSkillMode; label: MessageKey }>;

export function SkillModeDropdown({ skill, disabled, saving, onChange }: {
  skill: Pick<SharedSkill, "name" | "mode" | "blockedByFeature">;
  disabled: boolean;
  saving: boolean;
  onChange: (mode: SharedSkillMode) => void;
}) {
  const { t } = useI18n();
  const { theme: { colors, radius } } = useTheme();
  const { width, height, fontScale } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const trigger = useRef<React.ComponentRef<typeof Pressable>>(null);
  const [anchor, setAnchor] = useState<{ x: number; y: number; width: number; height: number } | null>(null);
  const current = MODES.find(mode => mode.value === skill.mode);
  const label = current ? t(current.label) : t("missingField");
  const blocked = Boolean(skill.blockedByFeature);
  const unavailable = disabled || blocked;
  const menuWidth = 152;
  const menuHeight = 3 * 48;
  const left = anchor ? Math.max(8, Math.min(width - menuWidth - 8, anchor.x + anchor.width - menuWidth)) : 0;
  const top = anchor ? Math.max(insets.top, anchor.y + anchor.height + menuHeight < height - insets.bottom
    ? anchor.y + anchor.height : anchor.y - menuHeight) : 0;

  return <View style={{ alignItems: "flex-end" }}>
    <Pressable ref={trigger} accessibilityRole="button" accessibilityLabel={t("skillModeLabel", { skill: skill.name, mode: label })}
      accessibilityHint={skill.blockedByFeature ? t("skillFeatureBlocked", { feature: skill.blockedByFeature }) : undefined}
      accessibilityState={{ disabled: unavailable, busy: saving, expanded: Boolean(anchor) }}
      disabled={unavailable}
      onPress={() => trigger.current?.measureInWindow((x, y, width, height) => setAnchor({ x, y, width, height }))}
      style={[styles.trigger, { width:Math.min(width*.46,Math.max(92,92*fontScale)),borderRadius: radius.sm }]}>
      <Text style={{ flex:1,color: unavailable && !saving ? colors.fg.muted : colors.fg.secondary, fontSize: 13 }}>{label}</Text>
      <View style={{width:20,height:20,alignItems:"center",justifyContent:"center"}}>
        {saving ? <ActivityIndicator color={colors.fg.secondary} size="small" /> : <ChevronDown color={colors.fg.secondary} size={15} />}
      </View>
    </Pressable>
    {blocked ? <Text numberOfLines={3} style={{ color: colors.status.attention, fontSize: 10, maxWidth: 116 }}>
      {t("skillFeatureBlocked", { feature: skill.blockedByFeature! })}
    </Text> : null}
    {anchor && !unavailable ? <Modal transparent animationType="none" statusBarTranslucent navigationBarTranslucent onRequestClose={() => setAnchor(null)}>
      <View style={StyleSheet.absoluteFill} accessibilityViewIsModal>
        <Pressable style={StyleSheet.absoluteFill} accessibilityLabel={t("close")} onPress={() => setAnchor(null)} />
        <View style={[styles.menu, { left, top, width: menuWidth, backgroundColor: colors.bg.raised, borderColor: colors.border.default, borderRadius: radius.sm }]}>
          {MODES.map(mode => {
            const selected = mode.value === skill.mode;
            return <Pressable key={mode.value} accessibilityRole="radio" accessibilityState={{ checked: selected }}
              onPress={() => { setAnchor(null); if (!selected) onChange(mode.value); }}
              style={({ pressed }) => [styles.option, pressed && { backgroundColor: colors.bg.pressed }]}>
              <Text style={{ flex: 1, color: colors.fg.primary, fontSize: 14 }}>{t(mode.label)}</Text>
              {selected ? <Check size={16} color={colors.accent.text} /> : null}
            </Pressable>;
          })}
        </View>
      </View>
    </Modal> : null}
  </View>;
}

const styles = StyleSheet.create({
  trigger: { minHeight: 48, paddingHorizontal: 6, gap: 4, flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  menu: { position: "absolute", borderWidth: StyleSheet.hairlineWidth, overflow: "hidden", elevation: 6 },
  option: { minHeight: 48, paddingHorizontal: 12, flexDirection: "row", alignItems: "center", gap: 8 },
});
