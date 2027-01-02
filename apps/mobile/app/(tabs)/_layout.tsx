import { useScreenActive } from "../../src/state/screenActivity";
import React, { useEffect, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { Tabs, useGlobalSearchParams, usePathname, useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Bot, FileText, Folder, LayoutDashboard, Layers } from "lucide-react-native";
import { BotsScreen } from "../../src/features/tabs/BotsScreen";
import { botsEnabled } from "../../src/features/tabs/botsEnabled";
import { useBotNeedsYou } from "../../src/features/tabs/botQueries";
import { HostScope } from "../../src/state/authStore";
import { ScreenActivityContext } from "../../src/state/screenActivity";
import { useTheme } from "../../src/theme";
import { useI18n } from "../../src/i18n/I18nProvider";
import { TabHeader } from "../../src/features/tabs/TabHeader";
import { ProjectsScreen } from "../../src/features/tabs/ProjectsScreen";
import { conversationRouteParams, type ConversationTarget } from "../../src/utils/conversationNavigation";
import { DashboardScreen } from "../../src/features/tabs/DashboardScreen";
import { UsageScreen } from "../../src/features/tabs/UsageScreen";
import { PagesScreen } from "../../src/features/pages/PagesScreen";
import { ConversationShell } from "../../src/features/conversation/ConversationShell";
import { NotificationsScreen } from "../../src/features/notifications/NotificationsScreen";
import { resourceKey } from "@nexus/client/projectOrder";
import { RetainedPane } from "../../src/components/RetainedPane";
import { mobileTabBarStyle } from "../../src/features/tabs/MobileTabBar";
import { formatTabBadge, resolveMainTabFromPathname, setLastMainTab, TABLET_BREAKPOINT } from "../../src/features/tabs/mobileTabState";

export const unstable_settings = { initialRouteName: "index" };

function TabletAdaptiveLayout({total,asks}:{total:number;asks:number}){
  const router=useRouter(),pathname=usePathname(),insets=useSafeAreaInsets();const {theme,preferences}=useTheme();const {t}=useI18n();const {colors}=theme;
  const showingNotifications=pathname==="/notifications";
  type TabletTab="activity"|"projects"|"bots"|"pages"|"providers";
  const reselectBots=useRef<(() => void) | null>(null);
  const [tab,setTab]=useState<TabletTab>("projects");
  const [visited,setVisited]=useState<Set<TabletTab>>(()=>new Set(["projects"]));
  const {serverId,botId}=useGlobalSearchParams<{serverId?:string;botId?:string}>();
  useEffect(()=>{
    if(pathname!=="/activity")return;
    setTab("activity");
    setVisited(previous=>previous.has("activity")?previous:new Set([...previous,"activity"]));
  },[pathname]);
  const openingBot=pathname==="/bots" && !!serverId && !!botId;
  useEffect(()=>{
    if(!openingBot)return;
    setTab("bots");
    setVisited(previous=>previous.has("bots")?previous:new Set([...previous,"bots"]));
  },[openingBot,serverId,botId]);
  const selectTab=(next:TabletTab)=>{
    if(!showingNotifications && next==="bots" && tab==="bots") return reselectBots.current?.();
    setTab(next);
    setVisited(previous=>previous.has(next)?previous:new Set([...previous,next]));
    if(showingNotifications)router.back();
  };
  const [selected,setSelected]=useState<ConversationTarget|null>(null);
  useEffect(()=>{if(tab==="pages"&&!preferences.pagesTab)setTab("projects");},[tab,preferences.pagesTab]);
  const items=[{id:"activity" as const,label:t("tabActivity"),Icon:LayoutDashboard},{id:"projects" as const,label:t("tabProjects"),Icon:Folder},{id:"bots" as const,label:"Bots",Icon:Bot},{id:"pages" as const,label:"Pages",Icon:FileText},{id:"providers" as const,label:t("tabProviders"),Icon:Layers}].filter(item=>item.id==="bots"?botsEnabled:item.id!=="pages"||preferences.pagesTab);
  return <View style={{flex:1,flexDirection:"row",paddingTop:insets.top,backgroundColor:colors.bg.chrome}}>
    <View style={[styles.rail,{borderRightColor:colors.border.subtle,paddingBottom:insets.bottom}]}>{items.map(({id,label,Icon})=>{const active=!showingNotifications&&tab===id;return <Pressable key={id} onPress={()=>selectTab(id)} accessibilityRole="tab" accessibilityLabel={id==="bots"&&total?label+", "+total+" unread or pending":label} accessibilityState={{selected:active}} style={[styles.railItem,active&&{backgroundColor:colors.accent.soft,borderRadius:theme.radius.sm}]}><Icon size={20} color={active?colors.accent.text:colors.fg.secondary}/>{id==="bots"&&total?<View style={[styles.railBadge,{backgroundColor:asks?colors.status.attention:colors.accent.solid}]}><Text maxFontSizeMultiplier={1} style={{fontSize:10,fontWeight:"700",color:colors.fg.onAccent}}>{formatTabBadge(total)}</Text></View>:null}<Text numberOfLines={1} maxFontSizeMultiplier={1.35} style={{fontSize:11,color:active?colors.accent.text:colors.fg.secondary}}>{label}</Text></Pressable>;})}</View>
    {showingNotifications?<View style={{flex:1,backgroundColor:colors.bg.canvas,borderTopLeftRadius:theme.radius.sheet,borderTopRightRadius:theme.radius.sheet,overflow:"hidden"}}><NotificationsScreen embedded/></View>:<>
    <View style={{...(tab==="bots"?{flex:1}:{width:340,borderRightWidth:StyleSheet.hairlineWidth}),borderRightColor:colors.border.subtle,paddingBottom:insets.bottom,backgroundColor:colors.bg.chrome}}>
      {tab!=="bots"?<TabHeader title={items.find(item=>item.id===tab)?.label??"Projects"}/>:null}
      <View style={{flex:1,position:"relative",backgroundColor:colors.bg.canvas}}>
      {items.map(({id})=>visited.has(id)?<ScreenActivityContext.Provider key={id} value={tab===id}>
        <RetainedPane active={tab===id}>
          {id==="activity"?<DashboardScreen onSelectConversation={setSelected}/>:id==="projects"?<ProjectsScreen onOpenProject={({serverId,projectId,name})=>router.push({pathname:"/project/[projectId]",params:{projectId,serverId,name}})} selectedConversation={selected} onSelectConversation={setSelected} onOpenProjectFiles={({serverId,projectId})=>router.push({pathname:"/project-files/[projectId]",params:{projectId,serverId}})}/>:id==="bots"?<BotsScreen reselectRef={reselectBots} routeServerId={openingBot?serverId:undefined} routeBotId={openingBot?botId:undefined} onSelectConversation={target=>router.push({pathname:"/conversation/[id]",params:conversationRouteParams(target)})}/>:id==="pages"?<PagesScreen/>:<UsageScreen/>}
        </RetainedPane>
      </ScreenActivityContext.Provider>:null)}
      </View>
    </View>
    <ScreenActivityContext.Provider value={tab!=="bots"}>
    <View style={{display:tab==="bots"?"none":"flex",flex:1,backgroundColor:colors.bg.canvas,borderTopLeftRadius:theme.radius.sheet,borderTopRightRadius:theme.radius.sheet,overflow:"hidden"}}>{selected?<HostScope serverId={selected.serverId}><ConversationShell key={resourceKey(selected.serverId,selected.conversationId)+":"+(selected.anchorMessageId??selected.focus??"")} conversationId={selected.conversationId} focus={selected.focus} anchorMessageId={selected.anchorMessageId} onOpenDashboard={()=>selectTab("activity")} onOpenBot={botsEnabled?(botId)=>router.navigate({pathname:"/(tabs)/bots",params:{serverId:selected.serverId,botId}}):undefined} onOpenConversation={(conversationId,anchorMessageId)=>setSelected({serverId:selected.serverId,conversationId,anchorMessageId})}/></HostScope>:<View style={{flex:1,alignItems:"center",justifyContent:"center"}}><Text style={{color:colors.fg.muted}}>Select a chat</Text></View>}</View>
    </ScreenActivityContext.Provider>
    </>}
  </View>;
}
export default function TabsLayout(){
  const {width}=useWindowDimensions();const {theme,preferences}=useTheme();const {t}=useI18n();const insets=useSafeAreaInsets();const {colors}=theme;
  const pathname=usePathname();
  const focused=useScreenActive();
  // BotsScreen owns both polls on /bots. Disabled observers still receive cache changes.
  const {total,asks}=useBotNeedsYou(botsEnabled&&focused&&resolveMainTabFromPathname(pathname)!=="bots").badge;
  useEffect(()=>{
    const active=resolveMainTabFromPathname(pathname);
    if(active)setLastMainTab(active);
  },[pathname]);
  if(width>=TABLET_BREAKPOINT)return <TabletAdaptiveLayout total={total} asks={asks}/>;
  return <Tabs backBehavior="history" screenOptions={{headerShown:false,tabBarActiveTintColor:colors.accent.text,tabBarInactiveTintColor:colors.fg.secondary,tabBarStyle:mobileTabBarStyle(colors,insets.bottom),tabBarLabelStyle:{fontSize:11,fontWeight:"500"},tabBarLabel:({color,children})=><Text numberOfLines={1} maxFontSizeMultiplier={1.35} style={{color,fontSize:11,fontWeight:"500"}}>{children}</Text>}}>
    <Tabs.Screen name="activity" options={{title:t("tabActivity"),tabBarIcon:({color})=><LayoutDashboard size={20} color={color}/>}}/>
    <Tabs.Screen name="index" options={{title:t("tabProjects"),tabBarIcon:({color})=><Folder size={20} color={color}/>}}/>
    <Tabs.Screen name="projects" options={{href:null}}/>
    <Tabs.Screen name="bots" options={botsEnabled?{title:"Bots",tabBarIcon:({color})=><Bot size={20} color={color}/>,tabBarBadge:formatTabBadge(total)??undefined,tabBarBadgeStyle:{backgroundColor:asks?colors.status.attention:colors.accent.solid,color:colors.fg.onAccent},tabBarAccessibilityLabel:total?"Bots, "+total+" unread or pending":"Bots"}:{href:null}}/>
    <Tabs.Screen name="pages" options={preferences.pagesTab?{title:"Pages",tabBarIcon:({color})=><FileText size={20} color={color}/>}:{href:null}}/>
    <Tabs.Screen name="usage" options={{title:t("tabProviders"),tabBarIcon:({color})=><Layers size={20} color={color}/>}}/>
    <Tabs.Screen name="notifications" options={{tabBarButton:()=>null,tabBarItemStyle:{display:"none"}}}/>
  </Tabs>;
}
const styles=StyleSheet.create({rail:{width:72,borderRightWidth:StyleSheet.hairlineWidth,alignItems:"center",paddingTop:8,gap:4},railItem:{width:60,height:52,alignItems:"center",justifyContent:"center",gap:3},railBadge:{position:"absolute",top:2,right:6,minWidth:16,height:16,borderRadius:8,paddingHorizontal:3,alignItems:"center",justifyContent:"center"}});
