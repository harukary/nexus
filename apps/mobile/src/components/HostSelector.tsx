import React from "react";
import {Alert,Pressable,ScrollView,StyleSheet,Text,View} from "react-native";
import {useAuth} from "../state/authStore";
import {useQueries} from "@tanstack/react-query";
import {useTheme} from "../theme";

/** Shared, persistent server selection for host-scoped top-level screens. */
export function HostSelector(){
  const {hosts,activeProfile,selectProfile}=useAuth();
  const {theme:{colors,radius}}=useTheme();
  const info=useQueries({queries:hosts.map(host=>({queryKey:["client-info",host.profile.serverId,host.profile.deviceId],queryFn:({signal}:{signal:AbortSignal})=>host.client!.getClientInfo(signal),enabled:false}))});
  if(hosts.length<2)return null;
  return <View style={[styles.row,{backgroundColor:colors.bg.canvas,borderColor:colors.border.subtle}]}>
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.options}>
      {hosts.map(({profile,client},index)=>{
        const selected=profile.serverId===activeProfile?.serverId;
        const status=!client?"Pair again":info[index]?.isError?"Unavailable":info[index]?.isSuccess?"Online":"Unconfirmed";
        const statusColor=status==="Online"?colors.status.success:status==="Unavailable"||status==="Pair again"?colors.status.attention:colors.fg.muted;
        return <Pressable key={profile.serverId} accessibilityRole="button"
          accessibilityLabel={profile.displayName+", "+status} accessibilityState={{selected}}
          onPress={()=>{void selectProfile(profile.serverId).catch(()=>Alert.alert("Could not select host","Try again."));}}
          style={[styles.option,{borderRadius:radius.sm,backgroundColor:selected?colors.accent.soft:"transparent"}]}>
          <View style={{width:7,height:7,borderRadius:4,backgroundColor:statusColor}}/>
          <Text numberOfLines={1} style={{flexShrink:1,color:selected?colors.accent.text:colors.fg.secondary,fontWeight:"600",fontSize:13}}>{profile.displayName}</Text>
        </Pressable>;
      })}
    </ScrollView>
  </View>;
}

const styles=StyleSheet.create({
  row:{paddingVertical:4,borderBottomWidth:StyleSheet.hairlineWidth},
  options:{gap:6,paddingHorizontal:16},
  option:{minHeight:44,minWidth:48,maxWidth:240,flexDirection:"row",alignItems:"center",gap:6,justifyContent:"center",paddingHorizontal:12},
});
