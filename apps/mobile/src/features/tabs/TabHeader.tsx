import React from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { useQueries } from "@tanstack/react-query";
import { LayoutDashboard } from "lucide-react-native";
import { useAuth } from "../../state/authStore";
import { useTheme } from "../../theme";
import { useI18n } from "../../i18n/I18nProvider";
import { useRouter } from "expo-router";
import { useScreenActive } from "../../state/screenActivity";
import { NotificationBell } from "../notifications/NotificationBell";
import { NexusWordmark } from "../../components/NexusWordmark";

export function TabHeader({
  center,
  rightExtra
}: {
  /** Kept for compatibility with existing callers; tab names are no longer rendered in the header. */
  title?: string;
  center?: React.ReactNode;
  rightExtra?: React.ReactNode;
} = {}) {
  const { hosts } = useAuth();
  const { theme } = useTheme();
  const { colors } = theme;
  const router = useRouter();
  const screenActive = useScreenActive();
  const { locale } = useI18n();
  // HostSelector reads these cached client-info results for its status dots.
  useQueries({
    queries: hosts.map(h => ({
      queryKey: ["client-info", h.profile.serverId, h.profile.deviceId],
      enabled: Boolean(h.client && screenActive),
      queryFn: ({ signal }: { signal: AbortSignal }) => h.client!.getClientInfo(signal),
      staleTime: 30_000,
      refetchInterval: screenActive ? 30_000 : false
    }))
  });
  return (
    <View style={[styles.header, { backgroundColor: colors.bg.chrome, borderBottomColor: colors.border.subtle }]}>
      <View style={styles.brand}>
        <NexusWordmark height={22} />
      </View>
      <View style={styles.center}>{center}</View>
      <View style={styles.right}>
        {rightExtra}
        <Pressable
          onPress={() => router.push("/analytics")}
          accessibilityRole="button"
          accessibilityLabel={locale === "ja" ? "分析" : "Analytics"}
          style={styles.analytics}
        >
          <LayoutDashboard size={19} color={colors.fg.secondary} />
        </Pressable>
        <NotificationBell />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  header: {
    height: 52,
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 8
  },
  brand: {
    flexShrink: 0,
    justifyContent: "center"
  },
  center: {
    flex: 1,
    minWidth: 0,
    alignItems: "center",
    justifyContent: "center"
  },
  right: {
    flexDirection: "row",
    alignItems: "center",
    flexShrink: 0
  },
  analytics: {
    width: 44,
    height: 44,
    alignItems: "center",
    justifyContent: "center"
  }
});
