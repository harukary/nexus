import React from "react";
import { View } from "react-native";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTheme } from "../../src/theme";
import { BotsScreen } from "../../src/features/tabs/BotsScreen";
import { conversationRouteParams } from "../../src/utils/conversationNavigation";

export default function BotsTabRoute() {
  const router=useRouter(), insets=useSafeAreaInsets();
  const {theme}=useTheme();
  const {serverId,botId}=useLocalSearchParams<{serverId?:string;botId?:string}>();
  return <View style={{flex:1,backgroundColor:theme.colors.bg.chrome,paddingTop:insets.top}}>
    <BotsScreen routeServerId={serverId} routeBotId={botId} onSelectConversation={target=>router.push({pathname:"/conversation/[id]",params:conversationRouteParams(target)})}/>
  </View>;
}
