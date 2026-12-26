import { BackendIcon } from "../../components/BackendIcon";
import React,{useEffect,useRef,useState} from "react";
import {ActivityIndicator,Alert,Pressable,RefreshControl,SectionList,StyleSheet,Text,View} from "react-native";
import {useSafeAreaInsets} from "react-native-safe-area-context";
import {useRouter,useLocalSearchParams} from "expo-router";
import {useInfiniteQuery,useQueryClient} from "@tanstack/react-query";
import {ArrowLeft,Bell,CheckCircle2,CircleHelp,Settings,XCircle} from "lucide-react-native";
import {ConnectSettingsScreen} from "./ConnectSettingsScreen";
import {resolveNotificationRoute} from "./pushNavigation";
import {dismissReadNotifications} from "./dismissRead";
import {isCloudAccessDenied,notificationTargetKind,notificationContextLabel,type CloudNotification,type CloudNotificationsClient,type InboxFilter} from "@nexus/client/cloudNotifications";
import {type ScheduledRun,type TaskExecution,type BackendKind} from "@nexus/client/types";
import {useCloudAccount} from "../../state/cloudAccount";
import {useAuth} from "../../state/authStore";
import {useScreenActive} from "../../state/screenActivity";
import {useI18n} from "../../i18n/I18nProvider";
import {useTheme} from "../../theme";
import {activityDay} from "@nexus/client/homeActivity";
import {conversationRouteParams} from "../../utils/conversationNavigation";
import {ScheduledRunsSheet} from "../tabs/ScheduledRunsSheet";
import {TaskExecutionSheet} from "../tabs/TaskExecutionSheet";

const backendNames:Record<string,string>={codex:"Codex",claude:"Claude",opencode:"OpenCode",antigravity:"Antigravity"};
type Detail={serverId:string;deviceId:string;epoch:number}&({kind:"automation";run:ScheduledRun}|{kind:"task";task:TaskExecution});

export function NotificationsScreen({embedded=false}:{embedded?:boolean}={}){
  const {client,plusActive,queryScope,accountId}=useCloudAccount();
  const {theme:{colors}}=useTheme();
  const {locale}=useI18n();
  const router=useRouter(),insets=useSafeAreaInsets();
  const params=useLocalSearchParams<{notificationId?:string}>();
  const candidate=Number(params.notificationId);
  const selectedId=Number.isSafeInteger(candidate)&&candidate>0?candidate:null;
  const L=(ja:string,en:string)=>locale==="ja"?ja:en;
  if(!client||!plusActive)return <ConnectSettingsScreen embedded={embedded}/>;
  return <View style={{flex:1,backgroundColor:colors.bg.canvas,paddingTop:embedded?0:insets.top,paddingBottom:embedded?insets.bottom:0}}>
    <View style={[styles.header,{borderColor:colors.border.subtle}]}>
      <Pressable onPress={()=>{if(router.canGoBack())router.back();else router.replace("/(tabs)");}} accessibilityRole="button" accessibilityLabel={L("戻る","Back")} style={styles.iconButton}>
        <ArrowLeft size={22} color={colors.fg.primary}/>
      </Pressable>
      <Text accessibilityRole="header" style={{flex:1,color:colors.fg.primary,fontSize:19,fontWeight:"700"}}>{L("通知","Notifications")}</Text>
      <Pressable onPress={()=>router.push("/connect")} accessibilityRole="button" accessibilityLabel={L("通知設定","Notification settings")} style={styles.iconButton}>
        <Settings size={21} color={colors.fg.primary}/>
      </Pressable>
    </View>
    <Inbox key={JSON.stringify(queryScope)} client={client} accountId={accountId} scope={queryScope} selectedId={selectedId}/>
  </View>;
}

