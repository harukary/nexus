import React, {useRef,useState} from "react";
import {ActivityIndicator,Alert,Pressable,StyleSheet,Text,TextInput,View} from "react-native";
import {useQuery,useQueryClient} from "@tanstack/react-query";
import type {NexusApiClient} from "@nexus/client/client";
import type {DecisionModelSettings,DecisionPreset} from "@nexus/client/types";
import {decisionModelErrorLabel,DECISION_MODEL_PRESETS} from "@nexus/client/decisionModel";
import {ASCII_INPUT_PROPS} from "../../components/keyboard";
import {ThemedSwitch} from "../../components/ThemedSwitch";
import {useI18n} from "../../i18n/I18nProvider";
import {useTheme} from "../../theme";

export const decisionModelKey=(serverId:string,deviceId:string)=>["decision-model",serverId,deviceId] as const;
export function useDecisionModel(client:NexusApiClient,serverId:string,deviceId:string){
  return useQuery({queryKey:decisionModelKey(serverId,deviceId),queryFn:({signal})=>client.getDecisionModel(signal),retry:false});
}

type Props={client:NexusApiClient;serverId:string;deviceId:string};
export function DecisionModelSection(props:Props){
  const {theme:{colors,radius}}=useTheme();
  const {locale}=useI18n();
  const L=(ja:string,en:string)=>locale==="ja"?ja:en;
  const query=useDecisionModel(props.client,props.serverId,props.deviceId);
  return <View style={[styles.card,{backgroundColor:colors.bg.subtle,borderColor:colors.border.subtle,borderRadius:radius.md}]}>
    <Text accessibilityRole="header" style={{fontSize:15,fontWeight:"700",color:colors.fg.primary}}>Decision Model</Text>
    {query.isLoading?<ActivityIndicator color={colors.fg.secondary}/>:null}
    {query.isError?<Pressable accessibilityRole="button" onPress={()=>void query.refetch()} style={styles.action}>
      <Text style={{color:colors.fg.secondary,fontSize:13}}>{L("取得できません。ホストが未対応の場合は更新してください。タップで再試行。","Unavailable. Update the host if it predates this setting. Tap to retry.")}</Text>
    </Pressable>:null}
    {query.data?<Form {...props} saved={query.data}/>:null}
  </View>;
}

