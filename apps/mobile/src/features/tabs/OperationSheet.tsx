import { BackendIcon } from "../../components/BackendIcon";
import {Check,ChevronRight} from "lucide-react-native";
import React,{useEffect,useRef,useState} from "react";
import {ActivityIndicator,Linking,Pressable,StyleSheet,Text,TextInput,View} from "react-native";
import {useQuery} from "@tanstack/react-query";
import {BACKEND_LABELS,type BackendKind,type ProviderOperation,type OpencodeLoginOption} from "@nexus/client/types";
import type {HostConnection} from "../../state/authStore";
import {useTheme} from "../../theme";
import {useI18n} from "../../i18n/I18nProvider";
import {BottomSheetModal} from "../../components/BottomSheetModal";

export type OperationTarget = { hostKey: string; backend: BackendKind; action: ProviderOperation["action"]; operationId?: string };

export function OperationSheet({ host, target, onClose, onRefresh }: { host: HostConnection; target: OperationTarget; onClose: () => void; onRefresh: () => void }) {
  const { theme: {colors,radius} } = useTheme();
  const { locale }=useI18n();
  const L=(ja:string,en:string)=>locale==="ja"?ja:en;
  const [operation,setOperation]=useState<ProviderOperation|null>(target.operationId?{id:target.operationId,backend:target.backend,action:target.action,state:"running",authUrl:null,instructions:null,acceptsCode:false,error:null}:null);
  const [starting,setStarting]=useState(false);
  const [error,setError]=useState("");
  const [code,setCode]=useState("");
  const [busy,setBusy]=useState(false);
  const client=host.client;
  const opencodeLogin=target.backend==="opencode"&&target.action==="login";
  const options=useQuery({queryKey:["opencode-login-options",host.profile.serverId,host.profile.deviceId,host.epoch],enabled:Boolean(client&&opencodeLogin&&!operation),queryFn:()=>client!.getOpencodeLoginOptions(),staleTime:0,retry:false});
  const [selection,setSelection]=useState<OpencodeLoginOption|null>(null);
  const [integrationId,setIntegrationId]=useState<string|null>(null);
  const [providerSearch,setProviderSearch]=useState("");
  const [apiKey,setApiKey]=useState("");
  const loginOptions=options.data??[];
  const integrations=[...new Map(loginOptions.map(option=>[option.integrationId,option.integrationName])).entries()]
    .sort(([a,nameA],[b,nameB])=>a==="opencode"?-1:b==="opencode"?1:nameA.localeCompare(nameB));
  const query=providerSearch.trim().toLowerCase();
  const matchingIntegrations=integrations.filter(([id,name])=>(id+" "+name).toLowerCase().includes(query));
  const selectedIntegration=integrations.find(([id])=>id===integrationId);
  const keyLogin=selection?.type==="key";
  const minCodeLength=opencodeLogin?1:8;
  const latest=useRef<ProviderOperation|null>(operation);
  const refreshRef=useRef(onRefresh);refreshRef.current=onRefresh;
  const setCurrent=(op:ProviderOperation)=>{latest.current=op;setOperation(op);};
  const start=async()=>{
    if (!client || starting) return;
    setStarting(true);setError("");
    const key=keyLogin?apiKey.trim():undefined;
    setApiKey("");
    try {setCurrent(await client.startProviderOperation(target.backend,target.action,selection?{integrationId:selection.integrationId,methodId:selection.methodId}:undefined,key));refreshRef.current();}
    catch(e){setError(keyLogin?L("接続を確認できませんでした。再入力する前に認証状態を確認してください。","Could not confirm the connection. Check the authentication state before entering the key again."):e instanceof Error?e.message:String(e));}
    finally{setStarting(false);}
  };
  const id=operation?.id;
  const running=operation?.state==="running";
  useEffect(()=>{
    if (!client||!id||!running)return;
    let alive=true;let timer:ReturnType<typeof setTimeout>;
    const poll=async()=>{
      try{
        const next=await client.getProviderOperation(id);
        if(!alive)return;
        // A response from an older request must not overwrite a terminal result.
        if(latest.current?.state==="running"){setCurrent(next);setError("");}
        if(next.state!=="running"){setCode("");refreshRef.current();return;}
      }catch(e){if(alive)setError(e instanceof Error?e.message:String(e));}
      if(alive&&latest.current?.state==="running")timer=setTimeout(poll,1500);
    };
    timer=setTimeout(poll,500);
    return()=>{alive=false;clearTimeout(timer);};
  },[client,id,running]);
  const close=()=>{
    if(starting||busy)return;
    setCode("");setApiKey("");refreshRef.current();onClose();
  };
  const submit=async()=>{
    if(!client||!id||busy||code.trim().length<minCodeLength)return;
    setBusy(true);setError("");
    try{setCurrent(await client.submitProviderCode(id,code.trim()));setCode("");}
    catch(e){setError(e instanceof Error?e.message:String(e));}
    finally{setBusy(false);}
  };
  const cancel=async()=>{
    if(!client||!id||busy)return;
    setBusy(true);setError("");
    try{const next=await client.cancelProviderOperation(id);setCurrent(next);if(next.state!=="running")refreshRef.current();}
    catch(e){setError(e instanceof Error?e.message:String(e));}
    finally{setBusy(false);}
  };
  const action=target.action==="login"?L("ログイン","Login"):target.action==="install"?L("インストール","Install"):target.action==="enable"?L("有効化","Enable"):L("アップデート","Update");
  const button=(label:string,onPress:()=>void,disabled=false,primary=false)=><Pressable accessibilityRole="button" disabled={disabled} onPress={onPress} style={[styles.button,{borderColor:primary?colors.accent.solid:colors.border.default,backgroundColor:primary?colors.accent.solid:"transparent",borderRadius:radius.sm,opacity:disabled?.4:1}]}><Text style={{fontSize:14,fontWeight:"600",color:primary?colors.fg.onAccent:colors.accent.text}}>{label}</Text></Pressable>;
  const terminal=operation?.state==="completed"?L("完了","Completed"):operation?.state==="restart_required"?L("反映にはNexusの再起動が必要です。管理タブから再起動してください。","Restart required. Close this sheet and select Restart in Management."):operation?.state==="cancelled"?L("キャンセルしました","Cancelled"):L("処理に失敗しました","Operation failed");
  return <BottomSheetModal visible title={`${BACKEND_LABELS[target.backend].full} · ${action}`} titleIcon={<BackendIcon backend={target.backend} size={18} decorative/>} onClose={close}>
    <Text style={{fontSize:14,fontWeight:"600",color:colors.fg.primary}}>{host.profile.displayName}</Text>
    {!operation?<><Text style={{fontSize:13,color:colors.fg.secondary}}>{target.action==="update"?L("このPCのCLIを更新します。実行中の作業がある場合は開始できません。","Update the CLI on this host. Work using this provider must finish first."):target.action==="install"?L("公式インストーラーでCLIを導入します。","Install this CLI using its official installer."):target.action==="enable"?L("導入済みのCLIをNexusで有効にします。","Enable the installed CLI on this host."):L("このPCのProvider認証を開始します。","Start provider authentication on this host.")}</Text>{opencodeLogin?<>
      {options.isPending?<ActivityIndicator color={colors.accent.solid}/>:!loginOptions.length?<><Text style={{color:colors.fg.secondary,fontSize:13}}>{L("認証方法を取得できませんでした","Authentication methods unavailable")}</Text>{button(L("再試行","Retry"),()=>{setIntegrationId(null);setSelection(null);setApiKey("");void options.refetch();},starting)}</>:selectedIntegration?<>
        <Text style={{fontSize:13,color:colors.fg.secondary}}>{L("プロバイダー","Provider")}</Text>
        <Pressable disabled={starting} accessibilityRole="button" accessibilityLabel={L("プロバイダーを変更","Change provider")} onPress={()=>{setIntegrationId(null);setSelection(null);setApiKey("");setError("");}} style={[styles.loginOption,{borderColor:colors.border.subtle}]}>
          <Text style={{flex:1,fontSize:15,fontWeight:"600",color:colors.fg.primary}}>{selectedIntegration[1]}</Text><ChevronRight size={18} color={colors.fg.muted}/>
        </Pressable>
        {loginOptions.filter(option=>option.integrationId===integrationId).map(option=>{
          const selected=selection?.methodId===option.methodId&&selection?.type===option.type;
          return <Pressable key={JSON.stringify([option.type,option.methodId])} disabled={starting} accessibilityRole="radio" accessibilityState={{selected}} onPress={()=>{setSelection(option);setApiKey("");setError("");}} style={[styles.loginOption,{borderColor:colors.border.subtle,backgroundColor:selected?colors.accent.soft:"transparent"}]}>
            <Text style={{flex:1,fontSize:14,color:colors.fg.primary}}>{option.label}</Text>
            {selected?<Check size={16} color={colors.accent.text}/>:null}
          </Pressable>;
        })}
        {keyLogin?<><TextInput value={apiKey} onChangeText={setApiKey} editable={!starting} autoCapitalize="none" autoCorrect={false} autoComplete="off" textContentType="none" secureTextEntry placeholder="API key" accessibilityLabel="API key" maxLength={4096} placeholderTextColor={colors.fg.muted} style={[styles.input,{color:colors.fg.primary,borderColor:colors.border.default,borderRadius:radius.sm}]}/><Text style={{fontSize:12,color:colors.fg.secondary}}>{L("このホストのOpenCodeに認証情報を保存します。","The credential is saved by OpenCode on this host.")}</Text></>:null}
      </>:<>
        <TextInput value={providerSearch} onChangeText={setProviderSearch} autoCapitalize="none" autoCorrect={false} placeholder={L("プロバイダーを検索","Search providers")} accessibilityLabel={L("プロバイダーを検索","Search providers")} placeholderTextColor={colors.fg.muted} style={[styles.input,{color:colors.fg.primary,borderColor:colors.border.default,borderRadius:radius.sm}]}/>
        {matchingIntegrations.slice(0,30).map(([id,name])=><Pressable key={id} accessibilityRole="button" onPress={()=>{setIntegrationId(id);setSelection(null);setApiKey("");setError("");}} style={[styles.loginOption,{borderColor:colors.border.subtle}]}>
          <Text style={{flex:1,fontSize:14,color:colors.fg.primary}}>{name}</Text><ChevronRight size={18} color={colors.fg.muted}/>
        </Pressable>)}
        {!matchingIntegrations.length?<Text style={{color:colors.fg.secondary,fontSize:13}}>{L("該当するプロバイダーがありません","No matching providers")}</Text>:matchingIntegrations.length>30?<Text style={{color:colors.fg.secondary,fontSize:12}}>{L("検索してプロバイダーを絞り込めます。","Search to narrow the provider list.")}</Text>:null}
      </>}
    </>:null}{!operation&&options.isError&&loginOptions.length?<><Text style={{color:colors.fg.secondary,fontSize:13}}>{L("認証方法を再確認できませんでした","Could not refresh the authentication methods")}</Text>{button(L("再試行","Retry"),()=>void options.refetch(),starting)}</>:null}{(!opencodeLogin||selectedIntegration)?button(keyLogin?L("接続","Connect"):action,()=>void start(),!client||starting||(opencodeLogin&&(options.isFetching||options.isError||!selection||!loginOptions.some(option=>option.integrationId===selection.integrationId&&option.methodId===selection.methodId&&option.type===selection.type)||(keyLogin&&!apiKey.trim()))),true):null}</>:running?<><ActivityIndicator color={colors.accent.solid}/><Text style={{color:colors.fg.secondary,fontSize:13}}>{target.action==="login"?L("認証処理中","Authenticating"):target.action==="install"?L("インストール中","Installing"):target.action==="enable"?L("有効化中","Enabling"):L("更新処理中","Updating")}</Text>
    {operation.instructions?<Text selectable style={{fontSize:13,color:colors.fg.primary}}>{operation.instructions}</Text>:null}
    {operation.authUrl?.startsWith("https://")?button(L("認証ページを開く","Open login page"),()=>{void Linking.openURL(operation.authUrl!).catch(()=>setError(L("ブラウザを開けません","Could not open browser")));},false,true):null}
    {operation.acceptsCode?<><TextInput value={code} onChangeText={setCode} autoCapitalize="none" autoCorrect={false} secureTextEntry accessibilityLabel={opencodeLogin?L("認証コードまたはリダイレクトURL","Authorization code or redirect URL"):L("認証コード","Authorization code")} placeholder={opencodeLogin?L("認証コードまたはリダイレクトURL","Authorization code or redirect URL"):L("認証コード","Authorization code")} maxLength={opencodeLogin?4096:512} placeholderTextColor={colors.fg.muted} style={[styles.input,{color:colors.fg.primary,borderColor:colors.border.default,borderRadius:radius.sm}]}/>{button(L("送信","Submit"),()=>void submit(),busy||code.trim().length<minCodeLength,true)}</>:null}
    {operation.action==="login"?button(L("キャンセル","Cancel"),()=>void cancel(),busy):null}</>:<><Text style={{color:operation.state==="failed"?colors.status.danger:colors.fg.primary,fontSize:14}}>{terminal}</Text>{button(L("閉じる","Close"),close)}</>}
    {error||operation?.error?<Text selectable style={{color:colors.status.danger,fontSize:12}}>{error||operation?.error}</Text>:null}
  </BottomSheetModal>;
}

const styles=StyleSheet.create({
  button:{minHeight:44,borderWidth:1,alignItems:"center",justifyContent:"center"},
  input:{minHeight:44,borderWidth:1,paddingHorizontal:10},
  loginOption:{minHeight:48,flexDirection:"row",alignItems:"center",gap:8,padding:8,borderBottomWidth:StyleSheet.hairlineWidth}
});
