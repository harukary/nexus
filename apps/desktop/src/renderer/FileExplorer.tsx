import {AnchoredPanel} from "./AnchoredPanel";
import { useEffect, useRef, useState, type ReactNode } from "react";
import {useThreadSnapshot} from "./useThreadSync";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUp, ChevronLeft, CircleAlert, File, Folder, MoreHorizontal, Plus, RefreshCw, Search, Upload } from "lucide-react";
import type { FileEditContent, FileEntry, FileMutation, FileWriteCapabilities } from "@nexus/client/types";
import { applyEditorChange, editorText } from "@nexus/client/fileEditing";
import { unwrap, type HostStatus, type WorkspaceScope } from "../shared/bridge";
import { Modal } from "./Modal";
import { workspaceFileScopeKey, workspaceRead } from "./workspaceRead";
import { BinaryFile, TextFile } from "./FileViewer";
import type { Ask } from "./lineSelection";
import { Eye, EyeOff } from "lucide-react";

type Mutation=Exclude<FileMutation,{action:"upload"}>;
type Target={directory:string;write:FileWriteCapabilities;entry?:FileEntry;action:Mutation["action"]};
const parent=(path:string)=>path.split("/").slice(0,-1).join("/");
const join=(directory:string,leaf:string)=>directory?directory+"/"+leaf:leaf;
const validName=(name:string)=>!!name.trim()&&name!=="."&&name!==".."&&!/[\\/\x00-\x1f\x7f]/.test(name);
const labels:Record<Mutation["action"],string>={"create-file":"New file","create-directory":"New folder",save:"Edit file",move:"Rename / move",duplicate:"Duplicate",trash:"Move to Trash"};

/** Project and checkout that a write will land in. */
function CheckoutName({host,projectId,rootId}:{host:HostStatus;projectId?:string;rootId:string}){
  const prefix=["host",host.serverId,host.deviceId],enabled=!!projectId&&host.state==="connected";
  const projects=useQuery({queryKey:[...prefix,"projects"],enabled,queryFn:()=>window.nexus.call(host.serverId,"listProjects").then(unwrap)});
  const targets=useQuery({queryKey:[...prefix,"worktrees",projectId],enabled,queryFn:()=>window.nexus.call(host.serverId,"listProjectWorktrees",projectId!).then(unwrap)});
  const project=projects.data?.projects.find(item=>item.id===projectId)?.name;
  const checkout=targets.data?.worktrees.find(item=>item.rootId===rootId)?.branch??(rootId==="primary"?"Primary checkout":"Worktree");
  return <>{project?project+" · ":""}{checkout} · </>;
}
function ThreadCheckoutName({host,threadId,rootId}:{host:HostStatus;threadId:string;rootId:string}){
  const snapshot=useThreadSnapshot(host,threadId);
  return <CheckoutName host={host} projectId={snapshot.data?.workTarget?.projectId??undefined} rootId={rootId}/>;
}
function ScopeName({host,scope}:{host:HostStatus;scope:WorkspaceScope}){
  if(scope.kind==="thread")return <ThreadCheckoutName host={host} threadId={scope.threadId} rootId={scope.rootId}/>;
  if(scope.kind==="project")return <CheckoutName host={host} projectId={scope.projectId} rootId={scope.rootId}/>;
  return <>{scope.kind==="shared-skill"?"Shared skill":scope.skillName} · </>;
}

