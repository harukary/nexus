import React from "react";
import { StyleSheet, View } from "react-native";
import { useQueries } from "@tanstack/react-query";
import { useAuth } from "../../state/authStore";
import { useTheme } from "../../theme";
import { useScreenActive } from "../../state/screenActivity";
import {CLIENT_INFO_POLL_MS,CLIENT_INFO_STALE_MS} from "../../utils/pollingPolicy";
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
      <View style={styles.center}>{center}</View>
      <View style={styles.right}>
        {rightExtra}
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
  }
});
