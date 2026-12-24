import React,{useState} from "react";
import {Alert,Pressable,SectionList,StyleSheet,Text,View} from "react-native";
import {ArrowUpRight,Bot,Check,ChevronRight,Clock,ListFilter,RefreshCw,Terminal} from "lucide-react-native";
import {useTheme} from "../../theme";
import {activityDay,buildActivityTimeline,type ActivityCategory,type ActivityHost,type ActivityItem,type ActivityObservation} from "@nexus/client/homeActivity";
import {executionDate} from "@nexus/client/scheduledRuns";
import type {ConversationTarget} from "../../utils/conversationNavigation";
import {activityTarget,type ThreadSections} from "../../utils/threadActivity";
import {replyReadSnapshot,threadAttentionReason,type ThreadActivity} from "@nexus/client/threadActivity";
import type {NavigationConversation} from "@nexus/client/types";
import {ScreenTabs} from "../../components/ScreenTabs";
import {RetainedPane} from "../../components/RetainedPane";
import {conversationDisplayName} from "../../utils/conversationName";
import {useI18n} from "../../i18n/I18nProvider";
import {BottomSheetModal} from "../../components/BottomSheetModal";

const filters:[ActivityCategory|"all",string][]=[["all","All"],["system","System"],["task","Tasks"],["subagent","Subagents"],["scheduled","Automation"]];
export type ActivitySubview="attention"|"unread"|"running"|"history";
type ListItem={kind:"thread";thread:NavigationConversation;activity:ThreadActivity}|{kind:"activity";item:ActivityItem;active:boolean};
type ActivitySection={title:string;data:ListItem[];observation?:ActivityObservation};
type Props={
  subview:ActivitySubview;
  onSubview:(value:ActivitySubview)=>void;
  onMarkRepliesRead?:(snapshot:ReadonlyMap<string,number>)=>Promise<void>;
  threadStatus:ActivityObservation;
  hosts:ActivityHost[];
  threads:ThreadSections|null;
  refreshing:boolean;
  historyStatus:ActivityObservation;
  hasMore:boolean;
  canLoadMore:boolean;
  loadingMore:boolean;
  onRefresh:()=>void;
  onLoadMore:()=>void;
  onManage:(host:{serverId:string;deviceId:string})=>void;
  onInspect:(item:ActivityItem)=>void;
  onThread:(target:ConversationTarget)=>void;
};
export function ActivityOverview({hosts,threads,threadStatus,subview,onSubview,onMarkRepliesRead,refreshing,historyStatus,hasMore,canLoadMore,loadingMore,onRefresh,onLoadMore,onManage,onInspect,onThread}:Props){
  const {theme:{colors,radius}}=useTheme();
  const {locale,t}=useI18n();
  const L=(ja:string,en:string)=>locale==="ja"?ja:en;
  const [visited,setVisited]=useState<Set<ActivitySubview>>(()=>new Set([subview]));
  const [filter,setFilter]=useState<ActivityCategory|"all">("all");
  const [showFilters,setShowFilters]=useState(false);
  const [selectedEvent,setSelectedEvent]=useState<string|null>(null);
  const {running,history}=buildActivityTimeline(hosts);
  const detail=history.find(item=>item.key===selectedEvent&&item.kind==="event");
  const sections:{title:string;data:ActivityItem[]}[]=[];
  for(const item of history){
    if(filter!=="all"&&item.category!==filter)continue;
    const title=activityDay(item.at);
    const last=sections.at(-1);
    if(last?.title===title)last.data.push(item);else sections.push({title,data:[item]});
  }
  const statusColor=(status:string)=>/failed|error/i.test(status)?colors.status.danger:
    /interrupted|unconfirmed|unreachable|awaiting|last seen/i.test(status)?colors.status.attention:
    /completed|succeeded|changes applied|^online$/i.test(status)?colors.status.success:
    /running|waiting|requested|restarting|updating|building|queued|preparing|dispatching/i.test(status)?colors.status.running:colors.fg.secondary;
  const label=(status:string)=>status==="succeeded"?"Completed":status.charAt(0).toUpperCase()+status.slice(1);
  const hostFor=(item:ActivityItem)=>hosts.find(h=>h.serverId===item.serverId&&h.deviceId===item.deviceId);
  const row=(item:ActivityItem,active=false)=>{
    const Icon=item.category==="system"?RefreshCw:item.category==="subagent"?Bot:item.category==="scheduled"?Clock:Terminal;
    const host=hostFor(item);
    const conversationId=item.kind==="execution"?item.execution.conversationId:item.kind==="event"?item.event.conversationId:null;
    const anchorMessageId=item.kind==="execution"?item.execution.anchorMessageId:null;
    const thread=()=>{if(conversationId)onThread({serverId:item.serverId,conversationId,...(anchorMessageId!=null?{anchorMessageId}:{})});};
    const inspect=Boolean(host?.paired&&(item.kind==="execution"||item.kind==="maintenance"||(item.kind==="event"&&item.category==="system")));
    const time=executionDate(item.at)?.toLocaleTimeString(undefined,{hour:"2-digit",minute:"2-digit"});
    const body=<>
      <Icon size={18} color={statusColor(item.status)}/>
      <View style={{flex:1,minWidth:0,gap:4}}>
        <View style={{flexDirection:"row",alignItems:"baseline",gap:10}}>
          <Text numberOfLines={2} style={{flex:1,color:colors.fg.primary,fontSize:14,fontWeight:"600"}}>{item.title}</Text>
          {!active&&time?<Text style={{color:colors.fg.muted,fontSize:12,fontVariant:["tabular-nums"]}}>{time}</Text>:null}
        </View>
        <Text style={{color:statusColor(item.status),fontSize:12}}>{label(item.status)}{hosts.length>1?" · "+item.hostName:""}</Text>
        {item.kind==="event"&&item.event.detail?<Text numberOfLines={3} style={{color:colors.fg.secondary,fontSize:12}}>{item.event.detail}</Text>:null}
      </View>
    </>;
    return <View key={item.key} style={[styles.row,{borderColor:colors.border.subtle}]}>
      {inspect||conversationId?<Pressable accessibilityRole="button" accessibilityLabel={(inspect?"Inspect ":"Open Thread: ")+item.title}
        onPress={()=>inspect?(item.kind==="event"?setSelectedEvent(item.key):onInspect(item)):thread()} style={styles.item}>{body}<ChevronRight size={16} color={colors.fg.muted}/></Pressable>
        :<View style={styles.item}>{body}</View>}
      {inspect&&conversationId?<Pressable accessibilityRole="button" accessibilityLabel="Open execution Thread" onPress={thread} style={styles.iconButton}><ArrowUpRight size={17} color={colors.accent.text}/></Pressable>:null}
    </View>;
  };
  const host=hosts[0];
  const [markingRead,setMarkingRead]=useState(false);
  const replies=subview==="unread"?replyReadSnapshot(threads?.unread??[]):null;
  const canMarkRead=Boolean(hosts.length===1&&host?.paired&&host.online&&threadStatus==="confirmed"&&onMarkRepliesRead&&!markingRead);
  async function markRead(){
    if(!canMarkRead||!replies?.size||!onMarkRepliesRead)return;
    setMarkingRead(true);
    try{await onMarkRepliesRead(replies);}
    catch{Alert.alert(L("既読を保存できませんでした","Could not save read status"),L("もう一度お試しください。","Please try again."));}
    finally{setMarkingRead(false);}
  }
  const threadRow=(thread:NavigationConversation,kind:ThreadActivity)=>{
    const reason=threadAttentionReason(thread);
    const action=reason==="approval"?L("承認内容を確認","Review approval"):reason==="question"?L("質問に答える","Answer question"):reason==="failed"?L("失敗を確認","View failure"):null;
    return <Pressable accessibilityRole="button" disabled={!host?.paired}
      onPress={()=>host&&onThread(activityTarget(host.serverId,thread))}
      style={({pressed})=>[styles.row,{borderColor:colors.border.subtle,paddingVertical:10,gap:10,backgroundColor:pressed?colors.bg.pressed:colors.bg.canvas}]}>
      <View style={{flex:1,minWidth:0,gap:3}}>
        <Text numberOfLines={2} style={{fontSize:14,fontWeight:"600",color:colors.fg.primary}}>{conversationDisplayName(thread,t("untitledConversation"))}</Text>
        {kind==="unread"&&thread.lastMessagePreview?<Text numberOfLines={2} style={{fontSize:13,color:colors.fg.secondary}}>{thread.lastMessagePreview}</Text>:null}
        {action||thread.project?.name?<Text numberOfLines={1} style={{fontSize:12,color:colors.fg.secondary}}>
          {action?<Text style={{color:reason==="failed"?colors.status.danger:colors.status.attention}}>{action}</Text>:null}
          {action&&thread.project?.name?" · ":""}{thread.project?.name??""}
        </Text>:null}
      </View>
      <ChevronRight size={16} color={colors.fg.muted}/>
    </Pressable>;
  };
  const tabs=[{id:"attention",label:L("要対応","Attention"),count:threadStatus==="confirmed"?threads?.attention.length??null:null},
    {id:"unread",label:L("新着","Replies"),count:threadStatus==="confirmed"?threads?.unread.length??null:null},
    {id:"running",label:L("実行中","Running"),count:threadStatus==="confirmed"&&host?.online?(threads?.running.length??0)+running.length:null},{id:"history",label:L("履歴","History")}] as const;
  const switchSubview=(next:ActivitySubview)=>{
    setVisited(previous=>previous.has(next)?previous:new Set([...previous,next]));
    onSubview(next);
  };
  const listSections=(view:ActivitySubview):ActivitySection[]=>{
    if(view==="history")return sections.map(section=>({title:section.title,data:section.data.map(item=>({kind:"activity",item,active:false}))}));
    const data=(threads?.[view]??[]).map(thread=>({kind:"thread" as const,thread,activity:view}));
    if(view==="running")return !host?[]:[
      {title:L("スレッド","Threads"),data,observation:threadStatus},
      {title:L("ホストの実行状況","Host operations"),data:running.map(item=>({kind:"activity",item,active:true})),
        observation:host.online?"confirmed":host.connecting?"checking":"unconfirmed"}
    ];
    return data.length?[{title:"",data}]:[];
  };
  const observationLabel=(status:ActivityObservation|undefined)=>status==="checking"?L("確認中","Checking…"):status==="unconfirmed"?L("未確認","Unconfirmed"):null;
  const emptyText=(view:ActivitySubview)=>{
    if(!host)return L("設定からホストを追加してください。","Pair a host in Settings.");
    if(view==="history")return historyStatus==="checking"?L("取得中","Loading…"):historyStatus==="unconfirmed"?L("履歴を確認できません。下に引いて再試行。","History unconfirmed. Pull to retry."):filter==="all"?L("履歴はありません","No activity recorded."):L("一致する履歴はありません","No matching activity.");
    if(threadStatus!=="confirmed")return threadStatus==="checking"?L("取得中","Loading…"):L("状態を確認できません。下に引いて再試行。","Status unconfirmed. Pull to retry.");
    return view==="attention"?L("要対応のスレッドはありません","No threads need attention"):view==="unread"?L("新着回答はありません","No new replies"):L("実行中の処理はありません","Nothing running");
  };
  return <View style={{flex:1}}>
    <ScreenTabs tabs={tabs} value={subview} onChange={switchSubview} compact/>
    {host&&replies?.size?<View style={[styles.toolbar,{borderColor:colors.border.subtle,gap:8}]}>
      <Text numberOfLines={1} style={{flex:1,fontSize:12,color:colors.fg.secondary}}>{hosts.length>1?host.name:""}</Text>
      <Pressable accessibilityRole="button" disabled={!canMarkRead} accessibilityState={{disabled:!canMarkRead,busy:markingRead}}
        accessibilityLabel={L(host.name+"の新着"+replies.size+"件をこの端末で既読にする","Mark "+replies.size+" replies from "+host.name+" as read on this device")}
        onPress={markRead} style={[styles.filterButton,{minHeight:48,flexShrink:1}]}>
        <Text style={{fontSize:13,fontWeight:"600",color:canMarkRead?colors.accent.text:colors.fg.muted}}>
          {markingRead?L("保存中…","Saving…"):L("全"+replies.size+"件を既読にする","Mark "+replies.size+" as read")}
        </Text>
      </Pressable>
    </View>:null}
    {subview==="history"?<View style={[styles.toolbar,{borderColor:colors.border.subtle}]}>
      <Text numberOfLines={1} style={{flex:1,fontSize:12,color:historyStatus==="unconfirmed"?colors.status.attention:colors.fg.secondary}}>{historyStatus==="unconfirmed"?L("履歴の一部は未確認","History unconfirmed"):""}</Text>
      <Pressable accessibilityRole="button" accessibilityLabel={L("履歴を絞り込む","Filter history")} onPress={()=>setShowFilters(true)} style={styles.filterButton}>
        <Text style={{fontSize:13,color:colors.fg.secondary}}>{filters.find(f=>f[0]===filter)?.[1]}</Text>
        <ListFilter size={17} color={filter==="all"?colors.fg.secondary:colors.accent.text}/>
      </Pressable>
    </View>:null}
    <View style={{flex:1,position:"relative"}}>
    {tabs.filter(item=>visited.has(item.id)||item.id===subview).map(({id})=><RetainedPane key={id} active={id===subview}>
      <SectionList<ListItem,ActivitySection> style={{flex:1,backgroundColor:colors.bg.canvas}} sections={listSections(id)}
        keyExtractor={item=>item.kind==="thread"?item.thread.conversationId:item.item.key}
        stickySectionHeadersEnabled={false} refreshing={id===subview&&refreshing} onRefresh={onRefresh}
        maintainVisibleContentPosition={{minIndexForVisible:0}}
        renderSectionHeader={({section})=>section.title?<Text style={[styles.date,{color:colors.fg.muted,backgroundColor:colors.bg.canvas}]}>{section.title}{section.data.length&&observationLabel(section.observation)?<Text style={{color:colors.status.attention}}>{" · "+observationLabel(section.observation)}</Text>:null}</Text>:null}
        renderItem={({item})=>item.kind==="thread"?threadRow(item.thread,item.activity):row(item.item,item.active)}
        renderSectionFooter={({section})=>id==="running"&&!section.data.length?<Text style={[styles.empty,{color:colors.fg.muted}]}>{observationLabel(section.observation)??L("実行中の処理なし","None running")}</Text>:null}
        ListEmptyComponent={id==="running"&&host?undefined:<Text style={[styles.empty,{color:colors.fg.muted}]}>{emptyText(id)}</Text>}
        ListFooterComponent={id==="history"&&hasMore?<Pressable accessibilityRole="button" disabled={loadingMore||!canLoadMore} accessibilityState={{disabled:loadingMore||!canLoadMore,busy:loadingMore}} onPress={onLoadMore} style={{alignItems:"center",minHeight:48,justifyContent:"center"}}>
          <Text style={{color:loadingMore||!canLoadMore?colors.fg.muted:colors.accent.text,fontSize:13}}>{loadingMore?L("取得中","Loading…"):L("過去の履歴を読み込む","Load older activity")}</Text>
        </Pressable>:<View style={{height:20}}/>}
      />
    </RetainedPane>)}
    </View>
    {showFilters?<BottomSheetModal visible title={L("履歴フィルター","History filter")} onClose={()=>setShowFilters(false)}>
      {filters.map(([key,name])=><Pressable key={key} accessibilityRole="radio" accessibilityState={{selected:filter===key}} onPress={()=>{setFilter(key);setShowFilters(false);}} style={[styles.item,{borderRadius:radius.sm}]}>
        <Text style={{flex:1,color:filter===key?colors.accent.text:colors.fg.primary}}>{name}</Text>{filter===key?<Check size={16} color={colors.accent.text}/>:null}
      </Pressable>)}
    </BottomSheetModal>:null}
  {detail?.kind==="event"?<BottomSheetModal visible title={detail.title} onClose={()=>setSelectedEvent(null)}>
    <View style={{gap:12}}>
      <Text style={{color:statusColor(detail.status),fontSize:15,fontWeight:"600"}}>{label(detail.status)}</Text>
      <Text style={{color:colors.fg.primary}}>{detail.hostName}</Text>
      <Text style={{color:colors.fg.secondary}}>{executionDate(detail.at)?.toLocaleString()??"Unknown date"}</Text>
      {detail.event.detail?<Text selectable style={{color:colors.fg.primary}}>{detail.event.detail}</Text>:null}
      <Pressable accessibilityRole="button" onPress={()=>{setSelectedEvent(null);onManage(detail);}} style={styles.filterButton}>
        <Text style={{color:colors.accent.text,fontWeight:"600"}}>{L("ホスト詳細","Host details")}</Text><ChevronRight size={16} color={colors.accent.text}/>
      </Pressable>
    </View>
  </BottomSheetModal>:null}</View>;
}

