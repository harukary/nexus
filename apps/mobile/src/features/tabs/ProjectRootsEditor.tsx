import React,{useState} from "react";
import {Alert,Pressable,Text,TextInput,View} from "react-native";
import {useQuery,useQueryClient} from "@tanstack/react-query";
import type {HostConnection} from "../../state/authStore";
import {useTheme} from "../../theme";
import {useI18n} from "../../i18n/I18nProvider";

export function ProjectRootsEditor({host}:{host:HostConnection}){
  const {theme:{colors,radius}}=useTheme(),{locale}=useI18n();
  const L=(ja:string,en:string)=>locale==="ja"?ja:en;
  const client=host.client,cache=useQueryClient();
  const key=["host-project-roots",host.profile.serverId,host.profile.deviceId];
  const query=useQuery({queryKey:key,queryFn:({signal})=>client!.getProjectRoots(signal),enabled:!!client,retry:false});
  const [draft,setDraft]=useState<{text:string;base:string[]}|null>(null);
  const [busy,setBusy]=useState(false);
  const roots=query.data?.roots;
  const next=draft?.text.split("\n").map(line=>line.trim()).filter(Boolean)??[];
  const disabled=!client||!draft||!next.length||busy;
  async function save(){
    if(!client||!draft)return;
    setBusy(true);
    try{cache.setQueryData(key,await client.updateProjectRoots(draft.base,next));setDraft(null);}
    catch(error){Alert.alert(L("保存できません","Could not save"),(error instanceof Error?error.message:String(error))+"\n"+L("ホストにフォルダがあるか確認してください。","Check that each folder exists on the host."));setDraft(null);void query.refetch();}
    finally{setBusy(false);}
  }
  const confirm=()=>Alert.alert(L("プロジェクトのフォルダを変更","Change project folders"),next.join("\n"),[{text:L("キャンセル","Cancel"),style:"cancel"},{text:L("保存","Save"),onPress:()=>void save()}]);
  return <View style={{gap:8}}>
    {query.isError?<Text style={{color:colors.status.danger,fontSize:12}}>{L("取得できません。","Unavailable.")}</Text>:null}
    <TextInput accessibilityLabel={L("プロジェクトのフォルダ","Project folders")} multiline autoCapitalize="none" autoCorrect={false} editable={!!roots&&!busy}
      value={draft?.text??roots?.join("\n")??""} onChangeText={text=>setDraft({text,base:draft?.base??roots??[]})}
      style={{minHeight:66,borderWidth:1,borderColor:colors.border.subtle,borderRadius:radius.sm,color:colors.fg.primary,fontSize:13,padding:10,textAlignVertical:"top"}}/>
    <Text style={{color:colors.fg.secondary,fontSize:12}}>{L("1行に1つ。端末から参照・追加できるのはこの配下だけです。","One per line. Devices can browse and add projects only under these.")}</Text>
    <Pressable accessibilityRole="button" disabled={disabled} onPress={confirm} style={{minHeight:44,justifyContent:"center",opacity:disabled?0.4:1}}>
      <Text style={{color:colors.accent.text,fontSize:14,fontWeight:"600"}}>{L("保存","Save")}</Text>
    </Pressable>
  </View>;
}