function Form({client,serverId,deviceId,saved}:Props&{saved:DecisionModelSettings}){
  const {theme:{colors,radius}}=useTheme();
  const {locale}=useI18n();
  const L=(ja:string,en:string)=>locale==="ja"?ja:en;
  const qc=useQueryClient();
  const [preset,setPreset]=useState<DecisionPreset>(saved.preset);
  const [baseUrl,setBaseUrl]=useState(saved.baseUrl??""),[model,setModel]=useState(saved.model),[enabled,setEnabled]=useState(saved.enabled);
  const [busy,setBusy]=useState(false),[error,setError]=useState(""),[notice,setNotice]=useState("");
  // The key stays out of component state and the query cache.
  const apiKey=useRef(""),lock=useRef(false);
  // Remounting the uncontrolled input clears what was typed.
  const [keyVersion,setKeyVersion]=useState(0);
  const dirty=preset!==saved.preset||baseUrl.trim()!==(saved.baseUrl??"")||model.trim()!==saved.model||enabled!==saved.enabled;
  const run=async(work:()=>Promise<string>)=>{
    if(lock.current)return;
    lock.current=true;setBusy(true);setError("");setNotice("");
    try{setNotice(await work());}
    catch(e){setError(decisionModelErrorLabel(e instanceof Error?e.message:"request_failed"));}
    finally{await qc.invalidateQueries({queryKey:decisionModelKey(serverId,deviceId)});setBusy(false);lock.current=false;}
  };
  const save=()=>void run(async()=>{
    const key=apiKey.current.trim();
    const next=await client.updateDecisionModel({preset,baseUrl:baseUrl.trim()||null,model:model.trim(),enabled,...(key?{apiKey:key}:{})});
    apiKey.current="";setKeyVersion(version=>version+1);
    qc.setQueryData(decisionModelKey(serverId,deviceId),next);
    setBaseUrl(next.baseUrl??"");
    return L("保存しました。","Saved.");
  });
  const remove=()=>Alert.alert(L("APIキーを削除しますか？","Delete API key?"),L("Automation は機械判定のみで動作します。","Automations fall back to mechanical checks only."),[
    {text:L("キャンセル","Cancel"),style:"cancel"},
    {text:L("削除","Delete"),style:"destructive",onPress:()=>void run(async()=>{
      qc.setQueryData(decisionModelKey(serverId,deviceId),await client.deleteDecisionModelApiKey());
      return L("APIキーを削除しました。","API key deleted.");
    })}
  ]);
  const test=()=>Alert.alert(L("接続テスト","Test connection"),L("プロバイダーを1回呼び出します。料金がかかる場合があります。","Makes one call that your provider may bill."),[
    {text:L("キャンセル","Cancel"),style:"cancel"},
    {text:L("実行","Test"),onPress:()=>void run(async()=>{
      const result=await client.testDecisionModel();
      if(!result.ok)throw new Error(result.error);
      return L("接続できました。","Connected.");
    })}
  ]);
  const input=[styles.input,{color:colors.fg.primary,borderColor:colors.border.default,borderRadius:radius.sm}];
  const label=(value:string)=><Text style={{fontSize:13,fontWeight:"600",color:colors.fg.secondary}}>{value}</Text>;
  const button=(title:string,onPress:()=>void,disabled=false,danger=false)=><Pressable accessibilityRole="button" disabled={busy||disabled} onPress={onPress}
    style={[styles.action,{borderColor:danger?colors.status.danger:colors.border.default,borderRadius:radius.sm,opacity:busy||disabled?0.45:1}]}>
    <Text style={{fontWeight:"600",color:danger?colors.status.danger:colors.fg.primary}}>{title}</Text></Pressable>;
  return <View style={{gap:10}}>
    {!saved.apiKeyConfigured?<Text style={{fontSize:13,color:colors.status.attention}}>{L("API キー未登録：機械判定のみで動作します","No API key: mechanical checks only")}</Text>:null}
    <View style={styles.row}>{DECISION_MODEL_PRESETS.map(([id,title])=><Pressable key={id} disabled={busy} accessibilityRole="button" accessibilityState={{selected:id===preset}} onPress={()=>setPreset(id)}
      style={[styles.action,{borderColor:id===preset?colors.accent.text:colors.border.subtle,backgroundColor:id===preset?colors.accent.soft:"transparent",borderRadius:radius.sm}]}>
      <Text style={{fontSize:13,color:id===preset?colors.accent.text:colors.fg.secondary}}>{title}</Text></Pressable>)}</View>
    {label(L("モデル","Model"))}
    <TextInput accessibilityLabel={L("モデル","Model")} value={model} onChangeText={setModel} editable={!busy} maxLength={256} {...ASCII_INPUT_PROPS} placeholder={L("プロバイダーのモデル ID","Model ID from your provider")} placeholderTextColor={colors.fg.muted} style={input}/>
    {label(preset==="custom"?"Base URL":L("Base URL（任意）","Base URL (optional)"))}
    <TextInput accessibilityLabel="Base URL" value={baseUrl} onChangeText={setBaseUrl} editable={!busy} maxLength={2048} {...ASCII_INPUT_PROPS} placeholder={preset===saved.preset&&saved.effectiveBaseUrl?saved.effectiveBaseUrl:"https://…/v1"} placeholderTextColor={colors.fg.muted} style={input}/>
    {label("API key"+(saved.apiKeyHint?" ("+saved.apiKeyHint+")":""))}
    <TextInput key={keyVersion} accessibilityLabel="API key" onChangeText={value=>{apiKey.current=value;}} editable={!busy} secureTextEntry maxLength={4096} {...ASCII_INPUT_PROPS} placeholder={saved.apiKeyConfigured?L("置き換える場合に入力","Enter to replace"):L("入力して登録","Enter to register")} placeholderTextColor={colors.fg.muted} style={input}/>
    <View style={styles.switchRow}><Text style={{flex:1,color:colors.fg.primary}}>{L("Decision filter に使う","Use for Decision filters")}</Text><ThemedSwitch accessibilityLabel={L("Decision filter に使う","Use for Decision filters")} disabled={busy} value={enabled} onValueChange={setEnabled}/></View>
    <View style={styles.row}>
      {button(L("保存","Save"),save)}
      {button(L("接続テスト","Test connection"),test,dirty||!saved.apiKeyConfigured)}
      {saved.apiKeyConfigured?button(L("キーを削除","Delete key"),remove,false,true):null}
    </View>
    {busy?<ActivityIndicator color={colors.fg.secondary}/>:null}
    {notice?<Text style={{fontSize:13,color:colors.fg.primary}}>{notice}</Text>:null}
    {error?<Text accessibilityRole="alert" style={{fontSize:13,color:colors.status.danger}}>{error}</Text>:null}
  </View>;
}
const styles=StyleSheet.create({
  card:{borderWidth:StyleSheet.hairlineWidth,marginTop:10,paddingHorizontal:14,paddingVertical:12,gap:10},
  input:{borderWidth:1,minHeight:46,paddingHorizontal:12,paddingVertical:10,fontSize:14},
  row:{flexDirection:"row",flexWrap:"wrap",gap:8},
  action:{borderWidth:1,borderColor:"transparent",minHeight:44,alignItems:"center",justifyContent:"center",paddingHorizontal:12},
  switchRow:{flexDirection:"row",alignItems:"center",minHeight:48,gap:8}
});
