import { type BackendKind } from "@nexus/client/types";
import { BackendIcon } from "./BackendIcon";
import React from "react";
import {Pressable,StyleSheet,Text,View} from "react-native";
import {useTheme} from "../theme";
export function ExecutionDetailRow({label,value,backend}:{label:string;value:string;backend?:BackendKind}){
  const {theme:{colors}}=useTheme();
  return <View style={{flexDirection:"row",alignItems:"flex-start",gap:12,paddingVertical:9,borderBottomWidth:StyleSheet.hairlineWidth,borderColor:colors.border.subtle}}>
    <Text style={{color:colors.fg.muted,flexBasis:"34%",flexShrink:0,maxWidth:128,fontSize:13}}>{label}</Text>
    {backend?<BackendIcon backend={backend} size={16} decorative/>:null}
    <Text selectable style={{color:colors.fg.primary,flex:1,minWidth:0,fontSize:13,...(backend?{marginLeft:-6}:{})}}>{value}</Text>
  </View>;
}
export function ExecutionDetailAction({label,onPress,disabled=false,danger=false,primary=false}:{label:string;onPress:()=>void;disabled?:boolean;danger?:boolean;primary?:boolean}){
  const {theme:{colors,radius}}=useTheme();
  return <Pressable accessibilityRole="button" disabled={disabled} accessibilityState={{disabled}} onPress={onPress}
    style={({pressed})=>({
      minHeight:44,
      justifyContent:"center",
      alignItems:primary?"center":"flex-start",
      paddingHorizontal:primary?14:0,
      borderRadius:primary?radius.sm:0,
      backgroundColor:primary?colors.accent.solid:"transparent",
      opacity:disabled?0.4:pressed?0.8:1
    })}>
    <Text style={{color:primary?colors.fg.onAccent:danger?colors.status.danger:colors.accent.text,fontWeight:"600",fontSize:14}}>{label}</Text>
  </Pressable>;
}
