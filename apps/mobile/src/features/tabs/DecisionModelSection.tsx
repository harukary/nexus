import React, {useEffect,useRef,useState} from "react";
import {ActivityIndicator,Alert,Pressable,ScrollView,StyleSheet,Text,TextInput,View} from "react-native";
import {useQuery,useQueryClient} from "@tanstack/react-query";
import type {NexusApiClient} from "@nexus/client/client";
import type {DecisionModelListSource,DecisionModelSettings,DecisionPreset} from "@nexus/client/types";
import {decisionModelErrorLabel,DECISION_MODEL_AUTH_OFF_MESSAGE,DECISION_MODEL_PRESETS} from "@nexus/client/decisionModel";
import {BottomSheetModal} from "../../components/BottomSheetModal";
import {ASCII_INPUT_PROPS} from "../../components/keyboard";
import {ThemedSwitch} from "../../components/ThemedSwitch";
import {useTheme} from "../../theme";

export const decisionModelKey=(serverId:string,deviceId:string)=>["decision-model",serverId,deviceId] as const;
export function useDecisionModel(client:NexusApiClient,serverId:string,deviceId:string){
  return useQuery({queryKey:decisionModelKey(serverId,deviceId),queryFn:({signal})=>client.getDecisionModel(signal),retry:false});
}

function presetLabel(preset:DecisionPreset):string{
  return DECISION_MODEL_PRESETS.find(([id])=>id===preset)?.[1]??preset;
}

type Props={client:NexusApiClient;serverId:string;deviceId:string};
export function DecisionModelSection(props:Props){
  const {theme:{colors,radius}}=useTheme();
  const query=useDecisionModel(props.client,props.serverId,props.deviceId);
  const [sheetOpen,setSheetOpen]=useState(false);
  const [session,setSession]=useState(0);
  const openSheet=()=>{setSession(value=>value+1);setSheetOpen(true);};
  const saved=query.data;
  const statusLabel=saved
    ?saved.disabledReason==="auth_error"?"Off · Key rejected"
    :!saved.apiKeyConfigured?"No API key"
    :saved.enabled?"Active":"Off"
    :null;
  const statusColor=saved?.disabledReason==="auth_error"?colors.status.danger
    :!saved?.apiKeyConfigured?colors.status.attention
    :saved?.enabled?colors.status.success:colors.fg.secondary;
  return <View style={[styles.card,{backgroundColor:colors.bg.subtle,borderColor:colors.border.subtle,borderRadius:radius.md}]}>
    <View style={styles.summaryHeader}>
      <Text accessibilityRole="header" style={{flex:1,fontSize:15,fontWeight:"700",color:colors.fg.primary}}>Decision Model</Text>
      {statusLabel?<Text style={{fontSize:12,fontWeight:"600",color:statusColor}}>{statusLabel}</Text>:null}
    </View>
    {query.isLoading?<ActivityIndicator color={colors.fg.secondary}/>:null}
    {query.isError?<Pressable accessibilityRole="button" onPress={()=>void query.refetch()} style={styles.action}>
      <Text style={{color:colors.fg.secondary,fontSize:13}}>Unavailable. Update the host if it predates this setting. Tap to retry.</Text>
    </Pressable>:null}
    {saved?<>
      {saved.disabledReason==="auth_error"?<Text accessibilityRole="alert" style={{fontSize:13,fontWeight:"600",color:colors.status.danger}}>{DECISION_MODEL_AUTH_OFF_MESSAGE}</Text>:null}
      <Text numberOfLines={2} style={{fontSize:13,color:colors.fg.secondary}}>
        {saved.apiKeyConfigured
          ?`${presetLabel(saved.preset)} · ${saved.model||"No model set"}`
          :"Mechanical checks only. Configure a model and API key for Decision filters."}
      </Text>
      <View style={styles.row}>
        <Pressable accessibilityRole="button" onPress={openSheet}
          style={[styles.action,{borderColor:colors.border.default,borderRadius:radius.sm}]}>
          <Text style={{fontWeight:"600",color:colors.fg.primary}}>{saved.apiKeyConfigured?"Configure":"Set up"}</Text>
        </Pressable>
      </View>
      <BottomSheetModal visible={sheetOpen} title="Decision Model" onClose={()=>setSheetOpen(false)}>
        <Form key={session} {...props} saved={saved} onClose={()=>setSheetOpen(false)}/>
      </BottomSheetModal>
    </>:null}
  </View>;
}

