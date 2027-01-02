import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Plus, MoreHorizontal } from "lucide-react";
import { unwrap, type HostStatus } from "../shared/bridge";
import { ContextPane } from "./ContextPane";
import { FileExplorer } from "./FileExplorer";
import { ProjectPages } from "./PagesView";
import { ProjectInspector } from "./ProjectInspector";
import { ProjectSettings } from "./ProjectDialogs";
import { hostKey, ScopedThreads, type ReadMarkers } from "./Navigation";
import type { PageLocation, ProjectSummary } from "@nexus/client/types";
import type {ThreadRowAction} from "./ThreadSettings";

const tabs=[["threads","Threads"],["issues","Issues"],["pulls","PRs"],["files","Files"],["context","Context"],["worktrees","Worktrees"]] as const;
export function ProjectView({host,projectId,reads,openFile,openPage,openThread,threadAction,create,removed}:{host:HostStatus;projectId:string;reads:ReadMarkers;openFile:(rootId:string,path:string,line:number)=>void;openPage:(page:PageLocation)=>void;openThread:(id:string,draft?:string)=>void;threadAction:(id:string,action:ThreadRowAction)=>void;create:(project:ProjectSummary)=>void;removed:()=>void}){
  const prefix=hostKey(host),online=host.state==="connected";
  const projects=useQuery({queryKey:[...prefix,"projects"],enabled:online,queryFn:()=>window.nexus.call(host.serverId,"listProjects").then(unwrap)});
  const retain=!projects.error||projects.error instanceof Error&&"kind" in projects.error&&projects.error.kind==="network";
  const project=retain?projects.data?.projects.find(p=>p.id===projectId):undefined;
  const targets=useQuery({queryKey:[...prefix,"worktrees",projectId],queryFn:()=>window.nexus.call(host.serverId,"listProjectWorktrees",projectId).then(unwrap),enabled:online&&!!project,refetchInterval:30000});
  const [tab,setTab]=useState<typeof tabs[number][0]>("threads");
  const [filesView,setFilesView]=useState<"files"|"pages">("files"),showPages=tab==="files"&&filesView==="pages";
  const [root,setRoot]=useState<string|null>(null);
  const [query,setQuery]=useState("");
  const [archived,setArchived]=useState(false);
  const [editing,setEditing]=useState(false);
  const roots=targets.data?.roots??project?.roots??[];
  const rootId=root??roots.find(r=>r.isPrimary)?.rootId??"";
  const selected=roots.find(r=>r.rootId===rootId);
  const branch=targets.data?.worktrees.find(w=>w.rootId===rootId)?.branch??(selected?.isPrimary?project?.gitBranch:null);
  if(!project&&projects.isLoading)return <div className="settings-content"><p className="meta">Loading project…</p></div>;
  if(!project)return <div className="settings-content"><h1>Project unavailable</h1><p className="meta">The registration may have changed or the host could not be reached.</p><button className="secondary" onClick={()=>void projects.refetch()}>Retry</button></div>;
  return <div className="project-workspace"><fieldset className="stable-controls" disabled={!online||projects.isError||targets.isError}>
    <header className="workspace-header"><div><div style={{display:"flex",alignItems:"center",gap:8,minWidth:0}}><h1>{project.name}</h1>{branch&&<span className="ui-badge"><span className="ui-mono-plain" style={{color:"inherit"}}>{branch}</span></span>}</div><p className="meta" title={project.path??undefined} style={{display:"flex",alignItems:"center",gap:6,marginTop:5}}><span>{host.name}{!online?" · Offline · last known":projects.isError||targets.isError?" · Unconfirmed":""}</span>{project.path&&<span className="ui-mono">{project.path.split("/").filter(Boolean).slice(-2).join("/")}</span>}</p></div><div className="inline-actions"><button className="primary" onClick={()=>create(project)}><Plus size={15}/> New thread</button><button className="icon-button" aria-label="Project settings" onClick={()=>setEditing(true)}><MoreHorizontal size={18}/></button></div></header>
    <div className="workspace-tabs" role="tablist" aria-label="Project sections">{tabs.filter(([id])=>id!=="files"||host.info?.capabilities.files).map(([id,label])=><button key={id} role="tab" aria-selected={tab===id} onClick={()=>setTab(id)}>{label}</button>)}</div>
    <div className="workspace-body">
      {tab==="files"&&<div className="ui-segmented project-files-view" role="group" aria-label="Files view">{([["files","Files"],["pages","Pages"]] as const).map(([id,label])=><button key={id} aria-pressed={filesView===id} onClick={()=>setFilesView(id)}>{label}</button>)}</div>}
      {(tab==="files"&&!showPages||tab==="context")&&<label className="field project-root-picker">Worktree / root<select aria-label="Project root" value={rootId} disabled={targets.isError||!roots.length} onChange={e=>setRoot(e.target.value)}>{!selected&&<option value={rootId}>Choose available root</option>}{roots.map(r=><option key={r.rootId} value={r.rootId}>{r.label}{r.isPrimary?" (Primary)":""}{r.access==="read_only"?" · Read only":""}</option>)}</select></label>}
      {tab==="threads"?<><div className="project-thread-toolbar"><input aria-label="Search project threads" placeholder="Search project threads" value={query} onChange={e=>setQuery(e.target.value)}/><div className="ui-segmented"><button aria-pressed={!archived} onClick={()=>setArchived(false)}>Active</button><button aria-pressed={archived} onClick={()=>setArchived(true)}>Archived</button></div></div><div className="ui-card" style={{padding:"4px 6px"}}><ScopedThreads host={host} filter={{projectId,archived,q:query.trim().slice(0,200)}} reads={reads} choose={(id,action)=>action?threadAction(id,action):openThread(id)}/></div></>:tab==="issues"||tab==="pulls"||tab==="worktrees"?<ProjectInspector key={tab+":"+projectId} host={host} projectId={projectId} projectName={project.name} tab={tab} openThread={openThread}/> :showPages?<ProjectPages host={host} projectId={projectId} open={openPage}/>:targets.isError&&!targets.data?<p className="error">Project roots unavailable. <button onClick={()=>void targets.refetch()}>Retry</button></p>:!selected?<p className="meta">Choose an available root.</p>:tab==="files"?<FileExplorer key={rootId} host={host} scope={{kind:"project",projectId,rootId}} openFile={(path,line)=>openFile(rootId,path,line)}/>:<ContextPane key={rootId} host={host} scope={{kind:"repository",projectId,rootId}}/>}
    </div>
    {editing&&<ProjectSettings host={host} projectId={projectId} close={()=>setEditing(false)} removed={removed}/>}
  </fieldset></div>;
}
