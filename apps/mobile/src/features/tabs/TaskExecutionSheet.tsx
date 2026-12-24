import { BackendIcon } from "../../components/BackendIcon";
import React,{useCallback,useEffect,useRef,useState} from "react";
import {ActivityIndicator,Alert,AppState,Text,View} from "react-native";
import {useQuery,useQueryClient} from "@tanstack/react-query";
import type {NexusApiClient} from "@nexus/client/client";
import {BACKEND_LABELS,type TaskExecution} from "@nexus/client/types";
import {BottomSheetModal} from "../../components/BottomSheetModal";
import {ExecutionDetailRow,ExecutionDetailAction} from "../../components/ExecutionDetail";
import {executionDate} from "@nexus/client/scheduledRuns";
import {useTheme} from "../../theme";
import {useI18n} from "../../i18n/I18nProvider";
import {useScreenActive} from "../../state/screenActivity";
import {taskActive,taskDuration,taskExecutionStatus,taskExecutionTitle} from "@nexus/client/taskExecution";

const date=(value:string|null|undefined)=>executionDate(value)?.toLocaleString()??"—";
type RevealedLog={tail:number;loading:boolean;content?:string;truncated?:boolean;error?:boolean};

export function TaskExecutionSheet({client,serverId,deviceId,task,hostName,onClose,onOpenConversation}:{
  client:NexusApiClient;serverId:string;deviceId:string;task:TaskExecution;hostName:string;
  onClose:()=>void;onOpenConversation:(id:string,anchorMessageId?:number)=>void;
}){
  const {theme:{colors}}=useTheme();
  const {locale}=useI18n();
  const L=(ja:string,en:string)=>locale==="ja"?ja:en;
  const screenActive=useScreenActive();
  const queryClient=useQueryClient();
  const [log,setLog]=useState<RevealedLog|null>(null);
  const [cancelling,setCancelling]=useState(false);
  const cancelLock=useRef(false);
  const logRequest=useRef<AbortController|null>(null);
  const key=["task-execution",serverId,deviceId,task.id];
  const query=useQuery({
    queryKey:key,
    queryFn:({signal})=>client.getTaskExecution(task.id,signal),
    refetchInterval:screenActive?5000:false,
    initialData:task
  });
  const data=query.data??task;
  const hideLog=useCallback(()=>{
    logRequest.current?.abort();logRequest.current=null;setLog(null);
  },[]);
  useEffect(()=>{
    hideLog();
    const sub=AppState.addEventListener("change",state=>{if(state!=="active")hideLog();});
    return()=>{sub.remove();logRequest.current?.abort();logRequest.current=null;};
  },[hideLog,client,serverId,deviceId,task.id]);
  useEffect(()=>{
    if(!screenActive||query.isError||!data.logsAvailable)hideLog();
  },[screenActive,query.isError,data.logsAvailable,hideLog]);
  const readLog=async(tail:number)=>{
    if(query.isError||!data.logsAvailable||!screenActive)return;
    logRequest.current?.abort();
    const controller=new AbortController();logRequest.current=controller;
    setLog({tail,loading:true});
    // Deliberately keep raw logs out of the query cache and persisted state.
    try{
      const result=await client.getTaskExecutionLogs(task.id,tail,controller.signal);
      if(logRequest.current===controller&&!controller.signal.aborted)setLog({tail,loading:false,...result});
    }catch{
      if(logRequest.current===controller&&!controller.signal.aborted)setLog({tail,loading:false,error:true});
    }finally{if(logRequest.current===controller)logRequest.current=null;}
  };
  const cancel=async()=>{
    if(cancelLock.current||query.isError||!data.cancelAvailable)return;
    cancelLock.current=true;setCancelling(true);
    try{
      // Acceptance is only a cancellation request. Read the current task again
      // instead of applying a possibly older receipt as a terminal outcome.
      await client.cancelTaskExecution(task.id);
    }catch(error){
      Alert.alert(L("停止要求を確認できませんでした","Cancellation not confirmed"),error instanceof Error?error.message:String(error));
    }finally{
      await Promise.allSettled([query.refetch(),queryClient.invalidateQueries({queryKey:["system-activity",serverId,deviceId]})]);
      cancelLock.current=false;setCancelling(false);
    }
  };
  const row=(label:string,value:string)=><ExecutionDetailRow label={label} value={value}/>;
  const button=(label:string,action:()=>void,disabled=false,danger=false)=><ExecutionDetailAction label={label} onPress={action} disabled={disabled} danger={danger}/>;
  return <BottomSheetModal visible title={taskExecutionTitle(data)} titleIcon={data.subagent?<BackendIcon backend={data.subagent.settings.backend} size={18}/>:undefined} onClose={()=>{hideLog();onClose();}} tall>
    {row(L("ホスト","Host"),hostName)}
    {row("Task ID",data.id)}
    {row(L("状態","Status"),taskExecutionStatus(data)+(query.isError?L(" · 最終確認時"," · last known"):""))}
    {data.subagent?<>
      <ExecutionDetailRow label="Backend" value={BACKEND_LABELS[data.subagent.settings.backend].full} backend={data.subagent.settings.backend}/>
      {row(L("モデル","Model"),data.subagent.settings.model)}
      {row(L("推論","Effort"),data.subagent.settings.reasoningEffort??L("既定値","Default"))}
      {row(L("権限","Sandbox"),data.subagent.settings.sandbox)}
    </>:null}
    {row(L("作成","Created"),date(data.createdAt))}
    {row(L("開始","Started"),date(data.startedAt))}
    {row(L("終了","Finished"),date(data.finishedAt))}
    {data.durationMs!=null?row(L("実行時間","Duration"),taskDuration(data.durationMs)):null}
    {row(L("終了コード","Exit code"),data.exitCode==null?"—":String(data.exitCode))}
    {data.projectId?row("Project",data.projectId):null}
    {data.goalId?row("Parent goal",data.goalId):null}
    {data.failureCode&&data.failureCode!=="task_cancelled"?row(L("失敗理由","Failure"),data.failureCode):null}
    {data.cancelRequestedAt?row(L("停止要求","Cancel requested"),date(data.cancelRequestedAt)):null}
    {query.isError?<Text style={{color:colors.status.danger,marginVertical:8}}>{L("現在の状態を取得できません。最後の確認結果を表示しています。","Current status unavailable. Showing last known data.")}</Text>:null}
    {data.conversationId?button(data.anchorMessageId?L("実行結果を開く","Open result in Thread"):L("Threadを開く","Open Thread"),()=>{hideLog();onClose();onOpenConversation(data.conversationId!,data.anchorMessageId??undefined);}):null}
    {taskActive(data)?data.cancelRequestedAt?<Text style={{color:colors.status.attention,fontSize:13,marginVertical:8}}>
      {L("停止要求を受け付けました。終了を確認するまで実行中として扱います。","Cancellation requested. The task remains active until termination is observed.")}
    </Text>:data.cancelAvailable?button(L("実行を停止","Cancel execution"),()=>Alert.alert(L("Taskの停止","Cancel task"),
      L("このTaskに停止を要求します。親ThreadやGoal全体は停止しません。","Request this task to stop. Its parent Thread or Goal is not stopped."),
      [{text:L("戻る","Back"),style:"cancel"},{text:L("停止要求","Request cancellation"),style:"destructive",onPress:()=>void cancel()}]),cancelling||query.isError,true):
      <Text style={{color:colors.fg.secondary,fontSize:12,marginVertical:8}}>{L("この実行の停止操作は利用できません。","Cancellation is unavailable for this execution.")}</Text>:null}
    {data.logsAvailable?<View style={{gap:8,marginTop:12}}>
      {!log?<>{button(L("ログを表示","Reveal task log"),()=>void readLog(120),query.isError)}
        <Text style={{color:colors.fg.muted,fontSize:12}}>{L("ログには機密情報が含まれる場合があります。明示的に開いたときだけ取得します。","Logs may contain sensitive output. They are loaded only on request.")}</Text></>:
      <>
        <View style={{flexDirection:"row",justifyContent:"space-between",flexWrap:"wrap"}}>
          {button(L("ログを隠す","Hide log"),hideLog)}
          {button(L("更新","Refresh log"),()=>void readLog(log.tail),log.loading||query.isError)}
        </View>
        {log.loading?<ActivityIndicator color={colors.fg.secondary}/>:null}
        {log.error?<Text style={{color:colors.status.danger}}>{L("ログを取得できません。","Log unavailable or no longer retained.")}</Text>:null}
        {log.content!==undefined&&!query.isError?<><Text selectable style={{color:colors.fg.primary,fontSize:12,fontFamily:"monospace",lineHeight:17}}>{log.content||L("空のログ","Empty log")}</Text>
          {log.truncated?<Text style={{color:colors.fg.muted,fontSize:12}}>{L("最新の出力のみ表示しています。","Only the most recent output is shown.")}</Text>:null}
          {log.truncated&&log.tail<500?button(L("最近の行をさらに表示","Load more recent lines"),()=>void readLog(500)):null}</>:null}
      </>}
    </View>:null}
  </BottomSheetModal>;
}
