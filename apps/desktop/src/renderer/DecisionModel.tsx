import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { DecisionActiveUpdate, DecisionModelSettings, DecisionPreset, DecisionProfile } from "@nexus/client/types";
import { decisionModelErrorLabel, decisionPresetLabel, decisionQuickOptions, DECISION_MODEL_AUTH_OFF_MESSAGE, DECISION_MODEL_PRESETS } from "@nexus/client/decisionModel";
import { unwrap, type HostStatus } from "../shared/bridge";

export const decisionModelKey=(host:HostStatus)=>["host",host.serverId,host.deviceId,"decision-model"];
export function useDecisionModel(host:HostStatus){
  return useQuery({queryKey:decisionModelKey(host),queryFn:()=>window.nexus.call(host.serverId,"getDecisionModel").then(unwrap),retry:false});
}

export function DecisionModelCard({host}:{host:HostStatus}){
  const query=useDecisionModel(host);
  return <section className="ui-card" aria-label="Decision Model">
    <div className="ui-card-header"><div className="ui-card-header-main"><h3>Decision Model</h3>
      {query.data&&<span className={"ui-badge "+(query.data.apiKeyConfigured&&query.data.enabled?"is-success":"")}>{query.data.disabledReason==="auth_error"?"Off · API key rejected":!query.data.apiKeyConfigured?"No API key":query.data.enabled?"Active":"Off"}</span>}
    </div></div>
    <div className="ui-card-body">
      {query.isLoading&&<p className="meta">Loading…</p>}
      {query.isError&&<p className="error">Decision Model unavailable. Update the Host if it predates this setting. <button className="secondary" onClick={()=>void query.refetch()}>Retry</button></p>}
      {query.data&&<DecisionConnections host={host} saved={query.data}/>}
    </div>
  </section>;
}

function useDecisionAction(host:HostStatus){
  const qc=useQueryClient();
  const [busy,setBusy]=useState(false),[error,setError]=useState(""),[notice,setNotice]=useState("");
  const lock=useRef(false);
  const apply=(next:DecisionModelSettings)=>qc.setQueryData(decisionModelKey(host),next);
  const run=async(work:()=>Promise<string>)=>{
    if(lock.current)return;
    lock.current=true;setBusy(true);setError("");setNotice("");
    try{setNotice(await work());}
    catch(e){setError(decisionModelErrorLabel((e as Error).message));}
    finally{await qc.invalidateQueries({queryKey:decisionModelKey(host)});setBusy(false);lock.current=false;}
  };
  return {busy,error,notice,run,apply};
}

