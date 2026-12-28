import React,{useRef,useState} from "react";
import {ActivityIndicator,Alert,Pressable,Text,View,StyleSheet,ScrollView,RefreshControl} from "react-native";
import {useInfiniteQuery,useQuery} from "@tanstack/react-query";
import {ArrowLeft,ChevronDown,ChevronRight,Clock} from "lucide-react-native";
import {BottomSheetModal} from "../../components/BottomSheetModal";
import {ExecutionDetailRow,ExecutionDetailAction} from "../../components/ExecutionDetail";
import type {NexusApiClient} from "@nexus/client/client";
import {BACKEND_LABELS,type ScheduledRun,type TaskExecution} from "@nexus/client/types";
import {useScreenActive} from "../../state/screenActivity";
import {useTheme} from "../../theme";
import {useI18n} from "../../i18n/I18nProvider";
import {automationRunPresentation,automationRunStatusLabel} from "@nexus/client/automations";
import {executionDate,scheduledRunActive,scheduledRunStatus} from "@nexus/client/scheduledRuns";
import {taskDuration} from "@nexus/client/taskExecution";

export function ScheduledRunsSheet({client,serverId,deviceId,hostName,jobId,initialRun,onClose,onOpenConversation,onOpenTask,embedded=false,active=true}:{
  client:NexusApiClient;serverId:string;deviceId:string;hostName:string;jobId?:string;initialRun?:ScheduledRun;
  onClose:()=>void;onOpenConversation:(id:string,anchorMessageId?:number)=>void;onOpenTask?:(task:TaskExecution)=>void;embedded?:boolean;active?:boolean;
}){
  const {theme:{colors}}=useTheme();
  const {locale}=useI18n();
  const L=(ja:string,en:string)=>locale==="ja"?ja:en;
  const date=(value:string|number|null|undefined)=>executionDate(value)?.toLocaleString()??"—";
  const screenActive=useScreenActive()&&active;
  const [selected,setSelected]=useState<string|null>(initialRun?.id??null);
  const [detailsOpen,setDetailsOpen]=useState(false);
  const [pullRefreshing,setPullRefreshing]=useState(false);
  const closeDetail=()=>{if(embedded)setSelected(null);else onClose();};
  const list=useInfiniteQuery({
    queryKey:["scheduled-runs",serverId,deviceId,jobId??null],
    queryFn:({signal,pageParam})=>client.listScheduledRuns({...(jobId?{jobId}:{}),...(pageParam!==null?{beforeSeq:pageParam}:{}),limit:30},signal),
    initialPageParam:null as number|null,
    getNextPageParam:last=>last.nextBeforeSeq??undefined,
    enabled:screenActive&&selected===null,
    staleTime:5000,
    // The embedded Runs tab stays open. Refresh only while it is visible.
    refetchInterval:embedded&&screenActive&&selected===null?15_000:false
  });
  const detail=useQuery({
    queryKey:["scheduled-run",serverId,deviceId,selected],
    queryFn:({signal})=>client.getScheduledRun(selected!,signal),
    initialData:selected===initialRun?.id?initialRun:undefined,
    enabled:screenActive&&selected!==null,
    refetchInterval:screenActive&&selected!==null?5000:false
  });
  const run=detail.data;
  const presentation=run?automationRunPresentation(run):null;
  const [openingTask,setOpeningTask]=useState(false);
  const taskLock=useRef(false);
  const openTask=async(id:string)=>{
    if(taskLock.current||!onOpenTask||detail.isError)return;
    taskLock.current=true;setOpeningTask(true);
    try{const task=await client.getTaskExecution(id);if(embedded)setSelected(null);onOpenTask(task);}
    catch{Alert.alert("Task unavailable","The task may no longer be retained.");}
    finally{taskLock.current=false;setOpeningTask(false);}
  };
  const runs=list.data?.pages.flatMap(page=>page.runs)??[];
  const row=(label:string,value:string)=><ExecutionDetailRow label={label} value={value}/>;
  const button=(label:string,onPress:()=>void,disabled=false)=><ExecutionDetailAction label={label} onPress={onPress} disabled={disabled}/>;
  const reason=(code:string|null)=>{
    if(!code)return null;
    if(code.startsWith("condition_not_matched"))return L("条件不成立","Condition not matched");
    return ({
      cron_dispatch_unconfirmed:L("送信受付を確認できません。自動再送しません。","Acceptance unconfirmed. This run will not be replayed automatically."),
      cron_run_interrupted:L("実行処理が中断されました。自動再送しません。","The run was interrupted and will not be replayed automatically."),
      cron_dispatch_failed:L("AIへの送信に失敗しました。","Dispatch failed."),
      cron_preparation_failed:L("実行準備に失敗しました。","Preparation failed."),
      decision_filtered:L("Decision filter が起動不要と判定しました。","The Decision filter judged that no run is needed."),
      decision_error:L("Decision Model の呼び出しに失敗したため起動していません。","Nothing was started because the Decision Model call failed.")
    } as Record<string,string>)[code]??code;
  };
  const statusColor=(value:ScheduledRun)=>scheduledRunActive(value)?colors.status.running:
    value.state==="uncertain"||value.turnStatus==="unknown"?colors.status.attention:
      value.state==="failed"||value.turnStatus==="failed"?colors.status.danger:colors.fg.secondary;
  const detailContent=<View style={{gap:2}}>
      <Pressable accessibilityRole="button" onPress={()=>setSelected(null)} style={{minHeight:44,flexDirection:"row",alignItems:"center",gap:6}}>
        <ArrowLeft size={16} color={colors.accent.text}/><Text style={{color:colors.accent.text}}>{L("実行履歴","Run history")}</Text>
      </Pressable>
      {detail.isLoading&&!run?<ActivityIndicator color={colors.fg.secondary}/>:null}
      {detail.isError?<Text style={{color:colors.status.danger}}>{L("最新状態を取得できません。","Current run status unavailable.")}</Text>:null}
      {run&&presentation?<>
        {row(L("定義","Definition"),run.jobName+(run.definitionAvailable?"":L("（削除済み）"," (removed)")))}
        {row(L("状態","Status"),scheduledRunStatus(run)+(detail.isError?L(" · 最終確認時"," · last known"):""))}
        {run.reasonCode?row(L("理由","Outcome"),reason(run.reasonCode)??run.reasonCode):null}
        {run.decisionStatus?row("Decision",run.decisionStatus+(run.decisionReason?" · "+run.decisionReason:"")):null}
        {row(L("対象","Target"),run.actionKind==="command"?L("コマンド","Command"):run.targetKind==="bot"?"Bot":run.targetKind==="conversation"?L("既存Thread","Existing Thread"):run.targetKind==="dedicated"?L("専用Thread","Dedicated Thread"):run.targetKind==="fork"?L("元Threadから分岐","Fork source Thread"):L("実行ごとに新規Thread","New Thread per run"))}
        {row(L("準備開始","Started"),date(run.startedAtMs))}
        {run.state==="accepted"?<Text style={{color:colors.fg.secondary,fontSize:12,paddingVertical:10}}>
          {run.actionKind==="command"?L("起動の受付とTaskの終了は別の状態です。","Dispatch acceptance and Task completion are separate states."):L("送信処理の終了とAIターンの完了は別の状態です。","Dispatch settlement and native turn completion are separate states.")}
        </Text>:null}
        {run.conversationId?button(run.anchorMessageId!==null?L("該当入力を開く","Open execution in Thread"):L("Threadを開く","Open Thread"),()=>{
          closeDetail();onOpenConversation(run.conversationId!,run.anchorMessageId??undefined);
        },detail.isError):null}
        {run.sourceConversationId&&run.sourceConversationId!==run.conversationId?button(L("元Threadを開く","Open source Thread"),()=>{closeDetail();onOpenConversation(run.sourceConversationId!);},detail.isError):null}
        {run.taskId&&onOpenTask?button(L("実行Taskを開く","Open execution Task"),()=>void openTask(run.taskId!),detail.isError||openingTask):null}
        {run.sourceTaskId&&run.sourceTaskId!==run.taskId&&onOpenTask?button(L("元Taskを開く","Open source Task"),()=>void openTask(run.sourceTaskId!),detail.isError||openingTask):null}
        {scheduledRunActive(run)&&run.actionKind!=="command"?<Text style={{color:colors.fg.secondary,fontSize:12}}>
          {L("実行中のAIターンはThreadの停止操作を使用してください。準備中の定期実行に独立した停止操作はありません。","Stop a running native turn in its Thread. There is no separate cancellation action for scheduler preparation.")}
        </Text>:null}
        <Pressable accessibilityRole="button" accessibilityState={{expanded:detailsOpen}} onPress={()=>setDetailsOpen(v=>!v)}
          style={{minHeight:44,flexDirection:"row",alignItems:"center",justifyContent:"space-between",borderTopWidth:StyleSheet.hairlineWidth,borderColor:colors.border.subtle,marginTop:8}}>
          <Text style={{color:colors.fg.secondary,fontSize:12,fontWeight:"600"}}>Details</Text>
          {detailsOpen?<ChevronDown size={15} color={colors.fg.secondary}/>:<ChevronRight size={15} color={colors.fg.secondary}/>}
        </Pressable>
        {detailsOpen?<>
          {row(L("ホスト","Host"),hostName)}
          {row("Run ID",run.id)}
          {row(L("トリガー","Trigger"),{
            event:L("イベント","Event"),schedule:L("スケジュール","Schedule"),
            legacy:L("ホストの更新が必要","Host update required"),unknown:L("種類未確認","Unknown trigger type")
          }[presentation.trigger])}
          {row(L("実行方法","Execution"),{
            manual:L("手動","Manual"),event:L("イベント","Event"),scheduled:L("定期実行","Scheduled"),
            legacy:L("ホストの更新が必要","Host update required"),unknown:L("実行方法未確認","Unknown execution mode")
          }[presentation.mode])}
          {run.eventType?row(L("イベント","Event"),run.eventType):null}
          {run.forkMode?row(L("分岐方式","Fork mode"),run.forkMode==="native_fork"?L("ネイティブFork","Native fork"):run.forkMode==="context_handoff"?"Context Handoff":L("新規","Fresh")):null}
          {run.scheduledForMs!==null?row(L("予定時刻","Scheduled for"),date(run.scheduledForMs)):null}
          {row(L("送信処理終了","Dispatch settled"),date(run.finishedAtMs))}
          {run.dispatchDurationMs!==null?row(L("準備・送信時間","Dispatch duration"),taskDuration(run.dispatchDurationMs)):null}
          {run.backendKind?<ExecutionDetailRow label="Backend" value={BACKEND_LABELS[run.backendKind].full} backend={run.backendKind}/>:null}
          {run.turnId?row("Turn ID",run.turnId):null}
          {run.turnUpdatedAt?row(L("ターン状態更新","Turn updated"),date(run.turnUpdatedAt)):null}
          {run.projectId?row("Project",run.projectId):null}
        </>:null}
      </>:null}
      {button(L("状態を更新","Refresh"),()=>void detail.refetch(),detail.isFetching)}
    </View>;
  const listContent=<>
      {!embedded?<View style={{flexDirection:"row",alignItems:"center",justifyContent:"space-between"}}>
        <Text style={{flex:1,fontSize:13,color:colors.fg.secondary}}>{hostName}</Text>
        {button(L("更新","Refresh"),()=>void list.refetch(),list.isFetching)}
      </View>:null}
      {list.isLoading?<ActivityIndicator color={colors.fg.secondary}/>:null}
      {list.isError?<Text style={{color:colors.status.danger}}>{L("実行履歴を取得できません。","Run history unavailable.")}</Text>:null}
      {runs.map(run=><Pressable key={run.id} accessibilityRole="button" onPress={()=>setSelected(run.id)}
        style={{minHeight:54,flexDirection:"row",alignItems:"center",gap:10,paddingVertical:8,borderBottomWidth:StyleSheet.hairlineWidth,borderBottomColor:colors.border.subtle}}>
        <Clock size={16} color={colors.fg.secondary}/>
        <View style={{flex:1,minWidth:0,gap:3}}>
          <Text numberOfLines={2} style={{color:colors.fg.primary,fontSize:14,fontWeight:"600"}}>{run.jobName}</Text>
          <Text style={{color:statusColor(run),fontSize:12}}>{automationRunStatusLabel(run)} · {date(run.startedAtMs)}</Text>
        </View><ChevronRight size={16} color={colors.fg.muted}/>
      </Pressable>)}
      {list.isSuccess&&!runs.length?<Text style={{color:colors.fg.muted,paddingVertical:20,textAlign:"center"}}>{L("記録された実行はありません。","No recorded runs.")}</Text>:null}
      {list.hasNextPage?button(L("さらに読み込む","Load older runs"),()=>void list.fetchNextPage(),list.isFetching):null}
  </>;
  if(embedded)return <View style={{flex:1}}>
    <ScrollView style={{flex:1}} contentContainerStyle={{paddingHorizontal:16,paddingBottom:24}} refreshControl={<RefreshControl refreshing={pullRefreshing} onRefresh={()=>{if(pullRefreshing)return;setPullRefreshing(true);void list.refetch().finally(()=>setPullRefreshing(false));}}/>}>{listContent}</ScrollView>
    {selected?<BottomSheetModal visible expanded title={L("実行の詳細","Automation run")} onClose={closeDetail}>{detailContent}</BottomSheetModal>:null}
  </View>;
  return <BottomSheetModal visible expanded title={selected?L("実行の詳細","Automation run"):L("実行履歴","Run history")} onClose={onClose}>{selected?detailContent:listContent}</BottomSheetModal>;
}
