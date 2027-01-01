import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { BookOpen, Bot, ChevronLeft, Puzzle, Plus, RefreshCw, Trash2 } from "lucide-react";
import { BACKEND_DISPLAY_ORDER, BACKEND_LABELS, type BackendKind, type ContextPrompt, type SubagentMetadata, type SubagentDetail, type ReasoningEffort, type SharedSkillMode, type SharedSkill, type PromptDetail } from "@nexus/client/types";
import { editorText, applyEditorChange } from "@nexus/client/fileEditing";
import {managedMcpState,managedMcpStateLabel,managedMcpNeedsAttention,connectionHasOverlap,appsPollInterval,codexOverlap,serviceDirectory,serviceGroup,workspaceRoutes,mcpActivationConflicts,nativeOverlapLabels,nativeMcpInstructions,type McpActivationTarget} from "@nexus/client/mcpRoutes";
import { unwrap, type ContextScope, type HostStatus, type WorkspaceScope } from "../shared/bridge";
import { FileExplorer } from "./FileExplorer";
import { Modal } from "./Modal";
import { ExternalSkillDialog } from "./ExternalSkillDialog";
import {McpGatewayOAuthPanel,NativeMcpAddDialog,NativeMcpLoginButton,NativeMcpRemoveControl} from "./NativeMcpControls";
import {HookContextPane} from "./HookContextPane";