function fileChoices(scope:WorkspaceScope,write:FileWriteCapabilities,entry?:FileEntry):Mutation["action"][]{
  if(!entry)return ["create-file","create-directory"];
  const info=write.entries.find(item=>item.path===entry.path);
  const identity=(scope.kind==="repository-skill"||scope.kind==="shared-skill")&&entry.path==="SKILL.md";
  return [...(info?.edit?["save" as const]:[]),...(!identity&&write.move?["move" as const]:[]),...(!identity&&entry.kind==="file"?["duplicate" as const]:[]),...(!identity&&write.trash?["trash" as const]:[])];
}
function FileActionMenu({label,disabled,choices,pick,children}:{label:string;disabled:boolean;choices:Mutation["action"][];pick:(action:Mutation["action"])=>void;children:ReactNode}){
  const [open,setOpen]=useState(false);
  return <span className="popover-anchor"><button className="icon-button" aria-label={label} aria-expanded={open} disabled={disabled} onClick={()=>setOpen(v=>!v)}>{children}</button>
    {open&&!disabled&&<AnchoredPanel label={label} className="action-menu" close={()=>setOpen(false)}>{choices.map(choice=><button key={choice} className={choice==="trash"?"danger-button":undefined} onClick={()=>{setOpen(false);pick(choice);}}>{labels[choice]}</button>)}</AnchoredPanel>}
  </span>;
}
function FileMutationDialog({host,scope,target,canWrite,close,changed}:{host:HostStatus;scope:WorkspaceScope;target:Target;canWrite:boolean;close:()=>void;changed:(result?:Mutation)=>Promise<void>}){
  const {directory,write,entry}=target;
  const info=write.entries.find(item=>item.path===entry?.path);
  const {action}=target;
  const [name,setName]=useState(action==="move"?entry?.path??"":"");
  const [original,setOriginal]=useState<FileEditContent|null>(null);
  const [latest,setLatest]=useState<FileEditContent|null>(null);
  const [draft,setDraft]=useState("");
  const [busy,setBusy]=useState(false);
  const [blocked,setBlocked]=useState(false);
  const [error,setError]=useState("");
  const lock=useRef(false);
  const dirty=original!==null&&original.text!==draft;
  const dismiss=()=>{if(!lock.current&&(!dirty||window.confirm("Discard unsaved file edits?")))close();};
  const run=async(fn:()=>Promise<void>)=>{
    if(lock.current)return;
    lock.current=true;setBusy(true);setError("");
    try{await fn();}catch(e){setError((e as Error).message);}finally{lock.current=false;setBusy(false);}
  };
  const read=()=>window.nexus.call(host.serverId,"readEditableFile",scope,entry!.path,write.rootToken).then(unwrap);
  const load=()=>void run(async()=>{const result=await read();setOriginal(result);setDraft(result.text);});
  useEffect(()=>{if(action==="save"&&canWrite)load();},[]);
  const submit=()=>void run(async()=>{
    if(!canWrite||blocked)return;
    let operation:Mutation;
    if(action==="save"){
      if(!original||!dirty||!entry)return;
      operation={action,path:entry.path,revision:original.revision,text:draft};
    }else if(action==="move"||action==="duplicate"){
      if(!entry||!info)return;
      operation={action,path:entry.path,revision:info.revision,destination:action==="move"?name:join(directory,name)};
    }else if(action==="trash"){
      if(!entry||!info)return;
      operation={action,path:entry.path,revision:info.revision};
    }else operation={action,path:join(directory,name)};
    try{
      const result=unwrap(await window.nexus.call(host.serverId,"mutateWorkspaceFile",scope,write.rootToken,operation));
      await changed(operation);
      if(result.context&&!result.context.published){
        setBlocked(true);setError("Saved on the host, but Context publication failed. Close this editor and retry publication separately.");return;
      }
      if(result.context&&Object.values(result.context.runtime).some(state=>state.status==="failed")){
        setBlocked(true);setError("Saved and published, but a backend reload is unconfirmed.");return;
      }
      close();
    }catch(e){
      // Do not retry after ambiguous or conflicting file writes. Keep the draft intact.
      setBlocked(true);setError((e as Error).message+" Review the current host state before another write.");
      await changed();
      if(operation.action==="save")setLatest(await read().catch(()=>null));
    }
  });
  const canSubmit=action==="save"?dirty&&new TextEncoder().encode(draft).length<=512*1024:
    action==="trash"?true:action==="move"?!!name.trim()&&name!==entry?.path:validName(name);
  return <Modal title={labels[action]} close={dismiss} busy={busy} wide={action==="save"}>
    <p className="meta path-label">{host.name} · <ScopeName host={host} scope={scope}/>{entry?.path||directory||"Root"}</p>
    {action==="save"&&(original?<><textarea className="source-editor" aria-label="File text" value={editorText(draft)} onChange={e=>setDraft(raw=>applyEditorChange(raw,e.target.value))} spellCheck={false} disabled={busy||blocked} rows={20}/>
      {latest&&<details open><summary>Current host content (your draft is above)</summary><pre className="file-preview">{latest.text}</pre></details>}
      {new TextEncoder().encode(draft).length>512*1024&&<p className="error">Editable text is limited to 512 KiB.</p>}
    </>:!busy&&<button className="secondary" disabled={!canWrite} onClick={load}>Retry reading</button>)}
    {action==="trash"&&<p>Move this item to the host's Trash? Folder contents are included.</p>}
    {action!=="save"&&action!=="trash"&&<label className="field">{action==="move"?"Destination path (relative to root)":"Name"}<input aria-label="File name" value={name} maxLength={1024} onChange={e=>setName(e.target.value)} disabled={busy||blocked}/></label>}
    {!canWrite&&<p className="meta" role="status">File actions pause until the host confirms access. You can keep your draft or close this dialog.</p>}
    {error&&<p role="alert" className="error">{error}</p>}
    <div className="modal-actions"><button className="secondary" disabled={busy} onClick={dismiss}>{blocked?"Close":"Cancel"}</button><button className={action==="trash"?"danger-button":"primary"} disabled={busy||blocked||!canSubmit||!canWrite} onClick={submit}>{busy?"Working…":action==="save"?"Save file":labels[action]}</button></div>
  </Modal>;
}

/** `openFile` sends files to a workspace tab; `tab` renders one file as that tab. */
export type FileTabState={path:string;line:number;token:string;closed:()=>void;actions?:ReactNode;askTarget?:string};
type ExplorerProps={host:HostStatus;scope:WorkspaceScope;ask?:Ask;openFile?:(path:string,line:number)=>void;tab?:FileTabState};
export function FileExplorer({host,scope,ask,openFile,tab}:ExplorerProps){
  if(host.state!=="connected"&&host.state!=="offline")return <p className="empty-small">File access is not confirmed.</p>;
  return <ScopedFileExplorer key={workspaceFileScopeKey(host,scope)} host={host} scope={scope} ask={ask} openFile={openFile} tab={tab}/>;
}

function ScopedFileExplorer({host,scope,ask,openFile,tab}:ExplorerProps){
  const qc=useQueryClient();
  const online=host.state==="connected";
  const [directory,setDirectory]=useState(tab?parent(tab.path):"");
  const [selected,setSelected]=useState<string|null>(tab?.path??null);
  const [line,setLine]=useState(tab?.line??1);
  const [revision,setRevision]=useState<string>();
  const [search,setSearch]=useState("");
  const [query,setQuery]=useState("");
  const [mode,setMode]=useState<"name"|"content">("name");
  const [target,setTarget]=useState<Target|null>(null);
  const [uploading,setUploading]=useState(false);
  const [error,setError]=useState("");
  const [includeHidden,setIncludeHidden]=useState(!!tab),[reveal,setReveal]=useState<string|null>(null);
  const prefix=["host",host.serverId,host.deviceId,"workspace",scope];
  useEffect(()=>{const timer=setTimeout(()=>setQuery(search.trim().slice(0,200)),250);return()=>clearTimeout(timer);},[search]);
  const list=useQuery({queryKey:[...prefix,"directory",directory,includeHidden],enabled:online,queryFn:()=>window.nexus.call(host.serverId,"listWorkspaceFiles",scope,directory,includeHidden).then(unwrap)});
  const results=useQuery({queryKey:[...prefix,"search",query,mode],enabled:online&&!!query&&!selected,queryFn:()=>window.nexus.call(host.serverId,"searchWorkspaceFiles",scope,query,mode).then(unwrap)});
  const content=useQuery({queryKey:[...prefix,"content",selected,line,revision,reveal===selected],enabled:online&&!!selected,queryFn:()=>window.nexus.call(host.serverId,"readWorkspaceFile",scope,selected!,line,revision,reveal===selected).then(unwrap),retry:false});
  const go=(path:string)=>{if(tab){tab.closed();return;}setDirectory(path);setSelected(null);setLine(1);setRevision(undefined);setSearch("");setQuery("");setError("");};
  const open=(path:string,at=1)=>{if(openFile){openFile(path,at);return;}setDirectory(parent(path));setSelected(path);setLine(at);setRevision(undefined);setSearch("");setQuery("");setError("");};
  useEffect(()=>{if(tab){setLine(tab.line);setRevision(undefined);}},[tab?.token]);
  const directoryView=workspaceRead(online,list);
  const searchView=workspaceRead(online,results);
  const fileView=workspaceRead(online,content);
  const data=fileView.data,write=directoryView.data?.write,entry=directoryView.data?.entries.find(item=>item.path===selected);
  const canWrite=directoryView.current&&(!selected||fileView.current);
  const writable=(item:FileEntry)=>write?.entries.some(w=>w.path===item.path);
  const targetWritable=!!target&&canWrite&&target.directory===directory&&write?.rootToken===target.write.rootToken&&(!target.entry||!!writable(target.entry));
  const changed=async(operation?:Mutation)=>{
    if(operation){
      if(operation.action==="duplicate"&&tab){/* the open file is unchanged */}
      else if(operation.action==="move"||operation.action==="duplicate")go(parent(operation.destination));
      else if(operation.action==="trash")go(parent(operation.path));
      else if(operation.action==="save") {setLine(1);setRevision(undefined);}
    }else{setLine(1);setRevision(undefined);}
    await Promise.all([qc.invalidateQueries({queryKey:["host",host.serverId,host.deviceId]}),qc.invalidateQueries({queryKey:["thread",host.serverId]})]);
  };
  const upload=async()=>{
    if(!canWrite||!write||uploading)return;
    setUploading(true);setError("");
    try{
      const result=unwrap(await window.nexus.uploadWorkspaceFile(host.serverId,scope,directory,write.rootToken));
      if(result){await changed();if(result.context&&!result.context.published)setError("Uploaded, but Context publication failed.");}
    }catch(e){setError((e as Error).message+" Check the folder before retrying.");await changed();}
    finally{setUploading(false);}
  };
  const refresh=()=>{
    if(!online)return;
    void list.refetch();
    if(!selected){if(query)void results.refetch();return;}
    // Retrying a failed pinned revision starts at the new revision; the same
    // page stays selected on normal or transient refreshes.
    if(content.isError&&!fileView.stale&&(line!==1||revision)){setLine(1);setRevision(undefined);}
    else void content.refetch();
  };
  const stale=selected?fileView.stale:query?searchView.stale:directoryView.stale;
  const refreshLabel=selected?"Refresh file":"Refresh files";
  const refreshButton=<button className="icon-button" aria-label={refreshLabel}
    title={stale?"Last known data · "+(online?"retry refresh":"host offline"):refreshLabel}
    aria-description={stale?(online?"Showing last known data. Retry refresh.":"Showing last known data. Host offline."):undefined}
    disabled={!online} onClick={refresh}>
    {stale?<CircleAlert size={14}/>:<RefreshCw size={14}/>}
  </button>;
  return <div className="inspector-content">
    {error&&<p role="alert" className="error">{error}</p>}
    {selected?<><div className="inspector-toolbar">{!tab&&<button className="icon-button" aria-label="Back to files" onClick={()=>go(directory)}><ChevronLeft size={17}/></button>}<strong title={selected}>{selected.split("/").at(-1)}{tab&&selected.includes("/")&&<small className="meta">{" "+parent(selected)}</small>}</strong>{tab?.actions}
      {entry&&write&&writable(entry)&&<FileActionMenu label="File actions" disabled={!canWrite} choices={fileChoices(scope,write,entry)} pick={action=>setTarget({directory,write,entry,action})}><MoreHorizontal size={16}/></FileActionMenu>}
      {refreshButton}</div>
      {!tab&&<p className="meta path-label">{selected}</p>}
      {!data&&content.isLoading&&<p className="meta">Reading…</p>}{!data&&content.isError&&<><p className="error">Unable to read this file. It may be restricted or changed; refresh to reload.</p>{entry?.sensitivity==="sensitive"&&reveal!==selected&&<button className="secondary" disabled={!online} onClick={()=>setReveal(selected)}>Show file contents</button>}</>}
      {data&&(data.isBinary||/\.pdf$/i.test(selected)?<BinaryFile host={host} scope={scope} path={selected} sizeBytes={data.sizeBytes}/>:<>
        <TextFile host={host} scope={scope} path={selected} data={data} ask={fileView.current?ask:undefined} askTarget={tab?.askTarget}/>
        {(line>1||data.hasMore)&&<div className="inline-actions"><button className="secondary" disabled={!fileView.current||line<=1} onClick={()=>{setRevision(data.revision);setLine(Math.max(1,line-200));}}>Previous</button><button className="secondary" disabled={!fileView.current||!data.hasMore} onClick={()=>{setRevision(data.revision);setLine(data.endLine+1);}}>Next</button></div>}
      </>)}</>:<>
      <div className="inspector-toolbar"><button className="icon-button" aria-label="Parent folder" disabled={!directory} onClick={()=>go(parent(directory))}><ArrowUp size={16}/></button><strong title={directory}>{directory||"Root"}</strong>
        {write&&!query&&<><FileActionMenu label="New file or folder" disabled={!canWrite} choices={fileChoices(scope,write)} pick={action=>setTarget({directory,write,action})}><Plus size={16}/></FileActionMenu><button className="icon-button" aria-label="Upload file" disabled={!canWrite||uploading} onClick={()=>void upload()}><Upload size={15}/></button></>}
        <button className="icon-button" aria-label={includeHidden?"Hide dependencies and build output":"Show dependencies and build output"} title={includeHidden?"Hide dependencies and build output":"Show dependencies and build output"} aria-pressed={includeHidden} onClick={()=>setIncludeHidden(v=>!v)}>{includeHidden?<Eye size={15}/>:<EyeOff size={15}/>}</button>
        {refreshButton}</div>
      <div className="search-row"><Search size={14}/><input aria-label="Search files" placeholder="Search files" value={search} maxLength={200} onChange={e=>setSearch(e.target.value)}/><select aria-label="Search mode" value={mode} onChange={e=>setMode(e.target.value as "name"|"content")}><option value="name">Name</option><option value="content">Text</option></select></div>
      {query?<>{!searchView.data&&results.isLoading&&<p className="meta">Searching…</p>}{!searchView.data&&results.isError&&<p className="error">Search unavailable.</p>}
        {searchView.data?.matches.map((match,i)=><button className="completion-row" key={match.path+":"+i} onClick={()=>open(match.path,Math.max(1,(match.lineNumber??1)-5))}><File size={14}/><span><strong>{match.path}{match.lineNumber?":"+match.lineNumber:""}</strong>{match.snippet&&<small>{match.snippet}</small>}</span></button>)}
        {searchView.data?.matches.length===0&&<p className="meta">No matches</p>}{searchView.data?.truncated&&<p className="meta">Refine search for more results.</p>}</>:<>
        {!directoryView.data&&list.isLoading&&<p className="meta">Loading files…</p>}{!directoryView.data&&list.isError&&<p className="error">Unable to load this folder.</p>}
        <div className="inspector-file-list">{directoryView.data?.entries.map(item=><div className="file-entry-row" key={item.path}><button className="folder-row" onClick={()=>item.kind==="dir"?go(item.path):open(item.path)}>{item.kind==="dir"?<Folder size={15}/>:<File size={15}/>}<span title={item.path}>{item.name}</span>{item.sensitivity==="sensitive"&&<small>Restricted</small>}</button>{write&&writable(item)&&<FileActionMenu label={"Actions for "+item.name} disabled={!canWrite} choices={fileChoices(scope,write,item)} pick={action=>setTarget({directory,write,entry:item,action})}><MoreHorizontal size={14}/></FileActionMenu>}</div>)}</div>
        {directoryView.data?.entries.length===0&&<p className="meta">Empty folder</p>}
      </>}
    </>}
    {target&&<FileMutationDialog host={host} scope={scope} target={target} canWrite={targetWritable} close={()=>setTarget(null)} changed={changed}/>}
  </div>;
}
