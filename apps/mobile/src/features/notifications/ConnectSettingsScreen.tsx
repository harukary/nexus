import React,{useEffect,useRef,useState} from "react";
import {ActivityIndicator,Alert,Linking,Platform,Pressable,ScrollView,StyleSheet,Text,View} from "react-native";
import {ThemedSwitch} from "../../components/ThemedSwitch";
import * as AppleAuthentication from "expo-apple-authentication";
import Constants from "expo-constants";
import type {SignInProvider} from "../../state/cloudIdentity";
import {useSafeAreaInsets} from "react-native-safe-area-context";
import {useRouter,useLocalSearchParams} from "expo-router";
import {useQuery,useQueries,useQueryClient} from "@tanstack/react-query";
import {ArrowLeft,CheckCircle2,ChevronRight} from "lucide-react-native";
import {CLOUD_EVENT_TYPES,CloudNotificationsError,type CloudEventType,type CloudHostLinkStatus} from "@nexus/client/cloudNotifications";
import {useCloudAccount} from "../../state/cloudAccount";
import {useScreenActive} from "../../state/screenActivity";
import {useAuth,type HostConnection} from "../../state/authStore";
import {useTheme} from "../../theme";
import {useI18n} from "../../i18n/I18nProvider";
import {nativePushConfigured,enableManagedPush,disableManagedPush} from "./managedPush";
import {SubscriptionSection} from "./SubscriptionSection";
import {activeAccessKind} from "./subscriptionPresentation";
import {ConnectIntro} from "./ConnectIntro";
import {EmailSignIn,PasswordConfirm,VerifyEmail} from "./EmailAccount";
import {messageFor} from "./connectMessages";
import {KeyboardAvoidingScreen} from "../../components/keyboard";
import {billingTermsUrl,billingPrivacyUrl} from "./storeBilling";

type Section="overview"|"subscription"|"hosts"|"host"|"devices"|"account";
function sectionOf(value:unknown):Section{
  return value==="subscription"||value==="hosts"||value==="host"||value==="devices"||value==="account"?value:"overview";
}

export function ConnectSettingsScreen({embedded=false}:{embedded?:boolean}={}){
  const {configured,ready,identityReady,signedIn,accountId,client,queryScope,refreshProviders,unverifiedEmail}=useCloudAccount();
  const params=useLocalSearchParams<{section?:string;hostId?:string}>();
  const section=client&&accountId?sectionOf(params.section):"overview";
  const active=useScreenActive();
  const [providerError,setProviderError]=useState(false);
  useEffect(()=>{
    if(!active||!signedIn||section!=="account")return;
    let current=true;
    setProviderError(false);
    void refreshProviders().catch(()=>{if(current)setProviderError(true);});
    return()=>{current=false;};
  },[active,signedIn,section,refreshProviders]);
  const {theme}=useTheme(),{colors}=theme,{locale}=useI18n(),router=useRouter(),insets=useSafeAreaInsets();
  const L=(ja:string,en:string)=>locale==="ja"?ja:en;
  const title={overview:"Nexus Connect",subscription:L("利用状況","Access details"),hosts:L("Hostごとの通知設定","Host notifications"),host:L("Hostの通知設定","Host notifications"),devices:L("登録端末","Registered devices"),account:L("アカウント管理","Account")}[section];
  return <KeyboardAvoidingScreen style={{backgroundColor:colors.bg.canvas,paddingTop:embedded?0:insets.top,paddingBottom:embedded?0:insets.bottom}}>
    <View style={styles.header}>
      <Pressable onPress={()=>{if(router.canGoBack())router.back();else router.replace("/(tabs)");}} accessibilityRole="button" accessibilityLabel={L("戻る","Back")} style={styles.back}>
        <ArrowLeft size={22} color={colors.fg.primary}/>
      </Pressable>
      <Text accessibilityRole="header" style={{flex:1,color:colors.fg.primary,fontSize:19,fontWeight:"700"}}>{title}</Text>
    </View>
    {Constants.expoConfig?.extra?.nexusBuildTarget==="cloud-qa"?<Text accessibilityRole="alert" style={{paddingHorizontal:16,paddingVertical:8,color:colors.status.danger}}>{L("Staging（QA専用）","Staging · QA only")}</Text>:null}
    {signedIn&&providerError&&section==="account"?<Text accessibilityRole="alert" style={{paddingHorizontal:16,paddingVertical:8,color:colors.fg.secondary}}>{L("ログイン方法を更新できませんでした。操作時に再確認します。","Could not refresh sign-in methods. They will be checked before an operation.")}</Text>:null}
    {!ready?<ActivityIndicator style={{padding:24}} color={colors.fg.secondary}/>:
      !configured?<Text style={{padding:20,color:colors.fg.secondary}}>{L("クラウドサービスは未設定です。","Cloud service is not configured.")}</Text>:
      !identityReady?<Text style={{padding:20,color:colors.fg.secondary}}>{L("認証サービスを初期化できませんでした。","Could not initialize sign-in.")}</Text>:
      client&&accountId?<Account key={JSON.stringify(queryScope)} section={section} hostId={typeof params.hostId==="string"?params.hostId:null}/>:signedIn?<UnresolvedAccount/>:unverifiedEmail!==null?<VerifyEmail/>:<SignIn/>}
  </KeyboardAvoidingScreen>;
}

