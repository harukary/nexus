import { useScreenActive } from "../../state/screenActivity";
import React, { useSyncExternalStore } from "react";
import { Pressable, StyleSheet, Text, View, type ViewStyle } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Bot, FileText, Folder, LayoutDashboard, Layers } from "lucide-react-native";
import { useTheme } from "../../theme";
import { useI18n } from "../../i18n/I18nProvider";
import { botsEnabled } from "./botsEnabled";
import { useBotNeedsYou } from "./botQueries";
import {
  formatTabBadge,
  getLastMainTab,
  MOBILE_TAB_BAR_HEIGHT,
  subscribeLastMainTab,
  type MobileTabId
} from "./mobileTabState";

export function useLastMainTab(): MobileTabId | null {
  return useSyncExternalStore(subscribeLastMainTab, getLastMainTab, () => null);
}

export function mobileTabBarStyle(
  colors: { bg: { chrome: string }; border: { subtle: string } },
  bottomInset: number
): ViewStyle {
  return {
    backgroundColor: colors.bg.chrome,
    borderTopColor: colors.border.subtle,
    height: MOBILE_TAB_BAR_HEIGHT + bottomInset,
    paddingBottom: Math.max(4, bottomInset),
    paddingTop: 4
  };
}

export function MobileTabBar({
  activeTab,
  onSelectTab
}: {
  activeTab: MobileTabId | null;
  onSelectTab: (tab: MobileTabId) => void;
}) {
  const { theme, preferences } = useTheme();
  const { t } = useI18n();
  const insets = useSafeAreaInsets();
  const { colors } = theme;
  const focused = useScreenActive();
  const { total, asks } = useBotNeedsYou(botsEnabled && focused).badge;
  const badge = formatTabBadge(total);

  const allItems: { id: MobileTabId; label: string; Icon: typeof LayoutDashboard }[] = [
    { id: "activity", label: t("tabActivity"), Icon: LayoutDashboard },
    { id: "index", label: t("tabProjects"), Icon: Folder },
    { id: "bots", label: "Bots", Icon: Bot },
    { id: "pages", label: "Pages", Icon: FileText },
    { id: "usage", label: t("tabProviders"), Icon: Layers }
  ];
  const items = allItems.filter((item) => item.id === "bots" ? botsEnabled : item.id !== "pages" || preferences.pagesTab);

  return (
    <View
      accessibilityRole="tablist"
      style={[
        styles.bar,
        mobileTabBarStyle(colors, insets.bottom)
      ]}
    >
      {items.map(({ id, label, Icon }) => {
        const active = activeTab === id;
        const color = active ? colors.accent.text : colors.fg.secondary;
        return (
          <Pressable
            key={id}
            onPress={() => onSelectTab(id)}
            accessibilityRole="tab"
            accessibilityLabel={id === "bots" && badge ? `${label}, ${total} unread or pending` : label}
            accessibilityState={{ selected: active }}
            style={styles.item}
          >
            <View style={styles.iconWrap}>
              <Icon size={20} color={color} />
              {id === "bots" && badge ? (
                <View style={[styles.badge, { backgroundColor: asks ? colors.status.attention : colors.accent.solid }]}>
                  <Text
                    maxFontSizeMultiplier={1}
                    style={[styles.badgeText, { color: asks ? colors.bg.canvas : colors.fg.onAccent }]}
                  >
                    {badge}
                  </Text>
                </View>
              ) : null}
            </View>
            <Text
              numberOfLines={1}
              maxFontSizeMultiplier={1.35}
              style={{ color, fontSize: 11, fontWeight: "500" }}
            >
              {label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: "row",
    borderTopWidth: StyleSheet.hairlineWidth
  },
  item: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: 2
  },
  iconWrap: {
    position: "relative",
    width: 24,
    height: 22,
    alignItems: "center",
    justifyContent: "center"
  },
  badge: {
    position: "absolute",
    top: -3,
    right: -10,
    minWidth: 16,
    height: 16,
    borderRadius: 8,
    paddingHorizontal: 3,
    alignItems: "center",
    justifyContent: "center"
  },
  badgeText: {
    fontSize: 10,
    fontWeight: "700"
  }
});
