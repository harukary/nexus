import React from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { useQueries } from "@tanstack/react-query";
import { Monitor } from "lucide-react-native";
import { useAuth } from "../../state/authStore";
import { useTheme, TABULAR_NUMS } from "../../theme";
import { useRouter } from "expo-router";
import { useScreenActive } from "../../state/screenActivity";
import { NotificationBell } from "../notifications/NotificationBell";
import { NexusWordmark } from "../../components/NexusWordmark";

export function TabHeader({
  onHosts,
  center,
  rightExtra
}: {
  onHosts?: () => void;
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
  const info = useQueries({
    queries: hosts.map(h => ({
      queryKey: ["client-info", h.profile.serverId, h.profile.deviceId],
      enabled: Boolean(h.client && screenActive),
      queryFn: ({ signal }: { signal: AbortSignal }) => h.client!.getClientInfo(signal),
      staleTime: 30_000,
      refetchInterval: screenActive ? 30_000 : false
    }))
  });
  const connected = hosts.filter((h, i) => h.client && info[i].isSuccess && !info[i].isError).length;
  const checking = hosts.some((h, i) => h.client && !info[i].isSuccess && !info[i].isError);
  const count = (checking ? "—" : String(connected)) + "/" + hosts.length;
  const showHostStatus = hosts.length !== 1 || checking || connected !== 1;
  return (
    <View style={[styles.header, { backgroundColor: colors.bg.chrome, borderBottomColor: colors.border.subtle }]}>
      <View style={styles.brand}>
        <NexusWordmark height={22} />
      </View>
      <View style={styles.center}>{center}</View>
      <View style={styles.right}>
        {rightExtra}
        {showHostStatus ? (
          <Pressable
            onPress={onHosts ?? (() => router.push({ pathname: "/settings/[section]", params: { section: "hosts" } }))}
            accessibilityRole="button"
            accessibilityLabel={checking ? `Hosts: checking (${hosts.length} total)` : `Hosts: ${connected} of ${hosts.length} online`}
            style={styles.host}
          >
            <Monitor size={17} color={colors.fg.secondary} />
            <Text style={{ fontSize: 13, color: colors.fg.secondary, fontVariant: [...TABULAR_NUMS], minWidth: 26, textAlign: "right" }}>{count}</Text>
          </Pressable>
        ) : null}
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
  host: {
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 6
  }
});
