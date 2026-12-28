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
import type {AutoOpenMode} from "./workspaceLayout";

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

export function ProvidersPane({host}:Props){
  const prefix=hostKey(host),now=useNow();
  const [tab,setTab]=useState<"usage"|"management">("usage");
  const [target,setTarget]=useState<ProviderTarget|null>(null);
  const [permissions,setPermissions]=useState<BackendKind|null>(null);
  const operations=useQuery({queryKey:[...prefix,"provider-operations"],queryFn:()=>window.nexus.call(host.serverId,"listProviderOperations").then(unwrap),refetchInterval:q=>q.state.data?.some(o=>o.state==="running")?2000:15000,retry:false});
  const providers=useQuery({queryKey:[...prefix,"providers"],queryFn:()=>window.nexus.call(host.serverId,"getProviderManagement").then(unwrap),refetchInterval:15000,retry:false});
  const usage=useQuery({queryKey:[...prefix,"usage"],queryFn:()=>window.nexus.call(host.serverId,"getUnifiedUsage").then(unwrap),retry:false,refetchInterval:60000});
  return <>
    <div className="inspector-toolbar" style={{justifyContent:"space-between"}}>
      <div className="ui-segmented"><button aria-pressed={tab==="usage"} onClick={()=>setTab("usage")}>Usage</button><button aria-pressed={tab==="management"} onClick={()=>setTab("management")}>Management</button></div>
      <div className="inline-actions"><span className="meta" role="status">{(tab==="usage"?usage.isError:providers.isError||operations.isError)?"Unconfirmed":" "}</span><button className="icon-button" aria-label="Refresh providers" title="Refresh providers" onClick={()=>{if(tab==="usage")void usage.refetch();else{void providers.refetch();void operations.refetch();}}}><RefreshCw size={15}/></button></div>
    </div>
    {tab==="usage"&&!usage.isError&&<UsageCalendar backends={usage.data?.backends??[]} now={now}/>}
    {tab==="management"?<>{!providers.data&&providers.isLoading&&<p className="meta">Loading providers…</p>}{!providers.data&&providers.isError&&<p className="error">Provider status unavailable.</p>}
    {providers.data?.map(p=><section className="ui-card" key={p.backend}>
      <div className="ui-card-header">
        <div className="ui-card-header-main"><h3>{BACKEND_LABELS[p.backend].full}</h3><span className={"ui-badge "+(!p.configured?"":p.auth==="required"?"is-error":p.auth==="unknown"?"":"is-success")}>{!p.configured?"Not configured":p.auth==="required"?"Sign-in required":p.auth==="unknown"?"Configured · not verified":"Configured"}</span></div>
        <span className="meta">{p.version??"Version unknown"}{p.latestVersion&&p.latestVersion!==p.version?" → "+p.latestVersion:""}</span>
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
    </section>)}
    <DecisionModelCard key={host.serverId+":"+host.deviceId} host={host}/></>:(()=>{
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

export type SettingsSection="connections"|"hosts"|"providers"|"context"|"general";
export type Theme="system"|"light"|"dark";
const settingsTabs=[["connections","Connections"],["hosts","Hosts"],["providers","Providers"],["context","Context"],["general","General"]] as const;
/** A connected host is preselected; the choice then stays put across state changes. */
function useHostChoice(hosts:HostStatus[],initial?:string){
 const [chosen,setId]=useState(initial??"");
 const id=hosts.some(h=>h.serverId===chosen)?chosen:hosts.find(h=>h.state==="connected")?.serverId??"";
 useEffect(()=>{if(id&&id!==chosen)setId(id);},[id,chosen]);
 return [id,setId] as const;
}
function HostSelector({hosts,id,setId,label}:{hosts:HostStatus[];id:string;setId:(id:string)=>void;label:string}){
 return <select aria-label={label} value={id} onChange={e=>setId(e.target.value)}><option value="">Choose host</option>{hosts.map(host=><option key={host.serverId} value={host.serverId}>{host.name} · {host.state}</option>)}</select>;
}
export function AutomationView({hosts,initialHost,openThread,embedded=false}:{hosts:HostStatus[];initialHost?:HostStatus;openThread:(host:HostStatus,id:string,placement?:"active"|"new-tab")=>void;embedded?:boolean}){
 const [id,setId]=useHostChoice(hosts,initialHost?.serverId);
 const host=hosts.find(h=>h.serverId===id);
 // A dropped connection must not unmount an editor with unsaved input.
 const seen=useRef("");
 const key=host?host.serverId+":"+host.deviceId:"";
 if(host?.state==="connected")seen.current=key;
 const retained=!!host&&seen.current===key&&(host.state==="offline"||host.state==="unverified");
 return <div className={"settings-content home-content"+(embedded?" is-embedded":"")}><div className="section-title" style={{marginBottom:12}}>{!embedded&&<h1>Automation</h1>}<HostSelector hosts={hosts} id={id} setId={setId} label="Automation host"/></div>{host&&(host.state==="connected"||retained)?<div className="home-body" style={{paddingTop:0}} key={key}>{retained&&<p className="meta" role="status">{host.name} is not connected. Showing last known data.</p>}<AutomationPane host={host} hideTitle={embedded} openThread={threadId=>openThread(host,threadId)}/></div>:<p className="meta">Choose a connected host.</p>}</div>;
}
export function SettingsView({hosts,section,setSection,close,notifications,setNotifications,notificationTitles,setNotificationTitles,theme,setTheme,autoOpenMode,setAutoOpenMode,openThread,initialHost,embedded=false}:{initialHost?:string;hosts:HostStatus[];section:SettingsSection;setSection:(s:SettingsSection)=>void;close:()=>void;notifications:boolean;setNotifications:(enabled:boolean)=>Promise<void>;notificationTitles:boolean;setNotificationTitles:(include:boolean)=>Promise<void>;theme:Theme;setTheme:(theme:Theme)=>void;autoOpenMode:AutoOpenMode;setAutoOpenMode:(mode:AutoOpenMode)=>void;openThread:(host:HostStatus,id:string)=>void;embedded?:boolean}){
 const [id,setId]=useHostChoice(hosts,initialHost);
 const [error,setError]=useState("");
 const host=hosts.find(h=>h.serverId===id);
 const scoped=["hosts","providers","context"].includes(section);
 return <div className={"settings-content home-content settings-view"+(embedded?" is-embedded":"")}>{!embedded&&<div className="section-title"><h1>Settings</h1><button className="secondary" onClick={close}>Done</button></div>}
 <div className="section-title modal-subbar"><div className="workspace-tabs" role="tablist" aria-label="Settings sections">{settingsTabs.map(([key,label])=><button key={key} role="tab" aria-selected={section===key} onClick={()=>setSection(key)}>{label}</button>)}</div>{scoped&&<HostSelector hosts={hosts} id={id} setId={setId} label="Settings host"/>}</div>
 {section==="connections"?<Connections hosts={hosts} onOpenProviders={()=>setSection("providers")}/>:section==="general"?<div className="home-body settings-general-grid"><div className="settings-card"><h2>Appearance & tabs</h2><label className="field">Appearance<select value={theme} onChange={e=>setTheme(e.target.value as Theme)}><option value="system">System</option><option value="light">Light</option><option value="dark">Dark</option></select></label><label className="field">Agent-spawned child threads<select aria-label="Agent-spawned child threads" value={autoOpenMode} onChange={e=>setAutoOpenMode(e.target.value as AutoOpenMode)}><option value="off">Do not auto-open</option><option value="background-tab">Open in background tab</option><option value="split">Open in split pane beside parent</option></select><small className="meta">Automatically opens new threads whose parent thread is currently open in a tab. Closed threads will not re-open automatically.</small></label></div><AppearanceSettings/><div className="settings-card"><h2>Desktop notifications</h2><p className="meta">Only while Nexus Desktop is open and not focused. Notifications never contain conversation content. macOS notification permission is also required.</p><label className="ui-switch-row"><span>Notify when a thread finishes or needs attention</span><input type="checkbox" className="ui-switch-input" checked={notifications} onChange={e=>{setError("");void setNotifications(e.target.checked).catch(e=>setError(e.message));}}/></label><label className="ui-switch-row"><span>Include thread names<small className="meta">Names appear in Notification Center and on the lock screen.</small></span><input type="checkbox" className="ui-switch-input" checked={notificationTitles} disabled={!notifications} onChange={e=>{setError("");void setNotificationTitles(e.target.checked).catch(e=>setError(e.message));}}/></label>{error&&<p role="alert" className="error">{error}</p>}</div></div>:host?.state==="connected"?<div key={host.serverId+":"+host.deviceId+":"+section} className="home-body">{section==="hosts"?<><HostManagementPane host={host}/><HostHistory host={host} openThread={id=>openThread(host,id)}/></>:section==="providers"?<ProvidersPane host={host} openThread={id=>openThread(host,id)}/>:<ContextPane host={host} scope={{kind:"shared"}}/>}</div>:<p className="meta">Choose a connected host.</p>}
 </div>;
}