function SignIn(){
  const {signIn,appleEnabled}=useCloudAccount(),{theme}=useTheme(),{colors,radius}=theme,{locale}=useI18n();
  const L=(ja:string,en:string)=>locale==="ja"?ja:en;
  const [busy,setBusy]=useState(false),[error,setError]=useState("");
  const lock=useRef(false),alive=useRef(true);
  useEffect(()=>{alive.current=true;return()=>{alive.current=false;};},[]);
  const submit=async(provider:SignInProvider)=>{
    if(lock.current)return;
    lock.current=true;setBusy(true);setError("");
    try{await signIn(provider);}catch(e){if(alive.current)setError(messageFor(e,L));}
    finally{lock.current=false;if(alive.current)setBusy(false);}
  };
  return <View style={styles.fill}><ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
    <ConnectIntro/>
    <View style={{gap:5,paddingTop:8}}>
      <Text accessibilityRole="header" style={{fontSize:18,fontWeight:"700",color:colors.fg.primary}}>{L("年額サブスクリプション","Annual subscription")}</Text>
      <Text style={{color:colors.fg.secondary,fontSize:13,lineHeight:19}}>{L("ログインして料金を確認できます。購入は次の画面で行います。","Sign in to see your local price. You can subscribe on the next screen.")}</Text>
    </View>
    <Pressable accessibilityRole="button" disabled={busy} onPress={()=>void submit("google")}
      style={[styles.primary,{borderWidth:1,borderColor:colors.border.default,borderRadius:radius.md,opacity:busy?0.5:1}]}>
      <Text style={{fontWeight:"600",color:colors.fg.primary}}>{L("Googleでログイン","Sign in with Google")}</Text>
    </Pressable>
    {appleEnabled&&(Platform.OS==="ios"?
      <View pointerEvents={busy?"none":"auto"} style={{opacity:busy?0.5:1}}>
        <AppleAuthentication.AppleAuthenticationButton
          buttonType={AppleAuthentication.AppleAuthenticationButtonType.SIGN_IN}
          buttonStyle={theme.colorScheme==="dark"?AppleAuthentication.AppleAuthenticationButtonStyle.WHITE:AppleAuthentication.AppleAuthenticationButtonStyle.BLACK}
          cornerRadius={radius.md} style={{width:"100%",height:48}}
          onPress={()=>void submit("apple")}/>
      </View>:<Pressable accessibilityRole="button" disabled={busy} onPress={()=>void submit("apple")}
        style={[styles.primary,{borderWidth:1,borderColor:colors.border.default,borderRadius:radius.md,opacity:busy?0.5:1}]}>
        <Text style={{fontWeight:"600",color:colors.fg.primary}}>{L("Appleでログイン","Sign in with Apple")}</Text>
      </Pressable>)}
    {error?<Text accessibilityRole="alert" style={{color:colors.status.danger,fontSize:13}}>{error}</Text>:null}
    <EmailSignIn/>
    <Text style={{color:colors.fg.secondary,fontSize:13,lineHeight:19,textAlign:"center"}}>{L("購入済みの方も、同じアカウントでログインして購入を復元できます。","Already subscribed? Sign in to your account to restore purchases.")}</Text>
    <View style={{flexDirection:"row",justifyContent:"center",flexWrap:"wrap",gap:16}}>
      {([{url:billingTermsUrl,label:L("利用規約","Terms of use")},{url:billingPrivacyUrl,label:L("プライバシーポリシー","Privacy policy")}]).map(({url,label})=>url?<Pressable key={label} accessibilityRole="link" style={styles.action} onPress={()=>void Linking.openURL(url).catch(()=>setError(L("ページを開けませんでした。","Could not open the page.")))}><Text style={{fontSize:12,color:colors.accent.text}}>{label}</Text></Pressable>:null)}
    </View>
  </ScrollView><LoadingOverlay visible={busy}/></View>
}

function deletionMessage(L:(ja:string,en:string)=>string){
  const message=L("クラウドアカウントと関連するクラウドデータを削除します。ストアの契約解約は別途必要です。ローカルデータは残ります。","Delete your cloud account and associated cloud data. Cancel store subscriptions separately. Local data is kept.");
  return Platform.OS==="android"?message+"\n\n"+L("Appleが連携されている場合は、Webで本人確認と認可の取り消しを行います。同じアカウントでログインしてください。","If Apple is linked, web account deletion will open to verify Apple identity and revoke authorization. Sign in to the same account."):message;
}

