import React,{useRef,useState} from "react";
import {ActivityIndicator,Alert,Pressable,StyleSheet,Text,View} from "react-native";
import {ThemedSwitch} from "../../components/ThemedSwitch";
import {AlertCircle,ChevronDown,ChevronRight,Monitor} from "lucide-react-native";
import {RefreshButton} from "../../components/RefreshButton";
import {canRestartHost,hostManagementKey,requestHostRestart,restartPhase} from "../../utils/hostRestart";
import {useQuery,useQueryClient} from "@tanstack/react-query";
import {BottomSheetModal} from "../../components/BottomSheetModal";
import {useAuth,type HostConnection} from "../../state/authStore";
import {useTheme} from "../../theme";
import {useI18n} from "../../i18n/I18nProvider";
import {ProjectRootsEditor} from "./ProjectRootsEditor";
import type {HostPowerIntent,SystemActivityResponse} from "@nexus/client/types";

type HostSection="models"|"update"|"information"|"power"|"folders"|"devices"|"advanced";
export function HostManagementSheet({host,onClose,embedded=false,connectionDetails,advancedActions}:{host:HostConnection;onClose:()=>void;embedded?:boolean;connectionDetails?:React.ReactNode;advancedActions?:React.ReactNode}){
  const {theme}=useTheme(),{colors}=theme,{locale}=useI18n(),{disconnectProfile}=useAuth();
  const L=(ja:string,en:string)=>locale==="ja"?ja:en;
  const {serverId,deviceId,displayName}=host.profile,client=host.client;
  const cache=useQueryClient();
  const key=hostManagementKey(host);
  const [openSection,setOpenSection]=useState<HostSection|null>(null);
  const [powerDetailsOpen,setPowerDetailsOpen]=useState(false);
  const [refreshing,setRefreshing]=useState(false);
  const info=useQuery({
    queryKey:["client-info",serverId,deviceId],enabled:!!client&&openSection==="models",
    queryFn:({signal})=>client!.getClientInfo(signal),retry:false
  });
  const deviceKey=["host-devices",serverId,deviceId,host.epoch];
  const status=useQuery({queryKey:key,queryFn:({signal})=>client!.getHostManagement(signal),enabled:!!client,refetchInterval:5000,retry:false});
  const devices=useQuery({queryKey:deviceKey,queryFn:({signal})=>client!.getHostDevices(signal),enabled:!!client,refetchInterval:15000,retry:false});
  const data=status.data,power=data?.power;
  const [pending,setPending]=useState(false);
  const lock=useRef(false);
  const online=Boolean(client&&data&&data.serverId===serverId&&!status.isError);
  const phase=restartPhase(data,online);
  const busy=Boolean(pending||data?.maintenanceBusy||["requested","draining","restarting","reconnecting"].includes(phase));
  const restartAllowed=canRestartHost(data,online)&&!pending;
  const isRestartBusy=Boolean(pending||["requested","draining","restarting","reconnecting"].includes(phase));
  const restartStatus=phase==="requested"?L("再起動を受付済み","Restart requested"):phase==="draining"?L("実行中の処理を待機中","Waiting for running work"):phase==="restarting"?L("再起動中","Restarting…"):phase==="reconnecting"?L("再接続待ち","Reconnecting…"):phase==="failed"?L("再起動失敗","Restart failed"):phase==="unconfirmed"?L("状態未確認","Status unconfirmed"):null;
  const refresh=()=>Promise.all([status.refetch(),devices.refetch(),cache.invalidateQueries({queryKey:["system-activity",serverId,deviceId]}),cache.invalidateQueries({queryKey:["client-info",serverId,deviceId]})]);
  async function execute(action:()=>Promise<unknown>,self=false){
    if(lock.current)return;
    lock.current=true;setPending(true);
    try{await action();if(self)onClose();else await refresh();}
    catch(error){Alert.alert(L("操作を確認できません","Operation not confirmed"),error instanceof Error?error.message:String(error));if(!self)await refresh();}
    finally{lock.current=false;setPending(false);}
  }
  const requestRestart=(force=false)=>requestHostRestart(cache,host,data!.startedAt,force);
  const requestUpdate=async()=>{
    const result=await client!.requestHostUpdate(data!.revision!,data!.availableRevision!);
    cache.setQueryData<SystemActivityResponse>(["system-activity",serverId,deviceId],previous=>
      previous&&previous.startedAt===data?.startedAt&&previous.restartRequestId!==result.operationId
        ?{...previous,restartState:"requested",restartRequestId:result.operationId,updateOperation:result}:previous);
    return result;
  };
  const section=(label:string)=><Text accessibilityRole="header" style={{color:colors.fg.secondary,fontSize:11,fontWeight:"700",letterSpacing:0.6,textTransform:"uppercase",marginTop:16,marginBottom:2,paddingHorizontal:4}}>{label}</Text>;
  const group=(id:HostSection,label:string,body:React.ReactNode,subtitle?:string|null)=><View style={[styles.groupCard,{backgroundColor:colors.bg.subtle,borderColor:colors.border.subtle,borderRadius:theme.radius.md}]}>
    <Pressable accessibilityRole="button" accessibilityState={{expanded:openSection===id}} onPress={()=>setOpenSection(v=>v===id?null:id)} style={styles.groupRow}>
      <View style={{flex:1,minWidth:0,gap:3}}><Text style={{color:colors.fg.primary,fontSize:14,fontWeight:"600"}}>{label}</Text>{subtitle?<Text style={{color:colors.fg.secondary,fontSize:12}}>{subtitle}</Text>:null}</View>
      {openSection===id?<ChevronDown size={18} color={colors.fg.secondary}/>:<ChevronRight size={18} color={colors.fg.secondary}/>}
    </Pressable>
    {openSection===id?<View style={{gap:8,paddingBottom:12,paddingTop:4,borderTopWidth:StyleSheet.hairlineWidth,borderTopColor:colors.border.subtle}}>{body}</View>:null}
  </View>;
  const detail=(value:string)=><Text selectable style={{color:colors.fg.secondary,fontSize:12,lineHeight:18}}>{value}</Text>;
  const row=(name:string,value:string)=><View style={styles.row}><Text style={{flex:1,color:colors.fg.primary,fontSize:14}}>{name}</Text><Text selectable style={{flex:1,textAlign:"right",color:colors.fg.secondary,fontSize:13}}>{value}</Text></View>;
  const button=(label:string,action:()=>void,disabled=false,danger=false)=><Pressable accessibilityRole="button" disabled={disabled} onPress={action} style={{minHeight:44,justifyContent:"center",opacity:disabled?0.4:1}}><Text style={{color:danger?colors.status.danger:colors.accent.text,fontSize:14,fontWeight:"600"}}>{label}</Text></Pressable>;
  const confirm=(title:string,description:string,action:()=>void,danger=false)=>Alert.alert(title,description,[{text:L("キャンセル","Cancel"),style:"cancel"},{text:L("実行","Continue"),style:danger?"destructive":"default",onPress:action}]);
  const setPower=(patch:Partial<HostPowerIntent>,resume=false)=>{
    if(!power||!client||!online||pending)return;
    const {revision,keepAwake,displayAwake,closedLid}=power.config;
    const next={keepAwake,displayAwake,closedLid,...patch};
    if(!next.keepAwake){next.displayAwake=false;next.closedLid=false;}
    void execute(()=>client.setHostPower({...next,expectedRevision:revision,...(resume?{resume:true}:{})}));
  };
  const toggle=(label:string,value:boolean,disabled:boolean,change:(enabled:boolean)=>void)=><View style={styles.row}>
    <Text style={{flex:1,color:colors.fg.primary,fontSize:14}}>{label}</Text>
    <ThemedSwitch accessibilityLabel={label} value={value} disabled={disabled} onValueChange={change}/>
  </View>;
  const stateLabel=(value:boolean)=>value?L("有効","Active"):L("無効","Inactive");
  const date=(value:string|null|undefined)=>value?new Date(value).toLocaleString():"—";
  const updateState=data?.operation?.state==="draining"?L("処理終了を待機中","Waiting for running work"):data?.operation?.state==="building"?L("更新中","Updating…"):data?.operation?.state==="restarting"?L("再起動中","Restarting…"):data?.operation?.state==="failed"?L("更新失敗","Update failed"):data?.operation?.state==="interrupted"?L("更新中断","Update interrupted"):!data?.updateSupported?L("リモート更新無効","Remote updates disabled"):data.checking?L("確認中","Checking…"):data.updateAvailability==="available"?L("更新あり","Update available"):data.updateAvailability==="up_to_date"?L("最新","Up to date"):L("更新未確認","Not checked");
  const confirmRestart=(force=false)=>confirm(force?L("強制再起動","Force restart"):L("Nexusを再起動","Restart Nexus"),displayName+" · "+(force?L("処理が中断される場合があります。","Running work may be interrupted."):L("実行中の処理が終了するまで待機します。","Wait for running work before restarting.")),()=>void execute(()=>requestRestart(force)),force);
  const content=<View style={{gap:12}}>
    <View style={[styles.summary,{backgroundColor:colors.bg.subtle,borderRadius:theme.radius.md}]}>
      <Monitor size={25} color={colors.fg.secondary}/>
      <View style={{flex:1,minWidth:0,gap:4}}>
        <Text style={{color:colors.fg.primary,fontSize:16,fontWeight:"700"}}>Nexus Server{data?" · "+data.serverVersion:""}</Text>
        <Text numberOfLines={1} style={{fontSize:13,color:online?colors.status.success:colors.fg.secondary}}>{online?L("接続済み","Online"):status.isLoading?L("確認中","Checking"):data?L("未確認・最終取得値","Unconfirmed · Last known"):L("未確認","Unconfirmed")}</Text>
      </View>
      <RefreshButton label={L("再取得","Refresh")} busy={refreshing} failed={status.isError} disabled={pending||!client} onPress={()=>{setRefreshing(true);void refresh().finally(()=>setRefreshing(false));}}/>
    </View>
    {section(L("サーバー操作","Server controls"))}
    <View style={[styles.groupCard,{backgroundColor:colors.bg.subtle,borderColor:colors.border.subtle,borderRadius:theme.radius.md}]}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={restartStatus&&phase!=="unconfirmed"?`${L("再起動","Restart")} (${restartStatus})`:L("再起動","Restart")}
        accessibilityState={{busy:isRestartBusy,disabled:!restartAllowed}}
        disabled={!restartAllowed}
        onPress={()=>confirmRestart()}
        style={styles.restartRow}
      >
        <Text style={{flex:1,color:colors.accent.text,fontSize:14,fontWeight:"600",opacity:!restartAllowed&&!isRestartBusy?0.4:1}}>{L("再起動","Restart")}</Text>
        <View style={styles.statusSlot}>
          {isRestartBusy?<ActivityIndicator size="small" color={colors.accent.text}/>:
            phase==="failed"?<AlertCircle size={18} color={colors.status.attention}/>:null}
        </View>
      </Pressable>
      {data?.restartSupported===false?<View style={{paddingBottom:10}}>{detail(L("ホスト側で再起動してください。","Restart locally on this host."))}</View>:null}
    </View>
    {group("update",L("ソフトウェア更新","Software update"),data?<>
      {data.operation?detail(data.operation.targetRevision.slice(0,12)+(data.operation.failureCode?" · "+data.operation.failureCode:"")):null}
      {data.availableRevision?row(L("取得可能なリビジョン","Available revision"),data.availableRevision.slice(0,12)):null}
      {data.updateReason?detail(data.updateReason==="local_update_opt_in_required"?L("ホスト側でリモート更新を許可してください。","Remote updates require local opt-in."):data.updateReason):null}
      {data.updateSupported?button(L("更新を確認","Check update"),()=>void execute(()=>client!.checkHostUpdate()),!online||busy||data.checking||!data.updateSupported):null}
      {data.updateSupported&&data.updateAvailability==="available"?button(L("更新して再起動","Update and restart"),()=>confirm(L("Nexusを更新","Update Nexus"),L("新規実行を停止し、実行中の処理が終了してから確認済みリビジョンに更新します。","New work will pause. The host will drain running work, install the checked revision and restart."),()=>void execute(requestUpdate)),!online||busy||!data.updateSupported||data.updateAvailability!=="available"||!data.revision||!data.availableRevision):null}

    </>:detail(L("更新状態を確認できません。","Update status unavailable.")),data?updateState:null)}
    {section(L("詳細","Details"))}
    {group("information",L("サーバー情報","Server information"),<>
      {data?<>
        {row(L("実行中のリビジョン","Running revision"),data.revision?.slice(0,12)??L("未確認","Unverified"))}
        {row(L("起動時刻","Started"),date(data.startedAt))}
        {data.builtAt?row(L("ビルド日時","Built"),date(data.builtAt)):null}
        {data.restart.failureCode?detail(data.restart.failureCode):null}
      </>:detail(L("サーバー情報を確認できません。","Server information unavailable."))}
      {connectionDetails}
    </>)}
    {group("power",L("電源管理","Power management"),<>
      {power&&!power.supported?detail(L("このホストでは電源制御を利用できません。","Power control is not supported on this host.")):null}
      {power?<>
        {toggle(L("スリープを防止","Keep awake"),power.config.keepAwake,!online||pending||!power.supported||(busy&&!power.config.keepAwake),enabled=>setPower({keepAwake:enabled}))}
        {toggle(L("ディスプレイ消灯を防止","Keep display awake"),power.config.displayAwake,!online||busy||!power.supported||!power.config.keepAwake,enabled=>setPower({displayAwake:enabled}))}
        {toggle(L("閉蓋時も維持","Keep awake with lid closed"),power.config.closedLid,!online||busy||!power.supported||!power.config.keepAwake||(!power.observation?.laptop&&!power.config.closedLid),enabled=>enabled?confirm(L("閉蓋時の動作","Closed-lid operation"),L("Macのローカル管理者が専用ヘルパーを許可している場合のみ有効になります。排熱と電源に注意してください。","Requires a locally authorized Mac power helper. Keep ventilation and power conditions safe."),()=>setPower({closedLid:true})):setPower({closedLid:false}))}
        {row(L("電源制御状態","Power state"),power.status+(power.observation?" · "+(power.observation.onAC?"AC":(power.observation.batteryPercent??"—")+"%"):""))}
        {power.config.suspension?detail(L("安全のため停止: ","Safety suspension: ")+power.config.suspension):null}
        {power.config.suspension||power.closedLidStatus==="local_authorization_required"||power.closedLidStatus==="denied"?button(L("手動で再開","Resume manually"),()=>setPower({},true),!online||busy||!power.config.keepAwake):null}
        <Pressable accessibilityRole="button" accessibilityState={{expanded:powerDetailsOpen}} onPress={()=>setPowerDetailsOpen(v=>!v)} style={styles.subToggle}>
          <Text style={{color:colors.fg.secondary,fontSize:12,fontWeight:"600"}}>{L("詳細診断","Diagnostics")}</Text>
          {powerDetailsOpen?<ChevronDown size={15} color={colors.fg.secondary}/>:<ChevronRight size={15} color={colors.fg.secondary}/>}
        </Pressable>
        {powerDetailsOpen?<>
          {row(L("アイドルスリープ防止","Idle sleep hold"),stateLabel(power.effective.idle))}
          {row(L("システムスリープ防止","System sleep hold"),stateLabel(power.effective.system))}
          {row(L("ディスプレイ維持","Display hold"),stateLabel(power.effective.display))}
          {row(L("閉蓋状態","Closed-lid hold"),power.closedLidStatus)}
          {power.external.idle||power.external.display||power.external.closedLid?detail(L("他のアプリによるスリープ防止が検出されています。Nexusは解除しません。","External power assertions detected. Nexus will not release them.")):null}
          {power.observation?row(L("温度","Thermal"),["Nominal","Fair","Serious","Critical"][power.observation.thermal]??"Unknown"):null}
          {detail(L("画面ロックやセキュリティ設定は変更しません。閉蓋状態はローカル認証・実測が必要です。","Screen locking and security settings are unchanged. Closed-lid operation requires local authorization and observation."))}
        </>:null}
      </>:null}

      {!power?detail(L("電源状態を確認できません。","Power status unavailable.")):null}
    </>)}
    {group("models",L("既定のモデル","Default models"),<>
      {detail(L("このホストでモデルを指定しない場合に使います。スレッドごとの指定が優先されます。","Applies to this host when a thread has no model selected."))}
      {info.isError?button(L("再読み込み","Reload"),()=>void info.refetch()):!info.data?<ActivityIndicator/>:
        info.data.backends.configured.some(b=>b==="claude"||b==="codex")?
          info.data.backends.configured.map(b=>b==="claude"||b==="codex"?
            <HostModel key={b} host={host} backend={b} disabled={busy||!online} isDefault={info.data.backends.default===b}/>:null)
          :detail(L("対応するプロバイダーがありません。","No supported providers on this host."))}
    </>)}
    {group("folders",L("プロジェクトのフォルダ","Project folders"),<ProjectRootsEditor host={host}/>)}
    {group("devices",L("接続端末","Paired devices"),<>
      {devices.isLoading?detail(L("確認中","Checking…")):null}
    {devices.isError?detail(L("端末一覧を取得できません。","Device list unavailable.")):null}
    {devices.data?.devices.map(device=><View key={device.id} style={{paddingVertical:9,borderBottomWidth:StyleSheet.hairlineWidth,borderBottomColor:colors.border.subtle}}>
      <Text style={{color:colors.fg.primary,fontWeight:"600"}}>{device.name}{device.id===devices.data?.currentDeviceId?" · "+L("この端末","This device"):""}</Text>
      {detail((device.platform??"Unknown")+" · "+(device.revokedAt?L("失効済み","Revoked"):L("最終利用: ","Last used: ")+date(device.lastUsedAt)))}
      {!device.revokedAt?button(L("接続を解除","Revoke"),()=>confirm(L("端末の接続を解除","Revoke device"),device.name+" · "+L("再接続には再ペアリングが必要です。","Pairing is required again to reconnect."),()=>void execute(()=>device.id===devices.data?.currentDeviceId?disconnectProfile(serverId,true):client!.revokeHostDevice(device.id),device.id===devices.data?.currentDeviceId),true),!online||pending||devices.isError,true):null}
    </View>)}

      {devices.isSuccess&&!devices.data?.devices.length?detail(L("接続端末なし","No paired devices")):null}
    </>)}
    {group("advanced",L("詳細操作","Advanced"),<>
      {detail(L("実行中の処理が中断される場合があります。","Running work may be interrupted."))}
      {button(L("強制再起動","Force restart"),()=>confirmRestart(true),!restartAllowed,true)}
      {advancedActions}
    </>)}
  </View>;
  return embedded?content:<BottomSheetModal visible title={displayName+" · Host"} onClose={onClose}>{content}</BottomSheetModal>;
}
const styles=StyleSheet.create({
  row:{minHeight:44,flexDirection:"row",alignItems:"center",gap:12},
  restartRow:{minHeight:48,flexDirection:"row",alignItems:"center",gap:12},
  statusSlot:{width:24,height:24,alignItems:"center",justifyContent:"center"},
  summary:{flexDirection:"row",alignItems:"center",gap:12,paddingLeft:14,paddingVertical:8},
  groupCard:{paddingHorizontal:14,borderWidth:StyleSheet.hairlineWidth},
  groupRow:{minHeight:48,flexDirection:"row",alignItems:"center",gap:12,paddingVertical:8},
  subToggle:{minHeight:40,flexDirection:"row",alignItems:"center",justifyContent:"space-between",gap:8}
});

