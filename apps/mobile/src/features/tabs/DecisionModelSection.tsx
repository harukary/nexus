import React, {useEffect,useRef,useState} from "react";
import {ActivityIndicator,Alert,Pressable,ScrollView,StyleSheet,Text,TextInput,View} from "react-native";
import {useQuery,useQueryClient} from "@tanstack/react-query";
import type {NexusApiClient} from "@nexus/client/client";
import type {DecisionModelSettings,DecisionPreset,DecisionProfile} from "@nexus/client/types";
import {decisionModelErrorLabel,decisionPresetLabel,decisionQuickOptions,DECISION_MODEL_AUTH_OFF_MESSAGE,DECISION_MODEL_PRESETS} from "@nexus/client/decisionModel";
import {Check,ChevronRight,X} from "lucide-react-native";
import {BottomSheetModal} from "../../components/BottomSheetModal";
import {ASCII_INPUT_PROPS} from "../../components/keyboard";
import {ThemedSwitch} from "../../components/ThemedSwitch";
import {useTheme} from "../../theme";

export const decisionModelKey=(serverId:string,deviceId:string)=>["decision-model",serverId,deviceId] as const;
export function useDecisionModel(client:NexusApiClient,serverId:string,deviceId:string){
  return useQuery({queryKey:decisionModelKey(serverId,deviceId),queryFn:({signal})=>client.getDecisionModel(signal),retry:false});
}

type Props={client:NexusApiClient;serverId:string;deviceId:string};

/** One write at a time, with its own result line. Errors keep the server's code. */
function useDecisionAction({serverId,deviceId}:Props){
  const qc=useQueryClient();
  const [busy,setBusy]=useState(false),[error,setError]=useState(""),[notice,setNotice]=useState("");
  const lock=useRef(false);
  const apply=(next:DecisionModelSettings)=>qc.setQueryData(decisionModelKey(serverId,deviceId),next);
  const run=async(work:()=>Promise<string>)=>{
    if(lock.current)return;
    lock.current=true;setBusy(true);setError("");setNotice("");
    try{setNotice(await work());}
    catch(e){setError(decisionModelErrorLabel(e instanceof Error?e.message:"request_failed"));}
    finally{await qc.invalidateQueries({queryKey:decisionModelKey(serverId,deviceId)});setBusy(false);lock.current=false;}
  };
  return {busy,error,notice,run,apply};
}

function confirmTest(work:()=>void){
  Alert.alert("Test connection","Makes one call that your provider may bill.",[
    {text:"Cancel",style:"cancel"},{text:"Test",onPress:work}
  ]);
}

function useStyles(){
  const {theme:{colors,radius}}=useTheme();
  const card=[styles.card,{backgroundColor:colors.bg.subtle,borderColor:colors.border.subtle,borderRadius:radius.md}];
  const input=[styles.input,{color:colors.fg.primary,borderColor:colors.border.default,borderRadius:radius.sm}];
  const title=(value:string)=><Text accessibilityRole="header" style={{flex:1,fontSize:15,fontWeight:"700",color:colors.fg.primary}}>{value}</Text>;
  const meta=(value:string,color:string=colors.fg.secondary)=><Text style={{fontSize:12,color}}>{value}</Text>;
  const alert=(value:string)=><Text accessibilityRole="alert" style={{fontSize:13,color:colors.status.danger}}>{value}</Text>;
  const button=(label:string,onPress:()=>void,{disabled=false,danger=false,primary=false}={})=><Pressable accessibilityRole="button"
    accessibilityState={{disabled}} disabled={disabled} onPress={onPress} style={[styles.action,{
      borderColor:danger?colors.status.danger:primary?colors.accent.text:colors.border.default,
      backgroundColor:primary?colors.accent.soft:"transparent",borderRadius:radius.sm,opacity:disabled?0.45:1
    }]}>
    <Text style={{fontWeight:"600",color:danger?colors.status.danger:primary?colors.accent.text:colors.fg.primary}}>{label}</Text></Pressable>;
  return {colors,radius,card,input,title,meta,alert,button};
}

