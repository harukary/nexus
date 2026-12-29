import {ArrowUpRight,Bell,CalendarClock,Library,Monitor,Palette} from "lucide-react";
import type {HostStatus} from "../shared/bridge";
import type {SettingsPage} from "./workspaceLayout";

export const SETTINGS_PAGES:Record<SettingsPage,{label:string;Icon:typeof Monitor}>={
  hosts:{label:"Hosts",Icon:Monitor},context:{label:"Context",Icon:Library},appearance:{label:"Appearance",Icon:Palette},automations:{label:"Automations",Icon:CalendarClock}
};

export function HostList({hosts,selected,select}:{hosts:HostStatus[];selected:string;select:(serverId:string)=>void}){
  return <div className="nav-list" role="group" aria-label="Hosts">
    {hosts.map(host=><button key={host.serverId} className="nav-button" aria-pressed={selected===host.serverId} disabled={host.state!=="connected"} onClick={()=>select(host.serverId)}>
      <span className={"status-dot "+host.state} aria-hidden="true"/><span className="nav-label">{host.name}</span>{host.state!=="connected"&&<small>{host.state}</small>}
    </button>)}
    {!hosts.length&&<p className="empty-small">No registered hosts</p>}
  </div>;
}

export function DashboardNavigator({hosts,selected,select}:{hosts:HostStatus[];selected:string;select:(serverId:string)=>void}){
  return <div className="sidebar-scroll"><h3 className="nav-heading">Host</h3><HostList hosts={hosts} selected={selected} select={select}/></div>;
}

export function ProvidersNavigator({hosts,selected,select}:{hosts:HostStatus[];selected:string;select:(serverId:string)=>void}){
  return <div className="sidebar-scroll"><h3 className="nav-heading">Host</h3><HostList hosts={hosts} selected={selected} select={select}/></div>;
}

export function SettingsNavigator({hosts,selected,selectHost,page,select,openNotifications}:{
  hosts:HostStatus[];selected:string;selectHost:(serverId:string)=>void;page:SettingsPage;select:(page:SettingsPage)=>void;openNotifications:()=>void;
}){
  const item=(id:SettingsPage)=>{
    const {label,Icon}=SETTINGS_PAGES[id];
    return <button key={id} className={"nav-button "+(page===id?"selected":"")} aria-current={page===id?"page":undefined} onClick={()=>select(id)}><Icon size={15}/><span className="nav-label">{label}</span></button>;
  };
  const showHosts=(page==="context"||page==="automations"||page==="hosts")&&hosts.length>0;
  return <div className="sidebar-scroll">
    <div className="nav-list">{item("hosts")}{item("context")}{item("appearance")}</div>
    <h3 className="nav-heading">Advanced</h3>
    <div className="nav-list">{item("automations")}</div>
    {showHosts&&<>
      <h3 className="nav-heading">Host</h3>
      <HostList hosts={hosts} selected={selected} select={selectHost}/>
    </>}
    <h3 className="nav-heading">Account</h3>
    <div className="nav-list">
      <button className="nav-button" title="Opens Notifications → Cloud" aria-description="Opens the Cloud tab in Notifications" onClick={openNotifications}>
        <Bell size={15}/><span className="nav-label">Cloud notifications</span><ArrowUpRight size={13} className="nav-hint" aria-hidden="true"/>
      </button>
    </div>
  </div>;
}
