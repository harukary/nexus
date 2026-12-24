import { BackendName } from "../../components/BackendIcon";
import {OperationSheet,type OperationTarget} from "../tabs/OperationSheet";
import {loginAction} from "../../utils/integrationStatus";
import {usageQueryKey} from "../../utils/usageQueries";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { AppState, Linking, Alert, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import { ThemedSwitch } from "../../components/ThemedSwitch";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ArrowLeft, ChevronRight } from "lucide-react-native";
import { StatusBadge } from "../../components/StatusBadge";
import { NexusApiError } from "@nexus/client/client";
import { BACKEND_DISPLAY_ORDER, BACKEND_LABELS, type SharedContextUpdateResult, type SharedSkill, type NativeMcpRouteView, type BackendKind } from "@nexus/client/types";
import {CodexAppsControl} from "./CodexAppsControl";
import {managedMcpState,managedMcpStateLabel,managedMcpNeedsAttention,connectionHasOverlap,type ManagedMcpState,appsPollInterval,codexOverlap,serviceDirectory,serviceGroup,workspaceRoutes,mcpActivationConflicts,nativeOverlapLabels,nativeMcpInstructions,type McpActivationTarget} from "@nexus/client/mcpRoutes";
import { KeyboardAvoidingScreen } from "../../components/keyboard";
import { RetainedPane } from "../../components/RetainedPane";
import {ScreenTabs} from "../../components/ScreenTabs";
import { useI18n } from "../../i18n/I18nProvider";
import { useAuth } from "../../state/authStore";
import { useScreenActive } from "../../state/screenActivity";
import { useAndroidBack } from "../../utils/useAndroidBack";
import { useTheme } from "../../theme";
import { DefinitionList } from "./SkillList";
import { MarkdownDefinitionPane } from "./MarkdownDefinitionPane";
import { SkillDetail } from "./SkillDetail";
import { SkillModeDropdown } from "./SkillModeDropdown";
import {SkillCatalogActions} from "./SkillPackageControls";
import {ExternalSkillControls} from "./ExternalSkillControls";
import {McpGatewayOAuthControls,NativeMcpAddSheet,NativeMcpGuidedLogin,NativeMcpRemoveButton,canBackendNativeLogin,oauthStatusForConnection} from "./NativeMcpControls";
import {HookContextPane} from "./HookContextPane";

const TABS = ["Skills", "Prompts", "Subagents", "MCP", "Hooks"] as const;
const MCP_STATUS = { configured: "mcpConfigured", pending: "mcpPending", disabled: "mcpDisabled", unavailable: "mcpUnavailable", conflict:"mcpConflict" } as const;

export function HostSharedContextPane() {
  const {activeProfile,hosts}=useAuth();
  const epoch=hosts.find(h=>h.profile.serverId===activeProfile?.serverId&&h.profile.deviceId===activeProfile?.deviceId)?.epoch;
  return <HostSharedContextContent key={JSON.stringify([activeProfile?.serverId,activeProfile?.deviceId,epoch])}/>;
}

