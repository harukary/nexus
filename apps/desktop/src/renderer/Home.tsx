import { activityDay, type ActivityCategory } from "@nexus/client/homeActivity";
import { executionDate } from "@nexus/client/scheduledRuns";
import { countdown, resetLabel, resetTimestamp } from "@nexus/client/usageCalendar";
import { UsageCalendar, useNow } from "./UsageCalendar";
import { AppearanceSettings } from "./AppearanceSettings";
import {useEffect,useState,useRef} from "react";
import {useInfiniteQuery,useQuery} from "@tanstack/react-query";
import {RefreshCw} from "lucide-react";
import {BACKEND_LABELS,type BackendKind} from "@nexus/client/types";
import {ProviderAction,ProviderControls,ProviderPermissions,type ProviderTarget} from "./ProviderManagement";
import {DecisionModelCard} from "./DecisionModel";
import {HostManagementPane} from "./HostManagementPane";
import {ContextPane} from "./ContextPane";
import {AutomationPane} from "./AutomationPane";
import {Connections} from "./Connections";
import {unwrap,type HostStatus} from "../shared/bridge";
import {hostKey} from "./Navigation";
import type {AutoOpenMode,ProvidersTab,SettingsPage} from "./workspaceLayout";

type Props={host:HostStatus;openThread:(id:string)=>void};
const HISTORY_FILTERS:[ActivityCategory|"all",string][]=[["all","All"],["system","System"],["task","Tasks"],["subagent","Subagents"],["scheduled","Automation"]];
export function HistoryFilter({value,change,includeTasks=true}:{value:ActivityCategory|"all";change:(next:ActivityCategory|"all")=>void;includeTasks?:boolean}){
  return <div className="filter-chips" role="group" aria-label="History type">{HISTORY_FILTERS.filter(([id])=>includeTasks||id!=="task").map(([id,label])=><button key={id} aria-pressed={value===id} onClick={()=>change(id)}>{label}</button>)}</div>;
}
/** `filter` is owned by the caller when one choice applies to several hosts. */
export function HostHistory({host,openThread,includeTasks=false,title="Activity history",filter:shared}:Props&{includeTasks?:boolean;title?:string;filter?:ActivityCategory|"all"}){
  const prefix=hostKey(host);
  const live=useQuery({queryKey:[...prefix,"activity"],queryFn:()=>window.nexus.call(host.serverId,"getSystemActivity").then(unwrap),refetchInterval:5000});
  const history=useInfiniteQuery({queryKey:[...prefix,"activity-history"],queryFn:({pageParam})=>window.nexus.call(host.serverId,"getActivityHistory",pageParam).then(unwrap),initialPageParam:undefined as number|undefined,getNextPageParam:p=>p.nextBeforeId??undefined});
  const [own,setFilter]=useState<ActivityCategory|"all">("all");
  const filter=shared??own;
  const days=new Map<string,NonNullable<typeof history.data>["pages"][number]["history"]>();
  for(const item of history.data?.pages.flatMap(p=>p.history)??[]){
    if(!includeTasks&&item.category==="task"||filter!=="all"&&(item.category??"system")!==filter)continue;
    const day=activityDay(item.createdAt);
    days.set(day,[...(days.get(day)??[]),item]);
  }
  return <>
    <div className="inspector-toolbar"><h2>{title}</h2><span className="meta" role="status">{history.isError||live.isError?"Unconfirmed":" "}</span><button className="icon-button" aria-label="Refresh activity" onClick={()=>{void live.refetch();void history.refetch();}}><RefreshCw size={15}/></button></div>
    {!history.data&&history.isLoading&&<p className="meta">Loading…</p>}{!history.data&&history.isError&&<p className="error">History unavailable.</p>}
    {!shared&&<HistoryFilter value={own} change={setFilter} includeTasks={includeTasks}/>}
    {[...days].map(([day,items])=><section key={day} aria-label={day}><h3 className="day-heading">{day}</h3>{items.map(item=><div key={item.id} className="home-row"><div><strong>{item.title}</strong><p className="meta" title={item.createdAt}>{item.status} · {executionDate(item.createdAt)?.toLocaleTimeString([],{hour:"2-digit",minute:"2-digit"})??item.createdAt}</p>{item.detail&&<p className="long-text">{item.detail}</p>}</div>{item.conversationId&&<button className="secondary" onClick={()=>openThread(item.conversationId!)}>Open thread</button>}</div>)}</section>)}
    {history.data&&!days.size&&<p className="meta">{filter==="all"?"No history yet.":"No matching history loaded."}</p>}
    {history.hasNextPage&&<button className="secondary" disabled={history.isFetchingNextPage} onClick={()=>void history.fetchNextPage()}>Load more</button>}
  </>;
}

