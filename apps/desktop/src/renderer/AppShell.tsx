import {Bell,Bot,ChartColumn,Cpu,FolderKanban,PanelLeft,PanelRight,Search,Settings} from "lucide-react";
import {BACKEND_LABELS} from "@nexus/client/types";
import {shortcutLabel} from "../shared/commands";
import type {HostStatus} from "../shared/bridge";
import {botsEnabled} from "./botsEnabled";
import {quotaTone,useLowestQuota} from "./SidebarUsage";
import {SECTIONS,type AppSection} from "./workspaceLayout";

export const SECTION_LABELS:Record<AppSection,string>={dashboard:"Dashboard",projects:"Projects",bots:"Bots",providers:"Providers",settings:"Settings"};
const ICONS={dashboard:ChartColumn,projects:FolderKanban,bots:Bot,providers:Cpu,settings:Settings};

export function TitleBar({openPalette,pending,unread,notifications,toggleNotifications,navigator,toggleNavigator,inspector,canInspect,toggleInspector}:{
  openPalette:()=>void;pending:number;unread:number;notifications:boolean;toggleNotifications:()=>void;
  navigator:boolean;toggleNavigator:()=>void;inspector:boolean;canInspect:boolean;toggleInspector:()=>void;
}){
  const badge=pending>99?"99+":pending||"";
  const label=pending?"Notifications, "+pending+" need you":unread?"Notifications, "+unread+" unread":"Notifications";
  return <header className="titlebar">
    <div className="brand">Nexus</div>
    <button className="title-search" aria-label="Search or jump to" aria-haspopup="dialog" onClick={openPalette}><Search size={14}/><span>Search or jump to…</span><kbd>{shortcutLabel("palette")}</kbd></button>
    <div className="titlebar-actions">
      <button className="icon-button bell" aria-label={label} title={"Notifications ("+shortcutLabel("notifications")+")"} aria-haspopup="dialog" aria-expanded={notifications} onClick={toggleNotifications}><Bell size={17}/>{badge?<span className="bell-badge" aria-hidden="true">{badge}</span>:unread?<span className="bell-dot" aria-hidden="true"/>:null}</button>
      <button className="icon-button" aria-label="Toggle navigator" aria-pressed={navigator} title={"Toggle navigator ("+shortcutLabel("toggle-sidebar")+")"} onClick={toggleNavigator}><PanelLeft size={18}/></button>
      <button className="icon-button" aria-label="Toggle inspector" aria-pressed={inspector} disabled={!canInspect} title={"Toggle inspector ("+shortcutLabel("toggle-inspector")+")"} onClick={toggleInspector}><PanelRight size={18}/></button>
    </div>
  </header>;
}

export function AppRail({section,select,botNeedsYou}:{section:AppSection;select:(section:AppSection)=>void;botNeedsYou:number}){
  return <nav className="app-rail" aria-label="Sections">
    {SECTIONS.filter(id=>id!=="bots"||botsEnabled).map(id=>{
      const Icon=ICONS[id],waiting=id==="bots"?botNeedsYou:0;
      return <button key={id} className={"rail-item rail-"+id} aria-label={SECTION_LABELS[id]} aria-current={section===id?"page":undefined} aria-description={waiting?waiting+" waiting for your action":undefined}
        title={SECTION_LABELS[id]+" ("+shortcutLabel(id)+")"} onClick={()=>select(id)}><Icon size={19} aria-hidden="true"/><span aria-hidden="true">{SECTION_LABELS[id]}</span>{waiting>0&&<b className="rail-badge" aria-hidden="true">{waiting}</b>}</button>;
    })}
  </nav>;
}

export function StatusBar({hosts,running,waiting,openHosts,openWaiting,openRunning,openQuota}:{
  hosts:HostStatus[];running:number;waiting:number;openHosts:()=>void;openWaiting:()=>void;openRunning:()=>void;openQuota:(host:HostStatus)=>void;
}){
  const quota=useLowestQuota(hosts);
  return <footer className="status-bar" aria-label="Status">
    <button className="status-item status-hosts" title="Manage hosts" onClick={openHosts}>
      {hosts.length?hosts.map(host=><span key={host.serverId} className="status-host" title={host.name+" · "+host.state}><span className={"status-dot "+host.state} aria-hidden="true"/><span>{host.name}</span>{host.state!=="connected"&&<small>{host.state}</small>}</span>):<span>No hosts</span>}
    </button>
    <span className="status-spacer"/>
    <button className={"status-item"+(running?" is-running":"")} onClick={openRunning}>Running {running}</button>
    <button className={"status-item"+(waiting?" is-attention":"")} onClick={openWaiting}>Waiting {waiting}</button>
    {quota&&<button className={"status-item status-quota "+quotaTone(quota.left)} title={quota.host.name+" · open Providers"} onClick={()=>openQuota(quota.host)}>
      {quotaTone(quota.left)?"Low quota":"Lowest quota"} · {BACKEND_LABELS[quota.backend].short} {quota.label} {Math.round(quota.left)}% left
    </button>}
  </footer>;
}
