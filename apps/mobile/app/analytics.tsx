import { refreshUsageAnalytics } from "../src/features/tabs/dashboardModel";
import React, { useState } from "react";
import { Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import { useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowLeft } from "lucide-react-native";
import { HostSelector } from "../src/components/HostSelector";
import { UsageAnalyticsPane } from "../src/features/tabs/UsageAnalyticsPane";
import { conversationRouteParams } from "../src/utils/conversationNavigation";
import { useAuth } from "../src/state/authStore";
import { useScreenActive } from "../src/state/screenActivity";
import { resolveHostIndex } from "../src/utils/hostSelection";
import { useTheme } from "../src/theme";
import { useI18n } from "../src/i18n/I18nProvider";

export default function AnalyticsRoute() {
  const router = useRouter(), insets = useSafeAreaInsets(), queryClient = useQueryClient();
  const { hosts, activeProfile } = useAuth();
  const { theme: { colors } } = useTheme();
  const { locale } = useI18n();
  const active = useScreenActive();
  const host = hosts[resolveHostIndex(hosts, activeProfile?.serverId ?? null)];
  const [refreshing, setRefreshing] = useState(false);
  const refresh = async () => {
    if (!host) return;
    setRefreshing(true);
    try { await refreshUsageAnalytics(queryClient, host); } finally { setRefreshing(false); }
  };
  return <View style={{ flex: 1, backgroundColor: colors.bg.canvas, paddingTop: insets.top }}>
    <View style={[styles.header, { borderColor: colors.border.subtle }]}>
      <Pressable accessibilityRole="button" accessibilityLabel={locale === "ja" ? "戻る" : "Back"} onPress={() => router.back()} style={styles.action}>
        <ArrowLeft size={21} color={colors.fg.primary} />
      </Pressable>
      <Text accessibilityRole="header" style={{ flex: 1, fontSize: 20, fontWeight: "600", color: colors.fg.primary }}>Dashboard</Text>
    </View>
    <HostSelector />
    <ScrollView key={JSON.stringify([host?.profile.serverId, host?.profile.deviceId, host?.epoch])} style={{ flex: 1 }} contentContainerStyle={{ padding: 16, paddingBottom: 16 + insets.bottom }}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} tintColor={colors.fg.secondary} />}>
      <UsageAnalyticsPane
        hideTitle
        host={host}
        active={active}
        onOpenThread={
          host
            ? conversationId =>
                router.push({
                  pathname: "/conversation/[id]",
                  params: conversationRouteParams({ serverId: host.profile.serverId, conversationId })
                })
            : undefined
        }
      />
    </ScrollView>
  </View>;
}

const styles = StyleSheet.create({ header: { minHeight: 48, flexDirection: "row", alignItems: "center", borderBottomWidth: StyleSheet.hairlineWidth }, action: { width: 48, height: 48, alignItems: "center", justifyContent: "center" } });
