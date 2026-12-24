import { BackendIcon } from "../../components/BackendIcon";
import React,{useState} from "react";
import {ActivityIndicator,Pressable,Text,TextInput,View} from "react-native";
import {useQuery} from "@tanstack/react-query";
import {BACKEND_DISPLAY_ORDER,BACKEND_LABELS,type BackendKind,type SubagentMetadata,type SubagentAvailability,type ReasoningEffort,type SubagentSandbox} from "@nexus/client/types";
import {useAuth} from "../../state/authStore";
import {useTheme} from "../../theme";

export const emptySubagent=():SubagentMetadata=>({description:"",backend:"codex",model:"",reasoningEffort:null,sandbox:"read-only"});
export function subagentAvailabilityLabel(value:SubagentAvailability|null):string {
  switch(value){
    case "available":return "Model and effort found in the host catalog.";
    case "backend_unavailable":return "Backend unavailable on this host.";
    case "model_unavailable":return "Selected model unavailable.";
    case "effort_unavailable":return "Selected effort unavailable.";
    default:return "Model availability could not be confirmed.";
  }
}
const SANDBOXES:SubagentSandbox[]=["read-only","workspace-write","danger-full-access"];
const EFFORTS:ReasoningEffort[]=["none","minimal","low","medium","high","xhigh","max","ultra"];

export function SubagentFields({value,onChange,disabled}:{value:SubagentMetadata;onChange:(value:SubagentMetadata)=>void;disabled:boolean}){
  const {apiClient,activeProfile}=useAuth();
  const {theme:{colors,radius}}=useTheme();
  const [chooseModel,setChooseModel]=useState(false);
  const [search,setSearch]=useState("");
  const models=useQuery({queryKey:["models",activeProfile?.serverId,value.backend,activeProfile?.deviceId],
    queryFn:({signal})=>apiClient!.getModels(value.backend,signal),enabled:Boolean(apiClient),retry:false,staleTime:0});
  const catalog=models.data?.data??[];
  const selected=catalog.find(model=>model.model===value.model);
  const supported=value.backend==="opencode"?[]:EFFORTS.filter(effort=>
    (value.backend!=="antigravity"||["low","medium","high","xhigh","max"].includes(effort))&&
    selected?.reasoningEfforts.some(entry=>entry.reasoningEffort===effort));
  const heading=(text:string)=><Text style={{fontSize:12,fontWeight:"600",color:colors.fg.secondary}}>{text}</Text>;
  const field={minHeight:46,borderWidth:1,padding:10,color:colors.fg.primary,borderColor:colors.border.default,borderRadius:radius.md,backgroundColor:colors.bg.canvas};
  function choice(text:string,active:boolean,action:()=>void,icon?:BackendKind){
    return <Pressable key={text} accessibilityLabel={text} accessibilityRole="radio" accessibilityState={{selected:active,disabled}} disabled={disabled} onPress={action}
      style={{minHeight:44,justifyContent:"center",paddingHorizontal:10,borderWidth:1,borderRadius:radius.sm,
        borderColor:active?colors.accent.solid:colors.border.subtle,backgroundColor:active?colors.accent.soft:colors.bg.subtle}}>
      {icon?<BackendIcon backend={icon} size={20} decorative/>:<Text style={{fontSize:13,fontWeight:active?"600":"400",color:active?colors.accent.text:colors.fg.primary}}>{text}</Text>}
    </Pressable>;
  }
  return <View style={{gap:8}}>
    {heading("Description")}
    <TextInput accessibilityLabel="Description" value={value.description} onChangeText={description=>onChange({...value,description})} maxLength={2000} editable={!disabled} style={field} placeholder="When to delegate to this worker" placeholderTextColor={colors.fg.muted}/>
    {heading("Backend")}
    <View style={{flexDirection:"row",flexWrap:"wrap",gap:6}}>
      {BACKEND_DISPLAY_ORDER.map(backend=>choice(BACKEND_LABELS[backend].short,backend===value.backend,()=>{
        if(backend!==value.backend){onChange({...value,backend,model:"",reasoningEffort:null});setChooseModel(false);setSearch("");}
      },backend))}
    </View>
    {heading("Model")}
    <TextInput accessibilityLabel="Exact model ID" value={value.model} editable={!disabled} autoCapitalize="none" autoCorrect={false}
      onChangeText={model=>onChange({...value,model,reasoningEffort:null})} placeholder="Model ID" placeholderTextColor={colors.fg.muted} style={field}/>
    <Pressable disabled={disabled} accessibilityRole="button" onPress={()=>setChooseModel(open=>!open)} style={{minHeight:44,justifyContent:"center"}}>
      <Text style={{color:colors.accent.text,fontWeight:"600"}}>{chooseModel?"Hide model catalog":"Choose from host catalog"}</Text>
    </Pressable>
    {chooseModel?<View style={{gap:6}}>
      <TextInput accessibilityLabel="Search models" value={search} onChangeText={setSearch} placeholder="Search models" placeholderTextColor={colors.fg.muted} style={field}/>
      {!models.data&&models.isPending?<ActivityIndicator color={colors.fg.secondary}/>:!models.data&&models.isError?
        <Pressable accessibilityRole="button" onPress={()=>void models.refetch()}><Text style={{color:colors.status.attention}}>Catalog unavailable · Retry</Text></Pressable>:
        catalog.filter(model=>(model.name+" "+model.model).toLowerCase().includes(search.toLowerCase())).slice(0,12).map(model=>
          choice(model.name+" · "+model.model,model.model===value.model,()=>{onChange({...value,model:model.model,reasoningEffort:null});setChooseModel(false);}))}
      {catalog.filter(model=>(model.name+" "+model.model).toLowerCase().includes(search.toLowerCase())).length>12?<Text style={{color:colors.fg.secondary,fontSize:12}}>Search to narrow results.</Text>:null}
    </View>:null}
    {value.model&&models.isSuccess&&!selected?<Text style={{fontSize:12,color:colors.status.attention}}>Model unavailable in the current catalog. You can save the definition without running it.</Text>:null}
    {heading("Reasoning effort")}
    <View style={{flexDirection:"row",flexWrap:"wrap",gap:6}}>
      {choice("Default",value.reasoningEffort===null,()=>onChange({...value,reasoningEffort:null}))}
      {supported.map(effort=>choice(effort,value.reasoningEffort===effort,()=>onChange({...value,reasoningEffort:effort})))}
    </View>
    {value.reasoningEffort!==null&&!supported.includes(value.reasoningEffort)?<Text style={{fontSize:12,color:colors.status.attention}}>Saved effort: {value.reasoningEffort} (not confirmed for this model).</Text>:null}
    {heading("Sandbox")}
    <View style={{flexDirection:"row",flexWrap:"wrap",gap:6}}>
      {SANDBOXES.map(sandbox=>choice(sandbox,sandbox===value.sandbox,()=>onChange({...value,sandbox})))}
    </View>
    <Text style={{color:value.sandbox==="danger-full-access"?colors.status.attention:colors.fg.secondary,fontSize:12}}>
      {value.sandbox==="danger-full-access"?"Requests full-access worker permissions. Saving a definition does not authorize execution.":"Worker permissions are limited by the parent execution policy."}
    </Text>
  </View>;
}
