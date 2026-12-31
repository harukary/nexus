import { refreshUsageAnalytics } from "./dashboardModel";
import React, { useState } from "react";
import { RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import { useQueryClient } from "@tanstack/react-query";
import { HostSelector } from "../../components/HostSelector";
import { useAuth } from "../../state/authStore";
import { useScreenActive } from "../../state/screenActivity";
import { useTheme } from "../../theme";
import { useI18n } from "../../i18n/I18nProvider";
import { resolveHostIndex } from "../../utils/hostSelection";
import type { ConversationTarget } from "../../utils/conversationNavigation";
import { UsageAnalyticsPane } from "./UsageAnalyticsPane";

export function DashboardScreen({
  onSelectConversation
}: {
  onSelectConversation?: (target: ConversationTarget) => void;
}) {
  const { hosts, activeProfile } = useAuth();
  const { theme: { colors, radius } } = useTheme();
  const { locale } = useI18n();
  const screenActive = useScreenActive();
  const queryClient = useQueryClient();
  const viewIndex = resolveHostIndex(hosts, activeProfile?.serverId ?? null);
  const host = hosts[viewIndex];
  const [refreshing, setRefreshing] = useState(false);

  const L = (ja: string, en: string) => (locale === "ja" ? ja : en);

  const onRefresh = async () => {
    if (!host) return;
    setRefreshing(true);
    try {
      await refreshUsageAnalytics(queryClient, host);
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <View style={{ flex: 1, backgroundColor: colors.bg.chrome }}>
      <HostSelector />
      <View
        style={[
          styles.sheet,
          {
            backgroundColor: colors.bg.canvas,
            borderTopLeftRadius: radius.sheet,
            borderTopRightRadius: radius.sheet
          }
        ]}
      >
        <ScrollView
          key={host ? `${host.profile.serverId}:${host.profile.deviceId}:${host.epoch}` : "no-host"}
          style={{ flex: 1 }}
          contentContainerStyle={styles.content}
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={() => void onRefresh()}
              tintColor={colors.fg.secondary}
            />
          }
        >
          {host?.client ? (
            <UsageAnalyticsPane
              host={host}
              active={screenActive}
              onOpenThread={
                onSelectConversation
                  ? conversationId => onSelectConversation({ serverId: host.profile.serverId, conversationId })
                  : undefined
              }
            />
          ) : (
            <Text style={{ fontSize: 13, color: colors.fg.secondary, paddingVertical: 12 }}>
              {host
                ? L("設定から再ペアリングしてください。", "Pair again in Settings.")
                : L("設定からホストを追加してください。", "Pair a host in Settings.")}
            </Text>
          )}
        </ScrollView>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  sheet: {
    flex: 1,
    overflow: "hidden"
  },
  content: {
    paddingHorizontal: 14,
    paddingTop: 12,
    paddingBottom: 28
  }
});
