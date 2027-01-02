import {useEffect,useMemo,useState} from "react";
import {useQueries,useQuery,useQueryClient} from "@tanstack/react-query";
import {ArrowUp,ChevronRight,FileText,Folder,FolderCog,Plus,RefreshCw,Search,Trash2,X} from "lucide-react";
import {buildPageDocument} from "@nexus/client/htmlPreview";
import {groupPages,pageKey,resolvePageHref,PAGES_PER_GROUP,type PageGroup,type PageRow} from "@nexus/client/pages";
import {formatListTime} from "@nexus/client/time";
import type {PageLocation} from "@nexus/client/types";
import {unwrap,type HostStatus} from "../shared/bridge";
import {Modal} from "./Modal";
import {hostKey,sameHost} from "./Navigation";

export type HostPage={serverId:string;deviceId:string}&PageLocation;
export const supportsPages=(host:HostStatus|undefined)=>host?.info?.capabilities.pages===true;
const pagesKey=(host:HostStatus)=>[...hostKey(host),"pages"];
const hostPage=(host:HostStatus,{projectId,rootId,path}:PageLocation):HostPage=>({serverId:host.serverId,deviceId:host.deviceId,projectId,rootId,path});
const pageTime=(mtimeMs:number)=>formatListTime(new Date(mtimeMs).toISOString());
const EMPTY="Add a folder with HTML, such as reports or mockups written by AI, to open its pages here.";

/** One poll per host, shared by the navigator, the viewer and the command palette. */
export function usePages(hosts:HostStatus[],poll=true){
  return useQueries({queries:hosts.map(host=>({
    queryKey:[...pagesKey(host),"all"],enabled:host.state==="connected"&&supportsPages(host),retry:false,
    refetchInterval:poll?30000:false as const,
    queryFn:()=>window.nexus.call(host.serverId,"listPages").then(unwrap)
  }))});
}

function PageGroupList({group,host,hostName,selected,open,manage}:{
  group:PageGroup;host:HostStatus;hostName?:string;selected?:HostPage|null;open:(page:PageRow)=>void;manage:()=>void;
}){
  const [all,setAll]=useState(false);
  const current=selected&&sameHost(selected,host)?pageKey(selected):"";
  const shown=all?group.pages:group.pages.slice(0,PAGES_PER_GROUP),more=group.pages.length-shown.length;
  return <section className="pages-group" aria-label={group.projectName}>
    <div className="pages-group-title"><h3 className="nav-heading">{group.projectName}{hostName&&<small> · {hostName}</small>}</h3><button className="icon-button" aria-label={"Page folders for "+group.projectName} title="Page folders…" onClick={manage}><FolderCog size={14}/></button></div>
    <div className="nav-list">
      {shown.map(page=><button key={pageKey(page)} className="nav-button" aria-current={pageKey(page)===current?"page":undefined} title={page.path} onClick={()=>open(page)}><span className="nav-label">{page.title}</span><small>{pageTime(page.mtimeMs)}</small></button>)}
      {group.emptyFolders.map(folder=><p key={folder.rootId+":"+folder.path} className="empty-small">{folder.name} · {folder.available?"No index.html":"Folder not found"}</p>)}
      {more>0&&<button className="nav-button pages-more" onClick={()=>setAll(true)}>{more} more</button>}
    </div>
  </section>;
}

