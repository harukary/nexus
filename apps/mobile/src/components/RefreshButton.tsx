import React,{useEffect,useState} from "react";
import {ActivityIndicator,Pressable,StyleSheet} from "react-native";
import {AlertCircle,RefreshCw} from "lucide-react-native";
import {useTheme} from "../theme";

/** Only explicit refresh intent drives this indicator, never query polling. */
export function RefreshButton({busy=false,failed=false,disabled=false,label,onPress}:{
  busy?:boolean;failed?:boolean;disabled?:boolean;label:string;onPress:()=>void
}){
  const {theme:{colors}}=useTheme();
  const [showBusy,setShowBusy]=useState(false);
  useEffect(()=>{
    if(!busy){setShowBusy(false);return;}
    const timer=setTimeout(()=>setShowBusy(true),150);
    return()=>clearTimeout(timer);
  },[busy]);
  const color=disabled?colors.fg.muted:failed?colors.status.attention:colors.accent.text;
  const Icon=failed?AlertCircle:RefreshCw;
  return <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{busy,disabled:disabled||busy}}
    disabled={disabled||busy} onPress={onPress} style={styles.button}>
    {busy&&showBusy?<ActivityIndicator size="small" color={colors.accent.text}/>:<Icon size={19} color={color}/>}
  </Pressable>;
}
const styles=StyleSheet.create({button:{width:48,height:48,alignItems:"center",justifyContent:"center",flexShrink:0}});
