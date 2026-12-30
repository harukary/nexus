import React from "react";
import { Text, View, useWindowDimensions } from "react-native";
import { useLocalSearchParams, useRouter } from "expo-router";
import { ConversationShell } from "../../src/features/conversation/ConversationShell";
import { useKeyboardVisible } from "../../src/components/keyboard";
import { MobileTabBar, useLastMainTab } from "../../src/features/tabs/MobileTabBar";
import { botsEnabled } from "../../src/features/tabs/botsEnabled";
import { MOBILE_TAB_ROUTES, shouldShowThreadTabBar } from "../../src/features/tabs/mobileTabState";
import { HostScope, useAuth } from "../../src/state/authStore";
import { useTheme } from "../../src/theme";
import { conversationRouteParams } from "../../src/utils/conversationNavigation";

export default function ConversationRoute() {
  const { id, serverId, anchor, focus } = useLocalSearchParams<{
    id: string;
    serverId: string;
    anchor?: string;
    focus?: string;
  }>();
  const router = useRouter();
  const { hosts } = useAuth();
  const { theme } = useTheme();
  const { width } = useWindowDimensions();
  const keyboardVisible = useKeyboardVisible();
  const activeTab = useLastMainTab();
  const showTabBar = shouldShowThreadTabBar(width, keyboardVisible);
  const target = typeof serverId === "string" ? serverId : hosts.length === 1 ? hosts[0].profile.serverId : "";
  const goBack = () => {
    if (router.canGoBack()) router.back();
    else router.replace("/(tabs)");
  };
  const tabBar = showTabBar ? (
    <MobileTabBar activeTab={activeTab} onSelectTab={(tab) => router.navigate(MOBILE_TAB_ROUTES[tab])} />
  ) : null;

  if (!hosts.some((h) => h.profile.serverId === target && h.client) || typeof id !== "string") {
    return (
      <View style={{ flex: 1, backgroundColor: theme.colors.bg.chrome }}>
        <View style={{ flex: 1, justifyContent: "center", padding: 20 }}>
          <Text style={{ color: theme.colors.fg.primary }} onPress={goBack}>
            Host unavailable · Back
          </Text>
        </View>
        {tabBar}
      </View>
    );
  }

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.bg.chrome }}>
      <View style={{ flex: 1 }}>
        <HostScope serverId={target}>
          <ConversationShell
            key={JSON.stringify([target, id, anchor, focus])}
            conversationId={id}
            focus={focus === "interaction" || focus === "latest" ? focus : undefined}
            anchorMessageId={anchor && Number.isSafeInteger(Number(anchor)) ? Number(anchor) : undefined}
            hideBottomInset={showTabBar}
            onBack={goBack}
            onOpenDashboard={() => router.navigate(MOBILE_TAB_ROUTES.activity)}
            onOpenBot={botsEnabled ? (botId) => router.navigate({ pathname: "/(tabs)/bots", params: { serverId: target, botId } }) : undefined}
            onOpenConversation={(nextId, messageId, replace) =>
              router[replace ? "replace" : "push"]({
                pathname: "/conversation/[id]",
                params: conversationRouteParams({ serverId: target, conversationId: nextId, anchorMessageId: messageId })
              })
            }
          />
        </HostScope>
      </View>
      {tabBar}
    </View>
  );
}