export function PagesNavigator({hosts,selected,open}:{hosts:HostStatus[];selected:HostPage|null;open:(page:HostPage)=>void}){
  const queries=usePages(hosts);
  const [query,setQuery]=useState("");
  const [folders,setFolders]=useState<{host?:HostStatus;projectId?:string}|null>(null);
  const groups=hosts.flatMap((host,i)=>groupPages(queries[i]?.data?.projects??[],query).map(group=>({host,group}))).sort((a,b)=>b.group.latestMs-a.group.latestMs);
  const usable=hosts.filter(host=>host.state==="connected"&&supportsPages(host));
  const empty=!groups.length&&!!usable.length&&!queries.some(q=>q.isLoading||q.isError);
  return <>
    <div className="sidebar-global pages-search">
      <div className="sidebar-search"><Search size={14}/><input className="search" aria-label="Search pages" placeholder="Search" value={query} onChange={e=>setQuery(e.target.value)} onKeyDown={e=>{if(e.key==="Escape"&&query){e.preventDefault();setQuery("");}}}/>{query&&<button className="icon-button" aria-label="Clear search" onClick={()=>setQuery("")}><X size={13}/></button>}</div>
      <button className="icon-button" aria-label="Add page folder" title="Add folder…" disabled={!usable.length} onClick={()=>setFolders({})}><Plus size={16}/></button>
    </div>
    <div className="sidebar-scroll">
      {groups.map(({host,group})=><PageGroupList key={host.serverId+":"+group.projectId} group={group} host={host} hostName={hosts.length>1?host.name:undefined} selected={selected}
        open={page=>open(hostPage(host,page))} manage={()=>setFolders({host,projectId:group.projectId})}/>)}
      {hosts.map((host,i)=>{
        const q=queries[i],problem=host.state!=="connected"||q?.isError?"Can't connect":!supportsPages(host)?"Update this host to use Pages":"";
        return problem?<div key={host.serverId} className="pages-problem"><p className="empty-small">{host.name} · {problem}</p>{q?.isError&&<button className="text-button" onClick={()=>void q.refetch()}>Retry</button>}</div>:null;
      })}
      {queries.some(q=>q.isLoading)&&<p className="empty-small">Loading pages…</p>}
      {empty&&(query.trim()?<p className="empty-small">No matching pages</p>:<div className="pages-empty"><p className="meta">{EMPTY}</p><button className="secondary" onClick={()=>setFolders({})}>Add folder…</button></div>)}
    </div>
    {folders&&<PageFoldersDialog hosts={usable} host={folders.host} projectId={folders.projectId} close={()=>setFolders(null)}/>}
  </>;
}

/** The Pages area's main pane: the chosen page, or a prompt the first time. */
export function PagesView({hosts,selected,open,picker}:{hosts:HostStatus[];selected:HostPage|null;open:(page:HostPage)=>void;picker:boolean}){
  const host=hosts.find(h=>sameHost(selected,h));
  const queries=usePages(hosts);
  const rows=picker?hosts.flatMap((h,i)=>groupPages(queries[i]?.data?.projects??[]).flatMap(group=>group.pages.map(page=>({page:hostPage(h,page),label:group.projectName+" · "+page.title})))):[];
  const choice=picker&&rows.length>0&&<select aria-label="Page" value={selected?JSON.stringify(selected):""} onChange={e=>open(JSON.parse(e.target.value) as HostPage)}>
    {(!selected||!rows.some(row=>JSON.stringify(row.page)===JSON.stringify(selected)))&&<option value={selected?JSON.stringify(selected):""}>Choose a page</option>}
    {rows.map(row=><option key={JSON.stringify(row.page)} value={JSON.stringify(row.page)}>{row.label}</option>)}
  </select>;
  if(!selected||!host)return <div className="page-view"><div className="pane-empty"><FileText size={26}/><p>Select a page.</p>{choice}</div></div>;
  return <PageViewer key={JSON.stringify(selected)} host={host} page={selected} choice={choice} openPage={location=>open(hostPage(host,location))}/>;
}

