import { useEffect, useId, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { DecisionModelListSource, DecisionModelSettings, DecisionPreset } from "@nexus/client/types";
import { decisionModelErrorLabel, DECISION_MODEL_AUTH_OFF_MESSAGE, DECISION_MODEL_PRESETS } from "@nexus/client/decisionModel";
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
      {query.data&&<DecisionModelForm host={host} saved={query.data}/>}
    </div>
  </section>;
}

function DecisionModelForm({host,saved}:{host:HostStatus;saved:DecisionModelSettings}){
  const qc=useQueryClient();
  const modelFieldId=useId();
  const [preset,setPreset]=useState<DecisionPreset>(saved.preset),[baseUrl,setBaseUrl]=useState(saved.baseUrl??"");
  const [model,setModel]=useState(saved.model),[enabled,setEnabled]=useState(saved.enabled);
  const [busy,setBusy]=useState(false),[error,setError]=useState(""),[notice,setNotice]=useState("");
  const [models,setModels]=useState<string[]|null>(null),[modelsSource,setModelsSource]=useState<DecisionModelListSource|null>(null);
  const [loadingModels,setLoadingModels]=useState(false),[modelsError,setModelsError]=useState(""),[manualModel,setManualModel]=useState(true);
  // The key stays in the DOM input only, never in component state or the query cache.
  const keyInput=useRef<HTMLInputElement>(null),lock=useRef(false);
  const secure=host.origin.startsWith("https://")||/^http:\/\/(127\.0\.0\.1|localhost)(:|$)/.test(host.origin);
  const dirty=preset!==saved.preset||baseUrl.trim()!==(saved.baseUrl??"")||model.trim()!==saved.model||enabled!==saved.enabled;
  // The Host can switch the model off or back on; a stale checkbox must not undo that.
  useEffect(()=>setEnabled(saved.enabled),[saved.enabled]);
  const clearModels=()=>{setModels(null);setModelsSource(null);setModelsError("");setManualModel(true);};
  const run=async(work:()=>Promise<string>)=>{
    if(lock.current)return;
    lock.current=true;setBusy(true);setError("");setNotice("");
    try{setNotice(await work());}
    catch(e){setError(decisionModelErrorLabel((e as Error).message));}
    finally{await qc.invalidateQueries({queryKey:decisionModelKey(host)});setBusy(false);lock.current=false;}
  };
  const loadModels=async()=>{
    if(loadingModels||busy)return;
    setLoadingModels(true);setModelsError("");
    try{
      const result=unwrap(await window.nexus.call(host.serverId,"listDecisionModelModels",{preset,baseUrl:baseUrl.trim()||null}));
      if(!result.ok)throw new Error(result.error);
      setModels(result.models);
      setModelsSource(result.source);
      setManualModel(result.models.length===0);
    }catch(e){
      setModels(null);setModelsSource(null);setManualModel(true);
      setModelsError(decisionModelErrorLabel((e as Error).message));
    }finally{setLoadingModels(false);}
  };
  const save=()=>void run(async()=>{
    const apiKey=keyInput.current?.value.trim();
    const next=unwrap(await window.nexus.call(host.serverId,"updateDecisionModel",{preset,baseUrl:baseUrl.trim()||null,model:model.trim(),enabled,...(apiKey?{apiKey}:{})}));
    if(keyInput.current)keyInput.current.value="";
    qc.setQueryData(decisionModelKey(host),next);
    setBaseUrl(next.baseUrl??"");
    return "Saved.";
  });
  const remove=()=>{if(window.confirm("Delete the Decision Model API key on "+host.name+"? Automations fall back to mechanical checks only."))void run(async()=>{
    qc.setQueryData(decisionModelKey(host),unwrap(await window.nexus.call(host.serverId,"deleteDecisionModelApiKey")));
    return "API key deleted.";
  });};
  const test=()=>void run(async()=>{
    const result=unwrap(await window.nexus.call(host.serverId,"testDecisionModel"));
    if(!result.ok)throw new Error(result.error);
    return "Connected. The model answered with valid JSON.";
  });
  const hasModels=Boolean(models&&models.length>0);
  return <>
    <p className="meta">Judges whether a probe change is worth starting an Automation that has the Decision filter on.</p>
    {saved.disabledReason==="auth_error"&&<p className="error" role="alert">{DECISION_MODEL_AUTH_OFF_MESSAGE}</p>}
    {!saved.apiKeyConfigured&&<p className="ui-banner" role="status">No API key registered: Automations run on mechanical checks only.</p>}
    <div className="form-grid">
      <label className="field">Preset<select aria-label="Decision Model preset" value={preset} disabled={busy} onChange={e=>{setPreset(e.target.value as DecisionPreset);clearModels();}}>{DECISION_MODEL_PRESETS.map(([id,label])=><option key={id} value={id}>{label}</option>)}</select></label>
      <div className="field">
        <label htmlFor={modelFieldId}>Model</label>
        <div className="inline-actions">
          {hasModels&&!manualModel
            ?<select id={modelFieldId} aria-label="Decision Model name" value={model} disabled={busy} onChange={e=>setModel(e.target.value)} style={{flex:1,minWidth:0}}>
              {!model.trim()&&<option value="">Select a model…</option>}
              {model.trim()&&!models!.includes(model.trim())&&<option value={model.trim()}>{model.trim()} (custom)</option>}
              {models!.map(id=><option key={id} value={id}>{id}</option>)}
            </select>
            :<input id={modelFieldId} aria-label="Decision Model name" value={model} maxLength={256} disabled={busy} onChange={e=>setModel(e.target.value)} placeholder="Model ID from your provider" style={{flex:1,minWidth:0}}/>}
          <button type="button" className="secondary" disabled={busy||loadingModels} onClick={()=>void loadModels()}>{loadingModels?"Loading…":"Load models"}</button>
          {hasModels&&<button type="button" className="secondary" disabled={busy} onClick={()=>setManualModel(prev=>!prev)}>{manualModel?"List":"Manual"}</button>}
        </div>
        {modelsSource&&models&&<span className="meta">{modelsSource==="catalog"?`Built-in catalog · ${models.length} models`:`Provider · ${models.length} models`}</span>}
        {modelsError&&<span className="error" role="alert">{modelsError}</span>}
      </div>
      <label className="field">Base URL{preset==="custom"?"":" (optional)"}<input aria-label="Decision Model base URL" value={baseUrl} maxLength={2048} disabled={busy} onChange={e=>{setBaseUrl(e.target.value);clearModels();}} placeholder={preset===saved.preset&&saved.effectiveBaseUrl?saved.effectiveBaseUrl:"https://…"}/></label>
      <label className="field">API key{saved.apiKeyHint?" ("+saved.apiKeyHint+")":""}<input aria-label="Decision Model API key" type="password" ref={keyInput} maxLength={4096} autoComplete="off" disabled={busy||!secure} placeholder={saved.apiKeyConfigured?"Enter to replace":"Enter to register"}/></label>
    </div>
    {!secure&&<p className="meta">API key registration requires HTTPS or a loopback connection.</p>}
    <label className="option"><input type="checkbox" checked={enabled} disabled={busy} onChange={e=>setEnabled(e.target.checked)}/>Use for Decision filters</label>
    <div className="inline-actions">
      <button className="primary" disabled={busy} onClick={save}>Save</button>
      <button className="secondary" disabled={busy||dirty||!saved.apiKeyConfigured} onClick={test}>Test connection</button>
      {saved.apiKeyConfigured&&<button className="danger-button" disabled={busy} onClick={remove}>Delete API key</button>}
    </div>
    <p className="meta">Test connection makes one call that your provider may bill.</p>
    {notice&&<p role="status">{notice}</p>}{error&&<p className="error" role="alert">{error}</p>}
  </>;
}
