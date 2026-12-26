import React, { useEffect, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { ChevronDown, ChevronRight, Zap } from "lucide-react-native";
import { useTheme } from "../theme";

/** An input the Host wrote. One quiet line until the reader opens its full text. */
export function AutomatedInput({label,text,revealed,children}:{label:string;text:string;revealed:boolean;children?:ReactNode}){
  const {theme}=useTheme();
  const {colors}=theme;
  const [expanded,setExpanded]=useState(revealed);
  useEffect(()=>{if(revealed)setExpanded(true);},[revealed]);
  const Chevron=expanded?ChevronDown:ChevronRight;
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
  body:{marginLeft:6,paddingLeft:12,borderLeftWidth:1,gap:8,marginBottom:4}
});
