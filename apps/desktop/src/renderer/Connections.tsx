import {useState} from "react";
import {useQuery,useQueryClient} from "@tanstack/react-query";
import {AlertTriangle} from "lucide-react";
import {unwrap,type HostStatus} from "../shared/bridge";
export function Connections({hosts}:{hosts:HostStatus[]}) {
  const qc=useQueryClient();
  const [payload,setPayload]=useState("");
  const [name,setName]=useState("");
  const [copied,setCopied]=useState(false);
  const local=useQuery({queryKey:["local-setup"],queryFn:()=>window.nexus.localSetupInfo().then(unwrap),refetchOnMount:"always",staleTime:0,retry:false});
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const run=async(fn:()=>Promise<unknown>)=>{setBusy(true);setError("");try{await fn();await qc.invalidateQueries({queryKey:["hosts"]});setPayload("");}catch(e){setError((e as Error).message);}finally{setBusy(false);}};
  return <div className="settings-content home-body"><h2 className="sr-only">Connections</h2>
    <section className="ui-card">
      <div className="ui-card-header">
        <div className="ui-card-header-main">
          <h2>Local host</h2>
          {local.data?.detected&&<span className="ui-badge is-success"><span className="ui-badge-dot" aria-hidden="true"/>Detected</span>}
        </div>
        <button className="secondary" disabled={busy||local.isFetching} onClick={()=>{setCopied(false);void local.refetch();}}>Check installation</button>
      </div>
      <div className="ui-card-body">
        <p className="meta">{local.data?.detected?"Existing Nexus CLI detected. Pair with this installation without changing its settings.":"Connect an existing Nexus installation on this Mac."}</p>
        {local.isError&&<div className="ui-banner is-error"><AlertTriangle size={15}/><span>Unable to check local installation.</span></div>}
        {local.data?.installerAvailable&&!local.data.detected&&<><h3>Set up a new local host</h3><p className="meta">Install Git, Node.js 22.13+, pnpm 10+, and at least one supported backend CLI. The bundled setup uses the official Nexus installer and starts a per-user macOS service. It refuses existing installations and does not modify shell startup files.</p><div><button className="secondary" disabled={busy} onClick={()=>void run(async()=>{unwrap(await window.nexus.copyLocalInstall());setCopied(true);})}>Copy Terminal setup command</button></div>{copied&&<p role="status" className="meta">Paste the command into Terminal, review the installation confirmation, then check installation and connect here.</p>}</>}
      </div>
      <div className="ui-card-footer">
        <div className="ui-card-footer-actions">
          <button className="primary" disabled={busy} onClick={()=>void run(async()=>unwrap(await window.nexus.pairLocal(local.data?.detected===true)))}>Connect local Nexus</button>
          {local.data?.detected&&<button className="secondary" disabled={busy} onClick={()=>void run(async()=>unwrap(await window.nexus.pairLocal(false)))}>Choose another CLI</button>}
        </div>
      </div>
    </section>
    <form className="ui-card" onSubmit={e=>{e.preventDefault();void run(async()=>unwrap(await window.nexus.pairHost(payload,name)));}}>
      <div className="ui-card-header"><h2>Remote host</h2></div>
      <div className="ui-card-body">
        <p className="meta">Run <code className="ui-mono">nexusctl pair --json true</code> on the host and paste its QR payload. Use its private HTTPS connection.</p>
        <div className="ui-form-narrow">
          <label className="field" style={{maxWidth:320}}>Connection name<input value={name} onChange={e=>setName(e.target.value)} placeholder="Workstation" required maxLength={120}/></label>
          <label className="field">Pairing JSON<textarea autoComplete="off" value={payload} onChange={e=>setPayload(e.target.value)} placeholder="Paste the one-time pairing payload" required maxLength={4096} rows={3}/></label>
        </div>
      </div>
      <div className="ui-card-footer">
        <span/>
        <button className={local.data?.detected?"secondary":"primary"} disabled={busy}>Connect host</button>
      </div>
    </form>
    {error&&<div role="alert" className="ui-banner is-error"><AlertTriangle size={15}/><span>{error}</span></div>}
    {hosts.length>0&&<section className="ui-card">
      <div className="ui-card-header"><h2>Registered hosts</h2><span className="ui-badge">{hosts.length}</span></div>
      <div className="ui-card-body is-flush">
        <div className="ui-list">
          {hosts.map(host=><div className="ui-list-row" key={host.serverId}>
            <div className="ui-list-row-main">
              <div className="ui-list-row-title">
                <span>{host.name}</span>
                <span className={"ui-badge "+(host.state==="connected"?"is-success":host.state==="offline"?"is-error":"")}><span className="ui-badge-dot" aria-hidden="true"/>{host.state}</span>
              </div>
              <div className="ui-list-row-meta ui-mono-plain">{host.origin}</div>
            </div>
            <div className="ui-list-row-actions">
              <button className="secondary" disabled={busy} onClick={()=>void run(async()=>unwrap(await window.nexus.checkHost(host.serverId)))}>Check</button>
              <button className="danger-button" disabled={busy} onClick={()=>{if(window.confirm("Revoke this Desktop device from "+host.name+"? Running work will continue."))void run(async()=>{unwrap(await window.nexus.disconnect(host.serverId));qc.removeQueries({queryKey:["host",host.serverId]});qc.removeQueries({queryKey:["thread",host.serverId]});});}}>Disconnect</button>
            </div>
          </div>)}
        </div>
      </div>
    </section>}
  </div>;
}
