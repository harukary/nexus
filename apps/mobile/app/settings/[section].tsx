import React from "react";
import {Pressable,StyleSheet,Text,View} from "react-native";
import {useLocalSearchParams,useRouter} from "expo-router";
import {useSafeAreaInsets} from "react-native-safe-area-context";
import {ArrowLeft,Plus} from "lucide-react-native";
import {SettingsScreen,type SettingsSection} from "../../src/features/tabs/SettingsScreen";
import {useTheme} from "../../src/theme";
import {useAuth} from "../../src/state/authStore";
import {useI18n} from "../../src/i18n/I18nProvider";

export default function SettingsDetailRoute(){
  const router=useRouter(),insets=useSafeAreaInsets(),{hosts}=useAuth();
  const {section:raw,hostId,deviceId}=useLocalSearchParams<{section:string;hostId?:string;deviceId?:string}>();
  const section:SettingsSection=raw==="hosts"||raw==="host"||raw==="appearance"||raw==="context"||raw==="automations"?raw:"overview";
  const {theme:{colors}}=useTheme(),{t,locale}=useI18n();
  const host=hosts.find(h=>h.profile.serverId===hostId&&h.profile.deviceId===deviceId);
  const title=section==="hosts"?"Hosts":section==="host"?host?.profile.displayName??"Host":section==="appearance"?t("settingsAppearance"):section==="context"?"Context":section==="automations"?"Automations":t("tabSettings");
  const back=()=>router.back();
  return <View style={{flex:1,backgroundColor:colors.bg.canvas,paddingTop:insets.top,paddingBottom:insets.bottom}}>
    <View style={[styles.header,{borderColor:colors.border.subtle}]}>
      <Pressable accessibilityRole="button" accessibilityLabel={locale==="ja"?"戻る":"Back"} onPress={back} style={styles.action}><ArrowLeft size={21} color={colors.fg.primary}/></Pressable>
      <Text accessibilityRole="header" numberOfLines={1} style={{flex:1,fontSize:20,fontWeight:"600",color:colors.fg.primary}}>{title}</Text>
      {section==="hosts"?<Pressable accessibilityRole="button" accessibilityLabel={locale==="ja"?"ホストを追加":"Add host"} onPress={()=>router.push("/pair")} style={styles.action}><Plus size={22} color={colors.accent.text}/></Pressable>:null}
    </View>
    <SettingsScreen key={JSON.stringify([section,hostId,deviceId])} section={section} hostId={hostId} deviceId={deviceId} onBack={back}/>
  </View>;
}
const styles=StyleSheet.create({header:{minHeight:48,flexDirection:"row",alignItems:"center",borderBottomWidth:StyleSheet.hairlineWidth},action:{width:48,height:48,alignItems:"center",justifyContent:"center"}});