function UnresolvedAccount(){
  const {retryAccount,endSession,deletionUrl}=useCloudAccount(),{theme:{colors}}=useTheme(),{locale}=useI18n();
  const L=(ja:string,en:string)=>locale==="ja"?ja:en;
  const [busy,setBusy]=useState(false),[error,setError]=useState("");
  const lock=useRef(false);
  const [askPassword,setAskPassword]=useState(false);
  const run=async(action:()=>Promise<void>)=>{
    if(lock.current)return;lock.current=true;setBusy(true);setError("");
    try{await action();}catch(e){setError(messageFor(e,L));}finally{lock.current=false;setBusy(false);}
  };
  const remove=()=>Alert.alert(L("アカウントを削除","Delete account"),
    deletionMessage(L),[
      {text:L("キャンセル","Cancel"),style:"cancel"},
      {text:L("削除","Delete"),style:"destructive",onPress:()=>void run(async()=>{
        const result=await endSession(true);
        if(result==="password_required")setAskPassword(true);
        if(result==="web_required"&&deletionUrl)await Linking.openURL(deletionUrl);
      })}
    ]);
  return <View style={styles.fill}><ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
    <Text style={{color:colors.fg.primary,fontWeight:"600"}}>{L("クラウドアカウントを確認できません","Could not resolve your cloud account")}</Text>
    <Text style={{color:colors.fg.secondary,lineHeight:21}}>{L("ログインは保持されています。接続を確認して再試行してください。通常のNexus機能は引き続き利用できます。","Your sign-in is retained. Check your connection and retry. Regular Nexus features remain available.")}</Text>
    <Pressable disabled={busy} accessibilityRole="button" style={styles.action} onPress={()=>void run(retryAccount)}><Text style={{color:colors.accent.text}}>{L("接続を再試行","Retry connection")}</Text></Pressable>
    <Pressable disabled={busy} accessibilityRole="button" style={styles.action} onPress={()=>void run(async()=>{await endSession(false);})}><Text style={{color:colors.fg.primary}}>{L("ログアウト","Sign out")}</Text></Pressable>
    <Pressable disabled={busy} accessibilityRole="button" style={styles.action} onPress={remove}><Text style={{color:colors.status.danger}}>{L("アカウントを削除","Delete account")}</Text></Pressable>
    {askPassword?<PasswordConfirm busy={busy} onConfirm={password=>void run(async()=>{await endSession(true,password);})}/>:null}
    {error?<Text accessibilityRole="alert" style={{color:colors.status.danger}}>{error}</Text>:null}
  </ScrollView><LoadingOverlay visible={busy}/></View>;
}

