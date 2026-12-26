import { useRef, useState } from "react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import {ArrowDown, Folder, ChevronRight, ArrowUp, Check, Pin, PinOff } from "lucide-react";
import type { ProjectSummary, ConversationSummary, ProjectRepositoryLookup } from "@nexus/client/types";
import { PROJECT_CREATION_SLOT, unwrap, type HostStatus } from "../shared/bridge";
import { Modal } from "./Modal";
import { ProjectIconPicker } from "./ProjectIconPicker";

export function RegisterProject({host,close,registered}:{host:HostStatus;close:()=>void;registered:(id:string)=>void}) {
  const qc=useQueryClient(),prefix=["host",host.serverId,host.deviceId];
  const [mode,setMode]=useState<"existing"|"new"|"clone">("existing");
  const [path,setPath]=useState<string|undefined>();
  const [name,setName]=useState("");
  const [folder,setFolder]=useState("");
  const [remote,setRemote]=useState("");
  const [lookup,setLookup]=useState<ProjectRepositoryLookup|null>(null);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const lock=useRef(false);
  const pending=useQuery({queryKey:[...prefix,"project-creation-pending"],queryFn:()=>window.nexus.pendingSend(host.serverId,PROJECT_CREATION_SLOT).then(unwrap),refetchOnMount:"always",staleTime:0,retry:false});
  const record=pending.data;
  const receipt=useQuery({queryKey:[...prefix,"project-creation",record?.requestId],enabled:!!record&&record.deviceId===host.deviceId,queryFn:()=>window.nexus.call(host.serverId,"getProjectCreation",record!.requestId).then(unwrap),retry:false,refetchInterval:q=>q.state.data?.status==="running"?1000:false});
  const folders=useInfiniteQuery({
    queryKey:[...prefix,"folders",path],enabled:!record,
    queryFn:({pageParam})=>window.nexus.call(host.serverId,"listProjectFolders",path,pageParam).then(unwrap),
    initialPageParam:undefined as string|undefined,
    getNextPageParam:page=>page.nextCursor??undefined
  });
  const page=folders.data?.pages[0];
  const entries=folders.data?.pages.flatMap(p=>p.entries)??[];
  const validFolder=!!folder&&folder.trim()===folder&&folder!=="."&&folder!==".."&&!/[\\/\x00-\x1f\x7f]/.test(folder)&&new TextEncoder().encode(folder).length<=255;
  const preview=useQuery({queryKey:[...prefix,"project-destination",page?.currentPath,folder],enabled:mode!=="existing"&&!record&&!!page?.currentPath&&validFolder,
    queryFn:()=>window.nexus.call(host.serverId,"previewProjectDestination",page!.currentPath!,folder).then(unwrap),retry:false});
  const refresh=async()=>{await pending.refetch();await qc.invalidateQueries({queryKey:[...prefix,"projects"]});await qc.invalidateQueries({queryKey:[...prefix,"folders"]});};
  const run=async(fn:()=>Promise<void>)=>{
    if(lock.current)return;
    lock.current=true;setBusy(true);setError("");
    try{await fn();}catch(e){setError((e as Error).message);}finally{lock.current=false;setBusy(false);}
  };
  const submit=()=>void run(async()=>{
    if(!page?.currentPath||!pending.isFetchedAfterMount||pending.isError||record)return;
    if(mode==="existing"){
      const result=page.registered??unwrap(await window.nexus.call(host.serverId,"createProject",page.currentPath,name.trim()||undefined)).project;
      await refresh();registered(result.id);close();
      return;
    }
    if(!validFolder||preview.data?.destinationExists!==false||mode==="clone"&&!lookup)return;
    const input={requestId:crypto.randomUUID(),parentPath:page.currentPath,folderName:folder,source:mode==="clone"?{kind:"clone" as const,remoteUrl:lookup!.remoteUrl}:{kind:"new" as const}};
    try{unwrap(await window.nexus.call(host.serverId,"submitProjectCreation",input));}finally{await refresh();}
  });
  const finish=()=>void run(async()=>{
    if(!record||!receipt.data||receipt.data.status==="running")return;
    const project=receipt.data.project;
    unwrap(await window.nexus.call(host.serverId,"acknowledgeProjectCreation",record.requestId));
    await refresh();
    if(project){registered(project.id);close();}
  });
  const look=()=>void run(async()=>{
    const value=remote.trim();
    const github=/^(?:https:\/\/github\.com\/)?[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+\/?$/i.test(value);
    const result=unwrap(await window.nexus.call(host.serverId,"lookupProjectRepository",github?{kind:"github",repository:value}:{kind:"git",url:value}));
    setLookup(result);setFolder(result.folderName);
  });
  const ready=pending.isSuccess&&pending.isFetchedAfterMount&&!pending.isError&&!record;
  return <Modal title={"Add project · "+host.name} close={close} busy={busy}>
    {record?<div className="operation-notice">
      <strong>Project creation</strong><p className="meta">{record.requestId}</p>
      {record.deviceId!==host.deviceId?<p className="error">Reconnect the original device to inspect this operation.</p>:<>
        {receipt.isLoading&&<p>Checking request…</p>}
        {receipt.data&&<><p role="status">{receipt.data.status} · {receipt.data.stage}</p><p className="path-label">{receipt.data.destination}</p>{receipt.data.error&&<p className="error">{receipt.data.error}</p>}{receipt.data.retainedDirectory&&receipt.data.status!=="succeeded"&&<p className="meta">The host retained the directory. Inspect it before retrying.</p>}</>}
        {receipt.isError&&<p className="error">Result not confirmed. Check the original request before creating again.</p>}
      </>}
      <div className="modal-actions"><button className="secondary" disabled={busy||receipt.isFetching||record.deviceId!==host.deviceId} onClick={()=>void receipt.refetch()}>Check status</button>
      {receipt.data&&receipt.data.status!=="running"?<button className="primary" disabled={busy||receipt.isError} onClick={finish}>{receipt.data.project?"Open project":"Acknowledge"}</button>:(!receipt.data&&!receipt.isFetching)&&<button className="secondary" disabled={busy} onClick={()=>void run(async()=>{if(unwrap(await window.nexus.forgetPending(host.serverId,PROJECT_CREATION_SLOT,record.requestId)))await refresh();})}>Clear receipt…</button>}</div>
    </div>:!ready?<p className="meta">{pending.isError?<button onClick={()=>void pending.refetch()}>Check pending requests</button>:"Checking pending requests…"}</p>:<>
      <div className="inspector-tabs" role="tablist" aria-label="Project creation mode">{(["existing","new","clone"] as const).map(m=><button key={m} role="tab" disabled={busy} aria-selected={mode===m} onClick={()=>{setMode(m);setError("");}}>{m==="existing"?"Existing folder":m==="new"?"New repository":"Clone"}</button>)}</div>
      {mode==="clone"&&<><label className="field">Repository URL or GitHub owner/repository<input aria-label="Repository URL" value={remote} disabled={busy} maxLength={2048} onChange={e=>{setRemote(e.target.value);setLookup(null);}}/></label>
        <button className="secondary" disabled={busy||!remote.trim()} onClick={look}>Lookup</button>
        {lookup&&<p className="meta path-label">{lookup.github?lookup.github.repository+" · "+lookup.github.visibility+(lookup.github.defaultBranch?" · "+lookup.github.defaultBranch:""):lookup.remoteUrl}</p>}
      </>}
      <p className="meta">{mode==="existing"?"Choose an existing folder on this host.":"Choose a parent folder on this host."} Only daemon-authorized folders are listed.</p>
      {(page?.roots.length??0)>1&&<label className="field">Allowed root<select value={page?.roots.filter(root=>page.currentPath===root||page.currentPath?.startsWith(root+"/")).sort((a,b)=>b.length-a.length)[0]??""} disabled={busy} onChange={e=>setPath(e.target.value)}>{page?.roots.map(root=><option key={root} value={root}>{root}</option>)}</select></label>}
      <div className="folder-location"><button className="secondary" disabled={busy||!page?.parentPath} onClick={()=>setPath(page?.parentPath??undefined)}><ArrowUp size={14}/> Up</button><span className="path-tail" title={page?.currentPath??"Allowed roots"}><bdi dir="ltr">{page?.currentPath??"Allowed roots"}</bdi></span></div>
      <div className="folder-list">
        {folders.isLoading&&<p className="empty-small">Loading folders…</p>}
        {folders.isError&&<p className="error">Unable to load folders. <button onClick={()=>void folders.refetch()}>Retry</button></p>}
        {!page?.currentPath&&page?.roots.map(root=><button key={root} disabled={busy} className="folder-row" onClick={()=>setPath(root)}><Folder size={16}/><span>{root}</span><ChevronRight size={14}/></button>)}
        {entries.map(entry=><button key={entry.path} disabled={busy} className="folder-row" onClick={()=>setPath(entry.path)}><Folder size={16}/><span>{entry.name}</span>{entry.registered?<><small>Added</small><Check size={15}/></>:<ChevronRight size={14}/>}</button>)}
        {page?.currentPath&&!entries.length&&!folders.isLoading&&<p className="empty-small">No subfolders</p>}
        {folders.hasNextPage&&<button disabled={busy||folders.isFetchingNextPage} onClick={()=>void folders.fetchNextPage()}>Load more</button>}
      </div>
      {mode==="existing"?page?.registered?<p className="meta">Already registered as {page.registered.name}.</p>:<label className="field">Project name (optional)<input value={name} onChange={e=>setName(e.target.value)} maxLength={200} disabled={busy} placeholder="Use folder name"/></label>:<>
        <label className="field">Destination folder<input aria-label="Destination folder" value={folder} onChange={e=>setFolder(e.target.value)} disabled={busy} maxLength={255}/></label>
        {page?.currentPath&&validFolder&&<p className="meta path-label">{page.currentPath.replace(/\/$/,"")+"/"+folder}</p>}
        {preview.isFetching&&<p className="meta">Checking destination…</p>}{preview.data?.destinationExists===true&&<p className="error">Destination already exists.</p>}{preview.isError&&<p className="error">Destination cannot be checked. <button onClick={()=>void preview.refetch()}>Retry</button></p>}
      </>}
      <div className="modal-actions"><button className="secondary" disabled={busy} onClick={close}>Cancel</button><button className="primary" disabled={busy||!page?.currentPath||folders.isError||folders.isFetching||mode!=="existing"&&(!validFolder||preview.isError||preview.isFetching||preview.data?.destinationExists!==false||mode==="clone"&&!lookup)} onClick={submit}>{mode==="existing"?page?.registered?"Open project":"Add project":mode==="new"?"Create repository":"Clone repository"}</button></div>
    </>}
    {error&&<p role="alert" className="error">{error}</p>}
  </Modal>;
}
export function ProjectSettings({host,projectId,close,removed,up,down}:{host:HostStatus;projectId:string;close:()=>void;up?:()=>void;down?:()=>void;removed:()=>void}){
  const qc=useQueryClient(),prefix=["host",host.serverId,host.deviceId];
  const projects=useQuery({queryKey:[...prefix,"projects"],queryFn:()=>window.nexus.call(host.serverId,"listProjects").then(unwrap),refetchOnMount:"always"});
  const project=projects.data?.projects.find(p=>p.id===projectId);
  const [draft,setDraft]=useState<string|null>(null);
  const [busy,setBusy]=useState(false),[error,setError]=useState("");
  const lock=useRef(false);
  const name=draft??project?.name??"";
  const run=async(remove:boolean)=>{
    if(lock.current||!project||projects.isError||!projects.isFetchedAfterMount)return;
    if(remove&&!window.confirm("Remove this project registration? Its folders, worktrees and conversation history remain. Threads will no longer be associated with this project."))return;
    lock.current=true;setBusy(true);setError("");
    try{
      if(remove)unwrap(await window.nexus.call(host.serverId,"unregisterProject",projectId));
      else unwrap(await window.nexus.call(host.serverId,"renameProject",projectId,name.trim()));
      await Promise.all([qc.invalidateQueries({queryKey:prefix}),qc.invalidateQueries({queryKey:["thread",host.serverId]})]);
      if(remove)removed();
      close();
    }catch(e){setError((e as Error).message);}finally{lock.current=false;setBusy(false);}
  };
  const pin=async()=>{
    if(lock.current||!project)return;
    lock.current=true;setBusy(true);setError("");
    try{
      unwrap(await window.nexus.call(host.serverId,"setProjectPinned",projectId,!project.pinned));
      await qc.invalidateQueries({queryKey:[...prefix,"projects"]});
    }catch(e){setError((e as Error).message);}finally{lock.current=false;setBusy(false);}
  };
  const ready=!!project&&projects.isFetchedAfterMount&&!projects.isError&&!busy;
  return <Modal title="Project settings" busy={busy} close={close}>
    <p className="meta">{host.name}</p>
    {projects.isError?<p className="error">Unable to load project. <button onClick={()=>void projects.refetch()}>Retry</button></p>:!project?<p className="meta">{projects.isFetching?"Loading project…":"Project is no longer registered."}</p>:<>
      <ProjectIconPicker host={host} project={project}/>
      <label className="field">Project name<input aria-label="Project name" value={name} onChange={e=>setDraft(e.target.value)} maxLength={200} disabled={!ready}/></label>
      <p className="meta path-label">{project.path??"Folder not available to this device"}</p>
      <p className="meta">{project.conversationCount} {project.conversationCount===1?"thread":"threads"} · {project.roots.length} {project.roots.length===1?"root":"roots"}</p>
      <div className="inline-actions"><span className="meta">Order in sidebar</span><button className="secondary" disabled={!up} onClick={up}><ArrowUp size={14}/> Move up</button><button className="secondary" disabled={!down} onClick={down}><ArrowDown size={14}/> Move down</button>{project.pinned!==undefined&&<button className="secondary" disabled={!ready} onClick={()=>void pin()}>{project.pinned?<PinOff size={14}/>:<Pin size={14}/>} {project.pinned?"Unpin":"Pin"}</button>}</div>
      <div className="modal-actions"><button className="secondary" disabled={busy} onClick={close}>Cancel</button><button className="primary" disabled={!ready||!name.trim()||name.trim()===project.name} onClick={()=>void run(false)}>Rename</button></div>
      <p className="meta">Remove registration without deleting folders or conversation history.</p>
      <button className="danger-button" disabled={!ready} onClick={()=>void run(true)}>Remove registration</button>
    </>}
    {error&&<p role="alert" className="error">{error}</p>}
  </Modal>;
}