function HostSharedContextContent() {
  const { apiClient, activeProfile, hosts } = useAuth();
  const host=hosts.find(h=>h.client===apiClient&&h.profile.serverId===activeProfile?.serverId&&h.profile.deviceId===activeProfile?.deviceId);
  const scope=host?JSON.stringify([host.profile.serverId,host.profile.deviceId,host.epoch]):"";
  const [login,setLogin]=useState<OperationTarget|null>(null);
  useEffect(()=>{if(login&&scope!==login.hostKey)setLogin(null);},[scope,login]);
  const { t,locale } = useI18n();
  const { theme: { colors,radius } } = useTheme();
  const screenActive = useScreenActive();
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<(typeof TABS)[number]>("Skills");
  const [selectedSkill, setSelectedSkill] = useState<string | null>(null);
  const [mcpService,setMcpService]=useState<string|null>(null);
  const [mcpConnection,setMcpConnection]=useState<string|null>(null);
  const [nativeOpen,setNativeOpen]=useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const updating = useRef(false);
  const [feedback, setFeedback] = useState<string|null>(null);
  useEffect(()=>{
    if(!feedback)return;
    const timer=setTimeout(()=>setFeedback(null),4000);
    return()=>clearTimeout(timer);
  },[feedback]);

  const queryKey = ["shared-context", activeProfile?.serverId, activeProfile?.deviceId] as const;
  const query = useQuery({
    queryKey,
    enabled: Boolean(apiClient && screenActive),
    queryFn: ({ signal }) => apiClient!.getSharedContextSettings(signal,tab==="MCP"),
    staleTime: 30_000,
    retry: false,
  });
  const data = apiClient&&(!query.isError||query.error instanceof NexusApiError&&query.error.kind==="network")?query.data:undefined;
  const management=useQuery({
    queryKey:["provider-management",activeProfile?.serverId,activeProfile?.deviceId],
    enabled:Boolean(apiClient&&screenActive&&tab==="MCP"),
    queryFn:({signal})=>apiClient!.getProviderManagement(signal),staleTime:15000,retry:false
  });
  const operations=useQuery({
    queryKey:["provider-operations",activeProfile?.serverId,activeProfile?.deviceId],
    enabled:Boolean(apiClient&&screenActive&&tab==="MCP"&&mcpService),
    queryFn:({signal})=>apiClient!.listProviderOperations(signal),staleTime:5000,retry:false
  });
  const nativeStatusQuery = useQuery({
    queryKey: ["native-mcp-status", activeProfile?.serverId, activeProfile?.deviceId] as const,
    enabled: Boolean(apiClient && screenActive && tab === "MCP"),
    refetchInterval:q=>appsPollInterval(q.state.data?.backends),
    queryFn: () => apiClient!.getNativeMcpStatus(),
    staleTime: 15_000,
    retry: false,
  });
  const oauthStatusQuery = useQuery({
    queryKey: ["mcp-oauth-status", activeProfile?.serverId, activeProfile?.deviceId] as const,
    enabled: Boolean(apiClient && screenActive && tab === "MCP"),
    queryFn: () => apiClient!.getMcpOAuthStatuses(),
    staleTime: 15_000,
    retry: false,
  });
  useEffect(()=>{if(tab==="MCP"&&screenActive&&apiClient)void query.refetch();},[tab,screenActive,apiClient]);
  const items = data?.skills.items ?? [];
  const detail = selectedSkill ? items.find(item => item.packageId === selectedSkill) ?? null : null;
  const closeDetail = useCallback(() => setSelectedSkill(null), []);

  async function update(key: string, action: () => Promise<SharedContextUpdateResult>) {
    if (updating.current) return;
    updating.current = true;
    setPending(key);
    setFeedback(null);
    try {
      await queryClient.cancelQueries({ queryKey });
      const { lifecycle, current } = await action();
      queryClient.setQueryData(queryKey, current);
      void queryClient.invalidateQueries({queryKey:["skill-package",activeProfile?.serverId,activeProfile?.deviceId,"shared"]});
      const names = (status: string) => BACKEND_DISPLAY_ORDER.filter(backend => lifecycle.runtime[backend]?.status === status)
        .map(backend => BACKEND_LABELS[backend].short).join(", ");
      const confirmed = names("catalog_reloaded");
      const future = names("future_sessions");
      const failed = names("failed");
      const parts = [t("sharedContextSaved")];
      if (confirmed) parts.push(t("sharedContextReloaded", { backends: confirmed }));
      if (future) parts.push(t("sharedContextFuture", { backends: future }));
      if (failed) parts.push(t("sharedContextReloadFailed", { backends: failed }));
      if(failed)Alert.alert(t("sharedContextReloadFailed",{backends:failed}),parts.join("\n"));
      else setFeedback(parts.join(" · "));
    } catch (error) {
      const partial = error instanceof NexusApiError && error.code === "shared_context_publication_failed";
      if (partial) {
        const details = error.details as Partial<SharedContextUpdateResult> | undefined;
        if (details?.current && details.lifecycle?.saved) queryClient.setQueryData(queryKey, details.current);
        void queryClient.invalidateQueries({queryKey:["skill-package",activeProfile?.serverId,activeProfile?.deviceId,"shared"]});
      }
      const nativeError=error instanceof NexusApiError&&error.code?.startsWith("native_mcp_");
      const removeError=error instanceof NexusApiError&&error.code==="mcp_disconnect_required";
      Alert.alert(removeError?(locale==="ja"?"Host OAuthの認可を解除してから接続を削除してください。":"Disconnect Host OAuth before removing this connection."):nativeError?(locale==="ja"?"MCPの重複または設定変更を検出しました。Native MCP一覧を確認してください。":"Native MCP overlap or changed configuration detected. Review the Native MCP catalog."):t(partial ? "sharedContextPublicationFailed" : error instanceof NexusApiError && error.kind === "conflict"
          ? "sharedContextConflict" : "sharedContextUpdateFailed"));
      await query.refetch();
    } finally {
      updating.current = false;
      setPending(null);
    }
  }

  const renderMode = (skill: SharedSkill) => skill.problem
    ? <Text style={{color:colors.status.attention,fontSize:12}}>{skill.problem==="unverified"?"Unverified":"Conflict"}</Text>
    : <SkillModeDropdown skill={skill}
      disabled={Boolean(pending) || !apiClient || !query.isSuccess || !items.some(item => item.packageId === skill.packageId)}
      saving={pending === "skill:" + skill.packageId}
      onChange={mode => {
        if (apiClient && data) void update("skill:" + skill.packageId, () =>
          apiClient.updateSharedSkill(skill.packageId, { expectedRevision: data.skills.revision, mode }));
      }} />;

  const mcpRows=data?.mcp.items??[];
  const services=serviceDirectory(mcpRows);
  const selectedWorkspace=services.find(item=>item.id===mcpService)?.workspace;
  const [settingUp,setSettingUp]=useState(false);
  const mcpText=(ja:string,en:string)=>locale==="ja"?ja:en;
  const nativeRows=nativeStatusQuery.isError?undefined:nativeStatusQuery.data?.backends;
  const appsRow=nativeRows?.find(r=>r.backend==="codex");
  const oauthRows=oauthStatusQuery.isError?undefined:oauthStatusQuery.data?.items;
  const routes=selectedWorkspace?workspaceRoutes(selectedWorkspace,data?.configuredBackends??[],nativeRows,mcpText):[];
  const refreshNative=nativeStatusQuery.refetch;
  const refreshAuth=React.useCallback(()=>Promise.all([refreshNative(),management.refetch(),operations.refetch(),oauthStatusQuery.refetch()]),[refreshNative,management.refetch,operations.refetch,oauthStatusQuery.refetch]);
  useEffect(()=>{
    if(!screenActive||tab!=="MCP"||!apiClient)return;
    const sub=AppState.addEventListener("change",state=>{if(state==="active")void refreshAuth();});
    return ()=>sub.remove();
  },[screenActive,tab,apiClient,refreshAuth]);
  const service=services.find(item=>item.id===mcpService);
  const connection=mcpRows.find(item=>item.id===mcpConnection&&serviceGroup(item.serviceId)===service?.id);
  const skipsServiceOverview=Boolean(service&&!service.workspace&&service.connections.length<=1);
  const closeMcpConnection=()=>{
    setMcpConnection(null);
    if(skipsServiceOverview)setMcpService(null);
  };
  useAndroidBack(screenActive && tab === "MCP" && (mcpConnection || mcpService || nativeOpen)
    ? () => {
        if (mcpConnection) closeMcpConnection();
        else if (mcpService) setMcpService(null);
        else setNativeOpen(false);
      }
    : null);
  const mcpBusy=Boolean(pending)||!apiClient||!query.isSuccess;
  const mcpBack=(label:string,onPress:()=>void)=><Pressable accessibilityRole="button" accessibilityLabel={t("back")} onPress={onPress}
    style={[styles.detailBack,{borderColor:colors.border.subtle}]}><ArrowLeft size={18} color={colors.fg.secondary}/><Text style={{color:colors.fg.secondary,fontWeight:"600"}}>{label}</Text></Pressable>;
  const native=data?.mcp.native;
  const chooseActivation=(target:McpActivationTarget,enabled:boolean,apply:(coexistenceRevision?:string)=>void)=>{
    if(!data||mcpBusy)return;
    const conflicts=enabled?mcpActivationConflicts(data.mcp,target):[];
    if(conflicts.some(item=>item.kind==="name_conflict")){
      Alert.alert(mcpText("MCP名の衝突","MCP name conflict"),mcpText("同名のネイティブ登録があります。管理対象の登録名を変更するか、ネイティブ接続を使用してください。","A native registration uses the same name. Use a different managed name or keep the native route."));
      return;
    }
    if(conflicts.length&&native){
      Alert.alert(mcpText("接続経路の重複候補","Possible duplicate MCP routes"),nativeOverlapLabels(native,conflicts).join(", ")+"\n\n"+mcpText("Nexus経由とネイティブ経由を意図的に併用しますか？ 併用しない場合は先に不要な経路を無効化してください。","Keep both routes intentionally? Otherwise disable the unwanted route first."),[
        {text:mcpText("キャンセル","Cancel"),style:"cancel"},{text:mcpText("併用する","Keep both"),onPress:()=>apply(native.revision)}
      ]);
      return;
    }
    apply();
  };
  const setConnectionEnabled=(enabled:boolean)=>{
    if(apiClient&&data&&connection)chooseActivation({kind:"connection",id:connection.id},enabled,coexistenceRevision=>void update("mcp:"+connection.id,()=>apiClient.updateSharedMcp(connection.id,{expectedRevision:data.mcp.revision,enabled,...(coexistenceRevision?{coexistenceRevision}:{})})));
  };
  const setBindingEnabled=(backend:BackendKind,enabled:boolean)=>{
    if(apiClient&&data&&connection)chooseActivation({kind:"binding",id:connection.id,backend},enabled,coexistenceRevision=>void update("mcp:"+connection.id+":"+backend,()=>apiClient.updateMcpBinding(connection.id,backend,{expectedRevision:data.mcp.revision,enabled,...(coexistenceRevision?{coexistenceRevision}:{})})));
  };
  const setNativeEnabled=(item:NativeMcpRouteView,enabled:boolean)=>{
    if(apiClient&&native)chooseActivation({kind:"native",id:item.id},enabled,coexistenceRevision=>void update("native:"+item.id,()=>apiClient.updateNativeMcp(item.id,{expectedRevision:native.revision,enabled,...(coexistenceRevision?{coexistenceRevision}:{})})));
  };
  const mcpAuthLabel=(auth:"oauth"|"native"|"bearer"|"local")=>auth==="oauth"?"Host OAuth":auth==="native"?"Native OAuth":auth==="bearer"?"Bearer":"Local stdio";
  const statusPill=(state:ManagedMcpState)=>{
    const label=managedMcpStateLabel(state,mcpText);
    if(state==="connected"||state==="signed_in")return {label,bg:colors.status.successBg,fg:colors.status.success};
    if(state==="failed"||state==="conflict"||state==="vault_unavailable")return {label,bg:colors.status.dangerBg,fg:colors.status.danger};
    if(managedMcpNeedsAttention(state))return {label,bg:colors.status.attentionBg,fg:colors.status.attention};
    return {label,bg:colors.bg.subtle,fg:state==="off"||state==="disabled"?colors.fg.muted:colors.fg.secondary};
  };
  const primary={color:colors.fg.primary,fontWeight:"600" as const,fontSize:15};
  const secondary={color:colors.fg.secondary,fontSize:13};
  const heading={...secondary,fontWeight:"600" as const,paddingVertical:12};
  const rowStyle={flexDirection:"row" as const,alignItems:"center" as const,minHeight:66,paddingVertical:10,gap:8,borderTopWidth:StyleSheet.hairlineWidth,borderColor:colors.border.subtle};
  const actionStyle={minHeight:44,justifyContent:"center" as const,paddingHorizontal:8};
  const advanced:typeof services[number]={id:"@native",label:"",name:mcpText("バックエンドのMCPサーバー","Backend MCP servers"),workspace:null,connections:[]};
  const refreshAll=()=>Promise.all([query.refetch(),refreshAuth()]);
  const [refreshingDetail,setRefreshingDetail]=useState(false);
  const refreshDetailLock=useRef(false);
  const refreshDetail=async()=>{
    if(refreshDetailLock.current||pending||!apiClient)return;
    refreshDetailLock.current=true;setRefreshingDetail(true);
    try{await refreshAll();}finally{refreshDetailLock.current=false;setRefreshingDetail(false);}
  };
  const detailRefresh=<RefreshControl refreshing={refreshingDetail} onRefresh={()=>void refreshDetail()}/>;
  const connectionState=(c:typeof mcpRows[number],b:BackendKind)=>{
    return managedMcpState(c,b,data?.mcp.backendMcpEnabled,nativeRows,oauthRows);
  };
  const confirmPlugin=()=>{
    if(!apiClient||settingUp)return;
    Alert.alert(mcpText("Gmail をインストールしますか？","Install Gmail?"),
      mcpText("このホストにGoogle公式のAntigravityプラグインを追加します。","Install the official Google plugin on this host."),
      [{text:mcpText("キャンセル","Cancel"),style:"cancel"},{text:mcpText("続ける","Continue"),onPress:async()=>{
        setSettingUp(true);
        try{await apiClient.setupWorkspace("antigravity");setFeedback(mcpText("設定を更新しました。ログイン状態をご確認ください","Setup updated. Check your sign-in status."));}
        catch{Alert.alert(mcpText("設定を確認できません。ホストの更新と接続状態を確認してください","Setup unconfirmed. Check the host version and connection."));}
        finally{setSettingUp(false);void refreshNative();}
      }}]);
  };
  const sharedPresets=data?.mcp.presets?.filter(preset=>preset.id!=="gmail")??[];
  const addButton=data&&sharedPresets.length?(
    <NativeMcpAddSheet presets={sharedPresets} backends={data.configuredBackends} revision={data.mcp.revision} busy={mcpBusy}
      onAdd={input=>void update("mcp:add",async()=>{
        if(!apiClient)throw new Error("Unavailable");
        const result=await apiClient.createMcpFromPreset(input);
        const firstId=result.connectionIds[0]??result.connectionId;
        const created=firstId?result.current.mcp.items.find(item=>item.id===firstId):undefined;
        void nativeStatusQuery.refetch();
        void oauthStatusQuery.refetch();
        if(created){setMcpService(serviceGroup(created.serviceId));setMcpConnection(result.connectionIds.length===1?created.id:null);}
        return result;
      })}/>
  ):null;
  const overlapText=(backend:BackendKind)=>{
    if(!native||!connection)return "";
    const matches=native.overlaps.filter(item=>item.connectionId===connection.id&&item.backend===backend&&(item.kind==="name_conflict"||(item.managedEnabled&&item.nativeEnabled!=="disabled")));
    return matches.length?mcpText("重複候補: ","Possible overlap: ")+nativeOverlapLabels(native,matches).join(", "):"";
  };

  return <KeyboardAvoidingScreen style={{ backgroundColor: colors.bg.canvas }}>
    <ScreenTabs compact tabs={TABS.map(id=>({id,label:id}))} value={tab} onChange={setTab}/>
    <View style={{flex:1,position:"relative"}}>
    <RetainedPane active={tab==="Skills"&&!detail}>
      <SkillCatalogActions key={JSON.stringify(queryKey)} location={{kind:"shared"}} creationToken={data?.skills.creationToken}
        revision={data?.skills.revision} disabled={Boolean(pending)||!query.isSuccess} active={tab==="Skills"&&!detail&&screenActive}>
        {actions=><DefinitionList sections={[
          { title: "Built-in", data: items.filter(item => item.origin !== "user"&&!item.installed) },
          { title: "Installed", data: items.filter(item => !!item.installed) },
          { title: t("skillUserSection"), data: items.filter(item => item.origin === "user"&&!item.installed) },
        ]} onOpen={item=>setSelectedSkill(item.packageId)} itemKey={item=>item.packageId} renderMode={renderMode}
          renderMeta={item=>item.sourcePath!==item.name?<Text numberOfLines={1} style={{color:colors.fg.secondary,fontSize:11}}>{item.sourcePath}</Text>:null}
          loading={!data&&query.isLoading} error={query.isError||!apiClient} retry={() => query.refetch()} actions={actions} refreshDisabled={Boolean(pending)||!apiClient}/>}
      </SkillCatalogActions>
    </RetainedPane>
    {detail ? <RetainedPane active={tab==="Skills"}>
      <Pressable accessibilityRole="button" accessibilityLabel={t("back")} onPress={closeDetail}
        style={[styles.detailBack,{borderColor:colors.border.subtle}]}>
        <ArrowLeft size={18} color={colors.fg.secondary}/><Text style={{color:colors.fg.secondary,fontWeight:"600"}}>Skills</Text>
      </Pressable>
      {data&&detail.installed?<ExternalSkillControls key={detail.packageId} revision={data.skills.revision} skill={detail} disabled={Boolean(pending)||!query.isSuccess} onRemoved={closeDetail}/>:null}
      <SkillDetail key={detail.packageId} skill={detail} source={{ kind: "shared-skill", packageId:detail.packageId }}
        backActive={tab === "Skills" && screenActive} onBack={closeDetail} mode={renderMode(detail)} />
    </RetainedPane> : null}
    <RetainedPane active={tab==="Prompts"}>
      <MarkdownDefinitionPane kind="prompt" location={{kind:"shared"}} active={tab==="Prompts"&&screenActive}/>
    </RetainedPane>
    <RetainedPane active={tab==="Subagents"}>
      <MarkdownDefinitionPane kind="subagent" location={{kind:"shared"}} active={tab==="Subagents"&&screenActive}/>
    </RetainedPane>
    <RetainedPane active={tab==="Hooks"}>
      <HookContextPane location={{kind:"shared"}} active={tab==="Hooks"&&screenActive}/>
    </RetainedPane>
    <RetainedPane active={tab==="MCP"}>
      {nativeOpen?<>
        {mcpBack("MCP",()=>setNativeOpen(false))}
        <Text style={{paddingHorizontal:16,paddingTop:10,paddingBottom:4,color:colors.fg.muted,fontSize:12,lineHeight:17}}>{mcpText("グローバル設定と観測済みネイティブ情報のみ表示。","Global registrations and observed native items only.")}</Text>
        {native&&BACKEND_DISPLAY_ORDER.some(b=>native.coverage[b]==="unavailable")?<Text style={{paddingHorizontal:16,paddingBottom:4,color:colors.status.attention,fontSize:12}}>{mcpText("取得不可: ","Unavailable: ")}{BACKEND_DISPLAY_ORDER.filter(b=>native.coverage[b]==="unavailable").map(b=>BACKEND_LABELS[b].short).join(", ")}</Text>:null}
        {native?.codexAppsPolicy?(()=>{
          const policy=native.codexAppsPolicy;
          const toggleDefault=(enabled:boolean)=>{
            if(!apiClient)return;
            const apply=()=>void update("native:"+policy.defaultRouteId,()=>apiClient.updateNativeMcp(policy.defaultRouteId,{expectedRevision:native.revision,enabled}));
            if(!enabled){
              Alert.alert(
                mcpText("未設定の Codex Apps を無効化しますか？","Disable unlisted Codex apps?"),
                mcpText("個別設定がないアプリは新規セッションから無効になります。既存セッションには前の設定が残る場合があります。","Apps without an explicit setting will be turned off for new sessions. Existing sessions may retain their tools."),
                [{text:mcpText("キャンセル","Cancel"),style:"cancel"},{text:mcpText("無効化","Turn off"),onPress:apply}]
              );
              return;
            }
            apply();
          };
          return <View style={{paddingHorizontal:12,paddingTop:6,paddingBottom:2}}>
            <View style={[styles.cardGroup,{backgroundColor:colors.bg.subtle,borderColor:colors.border.subtle,borderRadius:radius.md,flexDirection:"row",alignItems:"center",gap:10,paddingVertical:10}]}>
              <View style={{flex:1,gap:2}}>
                <Text style={{color:colors.fg.primary,fontSize:14,fontWeight:"600"}}>{mcpText("未設定の Codex Apps を有効にする","Enable unlisted Codex apps")}</Text>
                <Text style={{color:policy.featuresEnabled?colors.fg.secondary:colors.status.attention,fontSize:12}}>
                  {!policy.featuresEnabled?mcpText("Codex Apps 全体が無効です。","Codex Apps are disabled globally."):policy.defaultEnabled?mcpText("個別設定がないアプリも利用可","New and unset apps are allowed"):mcpText("個別 ON のアプリのみ利用可","Only explicitly enabled apps are allowed")}
                </Text>
              </View>
              <ThemedSwitch
                accessibilityLabel={mcpText("未設定の Codex Apps を有効にする","Enable unlisted Codex apps")}
                disabled={mcpBusy||policy.defaultControl!=="configuration"}
                value={policy.featuresEnabled&&policy.defaultEnabled}
                onValueChange={toggleDefault}
              />
            </View>
          </View>;
        })():null}
        {native?.claudeConnectorsPolicy?(()=>{
          const policy=native.claudeConnectorsPolicy;
          const toggleClaude=(enabled:boolean)=>{
            if(!apiClient)return;
            const apply=()=>void update("native:"+policy.routeId,()=>apiClient.updateNativeMcp(policy.routeId,{expectedRevision:native.revision,enabled}));
            if(!enabled){
              Alert.alert(
                mcpText("claude.ai コネクタを無効化しますか？","Disable claude.ai connectors?"),
                mcpText("新規セッションで claude.ai アカウントの全コネクタが停止されます。他スコープで無効化されている場合はそちらが優先されます。","All claude.ai account connectors will be turned off for new sessions. A project or managed opt-out takes precedence."),
                [{text:mcpText("キャンセル","Cancel"),style:"cancel"},{text:mcpText("無効化","Turn off"),onPress:apply}]
              );
              return;
            }
            apply();
          };
          return <View style={{paddingHorizontal:12,paddingTop:4,paddingBottom:2}}>
            <View style={[styles.cardGroup,{backgroundColor:colors.bg.subtle,borderColor:colors.border.subtle,borderRadius:radius.md,flexDirection:"row",alignItems:"center",gap:10,paddingVertical:10}]}>
              <View style={{flex:1,gap:2}}>
                <Text style={{color:colors.fg.primary,fontSize:14,fontWeight:"600"}}>{mcpText("claude.ai コネクタを有効にする","Enable claude.ai connectors")}</Text>
                <Text style={{color:colors.fg.secondary,fontSize:12}}>
                  {policy.connectorsEnabled?mcpText("新規セッションでコネクタを利用可","Account connectors allowed in new sessions"):mcpText("グローバル設定で一括無効","Disabled globally in Claude settings")}
                </Text>
              </View>
              <ThemedSwitch
                accessibilityLabel={mcpText("claude.ai コネクタを有効にする","Enable claude.ai connectors")}
                disabled={mcpBusy||policy.control!=="configuration"}
                value={policy.connectorsEnabled}
                onValueChange={toggleClaude}
              />
            </View>
          </View>;
        })():null}
        <DefinitionList sections={BACKEND_DISPLAY_ORDER.map(backend=>({title:BACKEND_LABELS[backend].full,backend,data:(native?.items??[]).filter(item=>item.backend===backend).map(item=>({...item,name:item.label}))}))}
          itemKey={item=>item.id} searchLabel={mcpText("ネイティブMCPを検索","Search native MCP")} emptyLabel={mcpText("検出された登録なし（未検出の登録はあり得ます）","No observed registrations; inventory is incomplete.")}
          loading={!data&&query.isLoading} error={query.isError||!apiClient} retry={refreshAll} refreshDisabled={Boolean(pending)||!apiClient}
          renderMeta={item=>{
            const overlap=native?.overlaps.find(o=>o.nativeId===item.id&&o.managedEnabled);
            const targetConn=overlap?mcpRows.find(c=>c.id===overlap.connectionId):undefined;
            const enabledKind=item.enabled==="enabled"?"success":item.enabled==="disabled"?"neutral":"attention";
            const enabledLabel=item.enabled==="enabled"?"Enabled":item.enabled==="disabled"?"Disabled":"Unknown";
            return <View style={{gap:6,marginTop:2}}>
              <View style={{flexDirection:"row",alignItems:"center",gap:6,flexWrap:"wrap"}}>
                <StatusBadge compact kind={enabledKind} label={enabledLabel}/>
                <Text style={{color:colors.fg.muted,fontSize:11}}>{item.source}</Text>
              </View>
              {overlap?<Pressable
                accessibilityRole={targetConn?"button":undefined}
                disabled={!targetConn}
                onPress={targetConn?()=>{setNativeOpen(false);setMcpService(serviceGroup(targetConn.serviceId));setMcpConnection(targetConn.id);}:undefined}
                style={[styles.overlapPill,{backgroundColor:colors.status.attentionBg,borderColor:colors.status.attention,borderRadius:radius.sm}]}
              >
                <AlertTriangle size={13} color={colors.status.attention}/>
                <Text numberOfLines={1} style={{flexShrink:1,color:colors.status.attention,fontSize:11,fontWeight:"600"}}>
                  {targetConn?`Overlap · Manage ${targetConn.label}`:mcpText("Nexus管理の経路と重複候補","Possible overlap with managed route")}
                </Text>
                {targetConn?<ChevronRight size={13} color={colors.status.attention}/>:null}
              </Pressable>:null}
              {item.control==="manual"?<Text style={{color:colors.fg.muted,fontSize:11}}>{nativeMcpInstructions(item.backend)}</Text>:null}
            </View>;
          }}
          renderMode={item=>item.control==="configuration"?<ThemedSwitch accessibilityLabel={item.label} disabled={mcpBusy||item.enabled==="unknown"} value={item.enabled==="enabled"} onValueChange={enabled=>setNativeEnabled(item,enabled)}/>:null}/>
      </>:connection&&service?<>
        {mcpBack(skipsServiceOverview?"MCP":service.name,closeMcpConnection)}
        <ScrollView refreshControl={detailRefresh} contentContainerStyle={{padding:16,gap:16}}>
          <View style={{gap:4}}>
            <Text accessibilityRole="header" style={{color:colors.fg.primary,fontSize:20,fontWeight:"700"}}>{connection.label}</Text>
            <Text style={{color:colors.fg.secondary,fontSize:12}}>{mcpAuthLabel(connection.auth)}{connection.auth==="oauth"?" · "+mcpText("全バックエンド共有","Shared across backends"):connection.auth==="native"?"":" · "+mcpText("認証は Host 側で管理","Managed on Host")}</Text>
          </View>
          <View style={[styles.cardGroup,{backgroundColor:colors.bg.subtle,borderColor:colors.border.subtle,borderRadius:radius.md}]}>
            <Text accessibilityRole="header" style={[styles.groupTitle,{color:colors.fg.secondary}]}>{mcpText("認証方法","Authentication")}</Text>
            {query.isError||(connection.auth==="oauth"&&oauthStatusQuery.isError)||(connection.auth==="native"&&nativeStatusQuery.isError)?<Text accessibilityLiveRegion="polite" style={[secondary,{color:colors.status.attention}]}>{mcpText("状態を取得できません。下に引いて再試行してください。","Status unavailable. Pull down to retry.")}</Text>:null}
            {connection.auth==="oauth"&&apiClient?<McpGatewayOAuthControls key={connection.id} client={apiClient} connection={connection} {...(oauthStatusForConnection(oauthRows,connection.id)?{oauthStatus:oauthStatusForConnection(oauthRows,connection.id)!}:{})} disabled={mcpBusy} onDone={()=>{void oauthStatusQuery.refetch();void query.refetch();}}/>:connection.auth==="native"&&apiClient&&data?<NativeMcpGuidedLogin key={connection.id} client={apiClient} connections={[connection]} revision={data.mcp.revision} disabled={mcpBusy} {...(nativeRows?{status:nativeRows}:{})} onDone={()=>{void nativeStatusQuery.refetch();void query.refetch();}}/>:<Text style={{color:colors.fg.secondary,fontSize:12,lineHeight:18}}>{connection.auth==="bearer"?mcpText("この接続は Bearer トークン方式のため、認証情報は Host の環境変数／シークレットで管理されます。","This connection uses a Bearer token managed via Host environment variables or secrets."):mcpText("この接続は Local stdio 方式のため、認証は Host 側で管理されます。","This connection uses Local stdio; authentication is managed on the Host.")}</Text>}
          </View>
          <View style={[styles.cardGroup,{backgroundColor:colors.bg.subtle,borderColor:colors.border.subtle,borderRadius:radius.md}]}>
            <View style={{flexDirection:"row",alignItems:"center",gap:8,minHeight:36}}>
              <Text style={{flex:1,color:colors.fg.primary,fontSize:14,fontWeight:"600"}}>{mcpText("接続を有効にする","Enable connection")}</Text>
              <ThemedSwitch accessibilityLabel={connection.label} value={connection.enabled} disabled={mcpBusy} onValueChange={setConnectionEnabled}/>
            </View>
            <Text accessibilityRole="header" style={[styles.groupTitle,{color:colors.fg.secondary,paddingTop:8}]}>{mcpText("バックエンド","Backends")}</Text>
            {BACKEND_DISPLAY_ORDER.filter(backend=>connection.bindings[backend]).map((backend,idx)=>{
              const pill=statusPill(connectionState(connection,backend));
              return <View key={backend} style={{flexDirection:"row",alignItems:"center",gap:8,paddingVertical:8,borderTopWidth:idx>0?StyleSheet.hairlineWidth:0,borderTopColor:colors.border.subtle}}>
                <View style={{flex:1,gap:4}}>
                  <View style={{flexDirection:"row",alignItems:"center",gap:6,flexWrap:"wrap"}}>
                    <BackendName backend={backend} style={{color:colors.fg.primary,fontWeight:"600"}}/>
                    <View style={{paddingHorizontal:7,paddingVertical:2,borderRadius:radius.pill,backgroundColor:pill.bg}}>
                      <Text style={{color:pill.fg,fontSize:11,fontWeight:"600"}}>{pill.label}</Text>
                    </View>
                  </View>
                  <Text style={{color:colors.fg.secondary,fontSize:12}}>{connection.bindings[backend]!.nativeName}{connectionState(connection,backend)!==connection.backends[backend]?" · "+t(MCP_STATUS[connection.backends[backend]]):""}{data?.mcp.backendMcpEnabled[backend]===false?" · "+mcpText("MCP全体OFF","Backend MCP off"):""}{connection.auth==="native"&&!canBackendNativeLogin(backend)?" · "+mcpText("ネイティブ認証非対応","No native login CLI"):""}</Text>
                  {backend==="codex"&&codexOverlap(appsRow,connection,native)?<Text style={{color:colors.status.attention,fontSize:12}}>{mcpText("ChatGPT Apps も有効です。このスイッチは個別接続の Codex だけに適用されます。","ChatGPT Apps is also enabled. This switch only changes the Codex binding for this connection.")}</Text>:null}
                  {overlapText(backend)?<Text style={{color:colors.status.attention,fontSize:12}}>{overlapText(backend)}</Text>:null}
                </View>
                <ThemedSwitch accessibilityLabel={BACKEND_LABELS[backend].full} disabled={mcpBusy} value={connection.bindings[backend]!.enabled} onValueChange={enabled=>setBindingEnabled(backend,enabled)}/>
              </View>;
            })}
          </View>
          <Text style={{color:colors.fg.muted,fontSize:11,lineHeight:16}}>{mcpText("認証済み・設定済みは現在のセッションでの利用成功を保証しません。既存セッションには以前の設定が残る場合があります。","Sign-in and configuration do not verify tool access in a session. Existing sessions may retain previous settings.")}</Text>
          {apiClient&&data?<NativeMcpRemoveButton connection={connection} disabled={mcpBusy} onRemove={()=>void update("mcp:remove",async()=>{
            const result=await apiClient.removeMcpDefinition(connection.id,data.mcp.revision);
            setMcpConnection(null);if(!result.current.mcp.items.some(c=>serviceGroup(c.serviceId)===service.id)&&!service.workspace)setMcpService(null);void nativeStatusQuery.refetch();return result;
          })}/>:null}
        </ScrollView>
      </>:service?<>
        {mcpBack("MCP",()=>setMcpService(null))}
        <ScrollView refreshControl={detailRefresh} contentContainerStyle={{padding:16,gap:12}}>
          <Text accessibilityRole="header" style={{color:colors.fg.primary,fontSize:21,fontWeight:"700"}}>{service.name}</Text>
          {service.workspace?<Text style={secondary}>{mcpText("接続先のアカウントは各サービスの設定で確認してください。","Check linked accounts in each service’s settings.")}</Text>:null}
          {service.workspace?<View style={{backgroundColor:colors.bg.raised,borderRadius:radius.md,paddingHorizontal:14}}>
            <Text style={heading}>{mcpText("バックエンド連携","Backend integrations")}</Text>
            <Text style={[secondary,{paddingBottom:10}]} accessibilityLiveRegion="polite">
              {nativeStatusQuery.isFetching||management.isFetching?mcpText("確認中…","Checking…"):
               nativeStatusQuery.isError||management.isError||operations.isError||oauthStatusQuery.isError?mcpText("一部の状態を取得できません。更新してください","Some checks failed. Refresh to retry."):
               nativeStatusQuery.dataUpdatedAt?mcpText("連携の最終確認 ","Integrations checked ")+new Date(nativeStatusQuery.dataUpdatedAt).toLocaleTimeString():mcpText("未確認","Not checked")}
            </Text>
            {routes.map(({backend,status,url,setup,active})=>{
              const provider=management.isError||!host?.client?undefined:management.data?.find(p=>p.backend===backend);
              const action=loginAction(provider);
              const pending=operations.isError?undefined:operations.data?.find(op=>op.backend===backend&&op.state==="running");
              const resume=pending?.action==="login";
              const signIn=(resume||action==="login")&&action!=="manage";
              const blocked=Boolean(!host?.client||!operations.isSuccess||login||(!resume&&(provider?.busy||pending||provider?.maintenanceAction)));
              const openLogin=()=>{
                if(!host||blocked)return;
                const key=usageQueryKey(host,backend);
                void queryClient.resetQueries({queryKey:key,exact:true});
                setLogin({backend,hostKey:scope,action:"login",...(resume?{operationId:pending.id}:{})});
              };
              const needsCheck=!nativeRows?.find(r=>r.backend===backend)?.workspace&&backend!=="opencode"&&!setup;
              return <View key={backend} style={rowStyle}>
                <View style={{flex:1,gap:5}}>
                  <BackendName backend={backend} style={primary}/>
                  <Text style={secondary}>{status}</Text>
                  {signIn?<Text style={[secondary,{color:colors.status.attention}]}>{mcpText("AIプロバイダーへのログインが必要","AI provider sign-in required")}</Text>:null}
                  {action==="manage"?<Text style={secondary}>{mcpText("Providers の管理で設定してください","Open Providers → Management")}</Text>:null}
                  {provider?.busy&&!resume&&setup!=="codex"?<Text style={secondary}>{mcpText("実行中の処理が終わるまでお待ちください","Wait for active work to finish")}</Text>:null}
                </View>
                <View style={{alignItems:"flex-end"}}>
                  {signIn?<Pressable accessibilityRole="button" disabled={blocked} style={actionStyle} onPress={openLogin}>
                    <Text style={{color:blocked?colors.fg.muted:colors.accent.text}}>{resume?mcpText("認証を続ける","Continue"):mcpText("ログイン","Sign in")}</Text>
                  </Pressable>:action==="manage"?null:setup==="codex"&&appsRow&&apiClient?
                  <CodexAppsControl client={apiClient} row={appsRow} busy={!!provider?.busy} disabled={mcpBusy||!!provider?.maintenanceAction}
                    refresh={refreshNative}/>:setup==="antigravity"?<Pressable accessibilityRole="button" disabled={settingUp||mcpBusy||!!provider?.busy} style={actionStyle} onPress={confirmPlugin}>
                    <Text style={primary}>{mcpText("インストール","Install")}</Text>
                  </Pressable>:url?<Pressable accessibilityRole="link" style={actionStyle} onPress={()=>void Linking.openURL(url).catch(()=>Alert.alert(mcpText("リンクを開けません","Link unavailable")))}>
                    <Text style={primary}>{backend==="antigravity"?"Marketplace ↗":active||needsCheck?mcpText("設定 ↗","Settings ↗"):mcpText("接続設定 ↗","Connect ↗")}</Text>
                  </Pressable>:null}

                </View>
              </View>;
            })}
          </View>:null}
          <View style={{flexDirection:"row",alignItems:"center"}}>
            <Text style={[heading,{flex:1}]}>{mcpText("共有接続","Shared connections")}</Text>
          </View>
          {service.connections.some(c=>codexOverlap(appsRow,c,native))?<Text style={[secondary,{color:colors.status.attention}]}>
            {mcpText("ChatGPT Apps と個別接続の両方が有効です。アカウントと権限を確認し、不要な場合だけ下の接続を開いて Codex をオフにしてください。","ChatGPT Apps and individual connections are enabled. Check the accounts and permissions. To stop using a duplicate, open it below and switch off Codex only.")}
          </Text>:null}
          {service.connections.length===0?<Text style={secondary}>{mcpText("共有接続はありません","No shared connections")}</Text>:null}
          {service.connections.map(c=><Pressable key={c.id} accessibilityRole="button" style={rowStyle} onPress={()=>setMcpConnection(c.id)}>
            <View style={{flex:1,gap:5}}>
              <Text style={primary}>{c.label}</Text>
              {codexOverlap(appsRow,c,native)||connectionHasOverlap(c,native)?<Text style={[secondary,{color:colors.status.attention}]}>{mcpText("重複候補","Possible overlap")}</Text>:null}
              <Text style={secondary}>{mcpAuthLabel(c.auth)}</Text>
              {BACKEND_DISPLAY_ORDER.filter(b=>c.bindings[b]).map(b=>{
                const pill=statusPill(connectionState(c,b));
                return <BackendName key={b} backend={b} variant="short" size={14} style={[secondary,{color:pill.fg}]} suffix={" · "+pill.label}/>;
              })}
            </View>
            <Text style={secondary}>›</Text>
          </Pressable>)}

        </ScrollView>
      </>:<DefinitionList
        sections={[
          {title:mcpText("サービス","Services"),data:services},
          {title:mcpText("詳細設定","Advanced"),data:[advanced]}
        ]}
        actions={addButton}
        itemKey={item=>item.id} searchTerms={item=>item.connections.map(c=>c.label).join(" ")}
        searchLabel={mcpText("サービスを検索","Search services")} emptyLabel={t("sharedMcpEmpty")}
        loading={!data&&query.isLoading} error={query.isError||!apiClient} retry={refreshAll} refreshDisabled={Boolean(pending)||!apiClient}
        onOpen={item=>{
          if(item===advanced){if(native)setNativeOpen(true);else void refreshAll();return;}
          setMcpService(item.id);
          setMcpConnection(!item.workspace&&item.connections.length===1?item.connections[0]!.id:null);
        }}
        renderMeta={item=>{
          if(item===advanced)return <Text style={secondary}>{native?native.items.length+" · "+mcpText("部分検出","Partial inventory"):mcpText("再取得","Retry")}</Text>;
          const count=item.connections.length;
          const warnings=item.connections.filter(c=>BACKEND_DISPLAY_ORDER.some(b=>c.bindings[b]&&managedMcpNeedsAttention(connectionState(c,b)))).length;
          const available=item.workspace?workspaceRoutes(item.workspace,data?.configuredBackends??[],nativeRows).filter(r=>r.active).length:0;
          const duplicate=item.connections.some(c=>codexOverlap(appsRow,c,native)||connectionHasOverlap(c,native));
          const summary=[duplicate?mcpText("重複候補","Possible overlap"):null,available?mcpText("検出済み "+available,available+" detected"):null,count?mcpText("共有接続 "+count,count+" shared"):null,warnings?mcpText("要対応 "+warnings,warnings+" need attention"):null].filter(Boolean).join("  ·  ");
          return <Text style={[secondary,{marginTop:4},warnings||duplicate?{color:colors.status.attention}:null]}>{summary||(nativeStatusQuery.isFetching?mcpText("確認中","Checking…"):mcpText("連携状況を確認","Check integrations"))}</Text>;
        }}/>}

    </RetainedPane>
    {login&&host?.client&&login.hostKey===scope&&screenActive&&tab==="MCP"?<OperationSheet key={scope+login.backend} host={host} target={login}
      onClose={()=>setLogin(null)} onRefresh={()=>{
        void queryClient.invalidateQueries({queryKey:usageQueryKey(host,login.backend),exact:true});
        void refreshAuth();
      }}/>:null}
    {feedback&&screenActive?<Pressable accessibilityRole="button" accessibilityLiveRegion="polite"
      onPress={()=>{Alert.alert(feedback);setFeedback(null);}}
      style={[styles.feedback,{backgroundColor:colors.bg.raised,borderColor:colors.border.default,borderRadius:radius.md}]}>
      <Text numberOfLines={2} style={{color:colors.fg.primary,fontSize:12}}>{feedback}</Text>
    </Pressable>:null}
    </View>
  </KeyboardAvoidingScreen>;
}

const styles = StyleSheet.create({
  detailBack:{flexDirection:"row",alignItems:"center",gap:8,minHeight:44,paddingHorizontal:12,borderBottomWidth:StyleSheet.hairlineWidth},
  cardGroup:{padding:14,borderWidth:StyleSheet.hairlineWidth,gap:10},
  groupTitle:{fontSize:11,fontWeight:"700",letterSpacing:0.6,textTransform:"uppercase"},
  overlapPill:{flexDirection:"row",alignItems:"center",alignSelf:"flex-start",gap:5,paddingHorizontal:8,paddingVertical:5,borderWidth:StyleSheet.hairlineWidth},
  feedback:{position:"absolute",left:12,right:12,bottom:12,padding:12,borderWidth:StyleSheet.hairlineWidth,zIndex:5,elevation:4},
});
