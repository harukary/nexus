import { BackendIcon, BackendName } from "../../components/BackendIcon";
import React,{useEffect,useRef,useState} from "react";
import {ActivityIndicator,Alert,Pressable,RefreshControl,ScrollView,StyleSheet,Text,TextInput,View} from "react-native";
import * as Clipboard from "expo-clipboard";
import {useQuery} from "@tanstack/react-query";
import {ArrowLeft,Check,Copy} from "lucide-react-native";
import {BACKEND_DISPLAY_ORDER,BACKEND_LABELS,type BackendKind,type ContextHook,type ContextLocation,type HookBackendState,type HookCreateInput} from "@nexus/client/types";
import {hookSummaryLabel,hookRegistrationLabel,hookRegistrationGuidance,hookPublishFeedback,hookPublishLabel,hookRetryTargets,type HookRetry} from "@nexus/client/hookPresentation";
import {BottomSheetModal} from "../../components/BottomSheetModal";
import {StatusBadge} from "../../components/StatusBadge";
import {useAuth} from "../../state/authStore";
import {useI18n} from "../../i18n/I18nProvider";
import {MONO_FONT_FAMILY,useTheme} from "../../theme";
import {useAndroidBack} from "../../utils/useAndroidBack";
import {RetainedPane} from "../../components/RetainedPane";
import {DefinitionList} from "./SkillList";

function backendLabel(row:HookBackendState,ja:boolean):string{
  switch(row.state){
    case "published":return hookRegistrationLabel(ja?"ja":"en");
    case "out_of_sync":return row.enabled?(ja?"Publishが必要":"Publish required"):(ja?"無効・登録の削除待ち":"Disabled · removal pending");
    case "conflict":return ja?"設定の競合":"Configuration conflict";
    case "unsupported":return ja?"未対応":"Not supported";
    default:return ja?"無効":"Disabled";
  }
}

export function HookContextPane(props:{location:ContextLocation;active:boolean}){
  const {activeProfile}=useAuth();
  return <ScopedHookContextPane key={JSON.stringify([activeProfile?.serverId,activeProfile?.deviceId,props.location])} {...props}/>;
}