export function ProvidersPane({host,tab,setTab}:Props&{tab:ProvidersTab;setTab:(tab:ProvidersTab)=>void}){
  const prefix=hostKey(host),now=useNow();
  const [target,setTarget]=useState<ProviderTarget|null>(null);
  const [permissions,setPermissions]=useState<BackendKind|null>(null);
  const [managementTab,setManagementTab]=useState<"agents"|"decision">("agents");
  const operations=useQuery({queryKey:[...prefix,"provider-operations"],queryFn:()=>window.nexus.call(host.serverId,"listProviderOperations").then(unwrap),refetchInterval:q=>q.state.data?.some(o=>o.state==="running")?2000:15000,retry:false});
  const providers=useQuery({queryKey:[...prefix,"providers"],queryFn:()=>window.nexus.call(host.serverId,"getProviderManagement").then(unwrap),refetchInterval:15000,retry:false});
  const usage=useQuery({queryKey:[...prefix,"usage"],queryFn:()=>window.nexus.call(host.serverId,"getUnifiedUsage").then(unwrap),retry:false,refetchInterval:60000});
  return <>
    <div className="inspector-toolbar" style={{justifyContent:"space-between"}}>
      <div className="ui-segmented"><button aria-pressed={tab==="usage"} onClick={()=>setTab("usage")}>Usage</button><button aria-pressed={tab==="management"} onClick={()=>setTab("management")}>Management</button></div>
      <div className="inline-actions"><span className="meta" role="status">{(tab==="usage"?usage.isError:providers.isError||operations.isError)?"Unconfirmed":" "}</span><button className="icon-button" aria-label="Refresh providers" title="Refresh providers" onClick={()=>{if(tab==="usage")void usage.refetch();else{void providers.refetch();void operations.refetch();}}}><RefreshCw size={15}/></button></div>
    </div>
    {tab==="usage"&&!usage.isError&&<UsageCalendar backends={usage.data?.backends??[]} now={now}/>}
    {tab==="management"?<>
      <div className="workspace-tabs providers-subtabs" role="tablist" aria-label="Management sections">
        <button role="tab" aria-selected={managementTab==="agents"} onClick={()=>setManagementTab("agents")}>Agents</button>
        <button role="tab" aria-selected={managementTab==="decision"} onClick={()=>setManagementTab("decision")}>Decision</button>
      </div>
      {managementTab==="agents"?<>{!providers.data&&providers.isLoading&&<p className="meta">Loading providers…</p>}{!providers.data&&providers.isError&&<p className="error">Provider status unavailable.</p>}
      <div className="providers-agent-grid">{providers.data?.map(p=><section className="ui-card" key={p.backend}>
        <div className="ui-card-header">
          <div className="ui-card-header-main"><h3>{BACKEND_LABELS[p.backend].full}</h3><span className={"ui-badge "+(!p.configured?"":p.auth==="required"?"is-error":p.auth==="unknown"?"":"is-success")}>{!p.configured?"Not configured":p.auth==="required"?"Sign-in required":p.auth==="unknown"?"Configured · not verified":"Configured"}</span></div>
          <span className="meta provider-version">{p.version??"Version unknown"}{p.latestVersion&&p.latestVersion!==p.version?" → "+p.latestVersion:""}</span>
        </div>
        <div className="ui-card-body">
          <div className="ui-kv-grid">
            <div className="ui-kv-item"><span className="ui-kv-label">Auth</span><span className="ui-kv-value">{p.auth.replaceAll("_"," ")}</span></div>
            <div className="ui-kv-item"><span className="ui-kv-label">Runtime</span><span className="ui-kv-value">{p.runtime}</span></div>
            {p.updateState&&<div className="ui-kv-item"><span className="ui-kv-label">Update</span><span className="ui-kv-value">{p.updateState.replaceAll("_"," ")}</span></div>}
          </div>
          {p.configurationBlocker&&<div className="ui-banner is-error">{p.configurationBlocker}</div>}
          <ProviderControls host={host} provider={p} operations={operations.data??[]} ready={providers.isSuccess&&!providers.isError&&operations.isSuccess&&!operations.isError&&!target&&!permissions} open={setTarget} permissions={()=>setPermissions(p.backend)}/>
        </div>
      </section>)}</div></>:<DecisionModelCard key={host.serverId+":"+host.deviceId} host={host}/>}
    </>:(()=>{
      const backends=usage.data?.backends??[];
      const active=backends.filter(b=>b.windows.length>0||b.available);
      const unavailable=backends.filter(b=>b.windows.length===0&&!b.available);
      return <>
        {active.map(b=><section className="ui-card" key={b.backend}>
          <div className="ui-card-header">
            <div className="ui-card-header-main"><h3>{BACKEND_LABELS[b.backend].full}</h3><span className="ui-badge is-success"><span className="ui-badge-dot" aria-hidden="true"/>Available</span></div>
          </div>
          <div className="ui-card-body">
            {b.windows.length?<div className="usage-windows" style={{gap:16}}>{b.windows.map((w,i)=>{
              const known=w.usedPercent!==null&&!usage.isError&&!b.error;
              const left=known?Math.max(0,100-w.usedPercent!):0;
              const tone=left<20?"is-low":left<50?"is-warn":"";
              return <div style={{display:"grid",gap:8}} key={(w.bucketId??w.label)+i}>
                <div style={{display:"flex",alignItems:"baseline",justifyContent:"space-between",gap:8}}>
                  <span className="ui-badge">{w.quotaGroupLabel?w.quotaGroupLabel+" · ":""}{w.label}</span>
                  <span className="ui-gauge-value">{known?left.toFixed(0)+"% left":"Unknown"}</span>
                </div>
                <div className="ui-gauge" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={known?Math.round(left):undefined}><div className={"ui-gauge-fill "+tone} style={{width:(known?left:0)+"%"}}/></div>
                <span className="meta" style={{fontVariantNumeric:"tabular-nums"}}>{usage.isError||b.error?"Reset unknown":["Resets "+resetLabel(w,now),countdown(resetTimestamp(w),now)].filter(Boolean).join(" · ")}</span>
              </div>;
            })}</div>:<p className="meta">No common quota</p>}
          </div>
        </section>)}
        {unavailable.length>0&&<section className="ui-card">
          <div className="ui-card-header"><h3>Unavailable providers</h3><span className="ui-badge">{unavailable.length}</span></div>
          <div className="ui-card-body is-flush"><div className="ui-list">
            {unavailable.map(b=><div className="ui-list-row" key={b.backend}>
              <div className="ui-list-row-main"><div className="ui-list-row-title"><span>{BACKEND_LABELS[b.backend].full}</span></div></div>
              <span className="ui-badge">Unavailable</span>
            </div>)}
          </div></div>
        </section>}
        {!usage.data&&<p className="meta">{usage.isError?"Usage unavailable":"Loading usage…"}</p>}
      </>;
    })()}
    {target&&<ProviderAction host={host} target={target} close={()=>setTarget(null)}/>}
    {permissions&&<ProviderPermissions host={host} backend={permissions} close={()=>setPermissions(null)}/>}
  </>;
}