type Mode="fit"|"phone"|"source";
/** Renders a page with scripts and requests disabled. Clicked links are handled by the app, never by the frame. */
export function PageViewer({host,page,choice,openPage}:{host:HostStatus;page:PageLocation;choice?:React.ReactNode;openPage:(page:PageLocation)=>void}){
  const [mode,setMode]=useState<Mode>("fit");
  const [viewerId]=useState(()=>crypto.randomUUID()),[linkError,setLinkError]=useState("");
  const online=host.state==="connected",supported=supportsPages(host);
  const content=useQuery({queryKey:[...pagesKey(host),"content",page.projectId,page.rootId,page.path],enabled:online&&supported,retry:false,
    queryFn:()=>window.nexus.call(host.serverId,"readPage",{projectId:page.projectId,rootId:page.rootId,path:page.path}).then(unwrap)});
  const data=content.data;
  const srcDoc=useMemo(()=>data?buildPageDocument(data.html,viewerId,"about:srcdoc"):"",[data?.html,viewerId]);
  useEffect(()=>window.nexus.onPageLink(link=>{
    if(link.viewerId!==viewerId)return;
    setLinkError("");
    void(async()=>{
      // Only relative links depend on where the site root is.
      const folders=link.href.startsWith("nexus:")?[]:unwrap(await window.nexus.call(host.serverId,"listProjectPages",page.projectId)).folders;
      const target=resolvePageHref(link.href,page,folders);
      if(target)openPage(target);else setLinkError("This link cannot be opened in Pages.");
    })().catch(()=>setLinkError("Unable to open this link."));
  }),[viewerId,host.serverId,page,openPage]);
  const notes=data?[data.hasScripts?"Scripts are not run":"",data.missingAssets?data.missingAssets+(data.missingAssets===1?" file":" files")+" could not be loaded":"",data.externalAssets?"External content is not loaded":""].filter(Boolean):[];
  const code=content.error&&"code" in content.error?content.error.code:undefined;
  return <div className="page-viewer">
    <header className="page-viewer-bar">
      <div className="page-viewer-title"><h1 title={page.path}>{data?.title??page.path.split("/").at(-2)??page.path}</h1><p className="meta" title={page.path}>{data?[data.projectName,pageTime(data.mtimeMs),...notes].join(" · "):host.name}</p></div>
      {choice}
      <div className="ui-segmented" role="group" aria-label="Page view">{([["fit","Fit"],["phone","390px"],["source","Source"]] as const).map(([id,label])=><button key={id} aria-pressed={mode===id} onClick={()=>setMode(id)}>{label}</button>)}</div>
      <button className="icon-button" aria-label="Reload page" title="Reload page" disabled={!online||content.isFetching} onClick={()=>void content.refetch()}><RefreshCw size={15}/></button>
    </header>
    {content.isError&&data&&<p className="error page-viewer-note" role="alert">Could not reload this page.</p>}
    {linkError&&<p className="error page-viewer-note" role="alert">{linkError}</p>}
    {!data?<div className="pane-empty">{!online?<p>Can't connect to {host.name}.</p>:!supported?<p>Update this host to use Pages.</p>:content.isError?<>
      <p>{code==="page_not_found"||code==="not_found"?"This page is gone, or its folder is not added to Pages.":code==="file_too_large"?"This page is too large to show.":"Unable to open this page."}</p><button className="secondary" onClick={()=>void content.refetch()}>Retry</button></>:<p>Loading page…</p>}</div>:
    mode==="source"?<pre className="page-viewer-source" tabIndex={0}><code>{data.source}</code></pre>:
    <div className={"page-viewer-stage is-"+mode}><iframe title={data.title} sandbox="allow-popups" referrerPolicy="no-referrer" srcDoc={srcDoc}/></div>}
  </div>;
}

