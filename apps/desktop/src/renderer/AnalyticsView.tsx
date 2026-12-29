import type { HostStatus } from "../shared/bridge";
import { UsageAnalyticsPane } from "./UsageAnalyticsPane";

/** `picker` shows the host choice here while the navigator that normally holds it is closed. */
export function AnalyticsView({hosts,hostId,setHostId,picker,openThread}:{hosts:HostStatus[];hostId:string;setHostId:(id:string)=>void;picker:boolean;openThread:(host:HostStatus,id:string)=>void}){
  const connected=hosts.filter(host=>host.state==="connected");
  const host=connected.find(item=>item.serverId===hostId)??connected[0];
  return <div className="bots-view dashboard-view">
    <header className="workspace-header"><div><h1>Dashboard</h1>{host&&<p className="meta">{host.name}</p>}</div>
      {picker&&connected.length>1&&<select aria-label="Dashboard host" value={host?.serverId} onChange={e=>setHostId(e.target.value)}>{connected.map(item=><option key={item.serverId} value={item.serverId}>{item.name}</option>)}</select>}
    </header>
    <div className="bots-body">{host?<UsageAnalyticsPane key={host.serverId} host={host} openThread={id=>openThread(host,id)}/>:<p className="meta">Connect a host to see usage.</p>}</div>
  </div>;
}
