import React from "react";
import { View } from "react-native";
import { useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTheme } from "../../src/theme";
import { TabHeader } from "../../src/features/tabs/TabHeader";
import { ActivityScreen } from "../../src/features/tabs/ActivityScreen";
import { conversationRouteParams } from "../../src/utils/conversationNavigation";

export default function ActivityTabRoute() {
  const router=useRouter(), insets=useSafeAreaInsets();
  const {theme}=useTheme();
  return <View style={{flex:1,backgroundColor:theme.colors.bg.canvas,paddingTop:insets.top}}>
    <TabHeader title="Home"/>
    <ActivityScreen onSelectConversation={target=>router.push({pathname:"/conversation/[id]",params:conversationRouteParams(target)})}/>
  </View>;
}