export type Theme="system"|"light"|"dark";
/** A connected host is preselected; the choice then stays put across state changes. */
export function useHostChoice(hosts:HostStatus[]){
 const [chosen,setId]=useState("");
 const id=hosts.some(h=>h.serverId===chosen)?chosen:hosts.find(h=>h.state==="connected")?.serverId??"";
 useEffect(()=>{if(id&&id!==chosen)setId(id);},[id,chosen]);
 return [id,setId] as const;
}
function HostSelector({hosts,id,setId,label}:{hosts:HostStatus[];id:string;setId:(id:string)=>void;label:string}){
 return <select aria-label={label} value={id} onChange={e=>setId(e.target.value)}><option value="">Choose host</option>{hosts.map(host=><option key={host.serverId} value={host.serverId}>{host.name} · {host.state}</option>)}</select>;
}
type HostChoice={hosts:HostStatus[];hostId:string;setHostId:(id:string)=>void};
type OpenHostThread=(host:HostStatus,id:string)=>void;

export function ProvidersView({hosts,hostId,setHostId,picker,tab,setTab,openThread,openHosts}:HostChoice&{picker:boolean;tab:ProvidersTab;setTab:(tab:ProvidersTab)=>void;openThread:OpenHostThread;openHosts:()=>void}){
 const host=hosts.find(h=>h.serverId===hostId);
 return <div className="page-view">
  <header className="page-header"><div><h1>Providers{host&&<span className="page-header-crumb"> / {host.name}</span>}</h1></div>{picker&&<HostSelector hosts={hosts} id={hostId} setId={setHostId} label="Providers host"/>}</header>
  <div className="page-body">{host?.state==="connected"?<div key={host.serverId+":"+host.deviceId} className="page-stack"><ProvidersPane host={host} tab={tab} setTab={setTab} openThread={id=>openThread(host,id)}/></div>:
   <div className="page-stack"><p className="meta">{hosts.length?"Choose a connected host.":"Connect a host to manage providers."}</p>{!hosts.length&&<button className="primary" onClick={openHosts}>Connect a host</button>}</div>}</div>
 </div>;
}