const styles=StyleSheet.create({
  toolbar:{minHeight:44,flexDirection:"row",alignItems:"center",paddingHorizontal:16,borderBottomWidth:StyleSheet.hairlineWidth},
  host:{paddingHorizontal:16,paddingVertical:12,gap:10,minHeight:62,flexDirection:"row",alignItems:"center",borderBottomWidth:StyleSheet.hairlineWidth},
  section:{flexDirection:"row",alignItems:"center",gap:8,paddingHorizontal:16,paddingTop:12,minHeight:45},
  date:{fontSize:12,fontWeight:"600",paddingHorizontal:16,paddingTop:12,paddingBottom:4},
  row:{flexDirection:"row",alignItems:"center",borderBottomWidth:StyleSheet.hairlineWidth,paddingHorizontal:16,minHeight:54},
  item:{flex:1,minWidth:0,flexDirection:"row",alignItems:"center",paddingVertical:10,gap:12,minHeight:54},
  iconButton:{minWidth:44,minHeight:44,alignItems:"center",justifyContent:"center"},
  filterButton:{flexDirection:"row",gap:6,alignItems:"center",justifyContent:"center",minHeight:44,minWidth:44},
  filter:{minHeight:36,paddingHorizontal:10,flexDirection:"row",alignItems:"center",gap:4},
  empty:{fontSize:13,paddingVertical:10,paddingHorizontal:16}
});
