import React,{useCallback,useEffect,useLayoutEffect,useRef,useState} from "react";
import {ActivityIndicator,Pressable,ScrollView,Text,View} from "react-native";
import {useQuery} from "@tanstack/react-query";
import {File,Folder,BookOpen,Sparkles,Bot,X} from "lucide-react-native";
import {BACKEND_LABELS,type CompletionReference} from "@nexus/client/types";
import {NexusApiError} from "@nexus/client/client";
import {completionChoices} from "@nexus/client/composerCompletion";
import {invocationKey} from "../../utils/invocationReference";
import {useAuth} from "../../state/authStore";
import {useTheme} from "../../theme";
import {useI18n} from "../../i18n/I18nProvider";
import {useAndroidBack} from "../../utils/useAndroidBack";
import {completionToken,consumeCompletion} from "./completion";

export function ComposerCompletion({conversationId,scope,hasFileScope,botHome,text,selection,focused,enabled,onSelect,onCommand}:{
  conversationId:string;scope:string|null;hasFileScope:boolean;botHome:boolean;text:string;selection:{start:number;end:number};focused:boolean;enabled:boolean;
  onSelect:(reference:CompletionReference,nextText:string)=>void;
  onCommand:(text:string)=>void;
}){
  const {apiClient,activeProfile}=useAuth();
  const {theme:{colors,radius}}=useTheme();
  const {locale}=useI18n();
  const L=(ja:string,en:string)=>locale==="ja"?ja:en;
  const token=completionToken(text,selection);
  const identity=JSON.stringify([activeProfile?.serverId,activeProfile?.deviceId,conversationId,scope,token?.start,token?.raw]);
  const [dismissed,setDismissed]=useState<string|null>(null);
  const visible=Boolean(enabled&&focused&&apiClient&&scope&&token&&(token.kind!=="file"||hasFileScope)&&dismissed!==identity);
  const [debounced,setDebounced]=useState("");
  useEffect(()=>{if(!visible)return;const timer=setTimeout(()=>setDebounced(identity),160);return()=>clearTimeout(timer);},[identity,visible]);
  useEffect(()=>{if(dismissed!==identity)setDismissed(null);},[identity,dismissed]);
  const query=useQuery({
    queryKey:["composer-completion",activeProfile?.serverId,activeProfile?.deviceId,conversationId,scope,token?.kind,token?.query],
    enabled:visible&&debounced===identity,queryFn:({signal})=>apiClient!.completeInput(conversationId,token!.kind,token!.query,signal),
    staleTime:0,retry:false,gcTime:5000
  });
  const latest=useRef({identity,text,selection,visible,onSelect});
  useLayoutEffect(()=>{latest.current={identity,text,selection,visible,onSelect};},[identity,text,selection,visible,onSelect]);
  const dismiss=useCallback(()=>setDismissed(latest.current.identity),[]);
  useAndroidBack(visible?dismiss:null);
  if(!visible||!token)return null;
  const waiting=debounced!==identity||query.isFetching||query.isPending;
  const needsWorkTarget=token.kind==="subagent"&&query.error instanceof NexusApiError&&query.error.code==="subagent_work_target_required";
  // Thread commands apply only when the slash token is the whole input.
  const choices=completionChoices(waiting||query.isError?[]:query.data?.items??[],token.kind,token.query,token.start===0&&token.end===text.length,botHome);
  return <View style={{marginHorizontal:2,marginBottom:6,borderWidth:1,borderColor:colors.border.subtle,borderRadius:radius.md,backgroundColor:colors.bg.raised,overflow:"hidden"}}>
    <View style={{minHeight:36,flexDirection:"row",alignItems:"center",paddingHorizontal:10}}>
      <Text style={{flex:1,fontSize:12,color:colors.fg.secondary}}>{token.kind==="file"?L("ファイル・フォルダ","Files & folders"):token.kind==="subagent"?L("Subagent・モデル","Subagents & models"):L("コマンド・Skill・Prompt","Commands, skills & prompts")}</Text>
      <Pressable accessibilityRole="button" accessibilityLabel={L("補完を閉じる","Dismiss suggestions")} onPress={dismiss} style={{minWidth:40,minHeight:40,alignItems:"center",justifyContent:"center"}}><X size={16} color={colors.fg.secondary}/></Pressable>
    </View>
    <ScrollView keyboardShouldPersistTaps="always" style={{maxHeight:180}}>
      {waiting?<ActivityIndicator style={{paddingBottom:12}} color={colors.fg.secondary}/>:query.isError?
      needsWorkTarget?<Text style={{padding:12,color:colors.fg.secondary,fontSize:12}}>{L("Subagentには作業ディレクトリを指定したThreadが必要です。","Subagents require a Thread with a working directory.")}</Text>:
      <Pressable accessibilityRole="button" onPress={()=>void query.refetch()} style={{padding:12}}><Text style={{color:colors.status.attention}}>{L("読み込み失敗 · 再試行","Could not load · Retry")}</Text></Pressable>:
      null}
      {choices.map(item=>{
          if(item.kind==="command")return <Pressable key={item.label} accessibilityRole="button" accessibilityLabel={"/"+item.label}
            onPress={()=>onCommand("/"+item.label+(item.label==="btw"?" ":""))}
            style={({pressed})=>({minHeight:46,paddingHorizontal:10,paddingVertical:5,justifyContent:"center",backgroundColor:pressed?colors.bg.pressed:colors.bg.raised})}>
            <Text style={{color:colors.fg.primary,fontSize:14,fontWeight:"500"}}>/{item.label}</Text>
            <Text numberOfLines={1} style={{color:colors.fg.secondary,fontSize:11}}>{item.description}</Text>
          </Pressable>;
          const ref=item.reference;
          const context=!("rootId" in ref);
          const unavailable=item.kind==="subagent"?item.unavailable:undefined;
          const Icon=item.kind==="directory"?Folder:item.kind==="skill"?Sparkles:item.kind==="prompt"?BookOpen:item.kind==="subagent"?Bot:File;
          const key=context?invocationKey(ref):JSON.stringify([item.kind,ref.rootId,ref.path]);
          const description="description" in item?item.description:null;
          const detail=item.kind==="subagent"?item.detail+(description?" · "+description:""):
            context&&ref.kind!=="subagent"?`${item.kind==="skill"?"Skill":"Prompt"} · ${ref.scope==="repository"?"Repository":ref.scope==="common"?"Common":"User"}${description?" · "+description:""}`:item.detail;
          const unavailableLabel=unavailable?(
            unavailable==="subagent_permission_unavailable"?L("この権限では実行不可","Permission unavailable"):
            unavailable==="subagent_effort_unavailable"?L("推論設定に非対応","Effort unavailable"):
            unavailable==="subagent_model_unavailable"?L("モデル利用不可","Model unavailable"):
            unavailable==="subagent_backend_unavailable"?L("Backend利用不可","Backend unavailable"):
            unavailable==="subagent_unverified"?L("モデル未確認","Model unverified"):
            L("実行不可","Unavailable")
          ):null;
          return <Pressable key={key}
            disabled={Boolean(unavailable)}
            accessibilityRole="button" accessibilityState={{disabled:Boolean(unavailable)}}
            accessibilityLabel={context?`${item.label}, ${detail}${unavailableLabel?", "+unavailableLabel:""}`:item.detail}
            onPress={()=>{
              const current=latest.current;
              if(unavailable||!current.visible||current.identity!==identity)return;
              const next=consumeCompletion(current.text,current.selection,token);
              if(next===null)return;
              setDismissed(identity);current.onSelect(item.reference,next);
            }}
            style={({pressed})=>({minHeight:46,paddingHorizontal:10,paddingVertical:5,gap:9,flexDirection:"row",alignItems:"center",backgroundColor:pressed?colors.bg.pressed:colors.bg.raised})}>
            <Icon size={17} color={colors.fg.secondary}/>
            <View style={{flex:1,minWidth:0}}>
              <Text numberOfLines={1} style={{color:colors.fg.primary,fontSize:14,fontWeight:"500"}}>{item.label}{item.kind==="directory"?"/":""}</Text>
              {detail!==item.label?<Text numberOfLines={2} style={{color:colors.fg.secondary,fontSize:11}}>{detail}</Text>:null}
              {unavailableLabel?<Text style={{color:colors.status.attention,fontSize:11}}>{unavailableLabel}</Text>:null}
            </View>
          </Pressable>;
        })}
        {!waiting&&!query.isError&&query.data?.unavailableBackends?.length?<Text style={{padding:8,color:colors.status.attention,fontSize:11}}>{L("モデル取得失敗: ","Model discovery failed: ")+query.data.unavailableBackends.map(backend=>BACKEND_LABELS[backend].short).join(", ")}</Text>:null}
        {!waiting&&!query.isError&&!choices.length?<Text style={{padding:12,color:colors.fg.secondary,fontSize:12}}>{L("候補なし","No matches")}</Text>:null}
        {!waiting&&!query.isError&&query.data?.truncated?<Text style={{padding:8,color:colors.fg.secondary,fontSize:11}}>{L("検索語を追加して絞り込む","Type more to narrow results")}</Text>:null}
      </ScrollView>
  </View>;
}