function DecisionConnections({host,saved}:{host:HostStatus;saved:DecisionModelSettings}){
  const {busy,error,notice,run,apply}=useDecisionAction(host);
  // null: closed; {id:null}: a new connection.
  const [editor,setEditor]=useState<{id:string|null;session:number}|null>(null);
  const openEditor=(id:string|null)=>setEditor(previous=>({id,session:(previous?.session??0)+1}));
  const profiles=saved.profiles;
  const active=profiles?.find(profile=>profile.id===saved.activeProfileId);
  const activate=(input:DecisionActiveUpdate)=>void run(async()=>{
    apply(unwrap(await window.nexus.call(host.serverId,"setActiveDecisionModel",input)));
    return "";
  });
  const test=()=>void run(async()=>{
    const result=unwrap(await window.nexus.call(host.serverId,"testDecisionModel"));
    if(!result.ok)throw new Error(result.error);
    return "Connected. The model answered with valid JSON.";
  });
  if(!profiles)return <p className="meta">Update Nexus on this Host to manage Decision Model connections.</p>;
  const quickOptions=decisionQuickOptions(saved);
  return <>
    <p className="meta">Judges whether a probe change is worth starting an Automation that has the Decision filter on.</p>
    {saved.disabledReason==="auth_error"&&<p className="error" role="alert">{DECISION_MODEL_AUTH_OFF_MESSAGE}</p>}
    <div className="decision-status-block">
      <p className="decision-active-summary">{active?active.label+" · "+(saved.model||"No model"):"No active model: Automations run on mechanical checks only."}</p>
      <label className="option"><input type="checkbox" checked={saved.enabled&&Boolean(active)} disabled={busy||!active} onChange={e=>activate({enabled:e.target.checked})}/>Use for Decision filters</label>
      <div className="inline-actions">
        <button className="secondary" disabled={busy||!saved.apiKeyConfigured||!saved.model} onClick={test}>Test connection</button>
        <span className="meta">Makes one call that your provider may bill.</span>
      </div>
    </div>

    <div className="decision-section">
      <h4>Saved models</h4>
      {quickOptions.length>0?quickOptions.map(({profile,model,active:checked})=><label className="option" key={profile.id+"\n"+model}>
        <input type="radio" name={"decision-model-"+host.serverId} checked={checked} disabled={busy} onChange={()=>activate({profileId:profile.id,model})}/>
        {model} <span className="meta">{profile.label}{profile.disabledReason?" · API key rejected":!profile.apiKeyConfigured?" · No API key":""}</span>
      </label>):<p className="meta">No saved models yet. Add a connection and list model IDs to switch quickly.</p>}
    </div>

    <div className="decision-section">
      <h4>Connections</h4>
      {profiles.length>0?profiles.map(profile=><div className="inline-actions decision-connection-row" key={profile.id}>
        <span style={{flex:1,minWidth:0}}>{profile.label} <span className="meta">{decisionPresetLabel(profile.preset)} · {profile.disabledReason?"API key rejected":profile.apiKeyConfigured?"Key saved":"No API key"}</span></span>
        <button className="secondary" aria-label={"Edit connection "+profile.label} disabled={busy} onClick={()=>openEditor(profile.id)}>Edit</button>
      </div>):<p className="meta">No connections configured yet. Add an API provider connection to enable Decision filters.</p>}
      {editor&&(!editor.id||profiles.some(profile=>profile.id===editor.id))
        ?<ConnectionForm key={editor.session} host={host} saved={saved} profile={profiles.find(profile=>profile.id===editor.id)} onDone={()=>setEditor(null)} onCreated={id=>setEditor(previous=>previous&&{...previous,id})}/>
        :<div className="inline-actions"><button className="secondary" onClick={()=>openEditor(null)}>Add connection</button></div>}
    </div>
    {notice&&<p role="status">{notice}</p>}{error&&<p className="error" role="alert">{error}</p>}
  </>;
}