type DefinitionKind="prompt"|"subagent";
const validName=(name:string)=>/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name);
const defaultAgent=(host:HostStatus):SubagentMetadata=>({description:"",backend:host.info?.backends.default??"codex",model:"",reasoningEffort:null,sandbox:"read-only"});
function SubagentFields({host,value,change,disabled}:{host:HostStatus;value:SubagentMetadata;change:(value:SubagentMetadata)=>void;disabled:boolean}){
  const models=useQuery({queryKey:["host",host.serverId,host.deviceId,"models",value.backend],queryFn:()=>window.nexus.call(host.serverId,"getModels",value.backend).then(unwrap)});
  const available=models.data?.data??[];
  const model=available.find(m=>m.model===value.model);
  const efforts=(model?.reasoningEfforts??[]).filter(e=>value.backend!=="opencode"&&(value.backend!=="antigravity"||["low","medium","high","xhigh","max"].includes(e.reasoningEffort)));
  return <>
    <label className="field">Description<input value={value.description} maxLength={2000} disabled={disabled} onChange={e=>change({...value,description:e.target.value})}/></label>
    <div className="form-grid">
      <label className="field">Backend<select aria-label="Backend" value={value.backend} disabled={disabled} onChange={e=>change({...value,backend:e.target.value as BackendKind,model:"",reasoningEffort:null})}>{BACKEND_DISPLAY_ORDER.map(b=><option key={b} value={b}>{BACKEND_LABELS[b].full}</option>)}</select></label>
      <label className="field">Sandbox<select aria-label="Sandbox" value={value.sandbox} disabled={disabled} onChange={e=>change({...value,sandbox:e.target.value as SubagentMetadata["sandbox"]})}>{["read-only","workspace-write","danger-full-access"].map(s=><option key={s}>{s}</option>)}</select></label>
      <label className="field">Model<select aria-label="Model" value={value.model} disabled={disabled||models.isLoading} onChange={e=>change({...value,model:e.target.value,reasoningEffort:null})}><option value="">Choose model</option>{value.model&&!model&&<option value={value.model}>{value.model} (current)</option>}{available.map(m=><option key={m.model} value={m.model}>{m.name}</option>)}</select></label>
      <label className="field">Effort<select aria-label="Effort" value={value.reasoningEffort??""} disabled={disabled||value.backend==="opencode"} onChange={e=>change({...value,reasoningEffort:(e.target.value||null) as ReasoningEffort|null})}><option value="">Default</option>{value.reasoningEffort&&!efforts.some(e=>e.reasoningEffort===value.reasoningEffort)&&<option value={value.reasoningEffort}>{value.reasoningEffort} (current)</option>}{efforts.map(e=><option key={e.reasoningEffort} value={e.reasoningEffort}>{e.reasoningEffort}</option>)}</select></label>
    </div>
    {models.isError&&<p className="meta">Model catalog unavailable.</p>}
  </>;
}
function DefinitionEditor({host,scope,kind,detail,close,changed}:{host:HostStatus;scope:ContextScope;kind:DefinitionKind;detail:PromptDetail|SubagentDetail|null;close:()=>void;changed:()=>Promise<void>}){
  const definition=detail&&"definition" in detail?detail.definition:null;
  const [name,setName]=useState(detail?.entry.name??"");
  const [content,setContent]=useState(kind==="subagent"?(definition?.instructions??""):detail?.content??"");
  const [meta,setMeta]=useState<SubagentMetadata>(()=>definition?{description:definition.description,backend:definition.backend,model:definition.model,reasoningEffort:definition.reasoningEffort,sandbox:definition.sandbox}:defaultAgent(host));
  const [busy,setBusy]=useState(false);
  const [blocked,setBlocked]=useState(false);
  const [error,setError]=useState("");
  const lock=useRef(false);
  const editable=detail?.entry.editable??true;
  const entryScope=scope.kind==="repository"?"repo":"user";
  const initial=kind==="subagent"?definition?.instructions??"":detail?.content??"";
  const dirty=content!==initial||(!detail&&!!name)||!!definition&&JSON.stringify(meta)!==JSON.stringify({description:definition.description,backend:definition.backend,model:definition.model,reasoningEffort:definition.reasoningEffort,sandbox:definition.sandbox});
  const dismiss=()=>{if(!lock.current&&(!editable||!dirty||window.confirm("Discard unsaved definition?")))close();};
  const run=async(remove=false)=>{
    if(lock.current||blocked||!editable)return;
    lock.current=true;setBusy(true);setError("");
    try{
      if(kind==="prompt"){
        if(remove&&detail)unwrap(await window.nexus.call(host.serverId,"deletePrompt",scope,entryScope,name,detail.revision));
        else unwrap(await window.nexus.call(host.serverId,"savePrompt",scope,entryScope,name,content,detail?.revision??null));
      }else{
        if(remove&&detail)unwrap(await window.nexus.call(host.serverId,"deleteSubagent",scope,entryScope,name,detail.revision));
        else unwrap(await window.nexus.call(host.serverId,"saveSubagent",scope,entryScope,name,meta,content,detail?.revision??null));
      }
      await changed();close();
    }catch(e){setBlocked(true);setError((e as Error).message+" Review the current definition before another write.");await changed();}
    finally{lock.current=false;setBusy(false);}
  };
  const valid=validName(name)&&!!content.trim()&&(kind==="prompt"||!!meta.model&&!!meta.description.trim());
  return <Modal title={(detail?detail.entry.name:"New "+kind)+" · "+host.name} close={dismiss} busy={busy} wide>
    <p className="meta">{detail?.entry.scope??entryScope}{detail&&"availability" in detail?" · "+(detail.availability??detail.problem??"Availability unverified"):""}</p>
    {!detail&&<label className="field">Name<input aria-label="Definition name" value={name} maxLength={128} onChange={e=>setName(e.target.value)} disabled={busy||blocked}/></label>}
    {kind==="subagent"&&editable&&<SubagentFields host={host} value={meta} change={setMeta} disabled={busy||blocked}/>}
    {kind==="subagent"&&detail&&!definition&&<details><summary>Original invalid definition</summary><pre className="file-preview">{detail.content}</pre></details>}
    {editable?<textarea aria-label="Definition content" className="source-editor" rows={16} value={editorText(content)} onChange={e=>setContent(raw=>applyEditorChange(raw,e.target.value))} disabled={busy||blocked} spellCheck={false}/>:<pre className="file-preview">{detail?.content}</pre>}
    {error&&<p role="alert" className="error">{error}</p>}
    <div className="modal-actions">{editable&&detail&&<button className="danger-button" disabled={busy||blocked} onClick={()=>{if(window.confirm("Delete "+name+" from "+host.name+"?"))void run(true);}}>Delete definition</button>}<button className="secondary" disabled={busy} onClick={dismiss}>Close</button>{editable&&<button className="primary" disabled={busy||blocked||!valid||!!detail&&!dirty&&!(kind==="subagent"&&!definition)} onClick={()=>void run()}>Save definition</button>}</div>
  </Modal>;
}
function DefinitionDialog({host,scope,kind,entry,close,changed}:{host:HostStatus;scope:ContextScope;kind:DefinitionKind;entry:ContextPrompt|null;close:()=>void;changed:()=>Promise<void>}){
  const detail=useQuery<PromptDetail|SubagentDetail>({queryKey:["host",host.serverId,host.deviceId,"definition",scope,kind,entry?.scope,entry?.name],enabled:!!entry,
    queryFn:()=>kind==="prompt"?window.nexus.call(host.serverId,"getPrompt",scope,entry!.scope,entry!.name).then(unwrap):window.nexus.call(host.serverId,"getSubagent",scope,entry!.scope,entry!.name).then(unwrap),
    staleTime:0,refetchOnMount:"always",retry:false});
  const [initial,setInitial]=useState<PromptDetail|SubagentDetail|null>(null);
  useEffect(()=>{if(detail.isSuccess&&detail.isFetchedAfterMount&&detail.data)setInitial(current=>current??detail.data);},[detail.isSuccess,detail.isFetchedAfterMount,detail.data]);
  if(!entry||initial)return <DefinitionEditor host={host} scope={scope} kind={kind} detail={initial} close={close} changed={changed}/>;
  return <Modal title={entry.name} close={close}>{detail.isError?<p className="error">Definition unavailable. <button onClick={()=>void detail.refetch()}>Retry</button></p>:<p className="meta">Loading…</p>}</Modal>;
}
function NewSkill({host,scope,token,close,changed}:{host:HostStatus;scope:ContextScope;token:string;close:()=>void;changed:()=>Promise<void>}){
  const [name,setName]=useState(""),[description,setDescription]=useState(""),[instructions,setInstructions]=useState("");
  const [busy,setBusy]=useState(false),[error,setError]=useState(""),[blocked,setBlocked]=useState(false);
  const lock=useRef(false);
  const submit=async()=>{
    if(lock.current||blocked)return;lock.current=true;setBusy(true);setError("");
    try{
      const result=unwrap(await window.nexus.call(host.serverId,"createSkill",scope,{name,description,instructions,rootToken:token}));
      await changed();
      if(result.context&&!result.context.published){setBlocked(true);setError("Skill created; publication failed. Use Publish to retry.");}else close();
    }catch(e){setBlocked(true);setError((e as Error).message+" Review the current catalog.");await changed();}
    finally{lock.current=false;setBusy(false);}
  };
  return <Modal title={"New skill · "+host.name} close={close} busy={busy} wide>
    <label className="field">Name<input value={name} onChange={e=>setName(e.target.value)} maxLength={128} disabled={busy||blocked}/></label>
    <label className="field">Description<input value={description} onChange={e=>setDescription(e.target.value)} maxLength={2000} disabled={busy||blocked}/></label>
    <label className="field">Instructions<textarea className="source-editor" rows={16} value={instructions} onChange={e=>setInstructions(e.target.value)} disabled={busy||blocked}/></label>
    {error&&<p className="error" role="alert">{error}</p>}
    <div className="modal-actions"><button className="secondary" disabled={busy} onClick={close}>Close</button><button className="primary" disabled={busy||blocked||!validName(name)||!description.trim()||!instructions.trim()} onClick={()=>void submit()}>Create skill</button></div>
  </Modal>;
}
function SkillDetails({host,scope,name,id,close,changed}:{host:HostStatus;scope:ContextScope;name:string;id:string;close:()=>void;changed:()=>Promise<void>}){
  const query=useQuery({queryKey:["host",host.serverId,host.deviceId,"skill-package",scope,id],queryFn:()=>window.nexus.call(host.serverId,"getSkillPackage",scope,id).then(unwrap)});
  const source:WorkspaceScope=scope.kind==="repository"?{kind:"repository-skill",projectId:scope.projectId,rootId:scope.rootId,skillName:name}:{kind:"shared-skill",packageId:id};
  const [busy,setBusy]=useState(false),[error,setError]=useState("");
  const remove=async()=>{
    if(!query.data?.deleteRevision||busy||!window.confirm("Move skill package "+name+" to the host's Trash?"))return;
    setBusy(true);setError("");
    try{const result=unwrap(await window.nexus.call(host.serverId,"deleteSkill",scope,id,query.data.deleteRevision));await changed();if(result.context&&!result.context.published)setError("Package removed, but publication failed.");else close();}
    catch(e){setError((e as Error).message+" Review the current catalog.");await changed();}finally{setBusy(false);}
  };
  return <><div className="inspector-toolbar"><button className="icon-button" aria-label="Back to skills" onClick={close}><ChevronLeft size={16}/></button><strong>{name}</strong><button className="icon-button" aria-label="Delete skill package" disabled={busy||!query.data?.deleteRevision} onClick={()=>void remove()}><Trash2 size={14}/></button></div>
    {error&&<p className="error" role="alert">{error}</p>}<FileExplorer host={host} scope={source}/></>;
}
export function ContextPane({host,scope}:{host:HostStatus;scope:ContextScope}){
  const qc=useQueryClient(),prefix=["host",host.serverId,host.deviceId];
  const shared=scope.kind==="shared";
  const [tab,setTab]=useState<"skills"|"prompt"|"subagent"|"mcp"|"hooks">("skills");
  const [skill,setSkill]=useState<{name:string;id:string}|null>(null);
  const [mcpService,setMcpService]=useState<string|null>(null);
  const [mcpConnection,setMcpConnection]=useState<string|null>(null);
  const [nativeOpen,setNativeOpen]=useState(false);
  const [addMcp,setAddMcp]=useState(false);
  const [newSkill,setNewSkill]=useState(false);
  const [externalSkill,setExternalSkill]=useState<{skill?:SharedSkill}|null>(null);
  const [definition,setDefinition]=useState<{kind:DefinitionKind;entry:ContextPrompt|null}|null>(null);
  const [busy,setBusy]=useState(false),[error,setError]=useState("");
  const sharedSettings=useQuery({queryKey:[...prefix,"shared-context"],enabled:shared,queryFn:()=>window.nexus.call(host.serverId,"getSharedContextSettings",tab==="mcp").then(unwrap)});
  const nativeStatus=useQuery({refetchInterval:q=>appsPollInterval(q.state.data?.backends),queryKey:[...prefix,"native-mcp-status"],enabled:shared&&tab==="mcp",staleTime:15_000,retry:false,queryFn:()=>window.nexus.call(host.serverId,"getNativeMcpStatus").then(unwrap)});
  const oauthStatus=useQuery({queryKey:[...prefix,"mcp-oauth-status"],enabled:shared&&tab==="mcp",staleTime:15_000,retry:false,queryFn:()=>window.nexus.call(host.serverId,"getMcpOAuthStatuses").then(unwrap)});
  useEffect(()=>{if(shared&&tab==="mcp")void sharedSettings.refetch();},[shared,tab,host.serverId,host.deviceId]);
  const repositorySkills=useQuery({queryKey:[...prefix,"project-skills",scope],enabled:!shared&&tab==="skills",queryFn:()=>window.nexus.call(host.serverId,"listProjectSkills",scope as Extract<ContextScope,{kind:"repository"}>).then(unwrap)});
  const prompts=useQuery({queryKey:[...prefix,"prompts",scope],enabled:tab==="prompt",queryFn:()=>window.nexus.call(host.serverId,"listPrompts",scope).then(unwrap)});
  const agents=useQuery({queryKey:[...prefix,"subagents",scope],enabled:tab==="subagent",queryFn:()=>window.nexus.call(host.serverId,"listSubagents",scope).then(unwrap)});
  const definitions=tab==="prompt"?prompts:agents;
  const token=shared?sharedSettings.data?.skills.creationToken:repositorySkills.data?.creationToken;
  const changed=async()=>{await qc.invalidateQueries({queryKey:prefix});await qc.invalidateQueries({queryKey:["thread",host.serverId]});};
  const mutateShared=async(fn:()=>Promise<unknown>)=>{
    if(busy)return;setBusy(true);setError("");
    try{await fn();}catch(e){setError((e as Error).message);}
    finally{await changed();setBusy(false);}
  };
  const uninstall=async(item:SharedSkill)=>{
    if(!sharedSettings.data||!item.installed||!window.confirm("Uninstall "+item.name+" from "+host.name+"?"))return;
    await mutateShared(async()=>{
      const result=unwrap(await window.nexus.call(host.serverId,"uninstallExternalSkill",item.name,sharedSettings.data!.skills.revision));
      if(!result.context.published)throw new Error("Uninstalled, but publication failed. Use Publish skills.");
      setSkill(null);
    });
  };
  const rows=sharedSettings.data?.mcp.items??[];
  const services=serviceDirectory(rows);
  const selectedWorkspace=services.find(item=>item.id===mcpService)?.workspace;
  const [settingUp,setSettingUp]=useState(false);
  const appsRow=nativeStatus.isError?undefined:nativeStatus.data?.backends.find(r=>r.backend==="codex");
  const queued=appsRow?.appsSetup==="waiting";
  const routes=selectedWorkspace?workspaceRoutes(selectedWorkspace,sharedSettings.data?.configuredBackends??[],nativeStatus.isError?undefined:nativeStatus.data?.backends):[];
  const refreshNative=nativeStatus.refetch;
  useEffect(()=>{
    if(!shared||tab!=="mcp")return;
    const refresh=()=>void refreshNative();
    window.addEventListener("focus",refresh);
    return ()=>window.removeEventListener("focus",refresh);
  },[shared,tab,refreshNative]);
  const [serviceSearch,setServiceSearch]=useState("");
  const [linkFailed,setLinkFailed]=useState(false);
  const service=services.find(item=>item.id===mcpService);
  const connection=service?.connections.find(item=>item.id===mcpConnection);
  const native=sharedSettings.data?.mcp.native;
  const mcpChange=(target:McpActivationTarget,enabled:boolean)=>void mutateShared(async()=>{
    if(!sharedSettings.data||!sharedSettings.isSuccess)throw new Error("MCP settings unavailable.");
    const mcp=sharedSettings.data.mcp,rev=mcp.revision;
    const conflicts=enabled?mcpActivationConflicts(mcp,target):[];
    if(conflicts.some(o=>o.kind==="name_conflict"))throw new Error("A native registration uses the same name. Use a different managed name or keep the native route.");
    if(conflicts.length&&!window.confirm("Possible duplicate MCP routes: "+nativeOverlapLabels(mcp.native,conflicts).join(", ")+". Keep both intentionally? Otherwise disable the unwanted route first."))return;
    const confirmation=conflicts.length?mcp.native.revision:undefined;
    const result=unwrap(target.kind==="binding"?await window.nexus.call(host.serverId,"updateMcpBinding",target.id,target.backend,rev,enabled,confirmation):
      target.kind==="native"?await window.nexus.call(host.serverId,"updateNativeMcp",target.id,mcp.native.revision,enabled,confirmation):
      target.kind==="connection"?await window.nexus.call(host.serverId,"updateSharedMcp",target.id,rev,enabled,confirmation):
      await window.nexus.call(host.serverId,"updateMcpBackend",target.backend,rev,enabled,confirmation));
    qc.setQueryData([...prefix,"shared-context"],result.current);
    if(!result.lifecycle.published)throw new Error("Saved, but publication failed.");
    if(Object.values(result.lifecycle.runtime).some(state=>state?.status==="failed"))throw new Error("Published, but runtime reload could not be confirmed.");
  });
  const tabs=shared?["skills","prompt","subagent","mcp","hooks"] as const:["skills","prompt","subagent","hooks"] as const;
  return <div className="inspector-content">
    <div className="inspector-tabs wrap-tabs" role="tablist" aria-label="Context sections">{tabs.map(t=><button key={t} role="tab" aria-selected={t===tab} onClick={()=>{setTab(t);setSkill(null);setError("");}}>{t==="skills"?"Skills":t==="prompt"?"Prompts":t==="subagent"?"Subagents":t==="hooks"?"Hooks":"MCP"}</button>)}</div>
    {error&&<p role="alert" className="error">{error}</p>}
    {tab==="skills"?skill?<>{shared&&sharedSettings.data?.skills.items.find(item=>item.packageId===skill.id&&item.installed)&&<div className="inspector-toolbar">
      <span className="meta">{sharedSettings.data.skills.items.find(item=>item.packageId===skill.id)?.installed?.source.location}</span>
      <button className="secondary" disabled={busy} onClick={()=>setExternalSkill({skill:sharedSettings.data!.skills.items.find(item=>item.packageId===skill.id)!})}>Update</button>
      <button className="danger-button" disabled={busy} onClick={()=>void uninstall(sharedSettings.data!.skills.items.find(item=>item.packageId===skill.id)!)}>Uninstall</button>
    </div>}<SkillDetails host={host} scope={scope} name={skill.name} id={skill.id} changed={changed} close={()=>setSkill(null)}/></>:<>
      <div className="inspector-toolbar"><strong>Skills</strong>{token&&<button className="icon-button" aria-label="Create skill" onClick={()=>setNewSkill(true)}><Plus size={16}/></button>}<button className="icon-button" aria-label="Refresh context" onClick={()=>void changed()}><RefreshCw size={14}/></button></div>
      {(shared?sharedSettings:repositorySkills).isLoading&&<p className="meta">Loading…</p>}{(shared?sharedSettings:repositorySkills).isError&&<p className="error">Skill catalog unavailable.</p>}
      {shared?<>
        <div className="inline-actions">
        <button className="secondary" disabled={busy||!sharedSettings.data} onClick={()=>setExternalSkill({})}>Import Skills</button>
        <button className="secondary" disabled={busy||!sharedSettings.data} onClick={()=>void mutateShared(async()=>{const result=unwrap(await window.nexus.call(host.serverId,"publishSharedSkills"));if(!result.context.published)throw new Error("Publication failed.");})}>Publish skills</button></div>
        {sharedSettings.data?.skills.items.map(item=><div key={item.packageId} className="inspector-record"><button className="completion-row" onClick={()=>setSkill({name:item.name,id:item.packageId})}><Puzzle size={15}/><span><strong>{item.name}</strong><small>{item.installed?"Installed · "+item.installed.source.location:item.origin==="common"?"Built-in":"User"}{item.problem?" · "+item.problem:""}</small>{item.blockedByFeature&&<small>Off on this Host. Run: nexusctl features enable {item.blockedByFeature}</small>}{item.description&&<small>{item.description}</small>}</span></button><select aria-label={"Mode for "+item.name} value={item.mode} disabled={busy||Boolean(item.blockedByFeature)} onChange={e=>{const mode=e.target.value as SharedSkillMode;void mutateShared(async()=>{const result=unwrap(await window.nexus.call(host.serverId,"updateSharedSkill",item.packageId,sharedSettings.data!.skills.revision,mode));if(!result.lifecycle.published)throw new Error("Saved, but publication failed.");});}}><option value="auto">Auto</option><option value="manual">Manual</option><option value="disabled">Disabled</option></select></div>)}
        {sharedSettings.data?.skills.items.length===0&&<p className="meta">No shared skills</p>}
      </>:<>{repositorySkills.data?.skills.map(item=><button className="completion-row" key={item.name} onClick={()=>setSkill({name:item.name,id:item.name})}><Puzzle size={15}/><span><strong>{item.name}</strong>{item.description&&<small>{item.description}</small>}</span></button>)}{repositorySkills.data?.skills.length===0&&<p className="meta">No repository skills</p>}</>}
      {newSkill&&token&&<NewSkill host={host} scope={scope} token={token} close={()=>setNewSkill(false)} changed={changed}/>}
    </>:tab==="hooks"?<HookContextPane key={JSON.stringify([host.serverId,host.deviceId,scope])} host={host} scope={scope}/>:tab==="mcp"?<>
      {sharedSettings.isLoading&&<p className="meta">Loading…</p>}{sharedSettings.isError&&<p className="error">MCP catalog unavailable.</p>}
      <div className="inspector-toolbar">{(service||nativeOpen)&&<button className="icon-button" aria-label={connection&&service?"Back to "+service.label:"Back to MCP"} onClick={()=>{if(nativeOpen)setNativeOpen(false);else if(connection&&service)setMcpConnection(null);else{setMcpConnection(null);setMcpService(null);}}}><ChevronLeft size={16}/></button>}<strong>{nativeOpen?"Backend MCP servers":connection?.label??service?.label??"MCP"}</strong><button className="icon-button" aria-label="Refresh MCP" disabled={busy} onClick={()=>{void sharedSettings.refetch();void nativeStatus.refetch();void oauthStatus.refetch();}}><RefreshCw size={14}/></button></div>
      {nativeOpen?<><p className="meta">Partial inventory. Project/session registrations and authorization can be unknown. No native account identity is retrieved.</p>
        {BACKEND_DISPLAY_ORDER.filter(backend=>native?.coverage[backend]!=="not_configured").map(backend=><section key={backend}>
          <h3>{BACKEND_LABELS[backend].full}</h3>
          {backend==="codex"&&native?.codexAppsPolicy&&<div className="inspector-record">
            <span><strong>Enable unlisted apps</strong><small className="meta">{!native.codexAppsPolicy.featuresEnabled?"Codex Apps are disabled globally.":native.codexAppsPolicy.defaultEnabled?"New and unset apps are allowed.":"Only explicitly enabled apps are allowed."}</small></span>
            <input type="checkbox" aria-label="Enable unlisted Codex apps" checked={native.codexAppsPolicy.featuresEnabled&&native.codexAppsPolicy.defaultEnabled} disabled={busy||!sharedSettings.isSuccess||native.codexAppsPolicy.defaultControl!=="configuration"} onChange={e=>{
              const enabled=e.target.checked;
              if(!enabled&&!window.confirm("Disable unlisted Codex apps? Apps without an explicit setting will be turned off for new sessions."))return;
              void mutateShared(async()=>{
                const result=unwrap(await window.nexus.call(host.serverId,"updateNativeMcp",native.codexAppsPolicy!.defaultRouteId,native.revision,enabled));
                qc.setQueryData([...prefix,"shared-context"],result.current);
              });
            }}/>
          </div>}
          {backend==="claude"&&native?.claudeConnectorsPolicy&&<div className="inspector-record">
            <span><strong>Enable claude.ai connectors</strong><small className="meta">{native.claudeConnectorsPolicy.connectorsEnabled?"Account connectors allowed in new sessions.":"Disabled globally in Claude settings."}</small></span>
            <input type="checkbox" aria-label="Enable claude.ai connectors" checked={native.claudeConnectorsPolicy.connectorsEnabled} disabled={busy||!sharedSettings.isSuccess||native.claudeConnectorsPolicy.control!=="configuration"} onChange={e=>{
              const enabled=e.target.checked;
              if(!enabled&&!window.confirm("Disable all claude.ai connectors for new sessions?"))return;
              void mutateShared(async()=>{
                const result=unwrap(await window.nexus.call(host.serverId,"updateNativeMcp",native.claudeConnectorsPolicy!.routeId,native.revision,enabled));
                qc.setQueryData([...prefix,"shared-context"],result.current);
              });
            }}/>
          </div>}
          {native?.coverage[backend]==="unavailable"&&<p className="meta">Configuration unavailable</p>}
          {native?.items.filter(item=>item.backend===backend).map(item=><div key={item.id} className="inspector-record">
            <span><strong>{item.label}</strong><small className="meta">{item.source} · {item.enabled} · Auth unknown</small>
              {native.overlaps.some(o=>o.nativeId===item.id&&o.managedEnabled)&&<small className="meta">Possible overlap with Nexus-managed MCP</small>}
              {item.control==="manual"&&<small className="meta">{nativeMcpInstructions(backend)}</small>}</span>
            {item.control==="configuration"&&<input type="checkbox" aria-label={item.label} checked={item.enabled==="enabled"} disabled={busy||!sharedSettings.isSuccess||item.enabled==="unknown"} onChange={e=>mcpChange({kind:"native",id:item.id},e.target.checked)}/>}
          </div>)}
        </section>)}
        {native?.items.length===0&&<p className="meta">No observed registrations. Inventory is incomplete.</p>}
      </>:connection?<><p className="meta">{connection.auth==="oauth"?"Host OAuth · Shared across backends":connection.auth==="native"?"Native OAuth":connection.auth==="bearer"?"Bearer":"Local stdio"}{connection.auth==="native"||connection.auth==="oauth"?"":" · Managed on Host"}</p>
        {connection.auth==="oauth"?<McpGatewayOAuthPanel key={connection.id} host={host} connection={connection} {...(oauthStatus.data?.items.find(s=>s.connectionId===connection.id)?{oauthStatus:oauthStatus.data.items.find(s=>s.connectionId===connection.id)!}:{})} disabled={busy||!sharedSettings.isSuccess} onDone={()=>{void oauthStatus.refetch();void sharedSettings.refetch();}}/>:connection.auth==="native"&&sharedSettings.data?<NativeMcpLoginButton key={connection.id} host={host} connection={connection} revision={sharedSettings.data.mcp.revision} disabled={busy||!sharedSettings.isSuccess} {...(nativeStatus.data?{status:nativeStatus.data.backends}:{})} onDone={()=>{void nativeStatus.refetch();void sharedSettings.refetch();}}/>:null}
        <label className="option"><input type="checkbox" checked={connection.enabled} disabled={busy||!sharedSettings.isSuccess} onChange={e=>mcpChange({kind:"connection",id:connection.id},e.target.checked)}/>Enable connection</label>
        {BACKEND_DISPLAY_ORDER.filter(backend=>connection.bindings[backend]).map(backend=>{
          const state=managedMcpState(connection,backend,sharedSettings.data?.mcp.backendMcpEnabled,nativeStatus.isError?undefined:nativeStatus.data?.backends,oauthStatus.isError?undefined:oauthStatus.data?.items);
          return <label key={backend} className="inspector-record option"><input type="checkbox" checked={connection.bindings[backend]!.enabled} disabled={busy||!sharedSettings.isSuccess} onChange={e=>mcpChange({kind:"binding",id:connection.id,backend},e.target.checked)}/><span>{BACKEND_LABELS[backend].full}<small className="meta">{connection.bindings[backend]!.nativeName} · {managedMcpStateLabel(state)}{sharedSettings.data?.mcp.backendMcpEnabled[backend]===false?" · Backend MCP off":""}</small>{native?.overlaps.some(o=>o.connectionId===connection.id&&o.backend===backend&&(o.kind==="name_conflict"||(o.managedEnabled&&o.nativeEnabled!=="disabled")))&&<small className="meta">Possible overlap: {nativeOverlapLabels(native,native.overlaps.filter(o=>o.connectionId===connection.id&&o.backend===backend&&(o.kind==="name_conflict"||(o.managedEnabled&&o.nativeEnabled!=="disabled")))).join(", ")}</small>}</span></label>;
        })}
        <p className="meta">Sign-in and configuration do not verify tool access in a session. Existing sessions may retain previous settings.</p>
        {sharedSettings.data?<NativeMcpRemoveControl connection={connection} disabled={busy||!sharedSettings.isSuccess} remove={()=>void mutateShared(async()=>{
          const result=unwrap(await window.nexus.call(host.serverId,"removeMcpDefinition",connection.id,sharedSettings.data!.mcp.revision));
          qc.setQueryData([...prefix,"shared-context"],result.current);setMcpConnection(null);if(!result.current.mcp.items.some(c=>serviceGroup(c.serviceId)===service?.id)&&!service?.workspace)setMcpService(null);
          if(!result.lifecycle.published)throw new Error("Removed, but publication failed.");
        })}/>:null}
      </>:service?<>
        {service.workspace&&<h3>Backend integrations</h3>}
        {routes.map(({backend,status,url,setup})=><button key={backend} className="completion-row" disabled={settingUp||(setup==="codex"&&appsRow?.appsSetup==="applying")||(!url&&!setup)} onClick={async()=>{
          setLinkFailed(false);
          if(setup){
            if(!window.confirm(setup==="codex"?queued?"Cancel pending activation?":"Enable all connected ChatGPT Apps on this host? Existing MCP bindings stay enabled. Wait up to 30 minutes for idle. Restart cancels the request.":"Install the official Google Gmail plugin on this host?"))return;
            setSettingUp(true);
            try{
              if(setup==="codex"&&appsRow?.appsSetup)unwrap(await window.nexus.call(host.serverId,"changeCodexApps",queued?"cancel":"when_idle"));
              else unwrap(await window.nexus.call(host.serverId,"setupWorkspace",setup));
            }
            catch{setError("Setup unconfirmed. Check the host version and connection.");}
            finally{setSettingUp(false);void refreshNative();}
          }else if(url)void window.nexus.openExternal(url).then(unwrap).catch(()=>setLinkFailed(true));
        }}><span><strong>{BACKEND_LABELS[backend].short}</strong><small>{status}</small></span>
          {setup==="codex"?(queued?"Cancel request":"Enable"):setup?"Install":url?(backend==="antigravity"?"Marketplace ↗":"Settings ↗"):null}
        </button>)}
        {linkFailed&&<small role="alert">Link unavailable</small>}
        {service.connections.some(c=>codexOverlap(appsRow,c,native))&&<p className="meta">ChatGPT Apps is also enabled. Check account and permissions before disabling a duplicate Codex binding.</p>}
        <h3>Shared connections</h3>
        {!service.connections.length&&<p className="meta">No shared connections</p>}
        {service.connections.map(item=>{
        const bound=BACKEND_DISPLAY_ORDER.filter(b=>item.bindings[b]);
        const pills=bound.map(b=>{
          const st=managedMcpState(item,b,sharedSettings.data?.mcp.backendMcpEnabled,nativeStatus.isError?undefined:nativeStatus.data?.backends,oauthStatus.isError?undefined:oauthStatus.data?.items);
          return `${BACKEND_LABELS[b].short}: ${managedMcpStateLabel(st)}`;
        }).join(" · ");
        return <button className="completion-row" key={item.id} onClick={()=>setMcpConnection(item.id)}><span><strong>{item.label}</strong><small>{codexOverlap(appsRow,item,native)||connectionHasOverlap(item,native)?"Possible overlap · ":""}{item.auth==="oauth"?"Host OAuth":item.auth==="native"?"Native OAuth":item.auth==="bearer"?"Bearer":"Local stdio"} · {pills|| (item.enabled?"Enabled":"Disabled")}</small></span></button>;
      })}</>:<>
        <input type="search" placeholder="Search services" aria-label="Search services" value={serviceSearch} onChange={e=>setServiceSearch(e.target.value)}/>
        {sharedSettings.data?.mcp.presets?.some(preset=>preset.id!=="gmail")?<button className="secondary" disabled={busy||!sharedSettings.isSuccess} onClick={()=>setAddMcp(true)}>Add shared connection</button>:null}
        {[true,false].map(workspace=>{
          const group=services.filter(s=>Boolean(s.workspace)===workspace&&[s.label,...s.connections.map(c=>c.label)].some(v=>v.toLowerCase().includes(serviceSearch.trim().toLowerCase())));
          return group.length?<div key={String(workspace)}>
            <h3>{workspace?"Google Workspace":"Other services"}</h3>
            {group.map(item=>{
              const active=item.workspace?workspaceRoutes(item.workspace,sharedSettings.data?.configuredBackends??[],nativeStatus.isError?undefined:nativeStatus.data?.backends).filter(r=>r.active).length:0;
              const warnings=item.connections.filter(c=>BACKEND_DISPLAY_ORDER.some(b=>managedMcpNeedsAttention(managedMcpState(c,b,sharedSettings.data?.mcp.backendMcpEnabled,nativeStatus.isError?undefined:nativeStatus.data?.backends,oauthStatus.isError?undefined:oauthStatus.data?.items)))).length;
              const summary=[item.connections.some(c=>codexOverlap(appsRow,c,native)||connectionHasOverlap(c,native))&&"Possible overlap",active&&active+" detected",item.connections.length&&item.connections.length+" shared",warnings&&warnings+" need attention"].filter(Boolean).join(" · ");
              return <button className="completion-row" key={item.id} onClick={()=>{setMcpService(item.id);setMcpConnection(null);}}><span><strong>{item.label}</strong><small>{summary||"Set up integration"}</small></span></button>;
            })}
          </div>:null;
        })}
        <h3>Advanced</h3>
        <button className="completion-row" disabled={!native} onClick={()=>setNativeOpen(true)}><span><strong>Backend MCP servers</strong><small>{native?.items.length??"—"} · Partial inventory</small></span></button>
        {sharedSettings.data?.mcp.items.length===0&&<p className="meta">No managed MCP connections</p>}
      </>}
    </>:<>
      <div className="inspector-toolbar"><strong>{tab==="prompt"?"Prompts":"Subagents"}</strong>{definitions.data?.canCreate&&<button className="icon-button" aria-label={"Create "+tab} onClick={()=>setDefinition({kind:tab,entry:null})}><Plus size={16}/></button>}<button className="icon-button" aria-label="Refresh definitions" onClick={()=>void definitions.refetch()}><RefreshCw size={14}/></button></div>
      {definitions.isLoading&&<p className="meta">Loading…</p>}{definitions.isError&&<p className="error">Definitions unavailable.</p>}
      {definitions.data?.items.map(entry=><button className="completion-row" key={entry.scope+":"+entry.name} onClick={()=>setDefinition({kind:tab,entry})}>{tab==="prompt"?<BookOpen size={15}/>:<Bot size={15}/>}<span><strong>{entry.name}</strong><small>{entry.scope}{entry.editable?"":" · Read only"}</small>{"description" in entry&&typeof entry.description==="string"&&entry.description&&<small>{entry.description}</small>}</span></button>)}
      {definitions.data?.items.length===0&&<p className="meta">No definitions</p>}
    </>}
    {addMcp&&sharedSettings.data&&<NativeMcpAddDialog key={JSON.stringify([host.serverId,host.deviceId])} presets={sharedSettings.data.mcp.presets?.filter(preset=>preset.id!=="gmail")??[]} backends={sharedSettings.data.configuredBackends} revision={sharedSettings.data.mcp.revision} busy={busy} close={()=>setAddMcp(false)} add={input=>{
      void mutateShared(async()=>{
      const result=unwrap(await window.nexus.call(host.serverId,"createMcpFromPreset",input));
      qc.setQueryData([...prefix,"shared-context"],result.current);
      const firstId=result.connectionIds[0]??result.connectionId;
      const created=firstId?result.current.mcp.items.find(item=>item.id===firstId):undefined;
      setAddMcp(false);
      if(created){setMcpService(serviceGroup(created.serviceId));setMcpConnection(result.connectionIds.length===1?created.id:null);}
      void nativeStatus.refetch();
      void oauthStatus.refetch();
      if(!result.lifecycle.published)throw new Error("Saved, but publication failed.");
    });}}/>}
    {externalSkill&&sharedSettings.data&&<ExternalSkillDialog host={host} revision={sharedSettings.data.skills.revision} skill={externalSkill.skill} close={()=>setExternalSkill(null)} changed={changed}/>}
    {definition&&<DefinitionDialog host={host} scope={scope} kind={definition.kind} entry={definition.entry} close={()=>setDefinition(null)} changed={changed}/>}
  </div>;
}