function Account({section,hostId}:{section:Section;hostId:string|null}){
  const {client,accountId,plusActive,queryScope,endSession,providers,appleEnabled,linkProvider,deletionUrl}=useCloudAccount();
  const {hosts}=useAuth(),{theme:{colors}}=useTheme(),{locale}=useI18n(),router=useRouter();
  const L=(ja:string,en:string)=>locale==="ja"?ja:en;
  const qc=useQueryClient();
  const [busy,setBusy]=useState<string|null>(null),[error,setError]=useState("");
  const [subscriptionLoading,setSubscriptionLoading]=useState(false);
  const screenActive=useScreenActive();
  const open=(next:Exclude<Section,"overview">,id?:string)=>router.push({pathname:"/connect/[section]",params:{section:next,...(id?{hostId:id}:{})}});
  const [askPassword,setAskPassword]=useState(false);
  const lock=useRef(false),alive=useRef(true);
  useEffect(()=>{alive.current=true;return()=>{alive.current=false;};},[]);
  const billing=useQuery({queryKey:[...queryScope,"billing"],enabled:Boolean(client&&screenActive&&section==="overview"&&plusActive),queryFn:({signal})=>client!.getBillingStatus(signal),retry:false,staleTime:15_000});
  const accessKind=activeAccessKind(billing.isError?undefined:billing.data,plusActive);
  const cloud=useQuery({queryKey:[...queryScope,"hosts"],enabled:Boolean(client&&screenActive&&(section==="overview"||section==="hosts"||section==="host")),queryFn:({signal})=>client!.getHosts(signal),retry:false});
  const push=useQuery({queryKey:[...queryScope,"push-settings"],enabled:Boolean(client&&screenActive&&(section==="overview"||section==="hosts"||section==="host"||section==="devices")),queryFn:({signal})=>client!.getPushSettings(signal),retry:false});
  const local=useQueries({queries:hosts.map(h=>({
    queryKey:[...queryScope,"link",h.profile.serverId,h.epoch],enabled:Boolean(h.client&&plusActive&&screenActive&&(section==="hosts"||section==="host"&&hostId===h.profile.serverId)),
    queryFn:({signal}:{signal:AbortSignal})=>h.client!.getCloudHostLink(signal),staleTime:0,retry:false
  }))});
  const perform=async(key:string,operation:()=>Promise<void>)=>{
    if(lock.current)return;
    lock.current=true;setBusy(key);setError("");
    try{await operation();}
    catch(e){if(alive.current){
      setError(messageFor(e,L));
      await qc.invalidateQueries({queryKey:queryScope});
    }}finally{lock.current=false;if(alive.current)setBusy(null);}
  };
  const link=(host:HostConnection,status:CloudHostLinkStatus)=>{
    if(!client||!accountId||!host.client||status.origin!==client.origin||status.serverId!==host.profile.serverId)return;
    const api=host.client;
    Alert.alert(L("このHostの通知を有効にする","Enable notifications for this Host"),
      L("完了・失敗・承認要求などのイベント種別、時刻、対象IDをクラウドに保存します。会話本文やコマンドは送信しません。","Event types, timestamps and target IDs will be stored in the cloud. Conversation text and commands are not sent."),[
        {text:L("キャンセル","Cancel"),style:"cancel"},
        {text:L("有効にする","Enable"),onPress:()=>void perform(host.profile.serverId,async()=>{
          const ticket=await client.createHostTicket(host.profile.serverId);
          const result=await api.linkCloudHost({origin:client.origin,accountId,ticket:ticket.ticket});
          if(result.accountId!==accountId||result.serverId!==host.profile.serverId||result.origin!==client.origin)throw new Error("unexpected_host");
          await qc.invalidateQueries({queryKey:queryScope});
        })}
      ]);
  };
  const unlink=(serverId:string,host?:HostConnection)=>{
    if(!client||!accountId)return;
    Alert.alert(L("通知の登録解除","Remove Host from notifications"),
      L("このHostの新しいクラウド通知を停止します。通常のペアリングは解除しません。","Stop new cloud notifications from this Host. Local pairing remains unchanged."),[
      {text:L("キャンセル","Cancel"),style:"cancel"},
      {text:L("登録解除","Remove"),style:"destructive",onPress:()=>void perform(serverId,async()=>{
        await client.revokeHost(serverId);
        // Remote revocation is authoritative even if the paired Host is offline.
        if(host?.client)await host.client.unlinkCloudHost(accountId).catch(()=>undefined);
        await qc.invalidateQueries({queryKey:queryScope});
      })}
    ]);
  };
  const detachPrevious=(host:HostConnection,previous:string)=>{
    if(!host.client)return;
    const api=host.client;
    Alert.alert(L("以前のアカウントとの連携を解除","Remove previous Host link"),
      L("このHostから以前のアカウントへの新規送信を停止します。以前のアカウントのクラウド履歴は削除されません。","Stop new events from this Host to the previous account. Its cloud history is not deleted."),
      [{text:L("キャンセル","Cancel"),style:"cancel"},{text:L("解除","Remove link"),style:"destructive",
        onPress:()=>void perform(host.profile.serverId,async()=>{await api.unlinkCloudHost(previous);await qc.invalidateQueries({queryKey:queryScope});})}]);
  };
  const linkMethod=(provider:SignInProvider)=>Alert.alert(L("ログイン方法を追加","Add a sign-in method"),
    L("現在のNexusアカウントにこのログイン方法を追加します。同じアカウントの通知と契約を利用できます。","Link this sign-in method to your current Nexus account and keep the same notifications and subscription."),[
      {text:L("キャンセル","Cancel"),style:"cancel"},{text:L("追加","Link"),onPress:()=>void perform("provider",()=>linkProvider(provider))}
    ]);
  const exit=(remove:boolean)=>Alert.alert(remove?L("アカウントを削除","Delete account"):L("ログアウト","Sign out"),
    remove?deletionMessage(L):L("この端末のクラウドセッションを終了します。他の端末とHostは変更しません。","Sign out of the cloud on this device. Other devices and Hosts remain linked."),
    [{text:L("キャンセル","Cancel"),style:"cancel"},{text:remove?L("削除","Delete"):L("ログアウト","Sign out"),style:remove?"destructive":"default",onPress:()=>void finish(remove)}]);
  const finish=(remove:boolean,password?:string)=>perform("account",async()=>{
    const result=await endSession(remove,password);
    if(result==="password_required"){setAskPassword(true);return;}
    if(result==="web_required"&&deletionUrl){await Linking.openURL(deletionUrl);return;}
    if(result==="deleted"&&accountId)await Promise.allSettled(hosts.filter(h=>h.client).map(h=>h.client!.unlinkCloudHost(accountId)));
  });
  const registered=new Set(cloud.data?.map(h=>h.serverId)??[]);
  const eventLabels:Record<CloudEventType,string>={
    "approval.requested":L("承認要求","Approval requests"),"question.requested":L("質問","Questions"),
    "turn.completed":L("応答完了","Turn completed"),"turn.failed":L("応答失敗","Turn failed"),
    "automation.completed":L("Automation完了","Automation completed"),"automation.failed":L("Automation失敗","Automation failed"),
    "task.completed":L("Task完了","Task completed"),"task.failed":L("Task失敗","Task failed"),
    "turn.interrupted":L("応答中断","Turn interrupted"),
    "queue.paused":L("送信待ちの停止","Queue paused"),
    "goal.completed":L("Goal完了","Goal completed"),
    "goal.stopped":L("Goal停止","Goal stopped"),
    "automation.stopped":L("Automation停止","Automation stopped"),
    "host.started":L("ホスト起動","Host started"),
    "host.restart_completed":L("再起動完了","Restart completed"),
    "host.restart_failed":L("再起動失敗","Restart failed"),
    "host.update_completed":L("更新完了","Update completed"),
    "host.update_failed":L("更新失敗","Update failed"),
    "backend.unavailable":L("バックエンド利用不可","Backend unavailable"),
    "usage.low":L("利用上限の接近","Usage limit near"),
    "usage.exhausted":L("利用上限の到達","Usage limit reached"),
    "usage.recovered":L("利用上限の回復","Usage limit recovered")
  };
  const subscription=client&&accountId?<SubscriptionSection client={client} accountId={accountId} scope={queryScope} plusActive={plusActive} busy={busy!==null} perform={perform} onLoadingChange={setSubscriptionLoading}/>:null;
  return <View style={styles.fill}><ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
    {error?<Text accessibilityRole="alert" style={{color:colors.status.danger,fontSize:13}}>{error}</Text>:null}
    {section==="overview"?<>
      {plusActive?<View style={{gap:16}}>
        <View style={{flexDirection:"row",alignItems:"center",gap:12,paddingVertical:12}}>
          <CheckCircle2 size={25} color={colors.status.success}/>
          <View style={{flex:1,gap:4}}>
            <Text style={{fontSize:19,fontWeight:"700",color:colors.fg.primary}}>{L("利用中","Active")}</Text>
            <Text style={{fontSize:13,color:colors.fg.secondary}}>{accessKind==="promotional"?L("無料利用・自動更新なし","Complimentary access · No auto-renewal"):accessKind==="subscription"?L("年間契約","Annual subscription"):L("利用資格","Access")}</Text>
          </View>
          <Pressable accessibilityRole="button" disabled={busy!==null} onPress={()=>open("subscription")} style={styles.action}><Text style={{color:colors.accent.text,fontWeight:"600"}}>{accessKind==="subscription"?L("契約管理","Manage subscription"):L("利用状況","Access details")}</Text></Pressable>
        </View>
        <Text accessibilityRole="header" style={[styles.section,{color:colors.fg.secondary}]}>{L("通知","Notifications")}</Text>
    {plusActive&&nativePushConfigured&&push.data?.configured?<View style={{gap:6}}>
      <View style={styles.row}>
        <Text style={{flex:1,color:colors.fg.primary,fontSize:15}}>{L("この端末のプッシュ通知","Push notifications on this device")}</Text>
        <ThemedSwitch accessibilityLabel={L("この端末のプッシュ通知","Push notifications on this device")} value={push.data.registered}
          disabled={busy!==null} onValueChange={enabled=>void perform("push",async()=>{
            if(!client)return;
            if(enabled&&!await enableManagedPush(client,locale==="ja"?"ja":"en",hosts.map(h=>h.profile.serverId))){
              Alert.alert(L("通知が許可されていません","Notifications are not allowed"),
                L("端末の設定で通知を許可してください。通知履歴は引き続き利用できます。","Allow notifications in system settings. Notification history remains available."));
            }else if(!enabled)await disableManagedPush(client);
            await qc.invalidateQueries({queryKey:[...queryScope,"push-settings"]});
          })}/>
      </View>
      <Text style={{fontSize:12,color:colors.fg.secondary}}>{L("オフでも通知履歴は利用できます。","Notification history remains available when disabled.")}</Text>
    </View>:null}
    {plusActive&&push.isLoading?<Text style={{color:colors.fg.secondary}}>{L("通知設定を確認中…","Checking notification settings…")}</Text>:null}
    {plusActive&&push.isSuccess&&(!nativePushConfigured||!push.data.configured)?<Text style={{color:colors.fg.secondary,fontSize:13}}>{L("この端末ではプッシュ通知を利用できません。","Push notifications are unavailable on this device.")}</Text>:null}
    {plusActive&&push.isError?<Pressable accessibilityRole="button" onPress={()=>void push.refetch()} style={styles.action}><Text style={{color:colors.accent.text}}>{L("プッシュ通知設定を再取得","Retry loading push settings")}</Text></Pressable>:null}

        <SettingRow label={L("Hostごとの通知設定","Host notifications")} detail={cloud.data?L(`${cloud.data.length}台登録済み · 名称共有・通知種別`,`${cloud.data.length} linked · Name sharing & event types`):L("名称共有・通知種別","Name sharing & event types")} onPress={()=>open("hosts")} disabled={busy!==null}/>
        <SettingRow label={L("登録端末","Registered devices")} detail={push.data?L(`${push.data.devices.length}台`,`${push.data.devices.length} devices`):undefined} onPress={()=>open("devices")} disabled={busy!==null}/>
      </View>:<>
        {subscription}
        {cloud.data?.length?<SettingRow label={L("登録済みHostの管理","Manage linked Hosts")} onPress={()=>open("hosts")} disabled={busy!==null}/>:null}
        {push.data?.devices.length?<SettingRow label={L("登録端末","Registered devices")} onPress={()=>open("devices")} disabled={busy!==null}/>:null}
      </>}
      <Text accessibilityRole="header" style={[styles.section,{color:colors.fg.secondary}]}>{L("アカウント","Account")}</Text>
      <SettingRow label={L("アカウント管理","Manage account")} onPress={()=>open("account")} disabled={busy!==null}/>
    </>:null}
    {section==="subscription"?subscription:null}
    {section==="hosts"||section==="host"?<>
    {section==="host"&&plusActive&&push.isError?<Pressable accessibilityRole="button" onPress={()=>void push.refetch()} style={styles.action}><Text style={{color:colors.accent.text}}>{L("通知設定を再取得","Retry loading notification settings")}</Text></Pressable>:null}
    {cloud.isError?<Pressable accessibilityRole="button" onPress={()=>void cloud.refetch()} style={styles.action}><Text style={{color:colors.accent.text}}>{L("登録状況を再取得","Retry loading registered Hosts")}</Text></Pressable>:null}
    {cloud.isSuccess?<>
      {hosts.map((h,i)=>{
        const id=h.profile.serverId,q=local[i],state=q?.data,active=registered.has(id);
        if((section==="host"&&id!==hostId)||(!plusActive&&!active))return null;
        const compatible=Boolean(state?.configured&&state.origin===client?.origin&&state.serverId===id);
        const conflict=Boolean(state?.accountId&&state.accountId!==accountId);
        const linked=Boolean(active&&state?.accountId===accountId&&compatible);
        const canLink=plusActive&&compatible&&!conflict&&!linked&&Boolean(h.client);
        const rule=push.data?.hosts.find(rule=>rule.serverId===id);
        const contextReadable=Boolean(plusActive&&linked&&h.client&&q?.isSuccess&&!q.isFetching&&!q.isError);
        const contextConfirmed=contextReadable&&typeof state?.includeNotificationContext==="boolean";
        const contextLabel=L("プロジェクト名・Thread名を表示","Show project and thread names");
        const changeContext=(enabled:boolean)=>{
          if(!contextConfirmed||!h.client||!accountId||busy!==null)return;
          const api=h.client;
          const apply=()=>{if(alive.current)void perform(id,async()=>{
            const updated=await api.setCloudNotificationContext(accountId,enabled);
            if(updated.accountId!==accountId||updated.serverId!==id||updated.includeNotificationContext!==enabled)throw new Error("cloud_context_not_confirmed");
            await qc.invalidateQueries({queryKey:[...queryScope,"link",id,h.epoch]});
          });};
          if(!enabled){apply();return;}
          Alert.alert(contextLabel,L("プロジェクト・Thread・Automationの名称をクラウドに共有し、通知履歴に30日間保存します。プッシュ通知の配信事業者にも渡り、ロック画面に表示されることがあります。名称に機密情報が含まれていないか確認してください。","Project, thread and Automation names will be shared with the cloud, retained in notification history for 30 days, and passed to push delivery providers. They may appear on your lock screen. Check whether names contain sensitive information."),[
            {text:L("キャンセル","Cancel"),style:"cancel"},
            {text:L("有効にする","Enable"),onPress:apply}
          ]);
        };
        const configured=Boolean(state?.configured);
        const originMismatch=Boolean(configured&&client?.origin&&state?.origin!==client.origin);
        const serverMismatch=Boolean(configured&&state?.serverId&&state.serverId!==id);
        const hostMismatchDetail=state&&!compatible?
          !configured?L("Hostのクラウド通知が未設定です","Cloud notifications not configured on Host"):
          originMismatch?L(`Cloud環境が不一致（Host: ${state.origin??"未設定"}）`,`Cloud origin mismatch (Host: ${state.origin??"none"})`):
          serverMismatch?L("Host IDが一致しません","Host ID mismatch"):
          L("Hostの設定を確認してください","Check Host settings"):
          L("Hostの設定を確認してください","Check Host settings");
        const status=!plusActive?L("登録済み・契約停止中","Registered · Subscription inactive"):linked?L("通知有効","Notifications enabled"):active?L("登録済み・Host未確認","Registered · Host unconfirmed"):
          conflict?L("別のアカウントに登録済み","Linked to another account"):q?.isLoading?L("確認中","Checking"):
          !h.client?L("Host未接続","Host offline"):compatible?L("未登録","Not linked"):hostMismatchDetail;
        if(section==="hosts"){
          const contextStatus=contextConfirmed?(state?.includeNotificationContext?L("名称表示ON","Names shown"):L("名称表示OFF","Names hidden")):
            contextReadable?L("Hostの更新が必要","Update Host for names"):
            plusActive&&active?L("名称設定未確認","Name setting unconfirmed"):null;
          return <SettingRow key={id} label={h.profile.displayName} detail={contextStatus?`${status} · ${contextStatus}`:status} onPress={()=>open("host",id)} disabled={busy!==null}/>;
        }
        return <View key={id} style={{gap:6,paddingVertical:8,borderBottomWidth:StyleSheet.hairlineWidth,borderColor:colors.border.subtle}}>
          <View style={styles.row}>
            <View style={{flex:1,gap:4}}>
              <Text style={{fontSize:15,fontWeight:"600",color:colors.fg.primary}}>{h.profile.displayName}</Text>
              <Text style={{fontSize:12,color:colors.fg.secondary}}>{status}</Text>
            </View>
            {linked?<CheckCircle2 size={20} color={colors.status.success}/>:null}
          </View>
          <View style={{flexDirection:"row",gap:16,flexWrap:"wrap"}}>
            {canLink&&state?<Pressable accessibilityRole="button" disabled={busy!==null} onPress={()=>link(h,state)} style={styles.action}>
              <Text style={{color:colors.accent.text,fontWeight:"600"}}>{active?L("再登録","Reconnect"):L("通知を有効にする","Enable notifications")}</Text>
            </Pressable>:null}
            {plusActive&&conflict&&state?.accountId?<Pressable accessibilityRole="button" disabled={busy!==null} onPress={()=>detachPrevious(h,state.accountId!)} style={styles.action}>
              <Text style={{color:colors.accent.text}}>{L("以前の連携を解除","Remove previous link")}</Text>
            </Pressable>:null}
            {active?<Pressable accessibilityRole="button" disabled={busy!==null} onPress={()=>unlink(id,h)} style={styles.action}>
              <Text style={{color:colors.status.danger}}>{L("登録解除","Remove")}</Text>
            </Pressable>:null}
            {!active&&plusActive&&q?.isError&&h.client?<Pressable accessibilityRole="button" disabled={busy!==null} onPress={()=>void q.refetch()} style={styles.action}>
              <Text style={{color:colors.accent.text}}>{L("再確認","Retry")}</Text>
            </Pressable>:null}
          </View>
          {plusActive&&active?<View style={{gap:6,paddingTop:12}}>
            <Text style={[styles.section,{color:colors.fg.primary}]}>{L("通知の表示内容","Notification details")}</Text>
            {contextConfirmed?<View style={styles.row}>
              <Text style={{flex:1,color:colors.fg.primary,fontSize:14}}>{contextLabel}</Text>
              <ThemedSwitch accessibilityLabel={contextLabel} value={state?.includeNotificationContext===true} disabled={busy!==null} onValueChange={changeContext}/>
            </View>:<Text style={{fontSize:13,color:colors.fg.secondary}}>{q?.isFetching?L("Hostの設定を確認中…","Checking Host settings…"):contextReadable?L("Hostの更新が必要です。","Update the Host to use this option."):L("Hostに接続して設定を確認してください。","Reconnect to the Host to check this setting.")}</Text>}
            {!contextConfirmed&&h.client&&q?.isError?<Pressable accessibilityRole="button" disabled={busy!==null} onPress={()=>void q.refetch()} style={styles.action}><Text style={{color:colors.accent.text}}>{L("再確認","Retry")}</Text></Pressable>:null}
            <Text style={{fontSize:12,lineHeight:18,color:colors.fg.secondary}}>{L("ONにするとProject・Thread・Automationの名称を新しいPush通知に表示します。","When on, project, thread, and automation names are shared with the cloud for new notifications.")}</Text>
          </View>:null}
          {plusActive&&active&&rule?<View style={{gap:4,paddingTop:12}}>
            <Text style={[styles.section,{color:colors.fg.primary}]}>{L("受け取るプッシュ通知","Push notification types")}</Text>
            <Text style={{fontSize:12,lineHeight:18,color:colors.fg.secondary}}>{L("通知履歴にはすべてのイベントが残ります。","All events remain in notification history.")}</Text>
            {CLOUD_EVENT_TYPES.map(type=><View key={type} style={styles.row}>
              <Text style={{flex:1,color:colors.fg.primary,fontSize:14}}>{eventLabels[type]}</Text>
              <ThemedSwitch accessibilityLabel={eventLabels[type]} value={rule.eventTypes.includes(type)} disabled={busy!==null}
                onValueChange={enabled=>void perform(id,async()=>{
                  if(!client)return;
                  const next=CLOUD_EVENT_TYPES.filter(value=>value===type?enabled:rule.eventTypes.includes(value));
                  await client.setPushRule(id,next);
                  await qc.invalidateQueries({queryKey:[...queryScope,"push-settings"]});
                })}/>
            </View>)}
          </View>:null}
        </View>;
      })}
      {cloud.data.filter(h=>!hosts.some(local=>local.profile.serverId===h.serverId)&&(section!=="host"||h.serverId===hostId)).map(h=>section==="hosts"?<SettingRow key={h.serverId} label={L("未ペアリングのHost","Unpaired Host")+" · "+h.serverId.slice(-8)} onPress={()=>open("host",h.serverId)} disabled={busy!==null}/>:<View key={h.serverId} style={styles.row}>
        <Text style={{flex:1,color:colors.fg.secondary}}>{L("未ペアリングのHost","Unpaired Host")} · {h.serverId.slice(-8)}</Text>
        <Pressable accessibilityRole="button" disabled={busy!==null} onPress={()=>unlink(h.serverId)} style={styles.action}><Text style={{color:colors.status.danger}}>{L("登録解除","Remove")}</Text></Pressable>
      </View>)}
      {section==="hosts"&&!(plusActive?hosts.length:0)&&!cloud.data.length?<Text style={{color:colors.fg.secondary,lineHeight:21}}>{L("通知対象のHostはありません。","No notification Hosts yet.")}</Text>:null}
      {section==="host"&&!hosts.some(h=>h.profile.serverId===hostId&&(plusActive||registered.has(h.profile.serverId)))&&!registered.has(hostId??"")?<Text style={{color:colors.fg.secondary}}>{L("このHostは利用できません。","This Host is unavailable.")}</Text>:null}
    </>:null}

    </>:null}
    {section==="devices"?<>
    {push.isError?<Pressable accessibilityRole="button" onPress={()=>void push.refetch()} style={styles.action}><Text style={{color:colors.accent.text}}>{L("登録端末を再取得","Retry loading devices")}</Text></Pressable>:null}
    {push.data?.devices.length?<View style={{gap:6}}>
      {push.data.devices.map(device=><View key={device.installationId} style={styles.row}>
        <Text style={{flex:1,color:colors.fg.primary}}>{device.platform==="ios"?"iOS":"Android"} · {device.installationId===client?.installationId?L("この端末","This device"):device.installationId.slice(-8)}</Text>
        <Pressable accessibilityRole="button" disabled={busy!==null} style={styles.action} onPress={()=>Alert.alert(L("端末の登録解除","Remove device"),
          L("この端末へのPush通知を停止します。","Stop push notifications to this device."),[
            {text:L("キャンセル","Cancel"),style:"cancel"},
            {text:L("解除","Remove"),style:"destructive",onPress:()=>void perform("device",async()=>{
              if(!client)return;
              if(device.installationId===client.installationId)await disableManagedPush(client);
              else await client.removePushDevice(device.installationId);
              await qc.invalidateQueries({queryKey:[...queryScope,"push-settings"]});
            })}
          ])}>
          <Text style={{color:colors.status.danger}}>{L("解除","Remove")}</Text>
        </Pressable>
      </View>)}
    </View>:push.isSuccess?<Text style={{color:colors.fg.secondary}}>{L("登録されている端末はありません。","No registered devices.")}</Text>:null}

    </>:null}
    {section==="account"?<>
    <Text style={[styles.section,{color:colors.fg.primary}]}>{L("ログイン方法","Sign-in methods")}</Text>
    <Text style={{color:colors.fg.secondary,fontSize:13}}>{providers.map(p=>p==="google"?"Google":p==="apple"?"Apple":L("メール","Email")).join(" / ")}</Text>
    {!providers.includes("google")?<Pressable accessibilityRole="button" disabled={busy!==null} onPress={()=>linkMethod("google")} style={styles.action}><Text style={{color:colors.accent.text}}>{L("Googleを追加","Link Google")}</Text></Pressable>:null}
    {appleEnabled&&!providers.includes("apple")?<Pressable accessibilityRole="button" disabled={busy!==null} onPress={()=>linkMethod("apple")} style={styles.action}><Text style={{color:colors.accent.text}}>{L("Appleを追加","Link Apple")}</Text></Pressable>:null}
    <Pressable accessibilityRole="button" disabled={busy!==null} onPress={()=>exit(false)} style={styles.action}><Text style={{color:colors.fg.primary,fontSize:15}}>{L("ログアウト","Sign out")}</Text></Pressable>
    <Pressable accessibilityRole="button" disabled={busy!==null} onPress={()=>exit(true)} style={styles.action}><Text style={{color:colors.status.danger,fontSize:15}}>{L("アカウントを削除","Delete account")}</Text></Pressable>
    {askPassword?<PasswordConfirm busy={busy!==null} onConfirm={password=>void finish(true,password)}/>:null}

    </>:null}
  </ScrollView><LoadingOverlay visible={busy!==null||subscriptionLoading||((section==="hosts"||section==="host")&&cloud.isLoading)||(section==="devices"&&push.isLoading)}/></View>;
}

