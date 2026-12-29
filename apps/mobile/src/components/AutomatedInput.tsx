import React, { useEffect, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { Bot, ChevronDown, ChevronRight, Zap } from "lucide-react-native";
import { parseBotWakeMessages } from "@nexus/client/automatedInput";
import { useTheme } from "../theme";

/** An input the Host wrote. Peer Bot messages show sender and trust boundary apart from user bubbles. */
export function AutomatedInput({label,text,revealed,children}:{label:string;text:string;revealed:boolean;children?:ReactNode}){
  const {theme}=useTheme();
  const {colors}=theme;
  const [expanded,setExpanded]=useState(revealed);
  useEffect(()=>{if(revealed)setExpanded(true);},[revealed]);
  const Chevron=expanded?ChevronDown:ChevronRight;
  const peerMessages=parseBotWakeMessages(text);
  if(peerMessages.length){
    return <View style={styles.peerWrap}>
      {peerMessages.map(peer=><View key={peer.messageId} style={[styles.peerCard,{backgroundColor:colors.bg.raised,borderColor:colors.border.default,borderLeftColor:colors.fg.muted}]}>
        <View style={styles.peerHead}>
          <Bot size={14} color={colors.fg.primary}/>
          <Text style={[styles.peerSender,{color:colors.fg.primary}]}>@{peer.from.slug}</Text>
          <View style={[styles.peerPill,{backgroundColor:colors.bg.subtle}]}>
            <Text style={{color:colors.fg.secondary,fontSize:11,fontWeight:"600"}}>{peer.inReplyTo?`reply · ${peer.kind}`:peer.kind}</Text>
          </View>
          <View style={[styles.peerPill,{borderWidth:StyleSheet.hairlineWidth,borderColor:colors.border.default}]}>
            <Text style={{color:colors.fg.muted,fontSize:11,fontWeight:"600"}}>peer_bot</Text>
          </View>
        </View>
        {peer.subject?<Text style={[styles.peerSubject,{color:colors.fg.primary}]}>{peer.subject}</Text>:null}
        <Text selectable style={{color:colors.fg.primary,fontSize:14,lineHeight:20}}>{peer.text}</Text>
      </View>)}
      {children}
      <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{expanded}}
        onPress={()=>setExpanded(!expanded)} style={styles.row}>
        <Zap size={13} color={colors.fg.muted}/>
        <Text numberOfLines={1} style={[styles.label,{color:colors.fg.muted}]}>Raw wake</Text>
        <Chevron size={15} color={colors.fg.muted}/>
      </Pressable>
      {expanded?<View style={[styles.body,{borderLeftColor:colors.border.subtle}]}>
        <Text selectable style={{color:colors.fg.secondary,fontSize:13,lineHeight:19}}>{text}</Text>
      </View>:null}
    </View>;
  }
  return <View>
    <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{expanded}}
      onPress={()=>setExpanded(!expanded)} style={styles.row}>
      <Zap size={14} color={colors.fg.muted}/>
      <Text numberOfLines={1} style={[styles.label,{color:colors.fg.secondary}]}>{label}</Text>
      <Chevron size={15} color={colors.fg.muted}/>
    </Pressable>
    {expanded?<View style={[styles.body,{borderLeftColor:colors.border.subtle}]}>
      <Text selectable style={{color:colors.fg.secondary,fontSize:13,lineHeight:19}}>{text}</Text>
      {children}
    </View>:null}
  </View>;
}

const styles=StyleSheet.create({
  row:{flexDirection:"row",alignItems:"center",gap:8,minHeight:44},
  label:{flex:1,fontSize:13,fontWeight:"500"},
  body:{marginLeft:6,paddingLeft:12,borderLeftWidth:1,gap:8,marginBottom:4},
  peerWrap:{gap:6,marginVertical:4},
  peerCard:{borderWidth:StyleSheet.hairlineWidth,borderLeftWidth:3,borderRadius:14,padding:12,gap:6},
  peerHead:{flexDirection:"row",alignItems:"center",flexWrap:"wrap",gap:6},
  peerSender:{fontSize:13,fontWeight:"700"},
  peerPill:{borderRadius:10,paddingHorizontal:7,paddingVertical:2},
  peerSubject:{fontSize:14,fontWeight:"600"}
});
