import React from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useLocalSearchParams, useRouter } from "expo-router";
import { ArrowLeft } from "lucide-react-native";
import { FilesViewerPane } from "../../src/features/files/FilesViewerPane";
import { KeyboardAvoidingScreen, useKeyboardVisible } from "../../src/components/keyboard";
import { useTheme } from "../../src/theme";
import { HostScope, useAuth } from "../../src/state/authStore";

export default function ProjectFilesRoute() {
  const { projectId, serverId } = useLocalSearchParams<{ projectId: string; serverId: string }>();
  const { hosts } = useAuth();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const keyboardVisible = useKeyboardVisible();
  const { theme } = useTheme();
  const { colors, radius } = theme;
  const decodedId = typeof projectId === "string" ? projectId : "";
  const target = typeof serverId === "string" ? serverId : hosts.length === 1 ? hosts[0].profile.serverId : "";
  if (!hosts.some(h => h.profile.serverId === target && h.client)) return <View style={{flex:1,justifyContent:"center",padding:20}}><Text onPress={()=>router.back()}>Host unavailable · Back</Text></View>;

  return (
    <KeyboardAvoidingScreen style={{ backgroundColor: colors.bg.chrome, paddingTop: insets.top }}>
      <View style={styles.header}>
        <Pressable onPress={() => router.back()} style={styles.backBtn} accessibilityLabel="Back">
          <ArrowLeft size={22} color={colors.fg.primary} strokeWidth={1.75} />
        </Pressable>
        <Text numberOfLines={1} style={[styles.title, { color: colors.fg.primary }]}>
          {`${decodedId} · Files`}
        </Text>
      </View>
      <View
        style={[
          styles.canvas,
          {
            backgroundColor: colors.bg.canvas,
            paddingBottom: keyboardVisible ? 0 : insets.bottom,
            borderTopLeftRadius: radius.sheet,
            borderTopRightRadius: radius.sheet
          }
        ]}
      >
        <HostScope serverId={target}><FilesViewerPane source={{ kind: "project", projectId: decodedId, rootId: "primary" }} /></HostScope>
      </View>
    </KeyboardAvoidingScreen>
  );
}

const styles = StyleSheet.create({
  header: {
    height: 52,
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 10,
    gap: 8
  },
  backBtn: {
    width: 42,
    height: 42,
    alignItems: "center",
    justifyContent: "center"
  },
  title: {
    fontSize: 16,
    fontWeight: "600",
    flex: 1
  },
  canvas: {
    flex: 1,
    overflow: "hidden"
  }
});