export function DecisionModelSection(props:Props){
  const ui=useStyles(),{colors}=ui;
  const query=useDecisionModel(props.client,props.serverId,props.deviceId);
  const action=useDecisionAction(props);
  // null: closed; {id:null}: a new connection.
  const [sheet,setSheet]=useState<{id:string|null;session:number}|null>(null);
  const openSheet=(id:string|null)=>setSheet(previous=>({id,session:(previous?.session??0)+1}));
  const saved=query.data;
  if(query.isLoading)return <ActivityIndicator style={{marginTop:16}} color={colors.fg.secondary}/>;
  if(!saved)return <Pressable accessibilityRole="button" onPress={()=>void query.refetch()} style={styles.action}>
    {ui.meta("Unavailable. Update the host if it predates this setting. Tap to retry.")}
  </Pressable>;

  const profiles=saved.profiles;
  const active=profiles?.find(profile=>profile.id===saved.activeProfileId);
  const statusLabel=saved.disabledReason==="auth_error"?"Off · Key rejected"
    :!saved.apiKeyConfigured?"No API key":!saved.model?"No model":saved.enabled?"Active":"Off";
  const statusColor=saved.disabledReason==="auth_error"?colors.status.danger
    :!saved.apiKeyConfigured||!saved.model?colors.status.attention:saved.enabled?colors.status.success:colors.fg.secondary;
  const options=decisionQuickOptions(saved);
  const activate=(input:{profileId?:string;model?:string;enabled?:boolean})=>void action.run(async()=>{
    action.apply(await props.client.setActiveDecisionModel(input));
    return "";
  });
  const test=()=>confirmTest(()=>void action.run(async()=>{
    const result=await props.client.testDecisionModel();
    if(!result.ok)throw new Error(result.error);
    return "Connected.";
  }));

  return <View>
    <View style={ui.card}>
      <View style={styles.header}>
        {ui.title("Active Decision Model")}
        <ThemedSwitch accessibilityLabel="Use for Decision filters" disabled={action.busy||!active} value={saved.enabled&&Boolean(active)}
          onValueChange={enabled=>activate({enabled})}/>
      </View>
      {active||!profiles&&saved.apiKeyConfigured?<>
        <Text numberOfLines={2} style={{fontSize:14,color:colors.fg.primary}}>{(active?.label??decisionPresetLabel(saved.preset))+" · "+(saved.model||"No model")}</Text>
        {ui.meta(statusLabel,statusColor)}
      </>:ui.meta(profiles?.length?"No active model. Automations use mechanical checks only.":"Automations use mechanical checks only. Add a connection to use Decision filters.")}
      {saved.disabledReason==="auth_error"?ui.alert(DECISION_MODEL_AUTH_OFF_MESSAGE):null}
      <View style={styles.row}>{ui.button("Test",test,{disabled:action.busy||!saved.apiKeyConfigured||!saved.model})}</View>
      {action.busy?<ActivityIndicator color={colors.fg.secondary}/>:null}
      {action.notice?<Text style={{fontSize:13,color:colors.fg.primary}}>{action.notice}</Text>:null}
      {action.error?ui.alert(action.error):null}
    </View>

    {!profiles?<View style={ui.card}>{ui.meta("Update Nexus on this host to manage connections.")}</View>:<>
      <View style={ui.card}>
        <View style={styles.header}>{ui.title("Saved Models")}</View>
        {options.length?options.map(({profile,model,active:checked})=><Pressable key={profile.id+"\n"+model} accessibilityRole="radio"
          accessibilityState={{checked,disabled:action.busy}} disabled={action.busy||checked} onPress={()=>activate({profileId:profile.id,model})}
          style={[styles.listRow,{borderTopColor:colors.border.subtle}]}>
          <View style={styles.listText}>
            <Text numberOfLines={1} style={{fontSize:14,fontWeight:checked?"700":"400",color:checked?colors.accent.text:colors.fg.primary}}>{model}</Text>
            {ui.meta(profile.label+(profile.disabledReason?" · Key rejected":!profile.apiKeyConfigured?" · No API key":""),
              profile.disabledReason?colors.status.danger:colors.fg.secondary)}
          </View>
          {checked?<Check size={18} color={colors.accent.text}/>:null}
        </Pressable>):ui.meta("Add models to a connection to switch between them here.")}
      </View>

      <View style={ui.card}>
        <View style={styles.header}>{ui.title("Connections")}</View>
        {profiles.map(profile=><Pressable key={profile.id} accessibilityRole="button" accessibilityLabel={"Edit connection "+profile.label}
          onPress={()=>openSheet(profile.id)} style={[styles.listRow,{borderTopColor:colors.border.subtle}]}>
          <View style={styles.listText}>
            <Text numberOfLines={1} style={{fontSize:14,color:colors.fg.primary}}>{profile.label}</Text>
            {ui.meta(decisionPresetLabel(profile.preset)+" · "+(profile.disabledReason?"Key rejected":profile.apiKeyConfigured?"Key saved":"No API key"),
              profile.disabledReason?colors.status.danger:colors.fg.secondary)}
          </View>
          <ChevronRight size={18} color={colors.fg.muted}/>
        </Pressable>)}
        <View style={styles.row}>{ui.button("+ Add connection",()=>openSheet(null))}</View>
      </View>
    </>}

    <BottomSheetModal visible={sheet!==null} title={sheet?.id?"Edit connection":"New connection"} onClose={()=>setSheet(null)}>
      {!sheet?null:sheet.id&&!profiles?.some(profile=>profile.id===sheet.id)?ui.meta("This connection no longer exists.")
        :<ConnectionForm key={sheet.session} {...props} saved={saved} profile={profiles?.find(profile=>profile.id===sheet.id)}
          onCreated={id=>setSheet(previous=>previous&&{...previous,id})} onClose={()=>setSheet(null)}/>}
    </BottomSheetModal>
  </View>;
}

