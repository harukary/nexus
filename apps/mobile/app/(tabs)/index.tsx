import React from "react";
import { TabHeader } from "../../src/features/tabs/TabHeader";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useRouter } from "expo-router";
import { ProjectsScreen } from "../../src/features/tabs/ProjectsScreen";
import { conversationRouteParams } from "../../src/utils/conversationNavigation";
import { KeyboardAvoidingScreen } from "../../src/components/keyboard";
import { useTheme } from "../../src/theme";
export default function ProjectsTabRoute(){
  const router=useRouter();const insets=useSafeAreaInsets();const {theme}=useTheme();
  return <KeyboardAvoidingScreen style={{backgroundColor:theme.colors.bg.canvas,paddingTop:insets.top}}>
    <TabHeader title="Projects"/>
    <ProjectsScreen onOpenProject={({serverId,projectId,name})=>router.push({pathname:"/project/[projectId]",params:{projectId,serverId,name}})} onSelectConversation={target=>router.push({pathname:"/conversation/[id]",params:conversationRouteParams(target)})} onOpenProjectFiles={({serverId,projectId})=>router.push({pathname:"/project-files/[projectId]",params:{projectId,serverId}})}/>
  </KeyboardAvoidingScreen>;
}