function ConnectionForm({host,saved,profile,onDone,onCreated}:{host:HostStatus;saved:DecisionModelSettings;profile?:DecisionProfile;onDone:()=>void;onCreated:(id:string)=>void}){
  const {busy,error,notice,run,apply}=useDecisionAction(host);
  const [label,setLabel]=useState(profile?.label??""),[preset,setPreset]=useState<DecisionPreset>(profile?.preset??"openrouter");
  const [baseUrl,setBaseUrl]=useState(profile?.baseUrl??""),[models,setModels]=useState(profile?.savedModels.join("\n")??"");
  const [available,setAvailable]=useState<string[]>([]);
  // The key stays in the DOM input only, never in component state or the query cache.
  const keyInput=useRef<HTMLInputElement>(null);
  const secure=host.origin.startsWith("https://")||/^http:\/\/(127\.0\.0\.1|localhost)(:|$)/.test(host.origin);
  const modelList=[...new Set(models.split("\n").map(value=>value.trim()).filter(Boolean))];
  const addModel=(id:string)=>{if(id&&!modelList.includes(id))setModels([...modelList,id].join("\n"));};
  const inUse=profile&&profile.id===saved.activeProfileId?saved.model:"";
  const save=()=>void run(async()=>{
    // Saving a list must not switch the model that is in use.
    const savedModels=inUse&&!modelList.includes(inUse)?[inUse,...modelList]:modelList;
    const apiKey=keyInput.current?.value.trim();
    const fields={label:label.trim()||decisionPresetLabel(preset),preset,baseUrl:baseUrl.trim()||null,savedModels,...(apiKey?{apiKey}:{})};
    const next=unwrap(profile
      ?await window.nexus.call(host.serverId,"updateDecisionProfile",profile.id,fields)
      :await window.nexus.call(host.serverId,"createDecisionProfile",fields));
    if(keyInput.current)keyInput.current.value="";
    apply(next);
    const stored=next.profiles?.find(item=>item.id===profile?.id);
    if(stored)setModels(stored.savedModels.join("\n"));
    const id=profile?.id??next.profiles?.find(item=>!saved.profiles?.some(old=>old.id===item.id))?.id;
    if(!profile&&id)onCreated(id);
    return "Saved.";
  });
  const loadModels=()=>void run(async()=>{
    const result=unwrap(await window.nexus.call(host.serverId,"listDecisionModelModels",{profileId:profile!.id,preset,baseUrl:baseUrl.trim()||null}));
    if(!result.ok)throw new Error(result.error);
    setAvailable(result.models);
    return result.models.length+" models available.";
  });
  const removeKey=()=>{if(window.confirm("Delete this connection's API key on "+host.name+"?"))void run(async()=>{
    apply(unwrap(await window.nexus.call(host.serverId,"updateDecisionProfile",profile!.id,{apiKey:null})));
    return "API key deleted.";
  });};
  const remove=()=>{if(window.confirm("Delete the connection “"+profile!.label+"” on "+host.name+"?"+(profile!.id===saved.activeProfileId?" Automations fall back to mechanical checks only.":"")))void run(async()=>{
    apply(unwrap(await window.nexus.call(host.serverId,"deleteDecisionProfile",profile!.id)));
    onDone();
    return "";
  });};
  return <div className="form-grid" role="group" aria-label={profile?"Edit connection":"New connection"}>
    <label className="field">Name<input aria-label="Decision connection name" value={label} maxLength={80} disabled={busy} onChange={e=>setLabel(e.target.value)} placeholder={decisionPresetLabel(preset)}/></label>
    <label className="field">Preset<select aria-label="Decision Model preset" value={preset} disabled={busy} onChange={e=>{setPreset(e.target.value as DecisionPreset);setBaseUrl("");setAvailable([]);}}>{DECISION_MODEL_PRESETS.map(([id,title])=><option key={id} value={id}>{title}</option>)}</select></label>
    <label className="field">Base URL{preset==="custom"?"":" (optional)"}<input aria-label="Decision Model base URL" value={baseUrl} maxLength={2048} disabled={busy} onChange={e=>{setBaseUrl(e.target.value);setAvailable([]);}} placeholder="https://…"/></label>
    <label className="field">API key<input aria-label="Decision Model API key" type="password" ref={keyInput} maxLength={4096} autoComplete="off" disabled={busy||!secure} placeholder={profile?.apiKeyConfigured?"Enter to replace":"Enter to register"}/></label>
    <label className="field" style={{gridColumn:"1 / -1"}}>Saved models (one per line)<textarea aria-label="Decision saved models" rows={4} value={models} disabled={busy} onChange={e=>setModels(e.target.value)}/></label>
    {profile&&<div className="inline-actions" style={{gridColumn:"1 / -1"}}>
      <button type="button" className="secondary" disabled={busy} onClick={loadModels}>Load models</button>
      {available.length>0&&<select aria-label="Add a model from the provider" value="" disabled={busy} onChange={e=>addModel(e.target.value)} style={{flex:1,minWidth:0}}>
        <option value="">Add a model…</option>{available.map(id=><option key={id} value={id}>{id}</option>)}
      </select>}
    </div>}
    {!secure&&<p className="meta" style={{gridColumn:"1 / -1"}}>Storing or removing an API key requires HTTPS or a loopback connection.</p>}
    <div className="inline-actions" style={{gridColumn:"1 / -1"}}>
      <button className="primary" disabled={busy} onClick={save}>Save connection</button>
      <button className="secondary" disabled={busy} onClick={onDone}>Close</button>
      {profile?.apiKeyConfigured&&<button className="danger-button" disabled={busy} onClick={removeKey}>Delete API key</button>}
      {profile&&<button className="danger-button" disabled={busy} onClick={remove}>Delete connection</button>}
    </div>
    {notice&&<p role="status" style={{gridColumn:"1 / -1"}}>{notice}</p>}{error&&<p className="error" role="alert" style={{gridColumn:"1 / -1"}}>{error}</p>}
  </div>;
}