export function AutomationView({hosts,hostId,setHostId,picker=false,openThread}:HostChoice&{picker?:boolean;openThread:OpenHostThread}){
 const host=hosts.find(h=>h.serverId===hostId);
 // A dropped connection must not unmount an editor with unsaved input.
 const seen=useRef("");
 const key=host?host.serverId+":"+host.deviceId:"";
 if(host?.state==="connected")seen.current=key;
 const retained=!!host&&seen.current===key&&(host.state==="offline"||host.state==="unverified");
 return <div className="page-view">
  <header className="page-header"><div><h1>Automations{host&&<span className="page-header-crumb"> / {host.name}</span>}</h1></div>{picker&&<HostSelector hosts={hosts} id={hostId} setId={setHostId} label="Automation host"/>}</header>
  <div className="page-body">{host&&(host.state==="connected"||retained)?<div className="page-stack" key={key}>{retained&&<p className="meta" role="status">{host.name} is not connected. Showing last known data.</p>}<AutomationPane host={host} hideTitle openThread={threadId=>openThread(host,threadId)}/></div>:<p className="meta">Choose a connected host.</p>}</div>
 </div>;
}

export function SettingsView({page,hosts,hostId,setHostId,picker=false,openProviders,notifications,setNotifications,notificationTitles,setNotificationTitles,theme,setTheme,autoOpenMode,setAutoOpenMode,openThread}:HostChoice&{page:SettingsPage;picker?:boolean;openProviders:()=>void;notifications:boolean;setNotifications:(enabled:boolean)=>Promise<void>;notificationTitles:boolean;setNotificationTitles:(include:boolean)=>Promise<void>;theme:Theme;setTheme:(theme:Theme)=>void;autoOpenMode:AutoOpenMode;setAutoOpenMode:(mode:AutoOpenMode)=>void;openThread:OpenHostThread}){
 const [error,setError]=useState("");
 if(page==="automations")return <AutomationView hosts={hosts} hostId={hostId} setHostId={setHostId} picker={picker} openThread={openThread}/>;
 const host=hosts.find(h=>h.serverId===hostId);
 const scoped=page==="context"||page==="hosts"&&hosts.length>0;
 const heading=page==="hosts"?"Hosts":page==="context"?"Context":"Appearance";
 return <div className="page-view">
  <header className="page-header"><div><h1>{heading}{scoped&&host&&<span className="page-header-crumb"> / {host.name}</span>}</h1></div>{picker&&scoped&&<HostSelector hosts={hosts} id={hostId} setId={setHostId} label="Settings host"/>}</header>
  <div className="page-body">{page==="hosts"?<>
    {hosts.length>0&&<div className="page-stack" key={"manage:"+host?.serverId+":"+host?.deviceId}>{host?.state==="connected"?<HostManagementPane host={host}/>:<p className="meta">Choose a connected host.</p>}</div>}
    <Connections hosts={hosts} onOpenProviders={openProviders}/>
    {host?.state==="connected"&&<details className="ui-card settings-history-details" key={"history:"+host.serverId+":"+host.deviceId}>
      <summary>Activity history · {host.name}</summary>
      <div className="ui-card-body"><HostHistory host={host} openThread={id=>openThread(host,id)}/></div>
    </details>}
   </>:page==="context"?host?.state==="connected"?<div key={host.serverId+":"+host.deviceId} className="page-stack"><ContextPane host={host} scope={{kind:"shared"}}/></div>:<p className="meta">Choose a connected host.</p>:
   <div className="page-stack settings-general-grid"><div className="settings-card"><h2>Appearance & tabs</h2><label className="field">Appearance<select value={theme} onChange={e=>setTheme(e.target.value as Theme)}><option value="system">System</option><option value="light">Light</option><option value="dark">Dark</option></select></label><label className="field">Agent-spawned child threads<select aria-label="Agent-spawned child threads" value={autoOpenMode} onChange={e=>setAutoOpenMode(e.target.value as AutoOpenMode)}><option value="off">Do not auto-open</option><option value="background-tab">Open in background tab</option><option value="split">Open in split pane beside parent</option></select><small className="meta">Automatically opens new threads whose parent thread is currently open in a tab. Closed threads will not re-open automatically.</small></label></div><AppearanceSettings/><div className="settings-card"><h2>Desktop notifications</h2><p className="meta">Only while Nexus Desktop is open and not focused. Notifications never contain conversation content. macOS notification permission is also required.</p><label className="ui-switch-row"><span>Notify when a thread finishes or needs attention</span><input type="checkbox" className="ui-switch-input" checked={notifications} onChange={e=>{setError("");void setNotifications(e.target.checked).catch(e=>setError(e.message));}}/></label><label className="ui-switch-row"><span>Include thread names<small className="meta">Names appear in Notification Center and on the lock screen.</small></span><input type="checkbox" className="ui-switch-input" checked={notificationTitles} disabled={!notifications} onChange={e=>{setError("");void setNotificationTitles(e.target.checked).catch(e=>setError(e.message));}}/></label>{error&&<p role="alert" className="error">{error}</p>}</div></div>}
  </div>
 </div>;
}
