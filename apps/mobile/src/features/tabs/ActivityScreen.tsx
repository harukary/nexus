import React, { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Alert, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import PagerView from "react-native-pager-view";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, Clock, Plus } from "lucide-react-native";
import { HostScope, useAuth } from "../../state/authStore";
import { ScreenActivityContext, useScreenActive } from "../../state/screenActivity";
import { HostSelector } from "../../components/HostSelector";
import { ScreenTabs } from "../../components/ScreenTabs";
import { RetainedPane } from "../../components/RetainedPane";
import { BottomSheetModal } from "../../components/BottomSheetModal";
import { resolveHostIndex } from "../../utils/hostSelection";
import { useTheme } from "../../theme";
import type { ConversationTarget } from "../../utils/conversationNavigation";
import type { SystemActivityResponse, TaskExecution,ScheduledRun,AutomationDefinition } from "@nexus/client/types";
import { TaskExecutionSheet } from "./TaskExecutionSheet";
import {router} from "expo-router";
import {activityQuery,threadSectionsForDisplay} from "../../utils/threadActivity";
import {useReadMarkerStore} from "../../state/localStore";
import {ActivityOverview,type ActivitySubview} from "./ActivityOverview";
import {ScheduledRunsSheet} from "./ScheduledRunsSheet";
import { ScheduledTasksSheet } from "./ScheduledTasksSheet";
import { HostSharedContextPane } from "../skills/HostSharedContextPane";
import { automationDefinitionLabel,automationStatus,matchesAutomationFilter } from "@nexus/client/automations";
import { AutomationDetailSheet } from "./AutomationDetailSheet";
import { activityHistoryObservation, activityObservation, mergeActivityHistory, type ActivityHost, type ActivityItem } from "@nexus/client/homeActivity";
import {executionStatus,isScheduledRun,isScheduledRunDetail} from "@nexus/client/scheduledRuns";
import {readLiveActivity} from "../../utils/liveActivity";
import {DEFINITIONS_POLL_MS,HISTORY_POLL_MS,liveActivityInterval} from "../../utils/pollingPolicy";

const tabs = ["Activity", "Automation", "Context"] as const;
type Tab = typeof tabs[number];
type History = SystemActivityResponse["history"];
type OlderExecutions={tasks?:{items:TaskExecution[];next:{createdAt:string;id:string}|null};runs?:{items:ScheduledRun[];next:number|null}};
const scopeKey=(host:{profile:{serverId:string;deviceId:string};epoch:number})=>host.profile.serverId+":"+host.profile.deviceId+":"+host.epoch;