type FormProps=Props&{saved:DecisionModelSettings;profile?:DecisionProfile;onCreated:(id:string)=>void;onClose:()=>void};
function ConnectionForm({client,serverId,deviceId,saved,profile,onCreated,onClose}:FormProps){
  const ui=useStyles(),{colors,radius}=ui;
  const {busy,error,notice,run,apply}=useDecisionAction({client,serverId,deviceId});
  const [name,setName]=useState(profile?.label??"");
  const [preset,setPreset]=useState<DecisionPreset>(profile?.preset??"openrouter");
  const [baseUrl,setBaseUrl]=useState(profile?.baseUrl??"");
  const [models,setModels]=useState<string[]>(profile?.savedModels??[]);
  const [draft,setDraft]=useState("");
  const [available,setAvailable]=useState<string[]|null>(null),[filter,setFilter]=useState("");
  const [loading,setLoading]=useState(false),[modelsError,setModelsError]=useState("");
  // The key stays out of component state and the query cache.
  const apiKey=useRef("");
  // Remounting the uncontrolled input clears what was typed.
  const [keyVersion,setKeyVersion]=useState(0);
  useEffect(()=>()=>{apiKey.current="";},[]);
  const endpointChanged=Boolean(profile)&&(preset!==profile!.preset||baseUrl.trim()!==(profile!.baseUrl??""));
  const dirty=Boolean(profile)&&(endpointChanged||Boolean(draft.trim())||name.trim()!==profile!.label||models.join("\n")!==profile!.savedModels.join("\n"));
  const inUse=profile&&profile.id===saved.activeProfileId?saved.model:null;
  const resetAvailable=()=>{setAvailable(null);setModelsError("");setFilter("");};
  const toggleModel=(id:string)=>setModels(current=>current.includes(id)?id===inUse?current:current.filter(item=>item!==id):[...current,id]);
  const addDraft=()=>{const id=draft.trim();if(id)setModels(current=>current.includes(id)?current:[...current,id]);setDraft("");};
  const loadModels=async()=>{
    if(loading||busy||!profile)return;
    setLoading(true);setModelsError("");
    try{
      const result=await client.listDecisionModelModels({profileId:profile.id,preset,baseUrl:baseUrl.trim()||null});
      if(!result.ok)throw new Error(result.error);
      setAvailable(result.models);setFilter("");
    }catch(e){
      setAvailable(null);
      setModelsError(decisionModelErrorLabel(e instanceof Error?e.message:"request_failed"));
    }finally{setLoading(false);}
  };
  const save=()=>void run(async()=>{
    const key=apiKey.current.trim();
    // A typed model ID counts even when Add was not pressed.
    const typed=draft.trim();
    const savedModels=typed&&!models.includes(typed)?[...models,typed]:models;
    const fields={label:name.trim()||decisionPresetLabel(preset),preset,baseUrl:baseUrl.trim()||null,savedModels,...(key?{apiKey:key}:{})};
    const next=profile?await client.updateDecisionProfile(profile.id,fields):await client.createDecisionProfile(fields);
    apiKey.current="";setKeyVersion(version=>version+1);setDraft("");
    apply(next);
    const id=profile?.id??next.profiles?.find(item=>!saved.profiles?.some(old=>old.id===item.id))?.id;
    const stored=next.profiles?.find(item=>item.id===id);
    if(stored){setName(stored.label);setBaseUrl(stored.baseUrl??"");setModels(stored.savedModels);}
    if(!profile&&id)onCreated(id);
    return profile?"Saved.":"Saved. Load models to add more.";
  });
  const test=()=>confirmTest(()=>void run(async()=>{
    const result=await client.testDecisionModel(profile!.id);
    if(!result.ok)throw new Error(result.error);
    return "Connected.";
  }));
  const removeKey=()=>Alert.alert("Remove API key?","This connection can no longer be used until a new key is saved.",[
    {text:"Cancel",style:"cancel"},
    {text:"Remove",style:"destructive",onPress:()=>void run(async()=>{
      apply(await client.updateDecisionProfile(profile!.id,{apiKey:null}));
      return "API key removed.";
    })}
  ]);
  const remove=()=>Alert.alert("Delete connection?",
    inUse===null?"Its API key and saved models are deleted.":"This is the active connection. Automations fall back to mechanical checks only.",[
    {text:"Cancel",style:"cancel"},
    {text:"Delete",style:"destructive",onPress:()=>void run(async()=>{
      apply(await client.deleteDecisionProfile(profile!.id));
      onClose();
      return "";
    })}
  ]);
  const label=(value:string)=><Text style={{fontSize:13,fontWeight:"600",color:colors.fg.secondary}}>{value}</Text>;
  const queryText=filter.trim().toLowerCase();
  const visible=(available??[]).filter(id=>!queryText||id.toLowerCase().includes(queryText));
  return <View style={{gap:10}}>
    {profile?.disabledReason?ui.alert(DECISION_MODEL_AUTH_OFF_MESSAGE):null}
    {label("Name")}
    <TextInput accessibilityLabel="Connection name" value={name} onChangeText={setName} editable={!busy} maxLength={80} placeholder={decisionPresetLabel(preset)} placeholderTextColor={colors.fg.muted} style={ui.input}/>
    {label("Provider")}
    <View style={styles.row}>{DECISION_MODEL_PRESETS.map(([id,title])=><Pressable key={id} disabled={busy} accessibilityRole="button" accessibilityState={{selected:id===preset}} onPress={()=>{setPreset(id);setBaseUrl("");resetAvailable();}}
      style={[styles.action,{borderColor:id===preset?colors.accent.text:colors.border.subtle,backgroundColor:id===preset?colors.accent.soft:"transparent",borderRadius:radius.sm}]}>
      <Text style={{fontSize:13,color:id===preset?colors.accent.text:colors.fg.secondary}}>{title}</Text></Pressable>)}</View>
    {label(preset==="custom"?"Base URL":"Base URL (optional)")}
    <TextInput accessibilityLabel="Base URL" value={baseUrl} onChangeText={value=>{setBaseUrl(value);resetAvailable();}} editable={!busy} maxLength={2048} {...ASCII_INPUT_PROPS} placeholder="https://…" placeholderTextColor={colors.fg.muted} style={ui.input}/>
    {label("API key")}
    <TextInput key={keyVersion} accessibilityLabel="API key" onChangeText={value=>{apiKey.current=value;}} editable={!busy} secureTextEntry maxLength={4096} {...ASCII_INPUT_PROPS} placeholder={profile?.apiKeyConfigured?"Saved. Enter to replace":"Enter to register"} placeholderTextColor={colors.fg.muted} style={ui.input}/>
    {endpointChanged&&profile?.apiKeyConfigured?ui.meta("Changing the endpoint needs the API key again.",colors.status.attention):null}

    {label("Saved models")}
    {models.map(id=><View key={id} style={[styles.listRow,{borderTopColor:colors.border.subtle}]}>
      <Text numberOfLines={1} style={{flex:1,fontSize:13,color:colors.fg.primary}}>{id}</Text>
      {id===inUse?ui.meta("In use"):<Pressable accessibilityRole="button" accessibilityLabel={"Remove model "+id} disabled={busy} onPress={()=>toggleModel(id)} style={styles.action}>
        <X size={16} color={colors.fg.muted}/></Pressable>}
    </View>)}
    <View style={styles.inputRow}>
      <TextInput accessibilityLabel="Model ID" value={draft} onChangeText={setDraft} onSubmitEditing={addDraft} editable={!busy} maxLength={256} {...ASCII_INPUT_PROPS} placeholder="Model ID" placeholderTextColor={colors.fg.muted} style={[ui.input,{flex:1}]}/>
      {ui.button("Add",addDraft,{disabled:busy||!draft.trim()})}
    </View>
    {profile?<View style={styles.row}>{ui.button(loading?"Loading…":"Load models",()=>void loadModels(),{disabled:busy||loading})}</View>:ui.meta("Save the connection to load models from the provider.")}
    {modelsError?ui.alert(modelsError):null}
    {available?<View style={{gap:6}}>
      {available.length>6?<TextInput accessibilityLabel="Filter models" value={filter} onChangeText={setFilter} {...ASCII_INPUT_PROPS} placeholder="Filter model IDs" placeholderTextColor={colors.fg.muted} style={ui.input}/>:null}
      <ScrollView nestedScrollEnabled keyboardShouldPersistTaps="handled" style={[styles.modelList,{borderColor:colors.border.default,borderRadius:radius.sm}]}>
        {visible.length?visible.map(id=>{
          const checked=models.includes(id);
          return <Pressable key={id} accessibilityRole="checkbox" accessibilityState={{checked}} disabled={busy} onPress={()=>toggleModel(id)}
            style={[styles.modelRow,{borderBottomColor:colors.border.subtle,backgroundColor:checked?colors.accent.soft:"transparent"}]}>
            <Text numberOfLines={1} style={{flex:1,fontSize:13,color:checked?colors.accent.text:colors.fg.primary}}>{id}</Text>
            {checked?<Check size={16} color={colors.accent.text}/>:null}
          </Pressable>;
        }):<Text style={{fontSize:13,color:colors.fg.muted,padding:12}}>No matching models.</Text>}
      </ScrollView>
    </View>:null}

    <View style={styles.row}>
      {ui.button("Save",save,{disabled:busy,primary:true})}
      {profile?ui.button("Test connection",test,{disabled:busy||dirty||!profile.apiKeyConfigured||!profile.savedModels.length}):null}
      {ui.button("Done",onClose)}
    </View>
    {profile?<View style={styles.row}>
      {profile.apiKeyConfigured?ui.button("Remove API key",removeKey,{disabled:busy,danger:true}):null}
      {ui.button("Delete connection",remove,{disabled:busy,danger:true})}
    </View>:null}
    {busy?<ActivityIndicator color={colors.fg.secondary}/>:null}
    {notice?<Text style={{fontSize:13,color:colors.fg.primary}}>{notice}</Text>:null}
    {error?ui.alert(error):null}
  </View>;
}
const styles=StyleSheet.create({
  card:{borderWidth:StyleSheet.hairlineWidth,marginTop:10,paddingHorizontal:14,paddingVertical:12,gap:10},
  header:{flexDirection:"row",alignItems:"center",gap:8},
  input:{borderWidth:1,minHeight:46,paddingHorizontal:12,paddingVertical:10,fontSize:14},
  inputRow:{flexDirection:"row",alignItems:"center",gap:8},
  listRow:{minHeight:52,flexDirection:"row",alignItems:"center",gap:10,borderTopWidth:StyleSheet.hairlineWidth,paddingTop:6},
  listText:{flex:1,minWidth:0,gap:3},
  modelList:{borderWidth:1,maxHeight:200},
  modelRow:{minHeight:44,flexDirection:"row",alignItems:"center",gap:8,paddingHorizontal:12,borderBottomWidth:StyleSheet.hairlineWidth},
  row:{flexDirection:"row",flexWrap:"wrap",gap:8},
  action:{borderWidth:1,borderColor:"transparent",minHeight:44,minWidth:44,alignItems:"center",justifyContent:"center",paddingHorizontal:12}
});
