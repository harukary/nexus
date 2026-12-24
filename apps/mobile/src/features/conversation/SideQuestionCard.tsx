import React from "react";
import {ActivityIndicator,Alert,Pressable,ScrollView,Text,View} from "react-native";
import * as Clipboard from "expo-clipboard";
import {X} from "lucide-react-native";
import {sideQuestionFailure,type SideQuestion} from "@nexus/client/sideQuestion";
import {MarkdownContent} from "../../components/MarkdownContent";
import {useTheme} from "../../theme";
import {useI18n} from "../../i18n/I18nProvider";
import {useAndroidBack} from "../../utils/useAndroidBack";

/** Sits above the composer, not in a modal sheet, so the running turn stays visible and usable. */
export function SideQuestionCard({item,close,retry,fork}:{item:SideQuestion;close:()=>void;retry:()=>void;fork:()=>void}){
  const {theme:{colors,radius}}=useTheme();
  const {locale}=useI18n();
  const L=(ja:string,en:string)=>locale==="ja"?ja:en;
  useAndroidBack(close);
  const action=(label:string,onPress:()=>void)=><Pressable accessibilityRole="button" onPress={onPress}
    style={{minHeight:44,justifyContent:"center",paddingHorizontal:10}}><Text style={{color:colors.accent.solid,fontSize:14,fontWeight:"600"}}>{label}</Text></Pressable>;
  return <View style={{marginHorizontal:10,marginBottom:6,borderWidth:1,borderColor:colors.border.subtle,borderRadius:radius.md,backgroundColor:colors.bg.raised}}>
    <View style={{flexDirection:"row",alignItems:"center",paddingLeft:12,gap:8}}>
      <Text style={{color:colors.fg.primary,fontSize:13,fontWeight:"600"}}>/btw</Text>
      <Text numberOfLines={1} style={{flex:1,color:colors.fg.secondary,fontSize:13}}>{item.question}</Text>
      <Pressable accessibilityRole="button" accessibilityLabel={item.status==="asking"?L("質問を中止","Cancel question"):L("回答を閉じる","Close answer")} onPress={close}
        style={{minWidth:44,minHeight:44,alignItems:"center",justifyContent:"center"}}><X size={16} color={colors.fg.secondary}/></Pressable>
    </View>
    {item.status==="asking"?<ActivityIndicator accessibilityLabel={L("回答中","Answering")} style={{paddingBottom:12}} color={colors.fg.secondary}/>:<>
      <ScrollView accessibilityLiveRegion="polite" style={{maxHeight:240}} contentContainerStyle={{paddingHorizontal:12,paddingBottom:4}}>
        {item.status==="failed"?<Text style={{color:colors.status.attention}}>{sideQuestionFailure(item.error,locale==="ja")}</Text>:<MarkdownContent compact text={item.answer}/>}
      </ScrollView>
      <View style={{flexDirection:"row",flexWrap:"wrap",alignItems:"center",justifyContent:"flex-end",paddingHorizontal:4}}>
        <Text style={{flexGrow:1,paddingLeft:8,color:colors.fg.muted,fontSize:11}}>{L("このThreadには残りません","Not saved to this thread")}</Text>
        {item.status==="failed"?action(L("再試行","Retry"),retry):action(L("コピー","Copy"),()=>{
          void Clipboard.setStringAsync(item.answer).catch(()=>Alert.alert(L("コピーできませんでした","Could not copy")));
        })}
        {action(L("分岐で調べる","Continue in a branch"),fork)}
      </View>
    </>}
  </View>;
}
