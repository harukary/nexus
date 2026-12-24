import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { BACKEND_LABELS, type BackendKind, type ProviderOperation, type ProviderOperationSummary, type ProviderPermissionView } from "@nexus/client/types";
import { unwrap, type HostStatus } from "../shared/bridge";
import { Modal } from "./Modal";
import {mcpActivationConflicts,nativeOverlapLabels} from "@nexus/client/mcpRoutes";

export type ProviderTarget={backend:BackendKind;action:ProviderOperation["action"];operationId?:string};
const actionLabel=(action:ProviderTarget["action"])=>action[0]!.toUpperCase()+action.slice(1);
const prefix=(host:HostStatus)=>["host",host.serverId,host.deviceId];
export function ProviderAction({host,target,close}:{host:HostStatus;target:ProviderTarget;close:()=>void}){
  const qc=useQueryClient();
  const [id,setId]=useState(target.operationId);
  const [busy,setBusy]=useState(false),[error,setError]=useState(""),[uncertain,setUncertain]=useState(false);
  const [integration,setIntegration]=useState(""),[method,setMethod]=useState("");
  const keyInput=useRef<HTMLInputElement>(null),codeInput=useRef<HTMLInputElement>(null),lock=useRef(false);
  const openCode=target.backend==="opencode"&&target.action==="login";
  const options=useQuery({queryKey:[...prefix(host),"opencode-login-options"],enabled:openCode&&!id,queryFn:()=>window.nexus.call(host.serverId,"getOpencodeLoginOptions").then(unwrap),retry:false});
  const groups=[...new Map((options.data??[]).map(option=>[option.integrationId,option.integrationName])).entries()].sort((a,b)=>a[1].localeCompare(b[1]));
  const selected=options.data?.find(o=>o.integrationId===integration&&o.methodId===method);
  const operation=useQuery({queryKey:[...prefix(host),"provider-operation",id],enabled:!!id,queryFn:()=>window.nexus.call(host.serverId,"getProviderOperation",id!).then(unwrap),retry:false,refetchInterval:q=>q.state.data?.state==="running"||q.state.status==="error"?1500:false});
  const result=operation.data;
  const refresh=async()=>{await qc.invalidateQueries({queryKey:[...prefix(host),"providers"]});await qc.invalidateQueries({queryKey:[...prefix(host),"provider-operations"]});};
  const run=async(fn:()=>Promise<void>)=>{
    if(lock.current)return;lock.current=true;setBusy(true);setError("");
    try{await fn();}catch(e){setError((e as Error).message+" Check the operation before retrying.");}
    finally{await refresh();setBusy(false);lock.current=false;}
  };
  const record=(op:ProviderOperation)=>{
    qc.setQueryData([...prefix(host),"provider-operation",op.id],op);setId(op.id);
  };
  const start=()=>void run(async()=>{
    const apiKey=selected?.type==="key"?keyInput.current?.value.trim():undefined;
    if(selected?.type==="key"&&!apiKey){setError("Enter an API key.");return;}
    if(keyInput.current)keyInput.current.value="";
    try{record(unwrap(await window.nexus.call(host.serverId,"startProviderOperation",target.backend,target.action,selected?{integrationId:selected.integrationId,methodId:selected.methodId}:undefined,apiKey)));}
    catch(e){setUncertain(true);throw e;}
  });
  const submit=()=>void run(async()=>{
    const code=codeInput.current?.value.trim()??"";
    if(!code){setError("Enter an authorization code.");return;}
    if(codeInput.current)codeInput.current.value="";
    record(unwrap(await window.nexus.call(host.serverId,"submitProviderCode",id!,code)));
    await operation.refetch();
  });
  return <Modal title={BACKEND_LABELS[target.backend].full+" · "+actionLabel(target.action)} busy={busy} close={()=>{if(!busy){void refresh();close();}}}>
    <p className="meta">{host.name}</p>
    {!id?<><p>{target.action==="login"?"Authenticate this provider on the selected host.":target.action==="install"?"Install the CLI using the host's supported installation method.":target.action==="enable"?"Enable the installed provider on this host.":"Update the installed CLI on this host. Running work must finish first."}</p>
      {openCode&&<>{options.isFetching&&<p className="meta">Loading authentication methods…</p>}{!options.isFetching&&(options.isError||!groups.length)&&<p className="error">Authentication methods unavailable. <button className="secondary" disabled={busy} onClick={()=>{setIntegration("");setMethod("");void options.refetch();}}>Retry</button></p>}
        <label className="field">Provider<select value={integration} onChange={e=>{setIntegration(e.target.value);setMethod("");}} disabled={busy||uncertain||options.isFetching||options.isError||!groups.length}><option value="">Choose provider</option>{groups.map(([id,name])=><option value={id} key={id}>{name}</option>)}</select></label>
        {integration&&<label className="field">Authentication method<select value={method} onChange={e=>setMethod(e.target.value)} disabled={busy||uncertain}><option value="">Choose method</option>{options.data?.filter(o=>o.integrationId===integration).map(o=><option value={o.methodId} key={o.methodId}>{o.label}</option>)}</select></label>}
        {selected?.type==="key"&&<label className="field">API key<input type="password" ref={keyInput} maxLength={4096} autoComplete="off" disabled={busy||uncertain||!host.origin.startsWith("https://")}/>{!host.origin.startsWith("https://")&&<small className="meta">API key registration requires HTTPS. Use the host's native login for loopback connections.</small>}</label>}
      </>}
      <div className="modal-actions"><button className="secondary" disabled={busy} onClick={close}>Close</button><button className="primary" disabled={busy||uncertain||openCode&&(options.isFetching||options.isError||!selected||selected.type==="key"&&!host.origin.startsWith("https://"))} onClick={start}>{busy?"Working…":actionLabel(target.action)}</button></div>
    </>:<>
      {operation.isLoading&&<p className="meta">Checking operation…</p>}
      {operation.isError&&<p className="error">Operation status unavailable. <button onClick={()=>void operation.refetch()}>Refresh</button></p>}
      {result&&<><p><strong>{result.state.replaceAll("_"," ")}</strong></p>
        {result.state==="restart_required"&&<p>Restart Nexus from Host after ongoing work is complete.</p>}
        {result.state==="running"&&<>{result.instructions&&<p className="long-text">{result.instructions}</p>}
          {result.authUrl?.startsWith("https://")&&<button className="primary" disabled={busy} onClick={()=>void run(async()=>{unwrap(await window.nexus.openProviderLogin(host.serverId,id!));})}>Open login page</button>}
          {result.acceptsCode&&<><label className="field">Authorization code or redirect URL<input ref={codeInput} type="password" autoComplete="off" maxLength={4096} disabled={busy}/></label><button className="primary" disabled={busy} onClick={submit}>Submit code</button></>}
        </>}
        {result.error&&<p className="error">{result.error}</p>}
      </>}
      <div className="modal-actions">{result?.state==="running"&&result.action==="login"&&<button className="secondary" disabled={busy} onClick={()=>void run(async()=>{record(unwrap(await window.nexus.call(host.serverId,"cancelProviderOperation",id!)));await operation.refetch();})}>Cancel login</button>}<button className="secondary" disabled={busy} onClick={()=>{void refresh();close();}}>Close</button></div>
    </>}
    {error&&<p className="error" role="alert">{error}</p>}
  </Modal>;
}
export function ProviderPermissions({host,backend,close}:{host:HostStatus;backend:BackendKind;close:()=>void}){
  const qc=useQueryClient();
  const query=useQuery({queryKey:[...prefix(host),"provider-permissions",backend],queryFn:()=>window.nexus.call(host.serverId,"getProviderPermissions",backend).then(unwrap),staleTime:0});
  const [base,setBase]=useState<ProviderPermissionView|null>(null);
  const [draft,setDraft]=useState<Record<string,string>>({});
  const [busy,setBusy]=useState(false),[error,setError]=useState(""),[blocked,setBlocked]=useState(false);
  const lock=useRef(false),view=base??query.data;
  const mcpKey=[...prefix(host),"shared-context"];
  const mcp=useQuery({queryKey:mcpKey,queryFn:()=>window.nexus.call(host.serverId,"getSharedContextSettings",true).then(unwrap),retry:false,staleTime:0});
  const [mcpFeedback,setMcpFeedback]=useState("");
  const changeMcp=async(enabled:boolean)=>{
    if(!mcp.isSuccess||lock.current)return;
    const conflicts=enabled?mcpActivationConflicts(mcp.data.mcp,{kind:"backend",backend}):[];
    if(conflicts.some(o=>o.kind==="name_conflict")){setMcpFeedback("A native name conflicts with a managed registration. Review Context > MCP.");return;}
    if(enabled&&!window.confirm(conflicts.length?"Possible overlap: "+nativeOverlapLabels(mcp.data.mcp.native,conflicts).join(", ")+". Keep both intentionally?":"Enable previously selected MCP connections for "+BACKEND_LABELS[backend].full+"?"))return;
    const coexistence=conflicts.length?mcp.data.mcp.native.revision:undefined;
    lock.current=true;setBusy(true);setMcpFeedback("");
    try{
      await qc.cancelQueries({queryKey:mcpKey});
      const result=unwrap(await window.nexus.call(host.serverId,"updateMcpBackend",backend,mcp.data.mcp.revision,enabled,coexistence));
      qc.setQueryData(mcpKey,result.current);
      setMcpFeedback(result.lifecycle.runtime[backend]?.detail??"Saved and published.");
    }catch{setMcpFeedback("MCP update unconfirmed. Check the refreshed settings before retrying.");}
    finally{await qc.invalidateQueries({queryKey:mcpKey});setBusy(false);lock.current=false;}
  };
  const changes=Object.fromEntries(Object.entries(draft).filter(([id,value])=>{
    const field=view?.fields.find(f=>f.id===id);
    return field?.writable&&(field.configured!==value||backend==="codex"&&field.effective!==value);
  }));
  const incomplete=backend==="antigravity"&&view?.fields.some(f=>f.writable&&!(draft[f.id]??f.configured));
  const save=async()=>{
    if(!view||lock.current||blocked||incomplete||!Object.keys(changes).length)return;
    if(!window.confirm("Change permissions for "+BACKEND_LABELS[backend].full+" on "+host.name+"?\n"+Object.entries(changes).map(([k,v])=>k+": "+v).join("\n")))return;
    lock.current=true;setBusy(true);setError("");
    try{
      const next=unwrap(await window.nexus.call(host.serverId,"updateProviderPermissions",backend,view.revision,changes));
      setBase(next);setDraft({});qc.setQueryData([...prefix(host),"provider-permissions",backend],next);
    }catch(e){setBlocked(true);setError((e as Error).message+" Reload before applying another change.");}
    finally{await qc.invalidateQueries({queryKey:[...prefix(host),"providers"]});setBusy(false);lock.current=false;}
  };
  return <Modal title={BACKEND_LABELS[backend].full+" · Settings"} busy={busy} close={close}>
    <p className="meta">{host.name}</p>
    <label className="option"><input type="checkbox" checked={mcp.data?.mcp.backendMcpEnabled?.[backend]===true} disabled={busy||!mcp.isSuccess||mcp.data?.mcp.backendMcpEnabled?.[backend]===undefined} onChange={e=>void changeMcp(e.target.checked)}/>Nexus-managed MCP</label>
    <p className="meta">Skills and native apps are unchanged. Existing sessions may retain their tools.</p>
    <p className="meta">Native MCP: {mcp.data?.mcp.native?.items.filter(item=>item.backend===backend).length??"—"} observed · partial inventory. Manage individual routes in Context &gt; MCP &gt; Native MCP.</p>
    {mcp.isError&&<p className="error">MCP settings unavailable. <button onClick={()=>void mcp.refetch()}>Retry</button></p>}
    {mcpFeedback&&<p className="meta" role="status">{mcpFeedback}</p>}
    <h3>Permissions</h3>
    {query.isLoading&&<p className="meta">Loading permissions…</p>}{query.isError&&<p className="error">Permissions unavailable.</p>}
    {view&&<>{view.fields.map(field=><label className="field" key={field.id}>{field.label}
      <select aria-label={field.label} value={draft[field.id]??field.configured??""} disabled={!field.writable||busy||blocked} onChange={e=>{if(!base)setBase(view);setDraft(old=>({...old,[field.id]:e.target.value}));}}>
        {!field.configured&&<option value="" disabled>Native default / unset</option>}{field.choices.map(choice=><option key={choice} value={choice}>{choice}</option>)}
      </select><small className="meta">Configured: {field.configured??"unset"} · Runtime: {field.effective??"unknown"}</small></label>)}
      <p className="meta">{view.note}</p>{view.restartRequired&&<p>Restart required to apply changes.</p>}
    </>}
    {error&&<p className="error" role="alert">{error}</p>}
    <div className="modal-actions"><button className="secondary" disabled={busy} onClick={()=>{setBase(null);setDraft({});setBlocked(false);setError("");void query.refetch();}}>Reload</button><button className="primary" disabled={busy||blocked||!!incomplete||!Object.keys(changes).length} onClick={()=>void save()}>Apply</button></div>
  </Modal>;
}
export function ProviderControls({host,provider,operations,ready,open,permissions}:{host:HostStatus;provider:import("@nexus/client/types").ProviderManagementState;operations:ProviderOperationSummary[];ready:boolean;open:(target:ProviderTarget)=>void;permissions:()=>void}){
  const pending=operations.find(o=>o.backend===provider.backend&&o.state==="running");
  const restart=provider.updateState==="restart_required"||provider.hostRestarting||[...operations].reverse().find(o=>o.backend===provider.backend&&o.action!=="login")?.state==="restart_required";
  const installed=provider.installation==="installed"||provider.installation===undefined&&provider.configured;
  const maintenance=provider.installation==="missing"&&provider.installSupported?"install":installed&&!provider.configured&&provider.enableSupported?"enable":"update";
  const canMaintain=maintenance==="update"?provider.configured&&provider.updateSupported&&provider.updateState!=="up_to_date":true;
  const disabled=!ready||provider.busy||!!pending||!!restart||!!provider.maintenanceAction||provider.updateState==="updating";
  return <div className="inline-actions">
    {pending?<button className="primary" onClick={()=>open({backend:provider.backend,action:pending.action,operationId:pending.id})}>View {actionLabel(pending.action).toLowerCase()}</button>:<>
      <button className="secondary" disabled={disabled||!canMaintain} onClick={()=>open({backend:provider.backend,action:maintenance})}>{actionLabel(maintenance)}</button>
      <button className="secondary" disabled={disabled||!provider.configured||!provider.loginSupported} onClick={()=>open({backend:provider.backend,action:"login"})}>Login</button>
    </>}
    <button className="secondary" disabled={!ready} onClick={permissions}>Details</button>
    {restart&&<span className="meta">Restart required or in progress</span>}
  </div>;
}