function ScopedHookContextPane({location,active}:{location:ContextLocation;active:boolean}){
  const {apiClient,activeProfile}=useAuth();
  const {locale}=useI18n();
  const ja=locale==="ja";
  const {theme:{colors,radius}}=useTheme();
  const [selected,setSelected]=useState<string|null>(null);
  const [refreshing,setRefreshing]=useState(false);
  const refreshingLock=useRef(false);
  const query=useQuery({
    queryKey:["hooks",activeProfile?.serverId,activeProfile?.deviceId,location],
    enabled:!!apiClient&&active,queryFn:({signal})=>apiClient!.listHooks(location,signal),
    staleTime:0,retry:false,
    refetchInterval:q=>active&&q.state.data?.access&&q.state.data.access.status!=="locked"?5000:false,
  });
  const current=!query.isError&&apiClient?query.data:undefined;
  const items=current?.items??[];
  const item=items.find(row=>row.id===selected);
  const admin=active&&current?.canManage===true&&typeof current.revision==="string";
  const revision=current?.revision;
  const access=current?.access;
  const [retry,setRetry]=useState<HookRetry|null>(null);
  const [busy,setBusy]=useState(false),[error,setError]=useState(""),[notice,setNotice]=useState("");
  const [copiedCmd,setCopiedCmd]=useState(false);
  const copyTimerRef=useRef<ReturnType<typeof setTimeout>|null>(null);
  useEffect(()=>()=>{if(copyTimerRef.current)clearTimeout(copyTimerRef.current);},[]);
  useEffect(()=>{if(!notice)return;const timer=setTimeout(()=>setNotice(""),4000);return()=>clearTimeout(timer);},[notice]);
  const mutationLock=useRef(false);
  const [creationToken,setCreationToken]=useState<string|null>(null);
  const [review,setReview]=useState<{id:string;digest:string;revision:string}|null>(null);
  useEffect(()=>{if(!admin){setCreationToken(null);setReview(null);}},[admin]);
  const run=async(operation:()=>Promise<void>,requiresManagement=true)=>{
    if(mutationLock.current||!current||!apiClient||!active||(requiresManagement&&!admin))return;
    mutationLock.current=true;setBusy(true);setError("");setNotice("");setRetry(null);
    try{await operation();}
    catch(e){setError((e instanceof Error?e.message:String(e))+(ja?" 現在の状態を再確認してください。":" Review the current state before retrying."));}
    finally{await query.refetch();mutationLock.current=false;setBusy(false);}
  };
  const publish=(targets?:BackendKind[])=>void run(async()=>{
    if(!revision||!current||!apiClient)return;
    const result=await apiClient.publishHooks(location,revision,targets);
    const feedback=hookPublishFeedback(current,result,targets,ja?"ja":"en");
    setRetry(feedback.retry);
    if(feedback.error)setError(feedback.error);
    else if(feedback.notice)setNotice(feedback.notice);
  });
  const targets=hookRetryTargets(retry,current);
  const publishActions=admin&&<>
    {targets&&<HookButton disabled={busy||query.isFetching} label={hookPublishLabel(location.kind,targets,ja?"ja":"en")} onPress={()=>publish(targets)}/>}
    <HookButton disabled={busy||query.isFetching} label={hookPublishLabel(location.kind,null,ja?"ja":"en")} onPress={()=>publish()}/>
  </>;
  const approveCommand=access?.status==="pending"?"nexusctl hooks access-approve "+access.requestId+" --confirm true":"";
  const copyApproveCommand=()=>{
    if(!approveCommand)return;
    void Clipboard.setStringAsync(approveCommand).then(()=>{
      setCopiedCmd(true);
      if(copyTimerRef.current)clearTimeout(copyTimerRef.current);
      copyTimerRef.current=setTimeout(()=>setCopiedCmd(false),1500);
    }).catch(()=>undefined);
  };
  const accessControls=current&&<View style={[styles.accessCard,{backgroundColor:colors.bg.raised,borderColor:colors.border.subtle,borderRadius:radius.md}]}>
    {!admin&&<View style={{flexDirection:"row",alignItems:"center",justifyContent:"space-between",gap:8}}>
      <StatusBadge compact kind={access?.status==="pending"?"attention":"neutral"} label={access?.status==="pending"?(ja?"承認待ち":"Approval pending"):(ja?"閲覧専用":"Read only")}/>
      {access?.status==="pending"?<Pressable accessibilityRole="button" disabled={busy} onPress={()=>void run(async()=>{await apiClient!.closeHookAccess(location);},false)} style={{minHeight:36,justifyContent:"center",paddingHorizontal:6,opacity:busy?0.45:1}}>
        <Text style={{color:colors.fg.secondary,fontSize:12,fontWeight:"600"}}>{ja?"取り消し":"Cancel request"}</Text>
      </Pressable>:null}
    </View>}
    {!admin&&<Text style={{color:colors.fg.secondary,fontSize:12,lineHeight:18}}>
      {access?.status==="pending"
        ?(ja?"Hooks は Host 上でコードを実行できるため、Host CLI から 1 回だけ承認してください。":"Hooks can run code on your Host. Approve once from the Host CLI:")
        :(ja?"編集や承認には Host 管理者による一時許可が必要です。":"Host administrator approval is required to edit or approve hooks.")}
    </Text>}
    {access?.status==="locked"&&!admin&&<HookButton disabled={busy} label={ja?"管理権限をリクエスト":"Request management access"} onPress={()=>void run(async()=>{await apiClient!.requestHookAccess(location);},false)}/>}
    {access?.status==="pending"&&<View style={[styles.cmdBox,{backgroundColor:colors.code.bg,borderColor:colors.border.subtle,borderRadius:radius.sm}]}>
      <Text selectable style={{flex:1,minWidth:0,color:colors.fg.primary,fontSize:12,fontFamily:MONO_FONT_FAMILY,lineHeight:18}}>{approveCommand}</Text>
      <Pressable accessibilityRole="button" accessibilityLabel={copiedCmd?(ja?"コピー済み":"Copied"):(ja?"コマンドをコピー":"Copy command")} onPress={copyApproveCommand} style={styles.copyIconBtn}>
        {copiedCmd?<Check size={16} color={colors.status.success}/>:<Copy size={16} color={colors.fg.secondary}/>}
      </Pressable>
    </View>}
    {admin&&access?.status==="granted"&&<View style={{flexDirection:"row",alignItems:"center",justifyContent:"space-between",gap:8}}>
      <StatusBadge compact kind="success" label={ja?"一時的な管理権限":"Temporary access"}/>
      <HookButton disabled={busy} label={ja?"管理権限を閉じる":"Lock"} onPress={()=>void run(async()=>{await apiClient!.closeHookAccess(location);},false)}/>
    </View>}
    {admin&&<View style={{flexDirection:"row",gap:8,flexWrap:"wrap"}}>
      {current.creationToken&&<HookButton disabled={busy} label={ja?"新規Hook":"New Hook"} onPress={()=>{setError("");setCreationToken(current.creationToken!);}}/>}
      {publishActions}
    </View>}
    {!!error&&<Text accessibilityRole="alert" style={{color:colors.status.danger,fontSize:13}}>{error}</Text>}
  </View>;
  useAndroidBack(active&&selected?()=>setSelected(null):null);
  const refresh=async()=>{
    if(refreshingLock.current||!apiClient)return;
    refreshingLock.current=true;setRefreshing(true);
    try{await query.refetch();}finally{refreshingLock.current=false;setRefreshing(false);}
  };
  const originLabel={common:"Common",user:"User",project:"Project"};
  const sections=(["common","user","project"] as const).map(origin=>({
    ...(location.kind==="shared"?{title:originLabel[origin]}:{}),
    data:items.filter(row=>row.origin===origin).map(row=>({...row,description:row.definition?.description??null})),
  }));
  return <View style={{flex:1,position:"relative"}}>
    <RetainedPane active={!selected}>
      {accessControls}
      <DefinitionList sections={sections} onOpen={row=>setSelected(row.id)} itemKey={row=>row.id} searchLabel={ja?"Hookを検索":"Search hooks"}
        renderMeta={row=><Text style={{color:colors.fg.secondary,fontSize:12}}>{row.definition?.event??(ja?"定義エラー":"Invalid definition")} · {hookSummaryLabel(row,ja?"ja":"en")}</Text>}
        loading={!current&&query.isLoading} error={query.isError||!apiClient} retry={()=>query.refetch()}
        emptyLabel={ja?"Hookパッケージはありません。":"No Hook packages."} refreshDisabled={!apiClient}/>
    </RetainedPane>
    {selected&&<RetainedPane active>
      <Pressable accessibilityRole="button" accessibilityLabel={ja?"Hooksへ戻る":"Back to Hooks"} onPress={()=>setSelected(null)}
        style={styles.back}><ArrowLeft size={18} color={colors.fg.secondary}/><Text style={{color:colors.fg.secondary,fontWeight:"600"}}>Hooks</Text></Pressable>
      <ScrollView refreshControl={<RefreshControl refreshing={refreshing} onRefresh={()=>void refresh()}/>} contentContainerStyle={styles.detail}>
        {item?<><View style={{gap:6}}>
          <Text accessibilityRole="header" style={{color:colors.fg.primary,fontSize:20,fontWeight:"600"}}>{item.name}</Text>
          <Text style={{color:colors.fg.secondary,fontSize:13}}>{originLabel[item.origin]} · {item.definition?.event??"—"}</Text>
          <Text style={{color:colors.fg.primary,fontWeight:"500"}}>{hookSummaryLabel(item,ja?"ja":"en")}</Text>
          {item.definition&&<Text style={{color:colors.fg.secondary,lineHeight:20}}>{item.definition.description}</Text>}
        </View>
        {item.problem?<Text style={{color:colors.status.danger}}>{ja?"hook.jsonまたはパッケージ内のファイルを確認してください。":"Check hook.json and the package resources."}</Text>:<>
          <Text accessibilityRole="header" style={[styles.heading,{color:colors.fg.secondary}]}>Backends</Text>
          <View>{item.backends.map(row=>{const guidance=hookRegistrationGuidance(row,ja?"ja":"en");return <View key={row.backend} style={[styles.backend,{borderColor:colors.border.subtle}]}>
            <BackendName backend={row.backend} style={{color:colors.fg.primary,fontSize:15,fontWeight:"500"}}/>
            <Text style={{color:row.state==="conflict"?colors.status.attention:colors.fg.secondary,fontSize:13}}>{backendLabel(row,ja)}</Text>
            {guidance&&<Text style={{color:colors.fg.secondary,fontSize:13}}>{guidance}</Text>}
            {admin&&(row.enabled||item.approval==="approved"&&item.approvedBackends.includes(row.backend)&&row.state!=="unsupported"&&row.state!=="conflict")&&<HookButton disabled={busy} label={row.enabled?(ja?"無効化":"Disable"):(ja?"有効化":"Enable")} onPress={()=>void run(async()=>{await apiClient!.setHookEnabled(location,item.id,revision!,row.backend,!row.enabled);})}/>}

          </View>;})}</View>
          {!item.backends.length&&<Text style={{color:colors.fg.secondary}}>{ja?"ネイティブ配布は未対応です。":"Native publication unavailable."}</Text>}
          {admin&&item.digest&&item.definition&&<View style={{gap:8}}>
            <HookButton disabled={busy} label={ja?"ソースを確認・編集":"Review source"} onPress={()=>{setError("");setReview({id:item.id,digest:item.digest!,revision:revision!});}}/>
            {item.approval!=="unapproved"&&<HookButton disabled={busy} label={ja?"承認を取り消す":"Revoke approval"} onPress={()=>Alert.alert(ja?"承認を取り消しますか？":"Revoke approval?",ja?"登録済みのHookも実行できなくなります。":"Existing registrations will no longer execute.",[{text:ja?"キャンセル":"Cancel",style:"cancel"},{text:ja?"取り消す":"Revoke",style:"destructive",onPress:()=>void run(async()=>{await apiClient!.revokeHook(item.id,revision!,location);})}])}/>}
            {publishActions}
          </View>}
          {!!error&&<Text accessibilityRole="alert" style={{color:colors.status.danger}}>{error}</Text>}

        </>}
        <Text style={{color:colors.fg.secondary,lineHeight:20}}>{ja?"HookはネイティブAIのライフサイクルで実行されます。AutomationのEvent Triggerとは別の機能です。":"Hooks run within the native agent lifecycle, separately from Automation Event Triggers."}</Text>
        </>:query.isFetching?<ActivityIndicator color={colors.fg.secondary}/>:<Text style={{color:colors.fg.secondary}}>{ja?"Hookを確認できません。引き下げて再読み込みするか一覧に戻ってください。":"Hook unavailable. Pull to refresh or return to the list."}</Text>}
      </ScrollView>
    </RetainedPane>}
    {notice&&active?<Pressable accessibilityRole="button" accessibilityLiveRegion="polite" onPress={()=>setNotice("")} style={{position:"absolute",left:12,right:12,bottom:12,padding:12,borderWidth:StyleSheet.hairlineWidth,zIndex:5,elevation:4,backgroundColor:colors.bg.raised,borderColor:colors.border.default,borderRadius:radius.md}}><Text style={{color:colors.fg.primary,fontSize:12}}>{notice}</Text></Pressable>:null}
    {creationToken&&admin&&<NewHookSheet token={creationToken} location={location} busy={busy} error={error} close={()=>setCreationToken(null)} submit={input=>void run(async()=>{
      const result=await apiClient!.createHook(location,input);
      setCreationToken(null);setSelected(result.id);setNotice(ja?"Hookを作成しました。":"Hook created.");
    })}/>}
    {review&&item&&admin&&<ReviewHookSheet key={review.digest+review.id} location={location} item={item} review={review} currentRevision={revision!} busy={busy} error={error}
      close={()=>setReview(null)} save={input=>void run(async()=>{
        await apiClient!.saveHookFile(location,review.id,input);setReview(null);setNotice(ja?"保存しました。変更後のソースは再承認が必要です。":"Source saved. Changed bytes require new approval.");
      })} approve={backends=>void run(async()=>{
        await apiClient!.approveHook(location,review.id,review.revision,review.digest,backends);setReview(null);setNotice(ja?"ソースの承認を記録しました。":"Source approval recorded.");
      })}/>}
  </View>;
}

