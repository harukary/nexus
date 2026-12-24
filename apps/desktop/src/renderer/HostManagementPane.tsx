import { formatMonthDayTime } from "@nexus/client/time";
import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Info, RefreshCw } from "lucide-react";
import type { HostPowerIntent } from "@nexus/client/types";
import { unwrap, type HostStatus } from "../shared/bridge";
import { ProjectRootsCard } from "./ProjectRootsCard";

export function HostManagementPane({host}:{host:HostStatus}){
  const qc=useQueryClient(),prefix=["host",host.serverId,host.deviceId];
  const status=useQuery({queryKey:[...prefix,"management"],queryFn:()=>window.nexus.call(host.serverId,"getHostManagement").then(unwrap),refetchInterval:5000,retry:false});
  const devices=useQuery({queryKey:[...prefix,"devices"],queryFn:()=>window.nexus.call(host.serverId,"getHostDevices").then(unwrap),refetchInterval:15000,retry:false});
  const [pending,setPending]=useState(false),[notice,setNotice]=useState(""),[error,setError]=useState("");
  const lock=useRef(false);
  const s=status.data,power=s?.power;
  const online=!!s&&s.serverId===host.serverId&&!status.isError;
  const busy=pending||!!s?.maintenanceBusy;
  const refresh=async()=>{await Promise.all([status.refetch(),devices.refetch(),qc.invalidateQueries({queryKey:[...prefix,"activity"]}),qc.invalidateQueries({queryKey:[...prefix,"providers"]})]);};
  const run=async(fn:()=>Promise<void>,confirmation?:string)=>{
    if(lock.current||!online||confirmation&&!window.confirm(host.name+"\n\n"+confirmation))return;
    lock.current=true;setPending(true);setError("");setNotice("");
    try{await fn();}catch(e){setError((e as Error).message+" Check the current host status before retrying.");}
    finally{await refresh();setPending(false);lock.current=false;}
  };
  const restart=(force=false)=>void run(async()=>{
    const result=unwrap(await window.nexus.call(host.serverId,"requestRestart",force));
    setNotice("Restart request accepted: "+result.requestId+". Verify the new process start time after reconnecting.");
  },force?"Force restart Nexus? Running work may be interrupted.":"Restart Nexus after running work finishes?");
  const update=()=>void run(async()=>{
    if(!s?.revision||!s.availableRevision)return;
    const result=unwrap(await window.nexus.call(host.serverId,"requestHostUpdate",s.revision,s.availableRevision));
    setNotice("Update request accepted: "+result.operationId+". Wait for the host to drain work and restart.");
  },"Update Nexus to "+s?.availableRevision?.slice(0,12)+" and restart after running work finishes?");
  const setPower=(patch:Partial<HostPowerIntent>,resume=false)=>{
    if(!power)return;
    const {revision,keepAwake,displayAwake,closedLid}=power.config;
    const next={keepAwake,displayAwake,closedLid,...patch};
    if(!next.keepAwake){next.displayAwake=false;next.closedLid=false;}
    void run(async()=>{const result=unwrap(await window.nexus.call(host.serverId,"setHostPower",{...next,expectedRevision:revision,...(resume?{resume:true}:{})}));qc.setQueryData([...prefix,"management"],s?{...s,power:result}:s);},patch.closedLid===true?"Enable closed-lid operation? Requires a locally authorized Mac power helper. Ensure safe ventilation and power conditions.":undefined);
  };
  return <div className="home-body" style={{paddingTop:0}}>
    {notice&&<div role="status" className="ui-banner"><Info size={15}/><span>{notice}</span></div>}
    {error&&<div role="alert" className="ui-banner is-error"><AlertTriangle size={15}/><span>{error}</span></div>}
    <section className="ui-card">
      <div className="ui-card-header">
        <div className="ui-card-header-main">
          <h2>{host.name}</h2>
          <span className={"ui-badge "+(host.state==="connected"?"is-success":host.state==="offline"?"is-error":"")}>
            <span className="ui-badge-dot" aria-hidden="true"/>{host.state}
          </span>
        </div>
        <button className="icon-button" aria-label="Refresh host status" onClick={()=>void refresh()}><RefreshCw size={15}/></button>
      </div>
      <div className="ui-card-body">
        <div className="ui-mono">{host.origin}</div>
        {status.isLoading&&<p className="meta">Loading…</p>}
        {status.isError&&<div className="ui-banner is-error"><AlertTriangle size={15}/><span>Host status unavailable. Displayed values are last observed.</span></div>}
        {s&&<>
          <div className="ui-kv-grid">
            <div className="ui-kv-item"><span className="ui-kv-label">Version</span><span className="ui-kv-value">{s.serverVersion}</span></div>
            <div className="ui-kv-item"><span className="ui-kv-label">Revision</span><span className="ui-kv-value ui-mono-plain">{s.revision?.slice(0,12)??"Unknown"}</span></div>
            <div className="ui-kv-item"><span className="ui-kv-label">Started</span><span className="ui-kv-value">{Number.isNaN(Date.parse(s.startedAt))?s.startedAt:new Date(s.startedAt).toLocaleString()}</span></div>
            <div className="ui-kv-item"><span className="ui-kv-label">Restart / Update</span><span className="ui-kv-value">{s.restart.state} · {s.updateAvailability}</span></div>
          </div>
          {s.operation&&<p className="meta">Update operation: {s.operation.state}{s.operation.failureCode?" · "+s.operation.failureCode:""}</p>}
          {s.availableRevision&&<p className="meta">Available revision: <span className="ui-mono-plain">{s.availableRevision.slice(0,12)}</span></p>}
          {s.updateReason&&s.updateReason!=="restart_supervisor_unavailable"&&<div className="ui-banner is-warn"><AlertTriangle size={15}/><span>{s.updateReason}</span></div>}
          {s.restartSupported===false&&<div className="ui-banner"><Info size={15}/><span>Remote restart is unavailable for this host. Restart it locally.</span></div>}
        </>}
      </div>
      {s&&<div className="ui-card-footer">
        <div className="ui-card-footer-actions">
          <button className="secondary" disabled={!online||busy||s.checking||!s.updateSupported} onClick={()=>void run(async()=>{unwrap(await window.nexus.call(host.serverId,"checkHostUpdate"));})}>Check update</button>
          <button className="secondary" disabled={!online||busy||!s.updateSupported||s.updateAvailability!=="available"||!s.revision||!s.availableRevision} onClick={update}>Update and restart</button>
          <button className="secondary" disabled={!online||busy||s.restartSupported===false} onClick={()=>restart()}>Restart</button>
        </div>
        <button className="danger-button" disabled={!online||busy||s.restartSupported===false} onClick={()=>restart(true)}>Force restart</button>
      </div>}
    </section>
    {power&&<section className="ui-card">
      <div className="ui-card-header">
        <div className="ui-card-header-main">
          <h3>Power</h3>
          <span className={"ui-badge "+(power.status==="effective"?"is-success":"")}>{power.status}</span>
        </div>
      </div>
      <div className="ui-card-body">
        {!power.supported&&<div className="ui-banner"><Info size={15}/><span>Power control is not supported on this host.</span></div>}
        <div className="ui-two-col">
          <div style={{display:"grid",gap:6}}>
            <label className={"ui-switch-row"+(!online||pending||!power.supported||busy&&!power.config.keepAwake?" is-disabled":"")}><span>Keep awake</span><input type="checkbox" className="ui-switch-input" checked={power.config.keepAwake} disabled={!online||pending||!power.supported||busy&&!power.config.keepAwake} onChange={e=>setPower({keepAwake:e.target.checked})}/></label>
            <label className={"ui-switch-row"+(!online||busy||!power.supported||!power.config.keepAwake?" is-disabled":"")}><span>Keep display awake</span><input type="checkbox" className="ui-switch-input" checked={power.config.displayAwake} disabled={!online||busy||!power.supported||!power.config.keepAwake} onChange={e=>setPower({displayAwake:e.target.checked})}/></label>
            <label className={"ui-switch-row"+(!online||busy||!power.supported||!power.config.keepAwake||!power.observation?.laptop&&!power.config.closedLid?" is-disabled":"")}><span>Keep awake with lid closed</span><input type="checkbox" className="ui-switch-input" checked={power.config.closedLid} disabled={!online||busy||!power.supported||!power.config.keepAwake||!power.observation?.laptop&&!power.config.closedLid} onChange={e=>setPower({closedLid:e.target.checked})}/></label>
          </div>
          <div className="ui-power-state">
            <div className="ui-power-row"><span>Idle hold</span><span className={"ui-badge "+(power.effective.idle?"is-success":"")}>{power.effective.idle?"Active":"Not held"}</span></div>
            <div className="ui-power-row"><span>Display hold</span><span className={"ui-badge "+(power.effective.display?"is-success":"")}>{power.effective.display?"Active":"Not held"}</span></div>
            <div className="ui-power-row"><span>Closed-lid</span><span className="ui-badge">{power.closedLidStatus}</span></div>
            {power.observation&&<div className="ui-power-row"><span>Power / thermal</span><strong>{power.observation.onAC?"AC":(power.observation.batteryPercent??"—")+"%"} · {["Nominal","Fair","Serious","Critical"][power.observation.thermal]??"Unknown"}</strong></div>}
          </div>
        </div>
        {Object.values(power.external).some(Boolean)&&<div className="ui-banner"><Info size={15}/><span>External power assertions detected. Nexus will not release them.</span></div>}
        {power.config.suspension&&<div className="ui-banner is-error"><AlertTriangle size={15}/><span>Safety suspension: {power.config.suspension}</span></div>}
        {(power.config.suspension||["local_authorization_required","denied"].includes(power.closedLidStatus))&&<div><button className="secondary" disabled={!online||busy||!power.config.keepAwake} onClick={()=>setPower({},true)}>Resume manually</button></div>}
      </div>
      <div className="ui-card-footer"><span className="ui-footnote">Screen locking and security settings are unchanged.</span></div>
    </section>}
    <ProjectRootsCard host={host}/>
    <section className="ui-card">
      <div className="ui-card-header"><h2>Connected devices</h2></div>
      <div className="ui-card-body is-flush">
        {devices.isError&&<div style={{padding:14}}><div className="ui-banner is-error"><AlertTriangle size={15}/><span>Device list unavailable.</span></div></div>}
        <div className="ui-list">
          {devices.data?.devices.map(d=><div className="ui-list-row" key={d.id}>
            <div className="ui-list-row-main">
              <div className="ui-list-row-title"><span>{d.name}</span>{d.id===devices.data?.currentDeviceId&&<span className="ui-badge">This device</span>}{d.revokedAt&&<span className="ui-badge is-error">Revoked</span>}</div>
              <div className="ui-list-row-meta">{d.platform??"Unknown platform"} · {d.revokedAt?"Revoked":(d.lastUsedAt?formatMonthDayTime(d.lastUsedAt):"Not yet used")}</div>
            </div>
            <div className="ui-list-row-actions">
              {!d.revokedAt&&d.id!==devices.data?.currentDeviceId&&<button className="danger-button" disabled={!online||pending||devices.isError} onClick={()=>void run(async()=>{unwrap(await window.nexus.call(host.serverId,"revokeHostDevice",d.id));},"Revoke "+d.name+"? Pairing will be required again.")}>Revoke</button>}
              {!d.revokedAt&&d.id===devices.data?.currentDeviceId&&<span className="meta">Disconnect in Connections</span>}
            </div>
          </div>)}
        </div>
      </div>
    </section>
  </div>;
}