function Inbox({client,accountId,scope,selectedId}:{client:CloudNotificationsClient;accountId:string|null;scope:readonly unknown[];selectedId:number|null}){
  const {theme:{colors,radius}}=useTheme();
  const {locale}=useI18n();
  const L=(ja:string,en:string)=>locale==="ja"?ja:en;
  const {hosts}=useAuth();
  const router=useRouter();
  const screenActive=useScreenActive();
  const queryClient=useQueryClient();
  const [filter,setFilter]=useState<InboxFilter>("all");
  const [working,setWorking]=useState(false);
  const [pullRefreshing,setPullRefreshing]=useState(false);
  const pullLock=useRef(false);
  const [actionError,setActionError]=useState(false);
  const [detail,setDetail]=useState<Detail|null>(null);
  const lock=useRef(false);
  const alive=useRef(true);
  const request=useRef<AbortController|null>(null);
  useEffect(()=>{alive.current=true;return()=>{alive.current=false;request.current?.abort();};},[]);
  const page=useInfiniteQuery({
    queryKey:[...scope,"inbox",filter],
    queryFn:({signal,pageParam})=>client.getInbox(filter,pageParam,signal),
    initialPageParam:null as number|null,
    getNextPageParam:last=>last.nextBefore??undefined,
    enabled:screenActive,staleTime:15_000,retry:false
  });
  const denied=isCloudAccessDenied(page.error);
  useEffect(()=>{if(denied)void queryClient.invalidateQueries({queryKey:[...scope,"me"]});},[denied,queryClient,scope]);
  const rows=Array.from(new Map((denied?[]:page.data?.pages.flatMap(p=>p.items)??[]).map(item=>[item.id,item])).values())
    .sort((a,b)=>b.id-a.id);
  const sections:{title:string;data:CloudNotification[]}[]=[];
  for(const item of rows){
    const title=activityDay(item.receivedAt);
    const last=sections.at(-1);
    if(last?.title===title)last.data.push(item);else sections.push({title,data:[item]});
  }
  const refresh=()=>{
    if(pullLock.current)return;
    pullLock.current=true;setPullRefreshing(true);
    void Promise.allSettled([page.refetch(),queryClient.invalidateQueries({queryKey:[...scope,"unread"]})]).finally(()=>{
      pullLock.current=false;if(alive.current)setPullRefreshing(false);
    });
  };
  const newest=rows[0]?.id;
  const unread=page.data?.pages[0]?.unreadCount??0;
  const setReadCount=async(count:number)=>{
    if(!alive.current)return;
    queryClient.setQueryData([...scope,"unread"],count);
    if(accountId)void dismissReadNotifications(client,accountId);
    await queryClient.invalidateQueries({queryKey:[...scope,"inbox"]});
    void queryClient.invalidateQueries({queryKey:[...scope,"unread"]});
  };
  const execute=async(action:()=>Promise<void>)=>{
    if(lock.current)return;
    lock.current=true;setWorking(true);setActionError(false);
    try{await action();}
    catch(error){if(alive.current){setActionError(true);if(isCloudAccessDenied(error)){void queryClient.invalidateQueries({queryKey:[...scope,"me"]});void queryClient.invalidateQueries({queryKey:[...scope,"inbox"]});}}}
    finally{lock.current=false;if(alive.current)setWorking(false);}
  };
  const openConversation=(serverId:string,id:string,anchorMessageId?:number)=>{
    if(!alive.current)return;
    setDetail(null);
    router.push({pathname:"/conversation/[id]",params:conversationRouteParams({serverId,conversationId:id,anchorMessageId})});
  };
  const open=async(item:CloudNotification)=>{
    if(item.readAt===null)await setReadCount(await client.markRead(item.id));
    if(!alive.current)return;
    const target=notificationTargetKind(item.eventType);
    if(target==="inbox")return;
    const host=hosts.find(h=>h.profile.serverId===item.serverId);
    if(!host?.client){
      Alert.alert(L("ホストが利用できません","Host unavailable"),L("履歴は引き続き確認できます。対象のホストに接続してください。","The notification remains in your inbox. Pair or reconnect to its Host."));
      return;
    }
    if(target==="thread"){
      const decision=await resolveNotificationRoute(queryClient,hosts,item);
      if(!alive.current)return;
      if(decision.kind==="bot"){
        router.navigate({pathname:"/(tabs)/bots",params:{serverId:decision.serverId,botId:decision.botId}});
      }else if(decision.kind==="thread"){
        openConversation(decision.serverId,decision.conversationId);
      }
      return;
    }
    const controller=new AbortController();
    request.current=controller;
    const identity={serverId:host.profile.serverId,deviceId:host.profile.deviceId,epoch:host.epoch};
    try{
      const next:Detail=target==="task"?
        {...identity,kind:"task",task:await host.client.getTaskExecution(item.targetId,controller.signal)}:
        {...identity,kind:"automation",run:await host.client.getScheduledRun(item.targetId,controller.signal)};
      if(alive.current&&!controller.signal.aborted)setDetail(next);
    }catch{
      if(alive.current&&!controller.signal.aborted)Alert.alert(L("実行の詳細を取得できません","Execution unavailable"),
        L("ホストへの接続と実行履歴を確認してください。","Reconnect to the Host or check whether the run is still retained."));
    }finally{if(request.current===controller)request.current=null;}
  };
  const handledSelection=useRef<number|null>(null);
  useEffect(()=>{
    if(selectedId===null||handledSelection.current===selectedId||working||!screenActive)return;
    handledSelection.current=selectedId;
    router.setParams({notificationId:undefined});
    void execute(async()=>open(await client.getNotification(selectedId)));
  },[selectedId,working,screenActive]);
  const labels:Record<CloudNotification["eventType"],string>={
    "approval.requested":L("承認が必要です","Approval required"),
    "question.requested":L("回答が必要です","Question pending"),
    "turn.completed":L("応答が完了しました","Turn completed"),
    "turn.failed":L("応答に失敗しました","Turn failed"),
    "automation.completed":L("Automationが完了しました","Automation completed"),
    "automation.failed":L("Automationに失敗しました","Automation failed"),
    "task.completed":L("Taskが完了しました","Task completed"),
    "task.failed":L("Taskに失敗しました","Task failed"),
    "turn.interrupted":L("応答が中断されました","Turn interrupted"),
    "queue.paused":L("送信待ちの指示が止まっています","Queued messages are paused"),
    "goal.completed":L("Goalが完了しました","Goal completed"),
    "goal.stopped":L("Goalが停止しました","Goal stopped"),
    "automation.stopped":L("Automationが停止しました","Automation stopped"),
    "host.started":L("ホストが起動しました","Host started"),
    "host.restart_completed":L("ホストの再起動が完了しました","Host restart completed"),
    "host.restart_failed":L("ホストの再起動に失敗しました","Host restart failed"),
    "host.update_completed":L("ホストの更新が完了しました","Host update completed"),
    "host.update_failed":L("ホストの更新に失敗しました","Host update failed"),
    "backend.unavailable":L("バックエンドが利用できません","Backend unavailable"),
    "usage.low":L("利用上限が近づいています","Usage limit is near"),
    "usage.exhausted":L("利用上限に達しました","Usage limit reached"),
    "usage.recovered":L("利用上限が回復しました","Usage limit recovered")
  };
  const detailHost=detail&&hosts.find(h=>h.profile.serverId===detail.serverId&&h.profile.deviceId===detail.deviceId&&h.epoch===detail.epoch);
  return <>
    <View style={[styles.toolbar,{borderColor:colors.border.subtle}]}>
      <View style={{flexDirection:"row",gap:4}}>
        {(["all","unread"] as const).map(value=><Pressable key={value} accessibilityRole="button"
          accessibilityState={{selected:filter===value}} onPress={()=>{setFilter(value);setActionError(false);}}
          style={[styles.filter,{borderRadius:radius.pill,backgroundColor:filter===value?colors.accent.soft:colors.bg.canvas}]}>
          <Text style={{fontSize:13,fontWeight:filter===value?"600":"400",color:filter===value?colors.accent.text:colors.fg.secondary}}>
            {value==="all"?L("すべて","All"):L("未読","Unread")}
          </Text>
        </Pressable>)}
      </View>
      <Pressable accessibilityRole="button" disabled={working||page.isError||!newest||unread===0}
        onPress={()=>void execute(async()=>{if(newest)await setReadCount(await client.markAllRead(newest));})}
        style={{minHeight:44,justifyContent:"center",paddingHorizontal:6,opacity:working||page.isError||!newest||unread===0?0.45:1}}>
        <Text style={{fontSize:13,fontWeight:"600",color:colors.accent.text}}>{L("すべて既読","Mark all read")}</Text>
      </Pressable>

    </View>
    {page.isError&&rows.length>0?<Text accessibilityLiveRegion="polite" style={{color:colors.status.attention,paddingHorizontal:16,paddingTop:8,fontSize:12}}>{L("取得できませんでした。最終取得値を表示中です。下に引いて再試行。","Refresh failed. Showing last known notifications. Pull down to retry.")}</Text>:null}
    {actionError?<Text style={{color:colors.status.danger,paddingHorizontal:16,paddingTop:8,fontSize:13}}>
      {L("通知の更新を確認できませんでした。再試行してください。","Could not confirm the update. Please retry.")}
    </Text>:null}

    <SectionList sections={sections} keyExtractor={item=>String(item.id)}
      stickySectionHeadersEnabled={false}
      maintainVisibleContentPosition={{minIndexForVisible:0}}
      refreshControl={<RefreshControl refreshing={pullRefreshing}
        onRefresh={refresh} tintColor={colors.fg.secondary}/>}

      renderSectionHeader={({section})=><Text style={{color:colors.fg.muted,fontSize:12,fontWeight:"600",paddingHorizontal:16,paddingVertical:9}}>{section.title}</Text>}
      renderItem={({item})=>{
        const host=hosts.find(h=>h.profile.serverId===item.serverId);
        const pending=/\.(requested|interrupted|stopped|paused|low)$/.test(item.eventType);
        const failed=/[._](failed|exhausted|unavailable)$/.test(item.eventType);
        const backend=/^(backend|usage)\./.test(item.eventType)?backendNames[item.targetId]:undefined;
        const Icon=pending?CircleHelp:failed?XCircle:CheckCircle2;
        const color=pending?colors.status.attention:failed?colors.status.danger:colors.status.success;
        const time=new Date(item.receivedAt).toLocaleTimeString([], {hour:"2-digit",minute:"2-digit"});
        const context=notificationContextLabel(item.context)||backend||"";
        const hostLabel=host?.profile.displayName??L("未登録のホスト","Unpaired Host");
        return <Pressable accessibilityRole="button" accessibilityLabel={[labels[item.eventType],context,hostLabel,item.readAt===null?L("未読","Unread"):""].filter(Boolean).join(", ")}
          disabled={working} onPress={()=>void execute(()=>open(item))}
          style={({pressed})=>[styles.row,{borderColor:colors.border.subtle,backgroundColor:pressed?colors.bg.pressed:item.readAt===null?colors.bg.subtle:colors.bg.canvas}]}>
          <Icon size={21} color={color}/>
          <View style={{flex:1,minWidth:0,gap:4}}>
            <Text style={{fontSize:15,fontWeight:item.readAt===null?"600":"400",color:colors.fg.primary}}>{labels[item.eventType]}</Text>
            {context?<View style={{flexDirection:"row",alignItems:"center",gap:6}}>
              {backend&&context===backend?<BackendIcon backend={item.targetId as BackendKind} size={14} decorative/>:null}
              <Text numberOfLines={2} style={{flexShrink:1,fontSize:13,lineHeight:19,color:colors.fg.primary}}>{context}</Text>
            </View>:null}
            <Text numberOfLines={1} style={{fontSize:12,color:colors.fg.secondary}}>
              {hostLabel}
            </Text>
          </View>
          <View style={{alignItems:"flex-end",gap:5}}>
            <Text style={{fontSize:11,color:colors.fg.muted}}>{time}</Text>
            {item.readAt===null?<View style={{width:7,height:7,borderRadius:4,backgroundColor:colors.accent.solid}}/>:null}
          </View>
        </Pressable>;
      }}
      ListEmptyComponent={page.isLoading?<ActivityIndicator style={{padding:28}} color={colors.fg.secondary}/>:
        page.isError?<Pressable accessibilityRole="button" onPress={()=>void page.refetch()} style={{padding:16}}><Text style={{color:colors.status.danger}}>{L("通知を取得できません。タップして再試行。","Notifications unavailable. Tap to retry.")}</Text></Pressable>:
        page.isSuccess?<View style={styles.empty}><Bell size={28} color={colors.fg.muted}/>
          <Text style={{color:colors.fg.primary,fontSize:16,fontWeight:"600"}}>{filter==="unread"?L("未読の通知はありません","No unread notifications"):L("通知はありません","No notifications yet")}</Text>
          {filter==="all"?<>
            <Text style={{color:colors.fg.secondary,textAlign:"center",lineHeight:20,paddingHorizontal:20}}>{L("まだHostの通知を有効にしていない場合は、通知設定から登録してください。","If you have not enabled notifications for a Host, link it in notification settings.")}</Text>
            <Pressable accessibilityRole="button" onPress={()=>router.push({pathname:"/connect/[section]",params:{section:"hosts"}})} style={{minHeight:48,justifyContent:"center",paddingHorizontal:12}}>
              <Text style={{color:colors.accent.text,fontWeight:"600"}}>{L("Hostごとの通知設定","Host notifications")}</Text>
            </Pressable>
          </>:null}
        </View>:undefined}
      ListFooterComponent={page.hasNextPage?<Pressable onPress={()=>void page.fetchNextPage()} disabled={page.isFetching}
        accessibilityRole="button" style={{padding:16,alignItems:"center"}}>
        <Text style={{color:colors.accent.text}}>{page.isFetchingNextPage?L("読み込み中","Loading…"):L("さらに読み込む","Load older notifications")}</Text>
      </Pressable>:undefined}
      contentContainerStyle={{paddingBottom:20}}
    />
    {detail&&detailHost?.client&&detail.kind==="automation"?<ScheduledRunsSheet key={detail.run.id}
      client={detailHost.client} serverId={detail.serverId} deviceId={detail.deviceId} hostName={detailHost.profile.displayName}
      jobId={detail.run.jobId} initialRun={detail.run} onClose={()=>setDetail(null)}
      onOpenConversation={(id,anchor)=>openConversation(detail.serverId,id,anchor)}
      onOpenTask={task=>setDetail({...detail,kind:"task",task})}/>:null}
    {detail&&detailHost?.client&&detail.kind==="task"?<TaskExecutionSheet key={detail.task.id}
      client={detailHost.client} serverId={detail.serverId} deviceId={detail.deviceId} hostName={detailHost.profile.displayName}
      task={detail.task} onClose={()=>setDetail(null)} onOpenConversation={(id,anchor)=>openConversation(detail.serverId,id,anchor)}/>:null}
  </>;
}

const styles=StyleSheet.create({
  header:{height:48,flexDirection:"row",alignItems:"center",borderBottomWidth:StyleSheet.hairlineWidth,paddingRight:12},
  iconButton:{width:48,height:44,justifyContent:"center",alignItems:"center"},
  toolbar:{flexDirection:"row",alignItems:"center",justifyContent:"space-between",paddingHorizontal:12,borderBottomWidth:StyleSheet.hairlineWidth},
  filter:{minHeight:36,paddingHorizontal:16,alignItems:"center",justifyContent:"center"},
  row:{minHeight:66,flexDirection:"row",alignItems:"center",gap:12,paddingVertical:12,paddingHorizontal:16,borderBottomWidth:StyleSheet.hairlineWidth},
  empty:{paddingVertical:44,paddingHorizontal:24,alignItems:"center",gap:12}
});
