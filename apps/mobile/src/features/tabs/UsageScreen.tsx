import { BackendName } from "../../components/BackendIcon";
import {appsPollInterval} from "@nexus/client/mcpRoutes";
import {CodexAppsControl} from "../skills/CodexAppsControl";
import React, { useEffect, useRef, useState } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { ActivityIndicator, Alert, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { BACKEND_DISPLAY_ORDER, BACKEND_LABELS, type BackendKind, type ProviderOperationSummary } from "@nexus/client/types";
import { useAuth, type HostConnection } from "../../state/authStore";
import {useScreenActive} from "../../state/screenActivity";
import { useTheme } from "../../theme";
import { useI18n } from "../../i18n/I18nProvider";
import { StatusBadge } from "../../components/StatusBadge";
import { UsageSummary } from "./UsageSummary";
import { aggregateUsageRows, type UsageRow } from "../../utils/usageGroups";
import { usageEntryFromQuery, usageQueryKey, usageQueryOptions } from "../../utils/usageQueries";
import { OperationSheet,type OperationTarget } from "./OperationSheet";
import {providerLabel,workspaceSummary} from "../../utils/integrationStatus";
import { canRestartHost, hostManagementKey, requestHostRestart, restartPhase } from "../../utils/hostRestart";
import { ProviderPermissionsSheet } from "./ProviderPermissionsSheet";
import { DecisionModelSection, decisionModelKey } from "./DecisionModelSection";
import { HostManagementSheet } from "./HostManagementSheet";
import { ChevronRight } from "lucide-react-native";
import { HostSelector } from "../../components/HostSelector";
import { resolveHostIndex } from "../../utils/hostSelection";
import { ScreenTabs } from "../../components/ScreenTabs";
import { RetainedPane } from "../../components/RetainedPane";

const hostKey=(host:HostConnection)=>JSON.stringify([host.profile.serverId,host.profile.deviceId,host.epoch]);
const USAGE_GROUPS_CACHE_KEY="nexus.usage.groups.v1";
type SavedGroupShape=Array<{id?:string;name:string}>;
type SavedGroupsCache=Record<string,Partial<Record<BackendKind,SavedGroupShape>>>;
const hostGroupsKey=(host:HostConnection)=>`${host.profile.serverId}:${host.profile.deviceId}`;
export function UsageScreen() {
  const screenActive=useScreenActive();
  const {hosts,activeProfile}=useAuth();
  const {theme:{colors,radius}}=useTheme();
  const queryClient=useQueryClient();
  const viewIndex=resolveHostIndex(hosts,activeProfile?.serverId??null);
  const viewHost=hosts[viewIndex];
  const [target,setTarget]=useState<OperationTarget|null>(null);
  const [permissionTarget,setPermissionTarget]=useState<{hostKey:string;backend:BackendKind}|null>(null);
  const [starting,setStarting]=useState<Record<string,"install"|"enable"|"update"|undefined>>({});
  const startingRef=useRef(new Set<string>());
  const restartLocks=useRef(new Set<string>());
  const [restartSubmitting,setRestartSubmitting]=useState<Record<string,boolean>>({});
  const [pullRefreshingScope,setPullRefreshingScope]=useState<string|null>(null);
  const [tabs,setTabs]=useState<Record<string,"usage"|"management">>({});
  const [managementTabs,setManagementTabs]=useState<Record<string,"providers"|"host"|"decision">>({});
  const [savedGroups,setSavedGroups]=useState<SavedGroupsCache>({});
  useEffect(()=>{
    let alive=true;
    void AsyncStorage.getItem(USAGE_GROUPS_CACHE_KEY).then(raw=>{
      if(!alive||!raw)return;
      try{
        const parsed=JSON.parse(raw) as unknown;
        if(parsed&&typeof parsed==="object"&&!Array.isArray(parsed))setSavedGroups(parsed as SavedGroupsCache);
      }catch{/* Ignore malformed cache. */}
    }).catch(()=>undefined);
    return()=>{alive=false;};
  },[]);
  const scope=viewHost?hostKey(viewHost):"no-host";
  const tab=tabs[scope]??"usage";
  const managementTab=managementTabs[scope]??"providers";
  const refreshLock=useRef(false);
  const {locale}=useI18n();
  const L=(ja:string,en:string)=>locale==="ja"?ja:en;
  const usage=useQueries({queries:hosts.flatMap((h,i)=>BACKEND_DISPLAY_ORDER.map(backend=>usageQueryOptions(h,backend,screenActive&&i===viewIndex&&tab==="usage"&&!(target?.hostKey===hostKey(h)&&target.backend===backend&&target.action==="login"))))});
  const management=useQueries({queries:hosts.map(h=>({queryKey:["provider-management",h.profile.serverId,h.profile.deviceId],enabled:Boolean(h.client&&screenActive),queryFn:({signal})=>h.client!.getProviderManagement(signal),staleTime:15_000,refetchInterval:screenActive?15_000:false}))});
  const operations=useQueries({queries:hosts.map(h=>({queryKey:["provider-operations",h.profile.serverId,h.profile.deviceId],enabled:Boolean(h.client&&screenActive),queryFn:({signal})=>h.client!.listProviderOperations(signal),staleTime:5_000,refetchInterval:(query:{state:{data:ProviderOperationSummary[]|undefined}})=>screenActive?(query.state.data?.some(o=>o.state==="running")?2_500:30_000):false,retry:false}))});
  const integrations=useQuery({
    queryKey:["native-mcp-status",viewHost?.profile.serverId,viewHost?.profile.deviceId],
    enabled:Boolean(viewHost?.client&&screenActive&&tab==="management"&&managementTab==="providers"),
    refetchInterval:q=>appsPollInterval(q.state.data?.backends),
    queryFn:()=>viewHost!.client!.getNativeMcpStatus(),staleTime:15000,retry:false
  });
  const hostStatus=useQuery({
    queryKey:viewHost?hostManagementKey(viewHost):["host-management","no-host"],
    enabled:Boolean(viewHost?.client&&screenActive&&tab==="management"),
    queryFn:({signal})=>viewHost!.client!.getHostManagement(signal),
    refetchInterval:screenActive&&tab==="management"?5_000:false,retry:false
  });
  const online=Boolean(viewHost?.client&&hostStatus.data?.serverId===viewHost.profile.serverId&&!hostStatus.isError);
  const phase=restartPhase(hostStatus.data,online);
  const restartInProgress=["requested","draining","restarting","reconnecting"].includes(phase)||Boolean(restartSubmitting[scope]);
  const canRestart=canRestartHost(hostStatus.data,online)&&!restartInProgress;
  const previousOperations=useRef<Record<string,string>>({});
  // Refresh installed/latest versions on operation transitions, including work
  // started by another view. Polling the host also covers operations owned by other devices.
  useEffect(()=>{
    hosts.forEach((host,index)=>{
      if(!screenActive||!operations[index].isSuccess)return;
      const signature=JSON.stringify(operations[index].data);
      const key=hostKey(host);
      if(previousOperations.current[key]!==signature){
        previousOperations.current[key]=signature;
        void management[index].refetch();
      }
    });
  },[screenActive,JSON.stringify(operations.map(q=>q.data)),JSON.stringify(hosts.map(hostKey))]);
  const usageForHost=(index:number)=>usage.slice(index*BACKEND_DISPLAY_ORDER.length,(index+1)*BACKEND_DISPLAY_ORDER.length);
  const viewUsage=viewHost?usageForHost(viewIndex):[];
  const refreshHost=async(host:HostConnection)=>{
    const i=hosts.findIndex(h=>h.client&&hostKey(h)===hostKey(host));
    if(i<0)return;
    const usageQueries=target?.action==="login"&&target.hostKey===hostKey(host)?[]:usageForHost(i);
    await Promise.allSettled([...usageQueries,management[i],operations[i]].map(q=>q.refetch()));
  };
  // Only a user's pull gesture owns the RefreshControl; polling is silent.
  const refreshCurrent=async()=>{
    if(!viewHost?.client||refreshLock.current)return;
    const key=tab==="usage"?scope+":usage":scope+":management:"+managementTab;
    refreshLock.current=true;setPullRefreshingScope(key);
    try{
      if(tab==="usage"){
        const results=await Promise.allSettled(viewUsage.map(q=>q.refetch()));
        if(results.some(r=>r.status==="rejected"||r.value.isError)){
          Alert.alert(L("更新できませんでした","Refresh incomplete"),viewHost.profile.displayName+" · "+L("下に引いて再試行してください。","Pull down to try again."));
        }
      }else if(managementTab==="providers"){
        const results=await Promise.allSettled([management[viewIndex],operations[viewIndex],hostStatus,integrations].map(q=>q.refetch()));
        if(results.some(r=>r.status==="rejected"||r.value.isError)){
          Alert.alert(L("更新できませんでした","Refresh incomplete"),viewHost.profile.displayName+" · "+L("下に引いて再試行してください。","Pull down to try again."));
        }
      }else if(managementTab==="host"){
        const results=await Promise.allSettled([
          hostStatus.refetch(),
          queryClient.refetchQueries({queryKey:["host-devices",viewHost.profile.serverId,viewHost.profile.deviceId,viewHost.epoch],exact:true}),
          queryClient.invalidateQueries({queryKey:["system-activity",viewHost.profile.serverId,viewHost.profile.deviceId]}),
          queryClient.invalidateQueries({queryKey:["client-info",viewHost.profile.serverId,viewHost.profile.deviceId]})
        ]);
        const statusResult=results[0];
        if(statusResult.status==="rejected"||statusResult.value.isError||results.some(r=>r.status==="rejected")){
          Alert.alert(L("更新できませんでした","Refresh incomplete"),viewHost.profile.displayName+" · "+L("下に引いて再試行してください。","Pull down to try again."));
        }
      }else{
        const decisionKey=decisionModelKey(viewHost.profile.serverId,viewHost.profile.deviceId);
        await queryClient.refetchQueries({queryKey:decisionKey,exact:true});
        if(queryClient.getQueryState(decisionKey)?.status==="error"){
          Alert.alert("Refresh incomplete",viewHost.profile.displayName+" · Pull down to try again.");
        }
      }
    }finally{
      refreshLock.current=false;setPullRefreshingScope(null);
    }
  };
  const pullRefresh=()=>void refreshCurrent();
  const selectedHost=target?hosts.find(h=>h.client&&hostKey(h)===target.hostKey):null;
  // A provider login can replace the account. Never reuse the old usage after it.
  useEffect(()=>{
    if(target?.action!=="login"||!selectedHost)return;
    const key=usageQueryKey(selectedHost,target.backend);
    void queryClient.cancelQueries({queryKey:key,exact:true}).then(()=>queryClient.removeQueries({queryKey:key,exact:true}));
  },[target?.hostKey,target?.backend,target?.action,selectedHost?.profile.serverId,selectedHost?.profile.deviceId,queryClient]);
  const permissionHost=permissionTarget?hosts.find(h=>h.client&&hostKey(h)===permissionTarget.hostKey):null;
  useEffect(()=>{if(permissionTarget&&!permissionHost)setPermissionTarget(null);},[permissionTarget,permissionHost]);
  useEffect(()=>{if(target&&!selectedHost)setTarget(null);},[target,selectedHost]);

  const rowAction=(label:string,onPress:()=>void,disabled=false,busy=false)=><Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{disabled:disabled||busy,busy}} disabled={disabled||busy} onPress={onPress} style={({pressed})=>[styles.managementButton,{borderRadius:radius.sm,borderColor:disabled&&!busy?colors.border.subtle:colors.accent.border,backgroundColor:disabled&&!busy?colors.bg.subtle:pressed?colors.accent.soft:colors.bg.canvas}]}>{busy?<ActivityIndicator size="small" color={colors.accent.text}/>:<Text style={{fontSize:12,color:disabled?colors.fg.muted:colors.accent.text,fontWeight:"600"}}>{label}</Text>}</Pressable>;
  const operationKey=(host:HostConnection,backend:BackendKind)=>hostKey(host)+":"+backend;
  async function startMaintenance(host:HostConnection,backend:BackendKind,action:"install"|"enable"|"update"){
    const key=operationKey(host,backend);
    if(!host.client||startingRef.current.has(key))return;
    startingRef.current.add(key);setStarting(prev=>({...prev,[key]:action}));
    try {
      const op=await host.client.startProviderOperation(backend,action);
      const summary:ProviderOperationSummary={id:op.id,backend:op.backend,action:op.action,state:op.state};
      queryClient.setQueryData<ProviderOperationSummary[]>(["provider-operations",host.profile.serverId,host.profile.deviceId],prev=>[...(prev??[]).filter(x=>x.id!==op.id),summary]);
      void queryClient.invalidateQueries({queryKey:["provider-management",host.profile.serverId,host.profile.deviceId],exact:true});
      void queryClient.invalidateQueries({queryKey:["provider-operations",host.profile.serverId,host.profile.deviceId],exact:true});
    }catch(error){
      Alert.alert("Provider request failed",error instanceof Error?error.message:String(error));
      void queryClient.invalidateQueries({queryKey:["provider-operations",host.profile.serverId,host.profile.deviceId],exact:true});
      void queryClient.invalidateQueries({queryKey:["provider-management",host.profile.serverId,host.profile.deviceId],exact:true});
    }finally{
      startingRef.current.delete(key);setStarting(prev=>({...prev,[key]:undefined}));
    }
  }
  function confirmRestart(host:HostConnection,onAccepted?:()=>void){
    const key=hostKey(host),startedAt=hostStatus.data?.startedAt;
    if(key!==scope||!canRestart||!startedAt||restartLocks.current.has(key))return;
    Alert.alert(L("Nexusを再起動しますか？","Restart Nexus?"),host.profile.displayName+" · "+L("実行中の処理が終了してからNexusを再起動します。","Nexus will restart after running work has finished."),[
      {text:L("キャンセル","Cancel"),style:"cancel"},
      {text:L("再起動","Restart"),onPress:()=>{void (async()=>{
        if(restartLocks.current.has(key))return;
        restartLocks.current.add(key);setRestartSubmitting(prev=>({...prev,[key]:true}));
        try{
          await requestHostRestart(queryClient,host,startedAt);
          onAccepted?.();
        }catch(error){
          Alert.alert(L("再起動を確認できません","Restart unconfirmed"),error instanceof Error?error.message:String(error));
        }finally{
          await Promise.allSettled([
            queryClient.invalidateQueries({queryKey:hostManagementKey(host),exact:true}),
            queryClient.invalidateQueries({queryKey:["system-activity",host.profile.serverId,host.profile.deviceId],exact:true}),
            queryClient.invalidateQueries({queryKey:["client-info",host.profile.serverId,host.profile.deviceId],exact:true}),
            refreshHost(host)
          ]);
          restartLocks.current.delete(key);setRestartSubmitting(prev=>({...prev,[key]:false}));
        }
      })();}}
    ]);
  }
  // When the host comes back, do not wait for the normal provider polling interval.
  const previousRestart=useRef<{scope:string;active:boolean}|null>(null);
  useEffect(()=>{
    if(previousRestart.current?.scope===scope&&previousRestart.current.active&&!restartInProgress&&online&&viewHost)void refreshHost(viewHost);
    previousRestart.current={scope,active:restartInProgress};
  },[scope,restartInProgress,online]);

  const rawUsageRows=aggregateUsageRows(viewHost?[{hostId:viewHost.profile.serverId,hostName:viewHost.profile.displayName,
    entries:BACKEND_DISPLAY_ORDER.flatMap((backend,index)=>{
      if(target?.hostKey===scope&&target.backend===backend&&target.action==="login")return [];
      const entry=usageEntryFromQuery(backend,viewUsage[index],Boolean(viewHost.client));
      return entry?[entry]:[];
    }),stale:!viewHost.client}]:[]);
  const currentHostGroupsKey=viewHost?hostGroupsKey(viewHost):"";
  const observedSignature=viewHost?BACKEND_DISPLAY_ORDER.map(backend=>{
    const backendRows=rawUsageRows.filter(r=>r.backend===backend);
    const hasReal=backendRows.some(r=>r.available&&(r.group.id||r.group.name));
    return hasReal?JSON.stringify([backend,backendRows.map(r=>({...(r.group.id?{id:r.group.id}:{}),name:r.group.name}))]):"";
  }).filter(Boolean).join("|"):"";
  useEffect(()=>{
    if(!currentHostGroupsKey||!observedSignature)return;
    setSavedGroups(prev=>{
      const current={...(prev[currentHostGroupsKey]??{})};
      let changed=false;
      for(const part of observedSignature.split("|")){
        const [backend,groups]=JSON.parse(part) as [BackendKind,SavedGroupShape];
        if(JSON.stringify(current[backend])!==JSON.stringify(groups)){
          current[backend]=groups;changed=true;
        }
      }
      if(!changed)return prev;
      const next={...prev,[currentHostGroupsKey]:current};
      void AsyncStorage.setItem(USAGE_GROUPS_CACHE_KEY,JSON.stringify(next)).catch(()=>undefined);
      return next;
    });
  },[currentHostGroupsKey,observedSignature]);
  const usageRows:UsageRow[]=rawUsageRows.flatMap(row=>{
    if(row.available||row.unavailable||row.group.name||!viewHost)return [row];
    const remembered=savedGroups[currentHostGroupsKey]?.[row.backend];
    if(!remembered||remembered.length<=1)return [row];
    return remembered.map((g,idx)=>({
      ...row,
      key:`${row.key}:reserved:${g.id??g.name??idx}`,
      group:{...(g.id?{id:g.id}:{}),name:g.name,fiveHour:null,weekly:null,other:[]}
    }));
  });
  return <View style={{flex:1,backgroundColor:colors.bg.chrome}}>
    <HostSelector/>
    <ScreenTabs tabs={[{id:"usage",label:L("利用枠","Usage")},{id:"management",label:L("管理","Management")}]} value={tab} onChange={value=>setTabs(previous=>({...previous,[scope]:value}))}/>
    <View key={scope} style={{flex:1,position:"relative",backgroundColor:colors.bg.canvas,borderTopLeftRadius:radius.sheet,borderTopRightRadius:radius.sheet,overflow:"hidden"}}>
      <RetainedPane active={tab==="usage"}>
      <ScrollView style={{flex:1}}
        contentContainerStyle={styles.content} refreshControl={<RefreshControl refreshing={pullRefreshingScope===scope+":usage"&&tab==="usage"} onRefresh={pullRefresh} tintColor={colors.fg.secondary}/>}>
        {viewHost?.client?<UsageSummary rows={usageRows} showHosts={false}/>:<Text style={{fontSize:13,color:colors.fg.secondary,paddingVertical:12}}>{viewHost?L("設定から再ペアリングしてください。","Pair again in Settings."):L("設定からホストを追加してください。","Pair a host in Settings.")}</Text>}
      </ScrollView>
      </RetainedPane>
      <RetainedPane active={tab==="management"}>
      {viewHost?<>
      <ScreenTabs compact
        tabs={[
          {id:"providers",label:L("プロバイダー","Providers")},
          {id:"host",label:L("ホスト","Host")},
          {id:"decision",label:"Decision"},
        ] as const}
        value={managementTab}
        onChange={value=>setManagementTabs(previous=>({...previous,[scope]:value}))}
      />
      <View style={{flex:1,position:"relative"}}>
      <RetainedPane active={managementTab==="providers"}>
      <ScrollView style={{flex:1}}
        contentContainerStyle={styles.content} refreshControl={<RefreshControl refreshing={pullRefreshingScope===scope+":management:providers"&&tab==="management"} onRefresh={pullRefresh} tintColor={colors.fg.secondary}/>}>
      {(() => {
        const host=viewHost,index=viewIndex;
        const q=management[index],serverId=host.profile.serverId;
        const available=Boolean(q.isSuccess&&!q.isError&&host.client&&operations[index].isSuccess&&!operations[index].isError);
        const hostOperations=operations[index].data??[];
        const hostRestarting=restartInProgress||Boolean(q.data?.some(p=>p.hostRestarting));
        const latestMaintenance=(backend:BackendKind)=>[...hostOperations].reverse().find(o=>o.backend===backend&&o.action!=="login");
        const restartRequired=(backend:BackendKind)=>{
          const p=q.data?.find(e=>e.backend===backend);
          return p?.updateState==="restart_required"||latestMaintenance(backend)?.state==="restart_required";
        };
        const needsRestart=BACKEND_DISPLAY_ORDER.filter(restartRequired);
        const restartLabel=phase==="failed"?L("再起動失敗","Restart failed"):needsRestart.length?L("再起動が必要","Restart required"):hostStatus.data?.restartSupported===false?L("リモート再起動不可","Remote restart unavailable"):phase==="unconfirmed"&&!(hostStatus.isPending&&host.client)?L("再起動状態未確認","Restart status unconfirmed"):null;
        const restartA11y=phase==="draining"?L("処理終了を待機中","Waiting for running work"):phase==="reconnecting"?L("再接続中","Reconnecting…"):phase==="requested"?L("再起動受付済み","Restart requested"):hostRestarting?L("再起動中","Restarting…"):restartLabel;
        const managementWarning=!host.client?L("再ペアリングが必要","Pair again"):q.isError||operations[index].isError?L("管理状態未確認","Management unconfirmed"):null;
        const headerNote=[restartLabel,managementWarning].filter(Boolean).join(" · ");
        return <View key={serverId}>
          <View style={[styles.sectionHeader,{borderBottomWidth:StyleSheet.hairlineWidth,borderBottomColor:colors.border.subtle}]}>
            <View style={{flex:1,minWidth:0,justifyContent:"center"}}>
              <Text accessibilityRole="header" style={{fontSize:13,fontWeight:"600",color:colors.fg.secondary}}>{L(BACKEND_DISPLAY_ORDER.length+" 件のプロバイダー",BACKEND_DISPLAY_ORDER.length+" providers")}</Text>
              <Text numberOfLines={1} style={{fontSize:12,minHeight:16,color:needsRestart.length||phase==="failed"||managementWarning?colors.status.attention:colors.fg.secondary}}>{headerNote}</Text>
            </View>
            {hostStatus.data?.restartSupported!==false?rowAction(restartA11y&&hostRestarting?`${L("再起動","Restart")} (${restartA11y})`:L("再起動","Restart"),()=>confirmRestart(host),!canRestart||hostRestarting||Boolean(target||permissionTarget),hostRestarting):null}
          </View>
          {BACKEND_DISPLAY_ORDER.map(backend=>{
            const p=host.client?q.data?.find(e=>e.backend===backend):undefined;
            const pending=hostOperations.find(o=>o.backend===backend&&o.state==="running");
            const lastMaintenance=latestMaintenance(backend);
            const restart=restartRequired(backend);
            const action=pending?.action??p?.maintenanceAction??starting[operationKey(host,backend)];
            const working=Boolean(starting[operationKey(host,backend)]||action||p?.updateState==="updating");
            const disabled=!available||!p||p.busy||Boolean(target)||hostRestarting||restart||working;
            const missing=p?.installation==="missing",unknown=p?.installation==="unknown";
            const installed=p?.installation==="installed"||(p?.installation===undefined&&p?.configured);
            const label=p?missing?"Not installed":unknown?"Installation unknown":installed&&p.versionSupported===false?"Unsupported CLI version":!p.configured?(installed?"Disabled":"Not configured"):providerLabel(p,L):"—";
            const maintenanceAction=missing&&p?.installSupported?"install":installed&&!p?.configured&&p?.enableSupported?"enable":null;
            const maintenanceLabel=maintenanceAction==="install"?"Install":"Enable";
            const configurationMessage=p?.configurationBlocker==="provider_config_incompatible"?"Incompatible host configuration":p?.configurationBlocker==="provider_config_changed"?"Host configuration changed":p?.configurationBlocker?"Host configuration unavailable":null;
            const state=action==="install"?"Installing…":action==="enable"?"Enabling…":action==="login"?"Authenticating…":working?"Updating…":restart?"Restart required":configurationMessage??(lastMaintenance?.state==="failed"?(lastMaintenance.action==="install"?"Install failed":lastMaintenance.action==="enable"?"Enable failed":"Update failed"):missing?(p?.installSupported?null:"Install manually"):unknown?"Check the CLI on this host":installed&&p?.versionSupported===false?"Install a supported version manually":p?.configured?(p?.updateState==="up_to_date"?"Up to date":p?.updateState==="available"?"Update available":"Version unknown"):installed&&!p?.enableSupported?"Enable in host configuration":null);
            const stateColor=restart||lastMaintenance?.state==="failed"||configurationMessage?colors.status.attention:colors.fg.secondary;
            const detailOp=pending??(restart||lastMaintenance?.state==="failed"?lastMaintenance:undefined);
            const detailsOpen=permissionTarget?.hostKey===hostKey(host)&&permissionTarget.backend===backend;
            const version=[p?.version,p?.configured?(p.runtime==="running"?"Running":p.runtime==="idle"?"Idle":null):null,p?.busy&&p.runtime!=="running"?"Busy":null].filter(Boolean).join(" · ");
            const openOperation=(operation:OperationTarget,fromDetails=false)=>{
              if(fromDetails)setPermissionTarget(null);
              setTarget(operation);
            };
            const renderActions=(details=false,blocked=false)=>{
              const locked=blocked||(!details&&Boolean(permissionTarget));
              const disabledAction=disabled||locked;
              const maintenanceBusy=action==="install"||action==="enable";
              const updateBusy=action==="update"||(!maintenanceAction&&working&&action!=="login");
              return <>
                {maintenanceAction?rowAction(maintenanceLabel,()=>Alert.alert(maintenanceLabel+" "+BACKEND_LABELS[backend].full+"?",maintenanceAction==="install"?"Install the official CLI on this host and enable it in Nexus. A restart will be required.":"Enable the installed CLI on this host. A restart will be required.",[{text:"Cancel",style:"cancel"},{text:maintenanceLabel,onPress:()=>void startMaintenance(host,backend,maintenanceAction)}]),disabledAction,maintenanceBusy):
                  p?.configured&&installed&&p.updateSupported&&p.updateState==="available"?rowAction("Update",()=>Alert.alert("Update "+BACKEND_LABELS[backend].full+"?","The CLI will be updated without restarting Nexus.",[{text:"Cancel",style:"cancel"},{text:"Update",onPress:()=>void startMaintenance(host,backend,"update")}]),disabledAction,updateBusy):null}
                {pending?.action==="login"?rowAction("Continue",()=>openOperation({hostKey:hostKey(host),backend,action:"login",operationId:pending.id},details),!available||Boolean(target)||hostRestarting||locked):
                  p?.configured&&installed&&p.loginSupported?rowAction(p.auth==="authenticated"?L("再ログイン","Sign in again"):L("ログイン","Login"),()=>openOperation({hostKey:hostKey(host),backend,action:"login"},details),disabledAction,action==="login"):null}
                {detailOp&&detailOp.action!=="login"?rowAction("Operation details",()=>openOperation({hostKey:hostKey(host),backend,action:detailOp.action,operationId:detailOp.id},details),!available||Boolean(target)||locked):null}
              </>;
            };
            const hasQuickAction=Boolean(maintenanceAction||p?.configured&&installed&&p.updateSupported&&p.updateState==="available"||pending?.action==="login"||p?.configured&&installed&&p.loginSupported);
            const appsRow=backend==="codex"&&!integrations.isError?integrations.data?.backends.find(r=>r.backend==="codex"):undefined;
            const authColor=q.isError?colors.fg.secondary:p?.auth==="required"?colors.status.attention:p?.auth==="authenticated"?colors.status.success:colors.fg.secondary;
            const inlineBusy=Boolean(
              (action==="install"||action==="enable")&&maintenanceAction||
              (action==="update"||working&&action!=="login")&&(p?.configured&&installed&&p.updateSupported&&p.updateState==="available")||
              action==="login"&&(p?.configured&&installed&&p.loginSupported&&pending?.action!=="login")
            );
            const showState=Boolean(state&&state!=="Up to date"&&!inlineBusy);
            const authBadgeKind=q.isError?"offline":p?.auth==="required"?"attention":p?.auth==="authenticated"?"success":"neutral";
            const showAppsRow=Boolean(p?.configured&&host.client&&appsRow);
            return <View key={backend} style={[styles.managementCard,{backgroundColor:colors.bg.subtle,borderColor:colors.border.subtle,borderRadius:radius.md}]}>
              <Pressable accessibilityRole="button" accessibilityLabel={BACKEND_LABELS[backend].full+" details"} disabled={!available||Boolean(target||permissionTarget)} onPress={()=>setPermissionTarget({hostKey:hostKey(host),backend})} style={styles.providerRow}>
                <View style={{flex:1,minWidth:0,gap:5}}>
                  <View style={{flexDirection:"row",alignItems:"center",gap:8,flexWrap:"wrap"}}>
                    <BackendName backend={backend} size={18} style={{fontSize:15,fontWeight:"700",color:colors.fg.primary}}/>
                    <StatusBadge compact kind={authBadgeKind} label={p&&!q.isError?label:L("状態未確認","Unconfirmed")}/>
                  </View>
                  {version?<Text numberOfLines={1} style={{fontSize:12,color:colors.fg.secondary}}>{version}</Text>:null}
                  {p?.account&&!q.isError?<Text numberOfLines={1} style={{fontSize:13,color:colors.fg.primary}}>{p.account}</Text>:null}
                  {p?.configured&&appsRow?.appsEnabled!==false?<Text numberOfLines={1} style={{fontSize:12,minHeight:16,color:colors.fg.secondary}}>{integrations.data||integrations.isError?workspaceSummary(integrations.isError?undefined:integrations.data?.backends.find(row=>row.backend===backend),L):""}</Text>:null}
                  {showState?<Text style={{fontSize:12,color:stateColor,fontWeight:restart||working?"600":"400"}}>{state}{p?.updateState==="available"&&p.latestVersion?" · "+p.latestVersion:""}</Text>:null}
                </View>
                <ChevronRight size={18} color={colors.fg.muted}/>
              </Pressable>
              {showAppsRow||hasQuickAction?<View style={[styles.cardFooter,{borderTopColor:colors.border.subtle}]}>
                {showAppsRow&&appsRow?<CodexAppsControl key={scope} client={host.client!} row={appsRow} busy={p!.busy}
                  disabled={hostRestarting||!available||restart||working||!!target} refresh={integrations.refetch}/>:null}
                {hasQuickAction?<View style={styles.providerActions}>{renderActions()}</View>:null}
              </View>:null}
              {detailsOpen&&permissionHost?<ProviderPermissionsSheet key={permissionTarget.hostKey+":"+backend} host={permissionHost}
                backend={backend} onClose={()=>setPermissionTarget(null)} onRefresh={()=>refreshHost(permissionHost)}
                restartDisabled={!canRestart||hostRestarting} onRestart={()=>confirmRestart(permissionHost,()=>setPermissionTarget(prev=>prev?.hostKey===hostKey(permissionHost)&&prev.backend===backend?null:prev))}
                renderOverview={blocked=><View style={{gap:10}}>
                  <Text accessibilityRole="header" style={{fontSize:16,fontWeight:"700",color:colors.fg.primary}}>Overview</Text>
                  {version?<Text style={{fontSize:13,color:colors.fg.secondary}}>{version}</Text>:null}
                  <Text style={{fontSize:13,color:authColor}}>{label}</Text>
                  {p?.account?<Text selectable style={{fontSize:13,color:colors.fg.secondary}}>{p.account}</Text>:null}
                  {state?<Text style={{fontSize:13,color:stateColor}}>{state}{p?.updateState==="available"&&p.latestVersion?" · "+p.latestVersion:""}</Text>:null}
                  {p?.configured&&backend==="opencode"&&!p.loginSupported?<Text style={{fontSize:12,color:colors.fg.secondary}}>Login unavailable on this host</Text>:null}
                  <View style={styles.providerActions}>{renderActions(true,blocked)}</View>
                </View>}/>:null}
            </View>;
          })}
        </View>;
      })()}
      </ScrollView>
      </RetainedPane>
      <RetainedPane active={managementTab==="host"}>
      <ScrollView style={{flex:1}}
        contentContainerStyle={[styles.content,{paddingTop:8}]} refreshControl={<RefreshControl refreshing={pullRefreshingScope===scope+":management:host"&&tab==="management"} onRefresh={pullRefresh} tintColor={colors.fg.secondary}/>}>
        {viewHost.client?(tab==="management"&&managementTab==="host"?<HostManagementSheet embedded key={hostKey(viewHost)} host={viewHost} onClose={()=>{}}/>:null):<Text style={{fontSize:13,color:colors.fg.secondary,paddingVertical:12}}>{L("設定から再ペアリングしてください。","Pair again in Settings.")}</Text>}
      </ScrollView>
      </RetainedPane>
      <RetainedPane active={managementTab==="decision"}>
      <ScrollView style={{flex:1}}
        contentContainerStyle={styles.content} refreshControl={<RefreshControl refreshing={pullRefreshingScope===scope+":management:decision"&&tab==="management"} onRefresh={pullRefresh} tintColor={colors.fg.secondary}/>}>
        {viewHost.client?<DecisionModelSection key={hostKey(viewHost)} client={viewHost.client} serverId={viewHost.profile.serverId} deviceId={viewHost.profile.deviceId}/>:<Text style={{fontSize:13,color:colors.fg.secondary,paddingVertical:12}}>Pair again in Settings.</Text>}
      </ScrollView>
      </RetainedPane>
      </View>
      </>:<ScrollView style={{flex:1}} contentContainerStyle={styles.content}><Text style={{fontSize:13,color:colors.fg.secondary,paddingVertical:12}}>Pair a host in Settings.</Text></ScrollView>}
      </RetainedPane>
    </View>
    {target&&selectedHost?<OperationSheet key={target.hostKey+":"+target.backend+":"+target.action+":"+(target.operationId??"new")} host={selectedHost} target={target} onClose={()=>setTarget(null)} onRefresh={()=>{void refreshHost(selectedHost);void queryClient.invalidateQueries({queryKey:["native-mcp-status",selectedHost.profile.serverId,selectedHost.profile.deviceId]});}}/>:null}
  </View>;
}
const styles=StyleSheet.create({
  content:{paddingHorizontal:16,paddingTop:4,paddingBottom:24},
  sectionHeader:{minHeight:56,paddingVertical:6,flexDirection:"row",alignItems:"center",justifyContent:"space-between",gap:12},
  sectionTitle:{fontSize:15,fontWeight:"700"},
  managementCard:{borderWidth:StyleSheet.hairlineWidth,marginTop:10,paddingHorizontal:14,paddingVertical:12,gap:10},
  cardFooter:{borderTopWidth:StyleSheet.hairlineWidth,paddingTop:10,gap:8},
  providerRow:{minHeight:44,flexDirection:"row",alignItems:"center",gap:12},
  providerActions:{flexDirection:"row",flexWrap:"wrap",alignItems:"center",gap:8},
  rowAction:{minHeight:40,justifyContent:"center",paddingHorizontal:7},
  managementButton:{minHeight:44,minWidth:72,alignItems:"center",justifyContent:"center",paddingHorizontal:12,borderWidth:1},
});
