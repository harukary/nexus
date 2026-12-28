import { useState } from "react";
import type { HostStatus } from "../shared/bridge";
import { UsageAnalyticsPane } from "./UsageAnalyticsPane";

export function AnalyticsView({hosts,openThread}:{hosts:HostStatus[];openThread:(host:HostStatus,id:string)=>void}){
  const connected=hosts.filter(host=>host.state==="connected");
  const [hostId,setHostId]=useState("");
  const host=connected.find(item=>item.serverId===hostId)??connected[0];
  return <div className="bots-view">
    <header className="workspace-header"><h1>Analytics</h1>
      {connected.length>1&&<select aria-label="Analytics host" value={host?.serverId} onChange={e=>setHostId(e.target.value)}>{connected.map(item=><option key={item.serverId} value={item.serverId}>{item.name}</option>)}</select>}
    </header>
    <div className="bots-body">{host?<UsageAnalyticsPane key={host.serverId} host={host} openThread={id=>openThread(host,id)}/>:<p className="meta">Connect a host to see analytics.</p>}</div>
  </div>;
}
