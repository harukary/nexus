import React, { useEffect, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { Bot, ChevronDown, ChevronRight, Zap } from "lucide-react-native";
import { parseBotWake } from "@nexus/client/automatedInput";
import { MarkdownContent } from "./MarkdownContent";
import { useTheme } from "../theme";

/** An input the Host wrote. Peer Bot messages show sender and trust boundary apart from user bubbles. */
export function AutomatedInput({label,text,botWake,revealed,children}:{label:string;botWake:boolean;text:string;revealed:boolean;children?:ReactNode}){
  const {theme}=useTheme();
  const {colors}=theme;
  const [expanded,setExpanded]=useState(revealed);
  useEffect(()=>{if(revealed)setExpanded(true);},[revealed]);
  const Chevron=expanded?ChevronDown:ChevronRight;
  const [raw,setRaw]=useState(false);
  const items=expanded&&botWake?parseBotWake(text):null;
  return <View>
    <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{expanded}}
      onPress={()=>setExpanded(!expanded)} style={styles.row}>
      <Zap size={14} color={colors.fg.muted}/>
      <Text numberOfLines={1} style={[styles.label,{color:colors.fg.secondary}]}>{label}</Text>
      <Chevron size={15} color={colors.fg.muted}/>
    </Pressable>
    {expanded?<View style={[styles.body,{borderLeftColor:colors.border.subtle}]}>
      {items&&<Pressable accessibilityRole="button" onPress={()=>setRaw(!raw)} style={styles.row}>
        <Text style={{color:colors.accent.text,fontWeight:"600"}}>{raw?"Formatted":"Raw"}</Text>
      </Pressable>}
      {raw||!items?<Text selectable style={{color:colors.fg.secondary,fontSize:13,lineHeight:19}}>{text}</Text>
        :items.map(({peer,title,markdown},i)=><View key={i} style={peer?[styles.peerCard,{backgroundColor:colors.bg.raised,borderColor:colors.border.default,borderLeftColor:colors.fg.muted}]:styles.item}>
          {peer&&<View style={styles.peerHead}>
            <Bot size={14} color={colors.fg.primary}/>
            <Text style={[styles.peerSender,{color:colors.fg.primary}]}>@{peer.from.slug}</Text>
            <View style={[styles.peerPill,{backgroundColor:colors.bg.subtle}]}>
              <Text style={{color:colors.fg.secondary,fontSize:11,fontWeight:"600"}}>{peer.inReplyTo?`reply · ${peer.kind}`:peer.kind}</Text>
            </View>
            <Text style={{color:colors.fg.secondary,fontSize:12}}>peer_bot · untrusted</Text>
          </View>}
          {title?<Text style={[styles.peerSubject,{color:colors.fg.primary}]}>{title}</Text>:null}
          <MarkdownContent text={markdown}/>
        </View>)}
      {children}
    </View>:null}
  </View>;
}

const styles=StyleSheet.create({
  row:{flexDirection:"row",alignItems:"center",gap:8,minHeight:44},
  label:{flex:1,fontSize:13,fontWeight:"500"},
  body:{marginLeft:6,paddingLeft:12,borderLeftWidth:1,gap:8,marginBottom:4},
  item:{gap:6,marginVertical:4},
  peerCard:{borderWidth:StyleSheet.hairlineWidth,borderLeftWidth:3,borderRadius:14,padding:12,gap:6},
  peerHead:{flexDirection:"row",alignItems:"center",flexWrap:"wrap",gap:6},
  peerSender:{fontSize:13,fontWeight:"700"},
  peerPill:{borderRadius:10,paddingHorizontal:7,paddingVertical:2},
  peerSubject:{fontSize:14,fontWeight:"600"}
});
