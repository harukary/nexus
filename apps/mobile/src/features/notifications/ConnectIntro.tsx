import React from "react";
import {StyleSheet,Text,View} from "react-native";
import {BellRing,Check,CheckCircle2,CircleHelp} from "lucide-react-native";
import {TABULAR_NUMS, useTheme} from "../../theme";

/** Illustrative, never populated with a real account, Host or notification. */
export function ConnectIntro(){
  const {theme:{colors,radius}}=useTheme();
  return <View style={{gap:16,paddingTop:12,paddingBottom:8}}>
    <View style={{alignItems:"center",gap:10}}>
      <BellRing size={32} color={colors.accent.text}/>
      <Text accessibilityRole="header" style={{fontSize:24,lineHeight:32,fontWeight:"700",textAlign:"center",color:colors.fg.primary}}>{"Stay in the loop,\naway from your PC."}</Text>
    </View>
    <View style={{borderWidth:StyleSheet.hairlineWidth,borderColor:colors.border.default,borderRadius:radius.lg,padding:14,gap:12,backgroundColor:colors.bg.subtle}}>
      <Text style={{fontSize:12,color:colors.fg.secondary}}>Example notifications (names enabled)</Text>
      {[
        {Icon:CircleHelp,color:colors.status.attention,title:"Approval required",host:"sample-project · Authentication setup",time:"Now"},
        {Icon:CheckCircle2,color:colors.status.success,title:"Task completed",host:"video-editor · Improve export",time:"5m ago"}
      ].map(({Icon,color,title,host,time})=><View key={title} style={{flexDirection:"row",alignItems:"center",gap:10}}>
        <Icon size={23} color={color}/>
        <View style={{flex:1,minWidth:0,gap:3}}>
          <Text style={{fontSize:15,fontWeight:"600",color:colors.fg.primary}}>{title}</Text>
          <Text style={{fontSize:12,color:colors.fg.secondary}}>{host}</Text>
        </View>
        <Text style={{fontSize:12,color:colors.fg.secondary,fontVariant:[...TABULAR_NUMS]}}>{time}</Text>
      </View>)}
    </View>
    <View style={{gap:9}}>
      {["Push notifications for your work","30-day notification history","Read status synced across devices"].map(label=><View key={label} style={{flexDirection:"row",alignItems:"center",gap:10}}>
        <Check size={17} color={colors.fg.secondary}/><Text style={{flex:1,fontSize:14,lineHeight:20,color:colors.fg.primary}}>{label}</Text>
      </View>)}
    </View>
    <Text style={{fontSize:12,lineHeight:18,color:colors.fg.secondary}}>Sharing names is optional for each Host and off by default.</Text>
    <Text style={{fontSize:13,lineHeight:19,color:colors.fg.secondary,textAlign:"center"}}>Local activity in Home › Activity and all core Nexus features remain free.</Text>
  </View>;
}