function Form({client,serverId,deviceId,saved,onClose}:Props&{saved:DecisionModelSettings;onClose:()=>void}){
  const {theme:{colors,radius}}=useTheme();
  const qc=useQueryClient();
  const [preset,setPreset]=useState<DecisionPreset>(saved.preset);
  const [baseUrl,setBaseUrl]=useState(saved.baseUrl??""),[model,setModel]=useState(saved.model),[enabled,setEnabled]=useState(saved.enabled);
  const [busy,setBusy]=useState(false),[error,setError]=useState(""),[notice,setNotice]=useState("");
  const [models,setModels]=useState<string[]|null>(null),[modelsSource,setModelsSource]=useState<DecisionModelListSource|null>(null);
  const [loadingModels,setLoadingModels]=useState(false),[modelsError,setModelsError]=useState("");
  const [manualModel,setManualModel]=useState(true),[modelFilter,setModelFilter]=useState("");
  // The key stays out of component state and the query cache.
  const apiKey=useRef(""),lock=useRef(false);
  // Remounting the uncontrolled input clears what was typed.
  const [keyVersion,setKeyVersion]=useState(0);
  const dirty=preset!==saved.preset||baseUrl.trim()!==(saved.baseUrl??"")||model.trim()!==saved.model||enabled!==saved.enabled;
  // The Host can switch the model off or back on; a stale switch must not undo that.
  useEffect(()=>setEnabled(saved.enabled),[saved.enabled]);
  useEffect(()=>()=>{apiKey.current="";},[]);
  const clearModels=()=>{setModels(null);setModelsSource(null);setModelsError("");setManualModel(true);setModelFilter("");};
  const run=async(work:()=>Promise<string>)=>{
    if(lock.current)return;
    lock.current=true;setBusy(true);setError("");setNotice("");
    try{setNotice(await work());}
    catch(e){setError(decisionModelErrorLabel(e instanceof Error?e.message:"request_failed"));}
    finally{await qc.invalidateQueries({queryKey:decisionModelKey(serverId,deviceId)});setBusy(false);lock.current=false;}
  };
  const loadModels=async()=>{
    if(loadingModels||busy)return;
    setLoadingModels(true);setModelsError("");
    try{
      const result=await client.listDecisionModelModels({preset,baseUrl:baseUrl.trim()||null});
      if(!result.ok)throw new Error(result.error);
      setModels(result.models);
      setModelsSource(result.source);
      setModelFilter("");
      setManualModel(result.models.length===0);
    }catch(e){
      setModels(null);setModelsSource(null);setManualModel(true);
      setModelsError(decisionModelErrorLabel(e instanceof Error?e.message:"request_failed"));
    }finally{setLoadingModels(false);}
  };
  const save=()=>void run(async()=>{
    const key=apiKey.current.trim();
    const next=await client.updateDecisionModel({preset,baseUrl:baseUrl.trim()||null,model:model.trim(),enabled,...(key?{apiKey:key}:{})});
    apiKey.current="";setKeyVersion(version=>version+1);
    qc.setQueryData(decisionModelKey(serverId,deviceId),next);
    setBaseUrl(next.baseUrl??"");
    return "Saved.";
  });
  const remove=()=>Alert.alert("Delete API key?","Automations fall back to mechanical checks only.",[
    {text:"Cancel",style:"cancel"},
    {text:"Delete",style:"destructive",onPress:()=>void run(async()=>{
      qc.setQueryData(decisionModelKey(serverId,deviceId),await client.deleteDecisionModelApiKey());
      return "API key deleted.";
    })}
  ]);
  const test=()=>Alert.alert("Test connection","Makes one call that your provider may bill.",[
    {text:"Cancel",style:"cancel"},
    {text:"Test",onPress:()=>void run(async()=>{
      const result=await client.testDecisionModel();
      if(!result.ok)throw new Error(result.error);
      return "Connected.";
    })}
  ]);
  const input=[styles.input,{color:colors.fg.primary,borderColor:colors.border.default,borderRadius:radius.sm}];
  const label=(value:string)=><Text style={{fontSize:13,fontWeight:"600",color:colors.fg.secondary}}>{value}</Text>;
  const button=(title:string,onPress:()=>void,disabled=false,danger=false,primary=false)=><Pressable accessibilityRole="button" disabled={busy||disabled} onPress={onPress}
    style={[styles.action,{
      borderColor:danger?colors.status.danger:primary?colors.accent.text:colors.border.default,
      backgroundColor:primary?colors.accent.soft:"transparent",
      borderRadius:radius.sm,
      opacity:busy||disabled?0.45:1
    }]}>
    <Text style={{fontWeight:"600",color:danger?colors.status.danger:primary?colors.accent.text:colors.fg.primary}}>{title}</Text></Pressable>;
  const hasModels=Boolean(models&&models.length>0);
  const queryText=modelFilter.trim().toLowerCase();
  const visibleModels=hasModels?models!.filter(id=>!queryText||id.toLowerCase().includes(queryText)):[];
  return <View style={{gap:10}}>
    <Text style={{fontSize:12,color:colors.fg.secondary}}>Judges whether a probe change is worth starting an Automation with the Decision filter on.</Text>
    {saved.disabledReason==="auth_error"?<Text accessibilityRole="alert" style={{fontSize:13,fontWeight:"600",color:colors.status.danger}}>{DECISION_MODEL_AUTH_OFF_MESSAGE}</Text>:null}
    {!saved.apiKeyConfigured?<Text style={{fontSize:13,color:colors.status.attention}}>No API key: mechanical checks only</Text>:null}
    <View style={styles.row}>{DECISION_MODEL_PRESETS.map(([id,title])=><Pressable key={id} disabled={busy} accessibilityRole="button" accessibilityState={{selected:id===preset}} onPress={()=>{setPreset(id);clearModels();}}
      style={[styles.action,{borderColor:id===preset?colors.accent.text:colors.border.subtle,backgroundColor:id===preset?colors.accent.soft:"transparent",borderRadius:radius.sm}]}>
      <Text style={{fontSize:13,color:id===preset?colors.accent.text:colors.fg.secondary}}>{title}</Text></Pressable>)}</View>
    <View style={styles.labelRow}>
      {label("Model")}
      <View style={styles.inlineButtons}>
        {button(loadingModels?"Loading…":"Load models",()=>void loadModels(),loadingModels)}
        {hasModels?button(manualModel?"Choose from list":"Manual entry",()=>setManualModel(prev=>!prev)):null}
      </View>
    </View>
    {modelsSource&&models?<Text style={{fontSize:12,color:colors.fg.secondary}}>{modelsSource==="catalog"?`Built-in catalog · ${models.length} models`:`Provider · ${models.length} models`}</Text>:null}
    {modelsError?<Text accessibilityRole="alert" style={{fontSize:12,color:colors.status.danger}}>{modelsError}</Text>:null}
    {hasModels&&!manualModel?<View style={{gap:6}}>
      {models!.length>6?<TextInput accessibilityLabel="Filter models" value={modelFilter} onChangeText={setModelFilter} editable={!busy} {...ASCII_INPUT_PROPS} placeholder="Filter model IDs" placeholderTextColor={colors.fg.muted} style={input}/>:null}
      <ScrollView nestedScrollEnabled keyboardShouldPersistTaps="handled" style={[styles.modelList,{borderColor:colors.border.default,borderRadius:radius.sm}]}>
        {visibleModels.length>0?visibleModels.map(id=>{
          const selected=id===model.trim();
          return <Pressable key={id} accessibilityRole="button" accessibilityState={{selected}} disabled={busy} onPress={()=>setModel(id)}
            style={[styles.modelRow,{borderBottomColor:colors.border.subtle,backgroundColor:selected?colors.accent.soft:"transparent"}]}>
            <Text numberOfLines={1} style={{fontSize:13,fontWeight:selected?"700":"400",color:selected?colors.accent.text:colors.fg.primary}}>{id}</Text>
          </Pressable>;
        }):<Text style={{fontSize:13,color:colors.fg.muted,padding:12}}>No matching models.</Text>}
      </ScrollView>
      {model.trim()?<Text numberOfLines={1} style={{fontSize:12,color:colors.fg.secondary}}>Selected: {model.trim()}</Text>:null}
    </View>:<TextInput accessibilityLabel="Model" value={model} onChangeText={setModel} editable={!busy} maxLength={256} {...ASCII_INPUT_PROPS} placeholder="Model ID from your provider" placeholderTextColor={colors.fg.muted} style={input}/>}
    {label(preset==="custom"?"Base URL":"Base URL (optional)")}
    <TextInput accessibilityLabel="Base URL" value={baseUrl} onChangeText={value=>{setBaseUrl(value);clearModels();}} editable={!busy} maxLength={2048} {...ASCII_INPUT_PROPS} placeholder={preset===saved.preset&&saved.effectiveBaseUrl?saved.effectiveBaseUrl:"https://…"} placeholderTextColor={colors.fg.muted} style={input}/>
    {label("API key"+(saved.apiKeyHint?" ("+saved.apiKeyHint+")":""))}
    <TextInput key={keyVersion} accessibilityLabel="API key" onChangeText={value=>{apiKey.current=value;}} editable={!busy} secureTextEntry maxLength={4096} {...ASCII_INPUT_PROPS} placeholder={saved.apiKeyConfigured?"Enter to replace":"Enter to register"} placeholderTextColor={colors.fg.muted} style={input}/>
    <View style={styles.switchRow}><Text style={{flex:1,color:colors.fg.primary}}>Use for Decision filters</Text><ThemedSwitch accessibilityLabel="Use for Decision filters" disabled={busy} value={enabled} onValueChange={setEnabled}/></View>
    <View style={styles.row}>
      {button("Save",save,false,false,true)}
      {button("Test connection",test,dirty||!saved.apiKeyConfigured)}
      {saved.apiKeyConfigured?button("Delete key",remove,false,true):null}
      {button("Done",onClose)}
    </View>
    {busy?<ActivityIndicator color={colors.fg.secondary}/>:null}
    {notice?<Text style={{fontSize:13,color:colors.fg.primary}}>{notice}</Text>:null}
    {error?<Text accessibilityRole="alert" style={{fontSize:13,color:colors.status.danger}}>{error}</Text>:null}
  </View>;
}
const styles=StyleSheet.create({
  card:{borderWidth:StyleSheet.hairlineWidth,marginTop:10,paddingHorizontal:14,paddingVertical:12,gap:10},
  summaryHeader:{flexDirection:"row",alignItems:"center",gap:8},
  labelRow:{flexDirection:"row",alignItems:"center",justifyContent:"space-between",flexWrap:"wrap",gap:8},
  inlineButtons:{flexDirection:"row",flexWrap:"wrap",gap:6},
  input:{borderWidth:1,minHeight:46,paddingHorizontal:12,paddingVertical:10,fontSize:14},
  modelList:{borderWidth:1,maxHeight:200},
  modelRow:{minHeight:44,justifyContent:"center",paddingHorizontal:12,borderBottomWidth:StyleSheet.hairlineWidth},
  row:{flexDirection:"row",flexWrap:"wrap",gap:8},
  action:{borderWidth:1,borderColor:"transparent",minHeight:44,alignItems:"center",justifyContent:"center",paddingHorizontal:12},
  switchRow:{flexDirection:"row",alignItems:"center",minHeight:48,gap:8}
});
