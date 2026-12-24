import React,{useEffect} from "react";
import {Pressable,StyleSheet,Text,View} from "react-native";
import {Bell} from "lucide-react-native";
import {useQuery,useQueryClient} from "@tanstack/react-query";
import {useRouter} from "expo-router";
import {isCloudAccessDenied,unreadBadge} from "@nexus/client/cloudNotifications";
import {useCloudAccount} from "../../state/cloudAccount";
import {useScreenActive} from "../../state/screenActivity";
import {TABULAR_NUMS, useTheme} from "../../theme";

export function NotificationBell(){
  const {configured,client,plusActive,queryScope}=useCloudAccount();
  const active=useScreenActive();
  const router=useRouter();
  const {theme:{colors}}=useTheme();
  const query=useQuery({
    queryKey:[...queryScope,"unread"],
    enabled:Boolean(client&&plusActive&&active),
    queryFn:({signal})=>client!.getUnreadCount(signal),
    staleTime:60_000,
    refetchInterval:active&&plusActive?60_000:false,
    retry:false
  });
  const queryClient=useQueryClient();
  const denied=isCloudAccessDenied(query.error);
  useEffect(()=>{if(denied)void queryClient.invalidateQueries({queryKey:[...queryScope,"me"]});},[denied,queryClient,queryScope]);
  if(!configured)return null;
  const badge=!plusActive||!client||denied||query.isError||query.data===undefined?null:unreadBadge(query.data);
  const label="Nexus Connect notifications";
  return <Pressable accessibilityRole="button" accessibilityLabel={badge?label+": "+badge:label}
    onPress={()=>router.navigate("/notifications")} style={styles.button}>
    <Bell size={20} color={colors.fg.primary}/>
    {badge?<View style={[styles.badge,{backgroundColor:colors.accent.solid,borderColor:colors.bg.chrome}]}>
      <Text style={{fontSize:11,fontWeight:"700",color:colors.fg.onAccent,fontVariant:[...TABULAR_NUMS]}}>{badge}</Text>
    </View>:null}
  </Pressable>;
}
const styles=StyleSheet.create({
  button:{height:48,minWidth:48,alignItems:"center",justifyContent:"center"},
  badge:{position:"absolute",right:2,top:4,minWidth:17,height:17,paddingHorizontal:3,borderWidth:1.5,
    borderRadius:9,alignItems:"center",justifyContent:"center"}
});
