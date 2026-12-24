import { BackendIcon } from "../../components/BackendIcon";
import React,{useEffect,useRef,useState} from "react";
import {ActivityIndicator,Alert,Pressable,StyleSheet,Text,View} from "react-native";
import {ThemedSwitch} from "../../components/ThemedSwitch";
import {useQuery,useQueryClient} from "@tanstack/react-query";
import {BottomSheetModal} from "../../components/BottomSheetModal";
import {BACKEND_LABELS,type BackendKind,type ProviderPermissionView} from "@nexus/client/types";
import type {HostConnection} from "../../state/authStore";
import {mcpActivationConflicts,nativeOverlapLabels} from "@nexus/client/mcpRoutes";
import {useTheme} from "../../theme";

export function ProviderPermissionsSheet({host,backend,onClose,onRefresh,onRestart,restartDisabled,renderOverview}:{
  host:HostConnection;backend:BackendKind;onClose:()=>void;onRefresh:()=>void;onRestart:()=>void;restartDisabled:boolean;
  renderOverview:(blocked:boolean)=>React.ReactNode;
}){
  const {theme:{colors,radius}}=useTheme();
  const [view,setView]=useState<ProviderPermissionView|null>(null);
  const [draft,setDraft]=useState<Record<string,string>>({});
  const [loading,setLoading]=useState(true);
  const [saving,setSaving]=useState(false);
  const [error,setError]=useState("");
  const [reload,setReload]=useState(0);
  const mounted=useRef(true),inFlight=useRef(false);
  const client=host.client;
  const qc=useQueryClient();
  const mcpKey=["shared-context",host.profile.serverId,host.profile.deviceId] as const;
  const mcp=useQuery({queryKey:mcpKey,enabled:Boolean(client),queryFn:({signal})=>client!.getSharedContextSettings(signal,true),retry:false,staleTime:0});
  const [mcpSaving,setMcpSaving]=useState(false);
  const [mcpFeedback,setMcpFeedback]=useState("");
  async function changeMcp(enabled:boolean,coexistenceRevision?:string){
    if(!client||!mcp.isSuccess||inFlight.current)return;
    inFlight.current=true;setMcpSaving(true);setMcpFeedback("");
    try {
      await qc.cancelQueries({queryKey:mcpKey});
      const result=await client.updateMcpBackend(backend,{expectedRevision:mcp.data.mcp.revision,enabled,...(coexistenceRevision?{coexistenceRevision}:{})});
      qc.setQueryData(mcpKey,result.current);
      if(mounted.current&&result.lifecycle.runtime[backend]?.status==="failed"){
        setMcpFeedback(result.lifecycle.runtime[backend]?.detail??"MCP update unconfirmed.");
      }
    }catch{
      if(mounted.current)Alert.alert("MCP update unconfirmed","Check the refreshed settings before retrying.");
    }finally{
      await qc.invalidateQueries({queryKey:mcpKey});
      inFlight.current=false;if(mounted.current)setMcpSaving(false);
    }
  }
  useEffect(()=>{
    const controller=new AbortController();
    mounted.current=true;setLoading(true);setError("");setView(null);setDraft({});
    if(!client){setLoading(false);setError("Host unavailable");return;}
    void client.getProviderPermissions(backend,controller.signal).then(value=>{
      if(!controller.signal.aborted)setView(value);
    }).catch(err=>{
      if(!controller.signal.aborted)setError(err instanceof Error?err.message:String(err));
    }).finally(()=>{if(!controller.signal.aborted)setLoading(false);});
    return()=>{mounted.current=false;controller.abort();};
  },[client,backend,reload]);

  const changes=Object.fromEntries(Object.entries(draft).filter(([id,value])=>{
    const field=view?.fields.find(f=>f.id===id);
    return field?.writable&&(field.configured!==value||(backend==="codex"&&field.effective!==value));
  }));
  const incomplete=backend==="antigravity"&&Boolean(view?.fields.some(f=>f.writable&&!(draft[f.id]??f.configured)));
  const canSave=Boolean(client&&view&&!loading&&!saving&&!mcpSaving&&!incomplete&&Object.keys(changes).length);
  const action=(label:string,onPress:()=>void,disabled=false,primary=false,busy=false)=>
    <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{disabled:disabled||busy,busy}} disabled={disabled||busy} onPress={onPress}
      style={[styles.button,{borderRadius:radius.sm,borderColor:disabled&&!busy?colors.border.subtle:colors.accent.border,backgroundColor:primary&&(!disabled||busy)?colors.accent.soft:colors.bg.canvas}]}>
      {busy?<ActivityIndicator size="small" color={colors.accent.text}/>:<Text style={{color:disabled?colors.fg.muted:colors.accent.text,fontSize:13,fontWeight:"600"}}>{label}</Text>}
    </Pressable>;
  async function save(){
    if(!client||!view||!canSave||inFlight.current)return;
    inFlight.current=true;setSaving(true);setError("");
    try{
      const result=await client.updateProviderPermissions(backend,view.revision,changes);
      if(mounted.current){setView(result);setDraft({});}
      onRefresh();
    }catch(err){if(mounted.current)setError(err instanceof Error?err.message:String(err));}
    finally{inFlight.current=false;if(mounted.current)setSaving(false);}
  }
  function confirm(){
    if(!canSave)return;
    Alert.alert("Change provider permissions?",`${host.profile.displayName} · ${BACKEND_LABELS[backend].full}\n\n${Object.entries(changes).map(([id,value])=>(view?.fields.find(f=>f.id===id)?.label??id)+": "+value).join("\n")}\n\nThese settings change what the provider can access or execute. Review the values before applying.`,[
      {text:"Cancel",style:"cancel"},{text:"Apply",onPress:()=>void save()}
    ]);
  }
  return <BottomSheetModal visible title={BACKEND_LABELS[backend].full} titleIcon={<BackendIcon backend={backend} size={18} decorative/>} onClose={()=>{if(!saving&&!mcpSaving)onClose();}}
    footer={view&&(view.restartRequired||Object.keys(changes).length||saving)?<View style={styles.footer}>
      {view.restartRequired?action("Restart",onRestart,restartDisabled||saving||mcpSaving||Boolean(Object.keys(changes).length)):null}
      {Object.keys(changes).length||saving?action("Apply",confirm,!canSave,true,saving):null}
    </View>:undefined}>
    <Text style={{color:colors.fg.secondary,fontSize:12}}>{host.profile.displayName}</Text>
    {renderOverview(saving||mcpSaving||Boolean(Object.keys(changes).length))}
    <View style={{gap:6,paddingVertical:12,borderTopWidth:StyleSheet.hairlineWidth,borderTopColor:colors.border.subtle}}>
      <View style={styles.heading}>
        <Text style={{flex:1,color:colors.fg.primary,fontSize:14,fontWeight:"600"}}>Nexus-managed MCP</Text>
        <View style={{width:24,height:24,alignItems:"center",justifyContent:"center",marginRight:4}}>
          {mcpSaving?<ActivityIndicator size="small" color={colors.accent.text}/>:null}
        </View>
        <ThemedSwitch accessibilityLabel="Nexus-managed MCP" disabled={!mcp.isSuccess||mcp.data?.mcp.backendMcpEnabled?.[backend]===undefined||saving||mcpSaving} value={mcp.data?.mcp.backendMcpEnabled?.[backend]===true} onValueChange={enabled=>{
          if(!enabled){void changeMcp(false);return;}
          if(!mcp.data)return;
          const conflicts=mcpActivationConflicts(mcp.data.mcp,{kind:"backend",backend});
          if(conflicts.some(o=>o.kind==="name_conflict")){Alert.alert("MCP name conflict","Review Context > MCP.");return;}
          Alert.alert(conflicts.length?"Possible duplicate MCP routes":"Enable managed MCP?",conflicts.length?nativeOverlapLabels(mcp.data.mcp.native,conflicts).join(", ")+". Keep both intentionally? Otherwise disable the unwanted route first.":"Previously selected connections become available to this provider. Native apps and permissions remain unchanged.",[{text:"Cancel",style:"cancel"},{text:conflicts.length?"Keep both":"Enable",onPress:()=>void changeMcp(true,conflicts.length?mcp.data.mcp.native.revision:undefined)}]);
        }}/>
      </View>
      <Text style={{color:colors.fg.secondary,fontSize:12}}>Managed MCP only · Existing sessions may retain tools.</Text>
      <Text style={{color:colors.fg.muted,fontSize:11}}>Native MCP: {mcp.data?.mcp.native?.items.filter(item=>item.backend===backend).length??"—"} observed · Manage in Context › MCP</Text>
      {mcp.isError?<Text style={{color:colors.status.danger,fontSize:12}} onPress={()=>void mcp.refetch()}>MCP settings unavailable. Retry</Text>:null}
      {mcpFeedback?<Text style={{color:colors.fg.secondary,fontSize:12}}>{mcpFeedback}</Text>:null}
    </View>
    <Text accessibilityRole="header" style={{color:colors.fg.primary,fontSize:16,fontWeight:"700"}}>Permissions</Text>
    {loading?<ActivityIndicator color={colors.fg.secondary} style={{marginVertical:14}}/>:null}
    {view?<View style={{gap:14}}>
      {view.fields.map(field=>{
        const selected=draft[field.id]??field.configured;
        return <View key={field.id} style={{gap:6}}>
          <View style={styles.heading}>
            <Text style={{fontSize:13,fontWeight:"600",color:colors.fg.primary}}>{field.label}</Text>
            {!field.writable?<Text style={{fontSize:11,color:colors.fg.muted}}>Read only</Text>:null}
          </View>
          <View style={styles.choices}>
            {field.choices.map(value=>{
              const active=selected===value;
              return <Pressable key={value} accessibilityRole="radio" accessibilityState={{checked:active,disabled:!field.writable||saving}}
                disabled={!field.writable||saving} onPress={()=>setDraft(prev=>({...prev,[field.id]:value}))}
                style={[styles.choice,{borderRadius:radius.sm,borderColor:active?colors.accent.border:colors.border.subtle,backgroundColor:active?colors.accent.soft:colors.bg.canvas}]}>
                <Text style={{fontSize:12,fontWeight:active?"600":"400",color:active?colors.accent.text:colors.fg.secondary}}>{value}</Text>
              </Pressable>;
            })}
          </View>
          <Text style={{color:colors.fg.muted,fontSize:11}}>{field.configured===null?"Default / unset":field.configured}{field.effective!==null&&field.effective!==field.configured?` · Runtime: ${field.effective}`:""}</Text>
        </View>;
      })}
      <Text style={{fontSize:12,lineHeight:17,color:colors.fg.secondary}}>{view.note}</Text>
      {view.restartRequired?<Text style={{color:colors.status.attention,fontSize:12}}>Restart required to finish applying changes.</Text>:null}
    </View>:null}
    {error?<View style={{gap:8}}><Text selectable style={{color:colors.status.danger,fontSize:12}}>{error}</Text>{action("Reload",()=>setReload(n=>n+1),saving)}</View>:null}
  </BottomSheetModal>;
}
const styles=StyleSheet.create({
  heading:{flexDirection:"row",justifyContent:"space-between",alignItems:"center"},
  choices:{flexDirection:"row",flexWrap:"wrap",gap:6},
  choice:{minHeight:38,paddingHorizontal:10,paddingVertical:7,borderWidth:1,justifyContent:"center"},
  footer:{flexDirection:"row",justifyContent:"flex-end",gap:8},
  button:{minHeight:44,minWidth:84,borderWidth:1,alignItems:"center",justifyContent:"center",paddingHorizontal:14}
});