/** Project › Files › Pages. */
export function ProjectPages({host,projectId,open}:{host:HostStatus;projectId:string;open:(page:PageLocation)=>void}){
  const [query,setQuery]=useState(""),[managing,setManaging]=useState(false);
  const pages=useQuery({queryKey:[...pagesKey(host),"project",projectId],enabled:host.state==="connected"&&supportsPages(host),retry:false,refetchInterval:30000,
    queryFn:()=>window.nexus.call(host.serverId,"listProjectPages",projectId).then(unwrap)});
  const group=groupPages(pages.data?[pages.data]:[],query)[0];
  if(!supportsPages(host))return <p className="meta">Update this host to use Pages.</p>;
  return <div className="project-pages">
    <div className="project-thread-toolbar"><input aria-label="Search pages" placeholder="Search pages" value={query} onChange={e=>setQuery(e.target.value)}/><button className="secondary" onClick={()=>setManaging(true)}>Page folders…</button></div>
    {pages.isLoading?<p className="meta">Loading pages…</p>:pages.isError&&!pages.data?<p className="error">Pages unavailable. <button onClick={()=>void pages.refetch()}>Retry</button></p>:
    group?<div className="ui-card pages-card"><div className="nav-list">
      {group.pages.map(page=><button key={pageKey(page)} className="nav-button" title={page.path} onClick={()=>open(page)}><FileText size={14}/><span className="nav-label">{page.title}<small> · {page.path}</small></span><small>{pageTime(page.mtimeMs)}</small></button>)}
      {group.emptyFolders.map(folder=><p key={folder.rootId+":"+folder.path} className="empty-small">{folder.name} · {folder.available?"No index.html":"Folder not found"}</p>)}
    </div></div>:query.trim()?<p className="meta">No matching pages</p>:<div className="pages-empty"><p className="meta">{EMPTY}</p><button className="secondary" onClick={()=>setManaging(true)}>Add folder…</button></div>}
    {managing&&<PageFoldersDialog hosts={[host]} host={host} projectId={projectId} close={()=>setManaging(false)}/>}
  </div>;
}

