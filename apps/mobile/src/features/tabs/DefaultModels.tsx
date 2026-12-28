import React,{useState} from "react";
import {ActivityIndicator,Alert,Pressable,StyleSheet,Text,View} from "react-native";
import {useQuery,useQueryClient} from "@tanstack/react-query";
import {ChevronDown} from "lucide-react-native";
import type {HostConnection} from "../../state/authStore";
import {useTheme} from "../../theme";

/** Models used on this Host when a thread has none selected. */
export function DefaultModels({host,disabled,active}:{host:HostConnection;disabled:boolean;active:boolean}){
  const {theme:{colors,radius}}=useTheme();
  const {serverId,deviceId}=host.profile;
  const info=useQuery({
    queryKey:["client-info",serverId,deviceId],enabled:Boolean(host.client)&&active,
    queryFn:({signal})=>host.client!.getClientInfo(signal),retry:false
  });
  const backends=info.data?.backends.configured.filter((b):b is "claude"|"codex"=>b==="claude"||b==="codex")??[];
  return <View style={[styles.card,{backgroundColor:colors.bg.subtle,borderColor:colors.border.subtle,borderRadius:radius.md}]}>
    <Text accessibilityRole="header" style={{fontSize:15,fontWeight:"700",color:colors.fg.primary}}>Default models</Text>
    <Text style={{fontSize:12,color:colors.fg.secondary}}>Applies to this host when a thread has no model selected.</Text>
    {info.isError?<Pressable accessibilityRole="button" onPress={()=>void info.refetch()} style={styles.modelRow}>
        <Text style={{color:colors.accent.text,fontWeight:"600"}}>Reload</Text></Pressable>
      :!info.data?<ActivityIndicator color={colors.fg.secondary}/>
      :backends.length?backends.map(b=><HostModel key={b} host={host} backend={b} disabled={disabled} isDefault={info.data.backends.default===b}/>)
      :<Text style={{fontSize:12,color:colors.fg.secondary}}>No supported providers on this host.</Text>}
  </View>;
}
const styles=StyleSheet.create({
  card:{borderWidth:StyleSheet.hairlineWidth,marginTop:10,paddingHorizontal:14,paddingVertical:12,gap:8},
  modelRow:{minHeight:48,flexDirection:"row",alignItems:"center",gap:12,paddingVertical:8}
});

function HostModel({host,backend,disabled,isDefault}:{
  host:HostConnection;backend:"claude"|"codex";disabled:boolean;isDefault:boolean;
}){
  const {theme:{colors}}=useTheme();
  const {serverId,deviceId,displayName}=host.profile;
  const cache=useQueryClient();
  const [expanded,setExpanded]=useState(false);
  const [saving,setSaving]=useState(false);
  const key=["host-default-model",serverId,deviceId,host.epoch,backend];
  const query=useQuery({queryKey:key,retry:false,enabled:!!host.client,
    queryFn:({signal})=>host.client!.getProviderPermissions(backend,signal)});
  const field=query.data?.fields.find(f=>f.id==="defaultModel");
  const name=backend==="claude"?"Claude":"Codex";
  const label=(v:string)=>v==="default"?"Provider default":v;
  async function save(value:string){
    if(!host.client||!query.data||saving||disabled)return;
    setSaving(true);
    try{
      const view=await host.client.updateProviderPermissions(backend,query.data.revision,{defaultModel:value});
      cache.setQueryData(key,view);
      setExpanded(false);
    }catch(error){
      Alert.alert("Change not confirmed",error instanceof Error?error.message:String(error));
      await query.refetch();
    }finally{
      await cache.invalidateQueries({queryKey:["models",serverId,backend,deviceId]});
      setSaving(false);
    }
  }
  return <View>
    <Pressable accessibilityRole="button" accessibilityState={{expanded}} style={styles.modelRow}
      disabled={saving||disabled||(!query.isError&&!field?.writable)}
      onPress={()=>query.isError?void query.refetch():setExpanded(v=>!v)}>
      <View style={{flex:1,gap:3}}>
        <Text style={{color:colors.fg.primary,fontWeight:"600"}}>{name}{isDefault?" (default)":""}</Text>
        <Text style={{color:colors.fg.secondary,fontSize:13}}>{query.isError?"Reload":field?
          label(field.effective??field.configured??"default"):query.isLoading?"…":"Unavailable"}</Text>
      </View>
      {saving?<ActivityIndicator/>:field?.writable?<ChevronDown size={16} color={colors.fg.secondary}/>:null}
    </Pressable>
    {expanded&&field?.choices.map(value=>{
      const checked=value===field.configured;
      return <Pressable key={value} accessibilityRole="radio" accessibilityState={{checked}}
        style={{minHeight:44,justifyContent:"center"}} disabled={checked||saving||disabled||!field.writable}
        onPress={()=>Alert.alert("Change default model",displayName+" · "+name+"\n"+label(value),[
          {text:"Cancel",style:"cancel"},{text:"Apply",onPress:()=>void save(value)}
        ])}>
        <Text style={{color:checked?colors.accent.text:colors.fg.primary}}>{checked?"✓ ":""}{label(value)}</Text>
      </Pressable>;
    })}
  </View>;
}