function HookButton({label,onPress,disabled=false,selected,icon}:{icon?:BackendKind;label:string;onPress:()=>void;disabled?:boolean;selected?:boolean}){
  const {theme:{colors}}=useTheme();
  return <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{disabled,...(selected!==undefined?{selected}:{})}} disabled={disabled} onPress={onPress}
    style={{minHeight:44,justifyContent:"center",alignItems:"center",paddingHorizontal:12,paddingVertical:8,borderWidth:1,borderColor:selected?colors.fg.primary:colors.border.default,borderRadius:8,opacity:disabled?.45:1}}>
    {icon?<BackendIcon backend={icon} size={20} decorative/>:<Text style={{color:colors.fg.primary,fontSize:14,fontWeight:selected?"600":"500"}}>{label}</Text>}
  </Pressable>;
}
function HookInput({label,value,onChangeText,multiline=false,maxLength}:{label:string;value:string;onChangeText:(text:string)=>void;multiline?:boolean;maxLength?:number}){
  const {theme:{colors}}=useTheme();
  return <View style={{gap:6}}><Text style={{color:colors.fg.secondary,fontSize:13}}>{label}</Text><TextInput accessibilityLabel={label} value={value} onChangeText={onChangeText} multiline={multiline}
    maxLength={maxLength} autoCapitalize="none" autoCorrect={false} textAlignVertical={multiline?"top":"center"}
    style={{minHeight:multiline?180:44,borderColor:colors.border.default,borderWidth:1,borderRadius:8,padding:12,color:colors.fg.primary,fontSize:14}}/></View>;
}
function NewHookSheet({token,location,busy,error,close,submit}:{token:string;location:ContextLocation;busy:boolean;error:string;close:()=>void;submit:(input:HookCreateInput)=>void}){
  const {theme:{colors}}=useTheme();const {locale}=useI18n();const ja=locale==="ja";
  const [name,setName]=useState(""),[description,setDescription]=useState(""),[script,setScript]=useState("// Empty output means no opinion.\n");
  const [event,setEvent]=useState<"PreToolUse"|"PostToolUse">("PreToolUse");
  const [backends,setBackends]=useState<BackendKind[]>([]);
  const valid=/^[a-z][a-z0-9_-]{0,63}$/.test(name)&&!!description.trim()&&backends.length>0;
  return <BottomSheetModal visible expanded title={ja?"新規Hook":"New Hook"} onClose={()=>{if(!busy)close();}}>
    <View style={{gap:14}}>
      <Text style={{color:colors.fg.secondary}}>{location.kind==="shared"?"User":"Project"} · {ja?"未承認・無効で保存します。":"Saved unapproved and disabled."}</Text>
      <HookInput label={ja?"名前":"Name"} value={name} onChangeText={setName} maxLength={64}/>
      <HookInput label={ja?"説明":"Description"} value={description} onChangeText={setDescription} maxLength={500}/>
      <Text style={{color:colors.fg.secondary}}>Event</Text><View style={{flexDirection:"row",gap:8,flexWrap:"wrap"}}>{(["PreToolUse","PostToolUse"] as const).map(value=><HookButton key={value} selected={event===value} label={value} onPress={()=>setEvent(value)}/>)}</View>
      <Text style={{color:colors.fg.secondary}}>Backends</Text><View style={{flexDirection:"row",gap:8,flexWrap:"wrap"}}>{BACKEND_DISPLAY_ORDER.map(backend=><HookButton key={backend} selected={backends.includes(backend)} label={BACKEND_LABELS[backend].full} icon={backend} onPress={()=>setBackends(prev=>prev.includes(backend)?prev.filter(value=>value!==backend):[...prev,backend])}/>)}</View>
      <HookInput label="Script (Node.js)" value={script} onChangeText={setScript} multiline maxLength={128*1024}/>
      {!!error&&<Text accessibilityRole="alert" style={{color:colors.status.danger}}>{error}</Text>}
      <HookButton disabled={busy||!valid} label={ja?"保存":"Create Hook"} onPress={()=>submit({rootToken:token,definition:{name,description,event,command:"node",args:["./hook.mjs"],backends,timeoutSeconds:5},script})}/>
    </View>
  </BottomSheetModal>;
}
function ReviewHookSheet({location,item,review,currentRevision,busy,error,close,save,approve}:{location:ContextLocation;item:ContextHook;review:{id:string;digest:string;revision:string};currentRevision:string;busy:boolean;error:string;close:()=>void;save:(input:import("@nexus/client/types").HookSourceEditInput)=>void;approve:(backends:BackendKind[])=>void}){
  const {apiClient,activeProfile}=useAuth();const {theme:{colors}}=useTheme();const {locale}=useI18n();const ja=locale==="ja";
  const query=useQuery({queryKey:["hook-source",activeProfile?.serverId,activeProfile?.deviceId,location,review.id,review.digest],
    enabled:!!apiClient,queryFn:({signal})=>apiClient!.getHookSource(location,review.id,signal),staleTime:0,gcTime:0,retry:false});
  const source=query.data;
  const [selected,setSelected]=useState(""),[edit,setEdit]=useState<string|null>(null);
  const file=source?.files.find(row=>row.name===(selected||source?.files[0]?.name));
  const supported=item.backends.filter(row=>row.state!=="unsupported").map(row=>row.backend);
  const [backends,setBackends]=useState<BackendKind[]>(supported);
  const matches=query.isSuccess&&source?.digest===review.digest&&item.digest===review.digest&&currentRevision===review.revision;
  return <BottomSheetModal visible expanded title={item.name} onClose={()=>{if(!busy){if(edit!==null)Alert.alert(ja?"変更を破棄しますか？":"Discard changes?","",[{text:ja?"キャンセル":"Cancel",style:"cancel"},{text:ja?"破棄":"Discard",style:"destructive",onPress:close}]);else close();}}}>
    <View style={{gap:12}}>
      <Text style={{color:colors.fg.secondary}}>{ja?"承認したHookはHostのOS権限でコードを実行できます。承認は有効化・Publishとは別です。":"Approved hooks can execute code with Host OS permissions. Approval does not enable or publish them."}</Text>
      <Text selectable style={{color:colors.fg.secondary,fontSize:12}}>SHA-256: {review.digest}</Text>
      {query.isLoading&&<ActivityIndicator color={colors.fg.secondary}/>}
      {query.isError&&<Text style={{color:colors.status.danger}}>{ja?"ソースを取得できません。":"Source unavailable."}</Text>}
      {source&&<>
        <Text style={{color:colors.fg.secondary}}>{ja?"ファイル":"Files"}</Text>
        <View style={{flexDirection:"row",gap:6,flexWrap:"wrap"}}>{source.files.map(row=><HookButton key={row.name} disabled={edit!==null||busy} selected={file?.name===row.name} label={row.name} onPress={()=>setSelected(row.name)}/>)}</View>
        {file&&file.text!==null?(edit!==null?<><HookInput label={file.name} value={edit} onChangeText={setEdit} multiline maxLength={128*1024}/>
          <HookButton disabled={busy||!matches||!source.rootToken||!file.revision||file.text===edit} label={ja?"ファイルを保存":"Save file"} onPress={()=>save({rootToken:source.rootToken!,expectedDigest:review.digest,name:file.name,revision:file.revision!,text:edit})}/>
          <HookButton disabled={busy} label={ja?"編集をキャンセル":"Cancel edit"} onPress={()=>setEdit(null)}/></>:<>
          <Text selectable style={{fontFamily:"monospace",fontSize:12,color:colors.fg.primary}}>{file.text}</Text>
          {source.rootToken&&file.revision&&<HookButton disabled={busy||!matches} label={ja?"編集":"Edit file"} onPress={()=>setEdit(file.text)}/>}
          </>):<Text style={{color:colors.fg.secondary}}>{ja?"Hostでファイルを確認してください。":"Inspect this file on the Host."}</Text>}
      </>}
      <Text style={{color:colors.fg.secondary}}>Backends</Text>
      <View style={{flexDirection:"row",gap:8,flexWrap:"wrap"}}>{supported.map(backend=><HookButton key={backend} disabled={busy||edit!==null} selected={backends.includes(backend)} label={BACKEND_LABELS[backend].full} icon={backend} onPress={()=>setBackends(prev=>prev.includes(backend)?prev.filter(value=>value!==backend):[...prev,backend])}/>)}</View>
      {!matches&&!query.isLoading&&<Text style={{color:colors.status.attention}}>{ja?"ソースまたは権限が変更されました。再度開いてください。":"Source or authorization changed. Reopen the review."}</Text>}
      {!!error&&<Text accessibilityRole="alert" style={{color:colors.status.danger}}>{error}</Text>}
      <HookButton disabled={busy||!matches||edit!==null||!backends.length||!!source?.files.some(row=>row.text===null)} label={ja?"このソースを承認":"Approve exact source"} onPress={()=>Alert.alert(ja?"コードの実行を承認しますか？":"Approve executable source?",ja?"選択したBackendの実行権限を承認します。":"Approve execution by the selected backends.",[{text:ja?"キャンセル":"Cancel",style:"cancel"},{text:ja?"承認":"Approve",onPress:()=>approve(backends)}])}/>
    </View>
  </BottomSheetModal>;
}
const styles=StyleSheet.create({
  note:{paddingHorizontal:16,paddingTop:8,fontSize:12,lineHeight:18},
  accessCard:{marginHorizontal:12,marginTop:8,marginBottom:4,padding:12,borderWidth:StyleSheet.hairlineWidth,gap:8},
  cmdBox:{flexDirection:"row",alignItems:"center",gap:8,paddingLeft:10,paddingRight:4,paddingVertical:6,borderWidth:StyleSheet.hairlineWidth},
  copyIconBtn:{width:36,height:36,alignItems:"center",justifyContent:"center"},
  back:{minHeight:48,paddingHorizontal:16,flexDirection:"row",alignItems:"center",gap:8},
  detail:{paddingHorizontal:16,paddingTop:8,paddingBottom:32,gap:20},
  heading:{fontSize:13,fontWeight:"600"},
  backend:{minHeight:60,paddingVertical:12,gap:4,borderBottomWidth:StyleSheet.hairlineWidth},
});
