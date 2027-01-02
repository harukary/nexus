import React, { useEffect } from "react";
import { ActivityIndicator, View } from "react-native";
import { Stack, useRouter, useSegments } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { AppStateProvider } from "../src/state/AppStateProvider";
import { useAuth } from "../src/state/authStore";
import { useTheme } from "../src/theme";
import {ManagedPushBridge} from "../src/features/notifications/ManagedPushBridge";

function AuthGateNavigator() {
  const { status } = useAuth();
  const { theme } = useTheme();
  const segments = useSegments();
  const router = useRouter();

  useEffect(() => {
    if (status === "loading") return;
    const onPair = segments[0] === "pair";
    if ((status === "unpaired" || status === "revoked") && !onPair) {
      router.replace("/pair");
    }
  }, [status, segments, router]);

  if (status === "loading") {
    return (
      <View
        style={{
          flex: 1,
          backgroundColor: theme.colors.bg.chrome,
          alignItems: "center",
          justifyContent: "center"
        }}
      >
        <ActivityIndicator color={theme.colors.fg.secondary} />
      </View>
    );
  }

  return (
    <>
      <ManagedPushBridge />
      <StatusBar style={theme.colorScheme === "dark" ? "light" : "dark"} />
      <Stack
        screenOptions={{
          headerShown: false,
          statusBarStyle: theme.colorScheme === "dark" ? "light" : "dark",
          contentStyle: { backgroundColor: theme.colors.bg.chrome }
        }}
      >
        <Stack.Screen name="(tabs)" />
        <Stack.Screen name="pair" />
        {/* At most one Thread in the stack, so back returns to the list, not to a previously opened Thread. */}
        <Stack.Screen name="conversation/[id]" dangerouslySingular={() => "conversation"} />
        <Stack.Screen name="project-files/[projectId]" />
        <Stack.Screen name="project/[projectId]" />
        <Stack.Screen name="project-add" />
        <Stack.Screen name="page" />
        <Stack.Screen name="page-folders" />
        <Stack.Screen name="settings/index" />
        <Stack.Screen name="settings/[section]" />
        <Stack.Screen name="analytics" />
        <Stack.Screen name="connect/index" />
        <Stack.Screen name="connect/[section]" />
      </Stack>
    </>
  );
}

export default function RootLayout() {
  return (
    <AppStateProvider>
      <AuthGateNavigator />
    </AppStateProvider>
  );
}