export function ActivityScreen({
  onSelectConversation,
  mode = "full"
}: {
  onSelectConversation: (target: ConversationTarget) => void;
  mode?: "full" | "automation";
}) {
  const {hosts,activeProfile} = useAuth();
  const queryClient=useQueryClient();
  const selectedIndex=resolveHostIndex(hosts,activeProfile?.serverId??null);
  const selectedHost=hosts[selectedIndex];
  const {theme} = useTheme();
  const {colors} = theme;
  const screenActive = useScreenActive();
  const pager = useRef<PagerView>(null);
  const [tab,setTab] = useState<Tab>(mode==="automation"?"Automation":"Activity");
  const [activitySubviews,setActivitySubviews]=useState<Record<string,ActivitySubview>>({});
  const activityScope=selectedHost?scopeKey(selectedHost):"no-host";
  const activitySubview=activitySubviews[activityScope]??"attention";
  const [visited,setVisited] = useState<Set<Tab>>(new Set([mode==="automation"?"Automation":"Activity"]));
  const [older,setOlder] = useState<Record<string,{items:History;next:number|null}>>({});
  const [loadingHistory,setLoadingHistory] = useState<Record<string,boolean>>({});
  const historyLoads=useRef(new Set<string>());
  const [automation,setAutomation]=useState<{serverId:string;deviceId:string;epoch:number;id:string}|null>(null);
  const [triggerFilters,setTriggerFilters]=useState<Record<string,"all"|"schedule"|"event">>({});
  const [automationViews,setAutomationViews]=useState<Record<string,"definitions"|"runs">>({});
  const automationView=automationViews[activityScope]??"definitions";
  const [triggerMenu,setTriggerMenu]=useState<string|null>(null);
  const [scheduledSheet,setScheduledSheet] = useState<{serverId:string;deviceId:string;epoch:number;jobId?:string;create?:boolean}|null>(null);
  const [olderExecutions,setOlderExecutions]=useState<Record<string,OlderExecutions>>({});
  const [loadingActivity,setLoadingActivity]=useState(false);
  const [activityRefreshing,setActivityRefreshing]=useState(false);
  const [automationRefreshingHost,setAutomationRefreshingHost]=useState<string|null>(null);
  const loadingActivityRef=useRef(false);
  const [executionSheet,setExecutionSheet] = useState<{serverId:string;deviceId:string;task:TaskExecution}|null>(null);
  const [runSheet,setRunSheet]=useState<{serverId:string;deviceId:string;jobId?:string;initialRun?:ScheduledRun;initialRunId?:string}|null>(null);
  const queries = useQueries({queries:hosts.map((h,i)=>({
    queryKey:["system-activity",h.profile.serverId,h.profile.deviceId],
    enabled:Boolean(h.client&&screenActive&&i===selectedIndex),
    queryFn:({signal})=>readLiveActivity(queryClient,h.client!,h.profile.serverId,h.profile.deviceId,signal),
    staleTime:10_000,retry:false,refetchInterval:(query:{state:{data:SystemActivityResponse|undefined}})=>screenActive&&i===selectedIndex
      ?liveActivityInterval(tab==="Activity"?activitySubview:tab==="Automation"?"automation":"context",query.state.data):false
  }))});
  const {getReadSeq,generation,markRepliesRead}=useReadMarkerStore();
  const readGeneration=selectedHost?generation(selectedHost.profile.serverId):undefined;
  const threadQuery=useQueries({queries:hosts.map((host,i)=>
    activityQuery(host,screenActive&&tab==="Activity"&&i===selectedIndex)
  )})[selectedIndex];
  const historyQueries = useQueries({queries:hosts.map((h,i)=>{
    const enabled=Boolean(h.client&&screenActive&&i===selectedIndex&&tab==="Activity"&&activitySubview==="history");
    return {
      queryKey:["system-history",h.profile.serverId,h.profile.deviceId],
      enabled,queryFn:({signal})=>h.client!.getActivityHistory(undefined,signal),
      staleTime:HISTORY_POLL_MS,retry:false,refetchInterval:enabled?HISTORY_POLL_MS:false
    };
  })});
  // Opening History reads it again. A foreground return is left to staleTime.
  const historyShown=tab==="Activity"&&activitySubview==="history";
  useEffect(()=>{
    if(historyShown&&selectedHost?.client)void historyQueries[selectedIndex]?.refetch({cancelRefetch:false});
  },[historyShown]);
  const automationQueries=useQueries({queries:hosts.map((h,i)=>({
    queryKey:["automations",h.profile.serverId,h.profile.deviceId,h.epoch],
    enabled:Boolean(h.client&&screenActive&&tab==="Automation"&&i===selectedIndex),
    queryFn:({signal})=>h.client!.listAutomations(signal),retry:false,staleTime:DEFINITIONS_POLL_MS,
    refetchInterval:screenActive&&tab==="Automation"&&automationView==="definitions"&&i===selectedIndex?DEFINITIONS_POLL_MS:false
  }))});
  const section = (title:string) => <Text style={[styles.section,{color:colors.fg.muted}]}>{title}</Text>;
  const empty = (message:string) => <Text style={[styles.empty,{color:colors.fg.muted}]}>{message}</Text>;
  async function loadOlderEvents(host:typeof hosts[number],beforeId:number){
    const key=scopeKey(host),client=host.client;
    if(!client||historyLoads.current.has(key))return;
    historyLoads.current.add(key);
    setLoadingHistory(p=>({...p,[key]:true}));
    try{
      const result=await client.getActivityHistory(beforeId);
      setOlder(p=>({...p,[key]:{items:mergeActivityHistory(result.history,p[key]?.items??[]),next:result.nextBeforeId??null}}));
    }finally{
      historyLoads.current.delete(key);
      setLoadingHistory(p=>({...p,[key]:false}));
    }
  }
  function renderHost(i:number) {
    const host=hosts[i]!,q=queries[i]!,definitions=automationQueries[i]!,client=host.client,data=client?q.data:undefined;
    const online=Boolean(client&&q.isSuccess&&!q.isError);
    const restarting=Boolean(data&&["requested","draining","restarting"].includes(data.restartState));
    const unavailable=!online||restarting;
    const scope={serverId:host.profile.serverId,deviceId:host.profile.deviceId,epoch:host.epoch};
    const triggerFilter=triggerFilters[scopeKey(host)]??"all";
    const rows=(definitions.data??[]).filter(d=>Boolean(client)&&matchesAutomationFilter(d,triggerFilter));
    const renderDefinition=(def:AutomationDefinition)=>{
      const last=data?.scheduledRuns?.find(run=>run.jobId===def.id);
      return <Pressable key={def.id} accessibilityRole="button" accessibilityLabel={"Inspect "+def.name}
        disabled={unavailable||definitions.isError} onPress={()=>setAutomation({...scope,id:def.id})}
        style={[styles.row,{borderColor:colors.border.subtle}]}>
        <Clock size={17} color={colors.fg.secondary}/>
        <View style={{flex:1,minWidth:0,gap:3}}>
          <Text numberOfLines={2} style={{fontSize:14,fontWeight:"600",color:colors.fg.primary}}>{def.name}</Text>
          <Text style={{fontSize:12,color:colors.fg.secondary}}>{automationDefinitionLabel(def)}</Text>
          <Text style={{fontSize:12,color:def.running?colors.status.running:colors.fg.secondary}}>
            {automationStatus(def,data?.cronEnabled!==false)}{last?" · Last: "+executionStatus(last):def.lastDispatchStatus?" · Dispatch: "+def.lastDispatchStatus:""}
          </Text>
        </View>
        <ChevronRight size={16} color={colors.fg.muted}/>
      </Pressable>;
    };
    return <View key={scopeKey(host)} style={{paddingBottom:80}}>
      {!online||restarting||definitions.isError?empty(restarting?"Restarting":definitions.isError?"Automation status unconfirmed":client?"Host unavailable":"Pair again in Settings."):null}
      {data?.cronEnabled===false?empty("Automatic scheduling is off. Manual execution remains available for eligible definitions."):null}
      <View style={{flexDirection:"row",justifyContent:"flex-end",paddingHorizontal:16}}>
        <Pressable accessibilityRole="button" accessibilityLabel="Filter automation triggers" onPress={()=>setTriggerMenu(scopeKey(host))} style={{minHeight:44,flexDirection:"row",alignItems:"center",gap:6}}>
          <Text style={{fontSize:13,color:colors.fg.secondary}}>{triggerFilter==="all"?"All triggers":triggerFilter==="schedule"?"Schedule":"Event"}</Text><ChevronDown size={15} color={colors.fg.secondary}/>
        </Pressable>
      </View>
      {!definitions.data&&definitions.isLoading?<ActivityIndicator color={colors.fg.secondary}/>:null}
      {!definitions.data&&definitions.isError?<Pressable accessibilityRole="button" onPress={()=>void definitions.refetch()}>{empty("Automation definitions unavailable. Tap to retry.")}</Pressable>:null}
      {rows.map(renderDefinition)}
      {definitions.data&&!rows.length?empty(definitions.isError?"Unconfirmed":"No matching definitions."):null}
      {triggerMenu===scopeKey(host)?<BottomSheetModal visible title="Filter triggers" onClose={()=>setTriggerMenu(null)}>
        {(["all","schedule","event"] as const).map(kind=><Pressable key={kind} accessibilityRole="radio" accessibilityState={{selected:triggerFilter===kind}} onPress={()=>{setTriggerFilters(previous=>({...previous,[scopeKey(host)]:kind}));setTriggerMenu(null);}} style={{minHeight:48,justifyContent:"center"}}><Text style={{color:triggerFilter===kind?colors.accent.text:colors.fg.primary}}>{kind==="all"?"All triggers":kind==="schedule"?"Schedule":"Event"}</Text></Pressable>)}
      </BottomSheetModal>:null}
    </View>;
  }
  function renderContext() {
    const host=selectedHost;
    if(!host)return empty("Pair a host in Settings.");
    return host.client?<ScreenActivityContext.Provider value={screenActive&&tab==="Context"}>
      <HostScope serverId={host.profile.serverId}><HostSharedContextPane/></HostScope>
    </ScreenActivityContext.Provider>:empty("Host unavailable. Pair again in Settings.");
  }
  function renderActivity(){
    const sources=selectedHost?[selectedIndex].map(i=>{
      const host=hosts[i]!;
      const key=scopeKey(host),q=queries[i]!,hq=historyQueries[i]!,page=older[key],executions=olderExecutions[key];
      const operations=activityObservation(Boolean(host.client),q);
      const events=activityObservation(Boolean(host.client),hq);
      const historyStatus=activityHistoryObservation(operations,events);
      const online=operations==="confirmed";
      const source:ActivityHost={serverId:host.profile.serverId,deviceId:host.profile.deviceId,name:host.profile.displayName,
        online,paired:Boolean(host.client),connecting:operations==="checking",data:host.client?q.data:undefined,
        history:host.client?mergeActivityHistory(hq.data?.history??q.data?.history??[],page?.items??[]):[],
        olderExecutions:host.client?[...(executions?.tasks?.items??[]),...(executions?.runs?.items??[])]:[]};
      const eventCursor=page?page.next:hq.data?.nextBeforeId??null;
      const tasksMore=executions?.tasks?executions.tasks.next!==null:(q.data?.tasks.length??0)>=30;
      const runsMore=executions?.runs?executions.runs.next!==null:(q.data?.scheduledRuns?.length??0)>=30;
      const hasMore=Boolean(host.client&&(eventCursor||tasksMore||runsMore));
      return {host,index:i,key,source,eventCursor,tasksMore,runsMore,executions,historyStatus,hasMore,canLoadMore:hasMore&&historyStatus==="confirmed"};
    }):[];
    const loadMore=async()=>{
      if(loadingActivityRef.current)return;
      loadingActivityRef.current=true;setLoadingActivity(true);
      try{
        const requests:Promise<void>[]=[];
        for(const {host,key,eventCursor,tasksMore,runsMore,executions,canLoadMore} of sources){
          const client=host.client;
          if(!client||!canLoadMore)continue;
          if(eventCursor)requests.push(loadOlderEvents(host,eventCursor));
          if(tasksMore)requests.push(client.listTaskExecutions(executions?.tasks?.next??undefined).then(page=>setOlderExecutions(previous=>({...previous,[key]:{...previous[key],tasks:{
            items:[...new Map([...(previous[key]?.tasks?.items??[]),...page.tasks].map(t=>[t.id,t])).values()],next:page.next
          }}}))));
          if(runsMore)requests.push(client.listScheduledRuns({...(executions?.runs?.next?{beforeSeq:executions.runs.next}:{}),limit:30}).then(page=>setOlderExecutions(previous=>({...previous,[key]:{...previous[key],runs:{
            items:[...new Map([...(previous[key]?.runs?.items??[]),...page.runs].map(r=>[r.id,r])).values()],next:page.nextBeforeSeq
          }}}))));
        }
        const results=await Promise.allSettled(requests);
        if(results.some(result=>result.status==="rejected"))Alert.alert("Could not load all history","Pull to refresh or load older activity again.");
      }finally{loadingActivityRef.current=false;setLoadingActivity(false);}
    };
    // Host management has one home: the same detail route that Settings opens.
    const openHost=(host:{serverId:string;deviceId:string})=>router.push({pathname:"/settings/[section]",params:{section:"host",hostId:host.serverId,deviceId:host.deviceId}});
    const inspect=(item:ActivityItem)=>{
      const scope={serverId:item.serverId,deviceId:item.deviceId};
      if(item.kind==="execution"){
        const execution=item.execution;
        // A compact entry lacks detail fields, so the sheet reads the run by id.
        if(isScheduledRun(execution))setRunSheet({...scope,jobId:execution.jobId,
          ...(isScheduledRunDetail(execution)?{initialRun:execution}:{initialRunId:execution.id})});
        else setExecutionSheet({...scope,task:execution});
      }else openHost(scope);
    };
    const refresh=()=>{setActivityRefreshing(true);void Promise.all(sources.flatMap(({host,index})=>host.client?[queries[index]!.refetch(),historyQueries[index]!.refetch(),threadQuery?.refetch()]:[])).finally(()=>setActivityRefreshing(false));};
    return <ActivityOverview key={selectedHost?scopeKey(selectedHost):"no-host"} hosts={sources.map(s=>s.source)} onRefresh={refresh}
      subview={activitySubview} onSubview={value=>setActivitySubviews(previous=>({...previous,[activityScope]:value}))}
      threadStatus={activityObservation(Boolean(selectedHost?.client),threadQuery)}
      onMarkRepliesRead={screenActive&&tab==="Activity"&&selectedHost?.client
        ?snapshot=>markRepliesRead(selectedHost.profile.serverId,snapshot,readGeneration):undefined}
      threads={selectedHost&&threadQuery?threadSectionsForDisplay(selectedHost.profile.serverId,Boolean(selectedHost.client),threadQuery,getReadSeq):null}
      refreshing={activityRefreshing} historyStatus={sources[0]?.historyStatus??"unconfirmed"}
      hasMore={sources.some(s=>s.hasMore)} canLoadMore={sources.some(s=>s.canLoadMore)} loadingMore={loadingActivity} onLoadMore={()=>void loadMore()}
      onManage={openHost} onInspect={inspect} onThread={onSelectConversation}/>;
  }
  function renderPage(page:Tab) {
    if(page==="Context")return renderContext();
    if(page==="Activity")return renderActivity();
    const indices=selectedHost?[selectedIndex]:[];
    const refresh=()=>{
      if(!selectedHost?.client||automationRefreshingHost!==null)return;
      setAutomationRefreshingHost(scopeKey(selectedHost));
      void Promise.allSettled([queries[selectedIndex]!.refetch(),automationQueries[selectedIndex]!.refetch()])
        .finally(()=>setAutomationRefreshingHost(null));
    };
    const host=selectedHost;
    const q=host?queries[selectedIndex]:undefined;
    const unavailable=!host?.client||!q?.isSuccess||q.isError||["requested","draining","restarting"].includes(q.data?.restartState??"");
    return <View style={{flex:1}}>
      <ScreenTabs compact tabs={[{id:"definitions",label:"Definitions"},{id:"runs",label:"Runs"}] as const} value={automationView} onChange={value=>setAutomationViews(previous=>({...previous,[activityScope]:value}))}/>
      <View key={activityScope} style={{flex:1,position:"relative"}}>
        <RetainedPane active={automationView==="definitions"}>
          <ScrollView style={{flex:1,backgroundColor:colors.bg.canvas}} contentContainerStyle={styles.content}
            refreshControl={<RefreshControl refreshing={Boolean(host&&automationRefreshingHost===scopeKey(host))} onRefresh={refresh} tintColor={colors.fg.secondary}/>}>
            {!host?empty("Pair a host in Settings."):null}
            {indices.map(renderHost)}
          </ScrollView>
          {host&&automationView==="definitions"?<Pressable accessibilityRole="button" accessibilityLabel="New schedule" disabled={unavailable} onPress={()=>setScheduledSheet({serverId:host.profile.serverId,deviceId:host.profile.deviceId,epoch:host.epoch,create:true})} style={{position:"absolute",right:16,bottom:16,width:52,height:52,borderRadius:26,backgroundColor:colors.accent.solid,alignItems:"center",justifyContent:"center",opacity:unavailable?.4:1,elevation:2}}><Plus size={24} color={colors.fg.onAccent}/></Pressable>:null}
        </RetainedPane>
        <RetainedPane active={automationView==="runs"}>
          {host?.client?<ScheduledRunsSheet embedded active={screenActive&&tab==="Automation"&&automationView==="runs"} client={host.client} serverId={host.profile.serverId} deviceId={host.profile.deviceId} hostName={host.profile.displayName} onClose={()=>{}} onOpenConversation={(conversationId,anchorMessageId)=>onSelectConversation({serverId:host.profile.serverId,conversationId,anchorMessageId})} onOpenTask={task=>setExecutionSheet({serverId:host.profile.serverId,deviceId:host.profile.deviceId,task})}/>:empty("Pair a host in Settings.")}
        </RetainedPane>
      </View>
    </View>;
  }
  const automationHost=hosts.find(h=>h.profile.serverId===automation?.serverId&&h.profile.deviceId===automation.deviceId&&h.epoch===automation.epoch);
  const sheetHost=hosts.find(h=>h.profile.serverId===scheduledSheet?.serverId&&h.profile.deviceId===scheduledSheet.deviceId&&h.epoch===scheduledSheet.epoch);
  const sheetClient=sheetHost?.client;
  const runHost=hosts.find(h=>h.profile.serverId===runSheet?.serverId&&h.profile.deviceId===runSheet?.deviceId);
  const executionHost=hosts.find(h=>h.profile.serverId===executionSheet?.serverId&&h.profile.deviceId===executionSheet?.deviceId);
  return <View style={{flex:1}}>
    <HostSelector/>
    {mode==="automation"?<View style={{flex:1,backgroundColor:colors.bg.canvas}}>{renderPage("Automation")}</View>:<>
    <View style={[styles.tabs,{borderColor:colors.border.subtle}]}>
      {tabs.map((name,index)=><Pressable key={name} accessibilityRole="tab" accessibilityState={{selected:tab===name}} onPress={()=>pager.current?.setPage(index)} style={[styles.tab,{borderBottomColor:tab===name?colors.accent.text:"transparent"}]}>
        <Text style={{fontSize:13,fontWeight:tab===name?"600":"400",color:tab===name?colors.accent.text:colors.fg.secondary}}>{name}</Text>
      </Pressable>)}
    </View>
    <PagerView ref={pager} style={{flex:1}} initialPage={0} onPageSelected={event=>{
      const next=tabs[event.nativeEvent.position];
      if(!next)return;
      setTab(next);
      setVisited(previous=>previous.has(next)?previous:new Set([...previous,next]));
    }}>
      {tabs.map(name=><View key={name} collapsable={false} style={{width:"100%",height:"100%",backgroundColor:colors.bg.canvas}} accessibilityElementsHidden={tab!==name} importantForAccessibility={tab===name?"auto":"no-hide-descendants"}>
        {visited.has(name)?renderPage(name):<ActivityIndicator color={colors.accent.text} style={{margin:24}}/>}
      </View>)}
    </PagerView>
    </>}
    {executionSheet&&executionHost?.client?<TaskExecutionSheet key={executionSheet.serverId+":"+executionSheet.deviceId+":"+executionHost.epoch+":"+executionSheet.task.id} client={executionHost.client} serverId={executionSheet.serverId} deviceId={executionSheet.deviceId} task={executionSheet.task} hostName={executionHost.profile.displayName} onClose={()=>setExecutionSheet(null)} onOpenConversation={(conversationId,anchorMessageId)=>onSelectConversation({serverId:executionSheet.serverId,conversationId,...(anchorMessageId!==undefined?{anchorMessageId}:{})})}/>:null}
    {automation&&automationHost?.client?<AutomationDetailSheet key={scopeKey(automationHost)+":"+automation.id} client={automationHost.client}
      serverId={automation.serverId} deviceId={automation.deviceId} epoch={automation.epoch} hostName={automationHost.profile.displayName} id={automation.id}
      unavailable={!queries[hosts.indexOf(automationHost)]?.isSuccess||Boolean(queries[hosts.indexOf(automationHost)]?.isError)||["requested","draining","restarting"].includes(queries[hosts.indexOf(automationHost)]?.data?.restartState??"")}
      onClose={()=>setAutomation(null)} onRuns={()=>{setRunSheet({...automation,jobId:automation.id});setAutomation(null);}}
      onEditSchedule={()=>{setScheduledSheet({...automation,jobId:automation.id});setAutomation(null);}}
      onThread={conversationId=>{setAutomation(null);onSelectConversation({serverId:automation.serverId,conversationId});}}/>:null}
    {scheduledSheet&&sheetClient&&sheetHost?<ScheduledTasksSheet key={scheduledSheet.serverId+":"+sheetHost.profile.deviceId+":"+sheetHost.epoch+":"+(scheduledSheet.jobId??"new")} client={sheetClient} serverId={scheduledSheet.serverId} deviceId={scheduledSheet.deviceId} initialJobId={scheduledSheet.jobId} startCreate={scheduledSheet.create} onClose={()=>setScheduledSheet(null)}
      onOpenRunHistory={jobId=>{setScheduledSheet(null);setRunSheet({serverId:sheetHost.profile.serverId,deviceId:sheetHost.profile.deviceId,jobId});}}/>:null}
    {runSheet&&runHost?.client?<ScheduledRunsSheet key={runSheet.serverId+":"+runSheet.deviceId+":"+runHost.epoch+":"+(runSheet.initialRun?.id??runSheet.initialRunId??runSheet.jobId??"all")}
      client={runHost.client} serverId={runSheet.serverId} deviceId={runSheet.deviceId} hostName={runHost.profile.displayName}
      jobId={runSheet.jobId} initialRun={runSheet.initialRun} initialRunId={runSheet.initialRunId} onClose={()=>setRunSheet(null)}
      onOpenTask={task=>{setRunSheet(null);setExecutionSheet({serverId:runSheet.serverId,deviceId:runSheet.deviceId,task});}}
      onOpenConversation={(conversationId,anchorMessageId)=>onSelectConversation({serverId:runSheet.serverId,conversationId,...(anchorMessageId!==undefined?{anchorMessageId}:{})})}/>:null}
  </View>;
}

const styles=StyleSheet.create({
  tabs:{flexDirection:"row",borderBottomWidth:StyleSheet.hairlineWidth},
  tab:{flex:1,minHeight:44,alignItems:"center",justifyContent:"center",borderBottomWidth:2},
  content:{paddingBottom:24},
  host:{borderBottomWidth:StyleSheet.hairlineWidth,paddingVertical:8},
  heading:{flexDirection:"row",alignItems:"center",paddingHorizontal:16,paddingVertical:12,gap:10},
  section:{paddingHorizontal:16,paddingTop:20,paddingBottom:7,fontSize:12,fontWeight:"600",textTransform:"uppercase",letterSpacing:.6},
  row:{flexDirection:"row",alignItems:"center",paddingHorizontal:16,paddingVertical:10,gap:8,borderBottomWidth:StyleSheet.hairlineWidth,minHeight:54},
  action:{flexDirection:"row",alignItems:"center",justifyContent:"center",paddingHorizontal:8,minHeight:44,gap:5,borderWidth:1},
  link:{minWidth:44,minHeight:44,alignItems:"center",justifyContent:"center"},
  empty:{paddingHorizontal:16,paddingVertical:10,fontSize:13}
});
