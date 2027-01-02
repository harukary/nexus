import React from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { useQueries } from "@tanstack/react-query";
import { useRouter } from "expo-router";
import { Settings } from "lucide-react-native";
import { useI18n } from "../../i18n/I18nProvider";
import { useAuth } from "../../state/authStore";
import { useTheme } from "../../theme";
import { useScreenActive } from "../../state/screenActivity";
import {CLIENT_INFO_POLL_MS,CLIENT_INFO_STALE_MS} from "../../utils/pollingPolicy";
import { NotificationBell } from "../notifications/NotificationBell";
import { NexusWordmark } from "../../components/NexusWordmark";

export function TabHeader(_: {
  /** Kept for compatibility with existing callers; tab names are no longer rendered in the header. */
  title?: string;
} = {}) {
  const router = useRouter();
  const { t } = useI18n();
  const { hosts } = useAuth();
  const { theme } = useTheme();
  const { colors } = theme;
  const screenActive = useScreenActive();
  // HostSelector reads these cached client-info results for its status dots.
  useQueries({
    queries: hosts.map(h => ({
      queryKey: ["client-info", h.profile.serverId, h.profile.deviceId],
      enabled: Boolean(h.client && screenActive),
      queryFn: ({ signal }: { signal: AbortSignal }) => h.client!.getClientInfo(signal),
      staleTime: CLIENT_INFO_STALE_MS,
      refetchInterval: screenActive ? CLIENT_INFO_POLL_MS : false
    }))
  });
  return (
    <View style={[styles.header, { backgroundColor: colors.bg.chrome, borderBottomColor: colors.border.subtle }]}>
      <View style={styles.brand}>
        <NexusWordmark height={22} />
      </View>
      <View style={styles.right}>
        <NotificationBell />
        <Pressable accessibilityRole="button" accessibilityLabel={t("tabSettings")} onPress={() => router.navigate("/settings")} style={styles.action}>
          <Settings size={20} color={colors.fg.primary} />
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  header: {
    height: 52,
    flexDirection: "row",
    alignItems: "center",
    paddingLeft: 12,
    paddingRight: 2,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 8
  },
  brand: {
    flex: 1,
    justifyContent: "center"
  },
  action: {
    width: 48,
    height: 48,
    alignItems: "center",
    justifyContent: "center"
  },
  right: {
    flexDirection: "row",
    alignItems: "center",
    flexShrink: 0
  }
});