/** Registers folders of one Project, or removes them from Pages. Files are never changed. */
function PageFoldersDialog({hosts,host:initialHost,projectId:initialProject,close}:{hosts:HostStatus[];host?:HostStatus;projectId?:string;close:()=>void}){
  const qc=useQueryClient();
  const [serverId,setServerId]=useState(initialHost?.serverId??hosts[0]?.serverId??"");
  const host=hosts.find(h=>h.serverId===serverId)??initialHost??hosts[0];
  const [projectId,setProjectId]=useState(initialProject??"");
  const [rootChoice,setRoot]=useState(""),[path,setPath]=useState("");
  const [busy,setBusy]=useState(false),[error,setError]=useState("");
  const enabled=!!host&&host.state==="connected",prefix=host?hostKey(host):[];
  const projects=useQuery({queryKey:[...prefix,"projects"],enabled,queryFn:()=>window.nexus.call(host!.serverId,"listProjects").then(unwrap)});
  const project=projects.data?.projects.find(p=>p.id===projectId);
  const roots=project?.roots??[],rootId=roots.some(r=>r.rootId===rootChoice)?rootChoice:roots.find(r=>r.isPrimary)?.rootId??roots[0]?.rootId??"";
  const registered=useQuery({queryKey:[...prefix,"pages","project",projectId],enabled:enabled&&!!projectId,retry:false,queryFn:()=>window.nexus.call(host!.serverId,"listProjectPages",projectId).then(unwrap)});
  // Build output is hidden in Files but is a common place for pages.
  const listing=useQuery({queryKey:[...prefix,"page-folder-browser",projectId,rootId,path],enabled:enabled&&!!projectId&&!!rootId,retry:false,
    queryFn:()=>window.nexus.call(host!.serverId,"listWorkspaceFiles",{kind:"project",projectId,rootId},path,true).then(unwrap)});
  useEffect(()=>{setPath("");setError("");},[serverId,projectId,rootId]);
  const change=async(action:()=>Promise<unknown>)=>{
    if(busy)return;
    setBusy(true);setError("");
    try{await action();}catch(e){setError((e as Error).message);}
    finally{await qc.invalidateQueries({queryKey:[...prefix,"pages"]});setBusy(false);}
  };
  const folders=registered.data?.folders??[],added=folders.some(f=>f.rootId===rootId&&f.path===path);
  const entries=(listing.data?.entries??[]).filter(entry=>entry.kind==="dir"&&entry.sensitivity==="ordinary"&&entry.name!=="node_modules");
  const hasPage=listing.data?.entries.some(entry=>entry.name==="index.html");
  return <Modal title={project&&initialProject?"Page folders · "+project.name:"Add page folder"} close={close} busy={busy}>
    {!initialProject&&<>
      {hosts.length>1&&<label className="field">Host<select value={host?.serverId} onChange={e=>{setServerId(e.target.value);setProjectId("");}}>{hosts.map(h=><option key={h.serverId} value={h.serverId}>{h.name}</option>)}</select></label>}
      <label className="field">Project<select value={projectId} disabled={projects.isLoading} onChange={e=>setProjectId(e.target.value)}><option value="">Choose a project</option>{(projects.data?.projects??[]).map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
      {projects.isError&&<p className="error">Projects unavailable. <button onClick={()=>void projects.refetch()}>Retry</button></p>}
    </>}
    {folders.length>0&&<div className="page-folder-list">{folders.map(folder=><div key={folder.rootId+":"+folder.path} className="page-folder-row"><Folder size={15}/><span title={folder.path}>{folder.path||"Project root"}{roots.length>1&&<small> · {roots.find(r=>r.rootId===folder.rootId)?.label??"Root not found"}</small>}</span><small>{!folder.available?"Folder not found":folder.pages.length?folder.pages.length+(folder.pages.length===1?" page":" pages")+(folder.truncated?"+":""):"No index.html"}</small>
      <button className="icon-button" aria-label={"Remove "+(folder.path||"Project root")+" from Pages"} title="Remove from Pages. Files are kept." disabled={busy} onClick={()=>void change(async()=>{unwrap(await window.nexus.call(host!.serverId,"removePageFolder",{projectId,rootId:folder.rootId,path:folder.path}));})}><Trash2 size={14}/></button></div>)}</div>}
    {projectId&&<>
      {roots.length>1&&<label className="field">Root<select value={rootId} onChange={e=>setRoot(e.target.value)}>{roots.map(r=><option key={r.rootId} value={r.rootId}>{r.label}{r.isPrimary?" (Primary)":""}</option>)}</select></label>}
      <div className="folder-picker" role="group" aria-label="Choose page folder">
        <div className="folder-location"><button className="secondary" disabled={!path} onClick={()=>setPath(path.split("/").slice(0,-1).join("/"))}><ArrowUp size={14}/> Up</button><span className="path-tail" title={path||"Project root"}><bdi dir="ltr">{path||"Project root"}</bdi></span><button className="primary" disabled={busy||added||!listing.data} onClick={()=>void change(async()=>{unwrap(await window.nexus.call(host!.serverId,"addPageFolder",{projectId,rootId,path}));})}>{added?"Added":"Add this folder"}</button></div>
        <div className="folder-list">
          {listing.isLoading&&<p className="empty-small">Loading folders…</p>}
          {listing.isError&&<p className="error">Unable to load folders. <button onClick={()=>void listing.refetch()}>Retry</button></p>}
          {hasPage&&<p className="empty-small">index.html is in this folder</p>}
          {entries.map(entry=><button key={entry.path} className="folder-row" onClick={()=>setPath(entry.path)}><Folder size={16}/><span>{entry.name}</span><ChevronRight size={14}/></button>)}
          {listing.data&&!entries.length&&<p className="empty-small">No subfolders</p>}
        </div>
      </div>
      <p className="meta">Every index.html in an added folder appears in Pages, including new ones.</p>
    </>}
    {error&&<p role="alert" className="error">{error}</p>}
    <div className="modal-actions"><button className="secondary" disabled={busy} onClick={close}>Done</button></div>
  </Modal>;
}