// Drawn over the content so that showing it never moves anything.
function LoadingOverlay({visible}:{visible:boolean}){
  const {theme:{colors,radius}}=useTheme();
  return visible?<View pointerEvents="none" style={styles.overlay}>
    <View style={{padding:16,borderRadius:radius.md,borderWidth:StyleSheet.hairlineWidth,borderColor:colors.border.default,backgroundColor:colors.bg.canvas}}>
      <ActivityIndicator color={colors.fg.secondary}/>
    </View>
  </View>:null;
}

function SettingRow({label,detail,onPress,disabled}:{label:string;detail?:string;onPress:()=>void;disabled?:boolean}){
  const {theme:{colors}}=useTheme();
  return <Pressable accessibilityRole="button" disabled={disabled} onPress={onPress} style={({pressed})=>[styles.row,{minHeight:52,paddingVertical:8,borderBottomWidth:StyleSheet.hairlineWidth,borderBottomColor:colors.border.subtle,backgroundColor:pressed?colors.bg.pressed:colors.bg.canvas,opacity:disabled?0.5:1}]}>
    <View style={{flex:1,minWidth:0,gap:3}}>
      <Text style={{fontSize:15,color:colors.fg.primary}}>{label}</Text>
      {detail?<Text style={{fontSize:12,color:colors.fg.secondary}}>{detail}</Text>:null}
    </View>
    <ChevronRight size={18} color={colors.fg.muted}/>
  </Pressable>;
}

const styles=StyleSheet.create({fill:{flex:1},overlay:{...StyleSheet.absoluteFill,alignItems:"center",justifyContent:"center"},
  header:{height:48,flexDirection:"row",alignItems:"center"},back:{width:48,height:44,justifyContent:"center",alignItems:"center"},
  content:{width:"100%",maxWidth:560,alignSelf:"center",padding:16,paddingBottom:32,gap:12},
  primary:{minHeight:48,justifyContent:"center",alignItems:"center"},action:{minHeight:44,justifyContent:"center"},
  section:{marginTop:12,fontSize:15,fontWeight:"700"},row:{flexDirection:"row",gap:10,alignItems:"center",minHeight:44}
});
