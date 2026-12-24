import React from "react";
import {Pressable,ScrollView,StyleSheet,Text,View,useWindowDimensions} from "react-native";
import {useTheme,TABULAR_NUMS} from "../theme";

type Tab<K extends string>={id:K;label:string;count?:number|null};
export function ScreenTabs<K extends string>({tabs,value,onChange,compact=false}:{
  tabs:readonly Tab<K>[];value:K;onChange:(value:K)=>void;compact?:boolean
}){
  const {theme:{colors,radius}}=useTheme();
  const {fontScale}=useWindowDimensions();
  const children=tabs.map(tab=>{
    const selected=tab.id===value;
    return <Pressable key={tab.id} accessibilityRole="tab" accessibilityState={{selected}}
      accessibilityLabel={tab.label+(tab.count===undefined?"":tab.count===null?", —":", "+tab.count)}
      onPress={()=>onChange(tab.id)} style={[styles.tab,compact?{borderRadius:radius.sm,backgroundColor:selected?colors.accent.soft:"transparent"}:{flex:1,borderBottomWidth:2,borderBottomColor:selected?colors.accent.text:"transparent"}]}>
      <Text style={{fontSize:13,fontWeight:"600",color:selected?colors.accent.text:colors.fg.secondary}}>{tab.label}</Text>
      {tab.count!==undefined?<Text style={{width:25*Math.max(1,fontScale),textAlign:"center",fontSize:11,fontVariant:[...TABULAR_NUMS],color:selected?colors.accent.text:colors.fg.muted}}>{tab.count===null?"—":tab.count>99?"99+":tab.count}</Text>:null}
    </Pressable>;
  });
  return compact?<ScrollView horizontal showsHorizontalScrollIndicator={false} style={{flexGrow:0}} contentContainerStyle={styles.compact}>{children}</ScrollView>:
    <View style={[styles.primary,{borderColor:colors.border.subtle}]}>{children}</View>;
}
const styles=StyleSheet.create({
  primary:{flexDirection:"row",borderBottomWidth:StyleSheet.hairlineWidth},
  compact:{paddingHorizontal:12,paddingVertical:6,gap:4,flexGrow:1},
  tab:{minHeight:48,flexDirection:"row",justifyContent:"center",alignItems:"center",gap:3,paddingHorizontal:9},
});