function HostModel({host,backend,disabled,isDefault}:{
  host:HostConnection;backend:"claude"|"codex";disabled:boolean;isDefault:boolean;
}){
  const {locale}=useI18n(),{theme:{colors}}=useTheme();
  const L=(ja:string,en:string)=>locale==="ja"?ja:en;
  const {serverId,deviceId,displayName}=host.profile;
  const cache=useQueryClient();
  const [expanded,setExpanded]=useState(false);
  const [saving,setSaving]=useState(false);
  const key=["host-default-model",serverId,deviceId,host.epoch,backend];
  const query=useQuery({queryKey:key,retry:false,enabled:!!host.client,
    queryFn:({signal})=>host.client!.getProviderPermissions(backend,signal)});
  const field=query.data?.fields.find(f=>f.id==="defaultModel");
  const name=backend==="claude"?"Claude":"Codex";
  const label=(v:string)=>v==="default"?L("プロバイダーに任せる","Provider default"):v;
  async function save(value:string){
    if(!host.client||!query.data||saving||disabled)return;
    setSaving(true);
    try{
      const view=await host.client.updateProviderPermissions(backend,query.data.revision,{defaultModel:value});
      cache.setQueryData(key,view);
      setExpanded(false);
    }catch(error){
      Alert.alert(L("変更を確認できません","Change not confirmed"),error instanceof Error?error.message:String(error));
      await query.refetch();
    }finally{
      await cache.invalidateQueries({queryKey:["models",serverId,backend,deviceId]});
      setSaving(false);
    }
  }
  return <View>
    <Pressable accessibilityRole="button" accessibilityState={{expanded}} style={styles.groupRow}
      disabled={saving||disabled||(!query.isError&&!field?.writable)}
      onPress={()=>query.isError?void query.refetch():setExpanded(v=>!v)}>
      <View style={{flex:1,gap:3}}>
        <Text style={{color:colors.fg.primary,fontWeight:"600"}}>{name}{isDefault?L("（既定）"," (default)"):""}</Text>
        <Text style={{color:colors.fg.secondary,fontSize:13}}>{query.isError?L("再読み込み","Reload"):field?
          label(field.effective??field.configured??"default"):query.isLoading?"…":L("未対応","Unavailable")}</Text>
      </View>
      {saving?<ActivityIndicator/>:field?.writable?<ChevronDown size={16} color={colors.fg.secondary}/>:null}
    </Pressable>
    {expanded&&field?.choices.map(value=>{
      const checked=value===field.configured;
      return <Pressable key={value} accessibilityRole="radio" accessibilityState={{checked}}
        style={{minHeight:44,justifyContent:"center"}} disabled={checked||saving||disabled||!field.writable}
        onPress={()=>Alert.alert(L("既定のモデルを変更","Change default model"),displayName+" · "+name+"\n"+label(value),[
          {text:L("キャンセル","Cancel"),style:"cancel"},{text:L("変更","Apply"),onPress:()=>void save(value)}
        ])}>
        <Text style={{color:checked?colors.accent.text:colors.fg.primary}}>{checked?"✓ ":""}{label(value)}</Text>
      </Pressable>;
    })}
  </View>;
}
