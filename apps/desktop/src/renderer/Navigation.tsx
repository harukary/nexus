import { createContext, useContext, useEffect, useState } from "react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ConversationSnapshot, NavigationConversation, ProjectSummary } from "@nexus/client/types";
import { deriveProjectParents, projectTree, projectAncestors, visibleProjectTree } from "@nexus/client/projectNavigation";
import { Bot, ChevronDown, ChevronRight, Clock, Monitor, MoreHorizontal, Pencil, Pin, Plus, RefreshCw } from "lucide-react";
import { BACKEND_LABELS } from "@nexus/client/types";
import { formatListTime } from "@nexus/client/time";
import { mergeProjectOrder, sortBySavedOrder } from "@nexus/client/projectOrder";
import { BackendIcon } from "./BackendIcon";
import { ProjectIcon } from "./ProjectIcon";
import { orderHandlers, stepOrder, useHostOrder, withSaved } from "./manualOrder";
import { unwrap, type HostStatus, type NavigationFilter, type ThreadLocation } from "../shared/bridge";
import { RegisterProject, ProjectSettings } from "./ProjectDialogs";
import { threadKey } from "./useThreadSync";
import {AnchoredPanel} from "./AnchoredPanel";
import type {ThreadRowAction} from "./ThreadSettings";
import {isUnread,readKey,type ReadMarkers} from "./readMarkers";
import type {ThreadJump} from "./workspaceLayout";
export type {ReadMarkers} from "./readMarkers";

export type HostKey = Pick<HostStatus,"serverId"|"deviceId">;
export type ProjectLocation = HostKey & {projectId:string};
export const hostKey=(host:HostKey)=>["host",host.serverId,host.deviceId];
export const sameHost=(a:HostKey|undefined|null,b:HostKey)=>a?.serverId===b.serverId&&a.deviceId===b.deviceId;
export const threadLocation=(host:HostKey,threadId:string):ThreadLocation=>({serverId:host.serverId,deviceId:host.deviceId,threadId});
export const projectLocation=(host:HostKey,projectId:string):ProjectLocation=>({serverId:host.serverId,deviceId:host.deviceId,projectId});
export const threadLabel=(thread:NavigationConversation)=>thread.title||thread.firstUserMessagePreview||"New thread";
export const activityKey=(host:HostKey)=>[...hostKey(host),"activity-index"];

export function useNavigation(host:HostStatus,filter:NavigationFilter,enabled=true){
  return useInfiniteQuery({
    queryKey:[...hostKey(host),"navigation",filter],
    enabled:enabled&&host.state==="connected",
    queryFn:({pageParam})=>window.nexus.call(host.serverId,"listNavigation",{limit:30,...filter,cursor:pageParam}).then(unwrap),
    initialPageParam:undefined as string|undefined,
    getNextPageParam:page=>page.nextCursor??undefined,
    refetchInterval:enabled?30000:false
  });
}
export function navigationRows(pages: {conversations:NavigationConversation[]}[]|undefined){
  return [...new Map((pages?.flatMap(p=>p.conversations)??[]).filter(row=>!row.conversationId.startsWith("system:")).map(row=>[row.conversationId,row])).values()];
}

/** readKey() of every thread with unsent input. */
export const DraftThreads=createContext<ReadonlySet<string>>(new Set());

export type TabPlacement = "active" | "new-tab" | "split";
type ThreadChoice=(id:string,action?:ThreadRowAction,placement?:TabPlacement,jump?:ThreadJump)=>void;
function ThreadRow({host,thread,selected,inTab=false,reads,choose,order,up,down,q}:{q?:string;up?:()=>void;down?:()=>void;host:HostStatus;thread:NavigationConversation;selected:boolean;inTab?:boolean;reads:ReadMarkers;choose:ThreadChoice;order?:ReturnType<typeof orderHandlers>}){
  const [menu,setMenu]=useState(false);
  const attention=thread.activityBucket==="needs_attention",running=thread.activityBucket==="running",unread=isUnread(host,thread,reads);
  const waiting=(thread.pendingApprovalCount??0)+(thread.pendingQuestionCount??0)>0;
  const draft=useContext(DraftThreads).has(readKey(host,thread.conversationId));
  const state=[thread.botId?"Bot":"",attention?"Needs attention":running?"Running":unread?"New reply":"",draft?"Draft":""].filter(Boolean).join(", ");
  const label=threadLabel(thread);
  const updated=thread.lastMessageAt?formatListTime(thread.lastMessageAt):"";
  const backend=thread.backend?BACKEND_LABELS[thread.backend]?.full:"";
  const scheduled=(thread.scheduledTaskCount??0)>0;
  const action=(kind:ThreadRowAction)=>{setMenu(false);if(host.state==="connected")choose(thread.conversationId,kind);};
  // A search result opens at the message that matched.
  const jump=q&&thread.match?{messageId:thread.match.messageId,query:q}:undefined;
  const openWith=(placement:TabPlacement)=>{setMenu(false);choose(thread.conversationId,undefined,placement,jump);};
  return <div {...order} className={"thread-entry"+(inTab&&!selected?" in-tab":"")} onContextMenu={e=>{e.preventDefault();if(host.state==="connected")setMenu(true);}}>
    <button className={"thread-row "+(selected?"selected ":"")+(inTab&&!selected?"in-tab ":"")+(unread?"unread":"")} aria-current={selected?"page":undefined} aria-label={label} aria-description={[state,backend,updated,scheduled?"Scheduled tasks":""].filter(Boolean).join(", ")||undefined} title={[label,state,backend,updated,scheduled?"Scheduled tasks":"",inTab?"Open in tab":""].filter(Boolean).join(" · ")} onClick={e=>{setMenu(false);choose(thread.conversationId,undefined,e.metaKey||e.ctrlKey?"new-tab":"active",jump);}} onAuxClick={e=>{if(e.button===1){e.preventDefault();setMenu(false);choose(thread.conversationId,undefined,"new-tab",jump);}}}>
      <span className={"thread-dot "+(attention?"attention":running?"running":unread?"unread":"")} aria-hidden="true"/>
      <span>{label}</span>{thread.botId&&<Bot size={12}/>}{thread.pinned&&<Pin size={12}/>}{scheduled&&<Clock size={12}/>}{draft&&!unread&&!attention&&!running&&<Pencil size={12} className="thread-draft" aria-hidden="true"/>}{thread.backend&&<BackendIcon backend={thread.backend} size={12}/>}{updated&&<small className="thread-time">{updated}</small>}
    </button>
    {jump&&<button className="thread-match" tabIndex={-1} aria-label={"Open match in "+label} onClick={()=>choose(thread.conversationId,undefined,"active",jump)}><Highlighted text={thread.match!.snippet} query={jump.query}/></button>}
    <button className="icon-button thread-action" aria-label={"Thread actions for "+label} aria-expanded={menu} disabled={host.state!=="connected"} onClick={()=>setMenu(v=>!v)}><MoreHorizontal size={15}/></button>
    {menu&&host.state==="connected"&&<AnchoredPanel label={"Actions for "+label} className="action-menu" close={()=>setMenu(false)}>
      <button onClick={()=>openWith("new-tab")}>Open in new tab</button>
      <button onClick={()=>openWith("split")}>Open to the side</button>
      {up&&<button onClick={()=>{setMenu(false);up();}}>Move up</button>}
      {down&&<button onClick={()=>{setMenu(false);down();}}>Move down</button>}
      <button onClick={()=>action("rename")}>Rename</button>
      <button onClick={()=>action("pin")}>{thread.pinned?"Unpin":"Pin"}</button>
      <button disabled={running||waiting&&!thread.archivedAt} title={waiting&&!thread.archivedAt?"Answer the pending request first":undefined} onClick={()=>action("archive")}>{thread.archivedAt?"Restore":"Archive"}</button>
      {host.info?.capabilities.forks&&<button onClick={()=>action("fork")}>Fork latest history</button>}
      <button className="danger-button" disabled={running} onClick={()=>action("delete")}>Delete thread…</button>
    </AnchoredPanel>}
  </div>;
}
export function Highlighted({text,query}:{text:string;query:string}){
  const at=text.toLowerCase().indexOf(query.toLowerCase());
  return at<0||!query?<>{text}</>:<>{text.slice(0,at)}<mark>{text.slice(at,at+query.length)}</mark>{text.slice(at+query.length)}</>;
}
/** `group` enables manual ordering within one project's list. */
export function ThreadRows({host,rows,selected,openThreadIds,reads,choose,group,q}:{q?:string;host:HostStatus;rows:NavigationConversation[];selected?:string;openThreadIds?:Set<string>;reads:ReadMarkers;choose:ThreadChoice;group?:string}){
  const [order,save]=useHostOrder(host);
  const sorted=group?sortBySavedOrder(rows,order.threads[group],row=>row.conversationId):rows;
  const ids=sorted.map(row=>row.conversationId);
  const commit=(next:string[])=>save({...order,threads:{...order.threads,[group!]:withSaved(next,order.threads[group!])}});
  return <>{sorted.map(thread=><ThreadRow key={thread.conversationId} q={q} host={host} thread={thread} selected={selected===thread.conversationId} inTab={!!openThreadIds?.has(thread.conversationId)} reads={reads} choose={choose} up={group?stepOrder(ids,thread.conversationId,-1,commit):undefined} down={group?stepOrder(ids,thread.conversationId,1,commit):undefined} order={group?orderHandlers("thread:"+host.serverId+":"+group,thread.conversationId,ids,commit):undefined}/>)}</>;
}

export function ScopedThreads({host,filter,selected,openThreadIds,reads,choose,selectedRow}:{host:HostStatus;filter:NavigationFilter;selected?:string;openThreadIds?:Set<string>;reads:ReadMarkers;choose:ThreadChoice;selectedRow?:NavigationConversation}){
  const result=useNavigation(host,filter);
  const rows=navigationRows(result.data?.pages);
  if(selectedRow&&!rows.some(row=>row.conversationId===selectedRow.conversationId))rows.unshift(selectedRow);
  return <>
    <ThreadRows host={host} rows={rows} selected={selected} openThreadIds={openThreadIds} reads={reads} choose={choose} group={filter.q||filter.archived?undefined:filter.projectId??"unassigned"}/>
    {!rows.length&&result.isLoading&&<div className="empty-small">Loading threads…</div>}
    {!result.data&&result.isError&&<div className="empty-small error">Threads unavailable. <button onClick={()=>void result.refetch()}>Retry</button></div>}
    {result.isSuccess&&!result.isError&&!rows.length&&!result.hasNextPage&&<div className="empty-small">No threads</div>}
    {result.hasNextPage&&<button className="nav-button load-more" disabled={host.state!=="connected"||result.isFetchingNextPage} onClick={()=>void result.fetchNextPage()}>Load more threads</button>}
  </>;
}

function readExpanded(host:HostKey):Set<string>{
  try{const data=JSON.parse(localStorage.getItem("nexus.desktop.expanded:"+JSON.stringify([host.serverId,host.deviceId]))??"[]");return new Set(Array.isArray(data)?data.filter(x=>typeof x==="string"):[]);}catch{return new Set();}
}
export function HostSection({host,selection,projectSelection,openThreadIds,openProjectIds,select,openProject,create,query,archived,withThreads,reads,attention}:{
  attention?:NavigationConversation[];host:HostStatus;selection:ThreadLocation|null;projectSelection:ProjectLocation|null;openThreadIds?:Set<string>;openProjectIds?:Set<string>;select:(target:ThreadLocation,action?:ThreadRowAction,placement?:TabPlacement,jump?:ThreadJump)=>void;
  openProject:(target:ProjectLocation,placement?:TabPlacement)=>void;create:(host:HostStatus,project?:ProjectSummary)=>void;query:string;archived:boolean;withThreads:boolean;reads:ReadMarkers;
}){
  const qc=useQueryClient(),prefix=hostKey(host),enabled=host.state==="connected";
  const [expanded,setExpanded]=useState(()=>readExpanded(host));
  const [adding,setAdding]=useState(false);
  const [editing,setEditing]=useState<string|null>(null);
  const projects=useQuery({queryKey:[...prefix,"projects"],enabled,queryFn:()=>window.nexus.call(host.serverId,"listProjects").then(unwrap),refetchInterval:30000});
  const searching=useNavigation(host,{q:query,archived},!!query);
  const archive=useNavigation(host,{archived:true,limit:100},archived&&!query);
  // Projects are hidden only once every archived thread is known.
  const archiveRows=archived&&!query&&archive.isSuccess&&!archive.hasNextPage?navigationRows(archive.data?.pages):undefined;
  const selectedId=sameHost(selection,host)?selection!.threadId:undefined;
  const snapshot=useQuery<ConversationSnapshot>({queryKey:[...threadKey(host,selectedId??""),"snapshot"],queryFn:()=>window.nexus.call(host.serverId,"getSnapshot",selectedId!).then(unwrap),enabled:false});
  // A Bot's own chat lives in the Bots view, not in the project lists.
  const selectedRow=snapshot.data&&snapshot.data.conversation.botRole!=="home"?{...snapshot.data.conversation,project:snapshot.data.project,latestSeq:snapshot.data.latestSeq}:undefined;
  const selectedProject=sameHost(projectSelection,host)?projectSelection!.projectId:selectedRow?.project?.id;
  const registered=projects.data?.projects??[];
  const [order,saveOrder]=useHostOrder(host);
  const parents=deriveProjectParents(registered),registeredIds=new Set(registered.map(p=>p.id));
  const orderedIds=mergeProjectOrder(order.projects,[...registeredIds]).filter(id=>registeredIds.has(id));
  const tree=projectTree(orderedIds,parents);
  const parentOf=(id:string)=>parents.get(id)??null;
  const selectedGroup=selectedProject??(selectedRow?"unassigned":undefined);
  const selectedPath=selectedGroup?JSON.stringify(projectAncestors(tree,selectedGroup)):"";
  useEffect(()=>{if(selectedGroup)setExpanded(old=>new Set([...old,...projectAncestors(tree,selectedGroup)]));},[selectedId,selectedPath]);
  useEffect(()=>{try{localStorage.setItem("nexus.desktop.expanded:"+JSON.stringify([host.serverId,host.deviceId]),JSON.stringify([...expanded]));}catch{}},[expanded,host.serverId,host.deviceId]);
  const reveal=(id:string)=>setExpanded(old=>new Set([...old,...projectAncestors(tree,id)]));
  const toggle=(id:string)=>setExpanded(old=>{const next=new Set(old);next.has(id)?next.delete(id):next.add(id);return next;});
  const matches=navigationRows(searching.data?.pages);
  // A parent stays visible while any descendant has Threads.
  const filtered=query?new Set(registered.filter(p=>p.name.toLowerCase().includes(query.toLowerCase())||matches.some(t=>t.project?.id===p.id)).map(p=>p.id)):
    archiveRows?new Set(registered.filter(p=>archiveRows.some(t=>t.project?.id===p.id)).flatMap(p=>[...projectAncestors(tree,p.id)])):
    withThreads?new Set(registered.filter(p=>p.pinned||(p.activeConversationCount??p.conversationCount)>0||p.id===selectedProject).flatMap(p=>[...projectAncestors(tree,p.id)])):undefined;
  const visible=visibleProjectTree(tree,key=>expanded.has(key),filtered);
  // The filter lists projects only; search and the archive still include "No project".
  const hideLoose=withThreads&&!query&&!archived;
  const selectedProjectId=sameHost(projectSelection,host)?projectSelection!.projectId:undefined;
  const choose:ThreadChoice=(id,action,placement,jump)=>select(threadLocation(host,id),action,placement,jump);
  const nameCounts=registered.reduce((map,p)=>{map.set(p.name,(map.get(p.name)??0)+1);return map;},new Map<string,number>());
  const projectA11yName=(name:string,project?:ProjectSummary)=>{
    if(!project||(nameCounts.get(name)??0)<=1)return name;
    const parts=project.path?.split("/").filter(Boolean)??[];
    const hint=parts.length>=2?parts.slice(-2).join("/"):project.id.slice(0,8);
    return name+" ("+hint+")";
  };
  const waiting=new Map<string,number>();
  for(const row of attention??[])for(const key of row.project?projectAncestors(tree,row.project.id):["unassigned"])waiting.set(key,(waiting.get(key)??0)+1);
  const saveSiblings=(next:string[])=>saveOrder({...order,projects:[...next,...orderedIds.filter(id=>!next.includes(id))]});
  const siblingsOf=(key:string)=>orderedIds.filter(id=>parentOf(id)===parentOf(key));
  const group=(key:string,name:string,project?:ProjectSummary,depth=0)=>{
    const open=!!query||expanded.has(key);
    const groupRows=matches.filter(t=>(t.project?.id??"unassigned")===key);
    if(!project&&query&&!groupRows.length&&!name.toLowerCase().includes(query.toLowerCase()))return null;
    const row=selectedRow&&(selectedRow.project?.id??"unassigned")===key&&Boolean(selectedRow.archivedAt)===archived?selectedRow:undefined;
    const inTab=!!project&&!!openProjectIds?.has(key);
    const a11yName=projectA11yName(name,project);
    const siblings=project?siblingsOf(key):[];
    const drag=project&&!query?orderHandlers("project:"+host.serverId+":"+(parentOf(key)??""),key,siblings,saveSiblings):undefined;
    return <div className="project" key={key} style={{paddingLeft:Math.min(depth,4)*12}}>
      <div {...drag} className={"project-row "+(selectedProjectId===key?"selected":inTab?"in-tab":"")} onContextMenu={e=>{if(project&&enabled){e.preventDefault();setEditing(key);}}}>
        <button className="icon-button project-chevron" aria-label={(open?"Collapse ":"Expand ")+a11yName} aria-expanded={open} disabled={!!query} onClick={()=>toggle(key)}>{open?<ChevronDown size={14}/>:<ChevronRight size={14}/>}</button>
        <button className="project-toggle" title={project?.path??name} aria-label={name} aria-description={[project?.pinned?"Pinned":"",!open&&waiting.get(key)?waiting.get(key)+" waiting for your action":""].filter(Boolean).join(", ")||undefined} aria-current={selectedProjectId===key?"page":undefined} onClick={e=>project?openProject(projectLocation(host,project.id),e.metaKey||e.ctrlKey?"new-tab":"active"):toggle(key)} onAuxClick={e=>{if(e.button===1&&project){e.preventDefault();openProject(projectLocation(host,project.id),"new-tab");}}}><ProjectIcon host={host} project={project}/><span>{name}</span>{project?.pinned&&<Pin size={12} className="project-pin" aria-hidden="true"/>}{!open&&!!waiting.get(key)&&<small className="project-attention">Action {waiting.get(key)}</small>}</button>
        {!archived&&<button className="icon-button project-action" aria-label={"New thread in "+a11yName} disabled={!enabled} onClick={()=>create(host,project)}><Plus size={15}/></button>}
        {project&&<button className="icon-button project-action" aria-label={"Project settings for "+a11yName} disabled={!enabled} onClick={()=>setEditing(key)}><MoreHorizontal size={15}/></button>}
      </div>
      {open&&<div className="thread-list">{query?<ThreadRows q={query} host={host} rows={groupRows} reads={reads} selected={selectedId} openThreadIds={openThreadIds} choose={choose}/>:<ScopedThreads host={host} filter={project?{projectId:key,archived}:{unassigned:true,archived}} selected={selectedId} openThreadIds={openThreadIds} selectedRow={row} reads={reads} choose={choose}/>}</div>}
    </div>;
  };
  return <section className="host-section">
    <div className="host-heading"><Monitor size={14}/><strong title={host.name}>{host.name}</strong><span className={"status-dot "+host.state} title={host.state} aria-label={host.state}/>{!archived&&<button className="icon-button" aria-label={"Add project on "+host.name} disabled={!enabled} onClick={()=>setAdding(true)}><Plus size={15}/></button>}<button className="icon-button" title="Check host" onClick={async()=>{await window.nexus.checkHost(host.serverId);void qc.invalidateQueries({queryKey:["hosts"]});void qc.invalidateQueries({queryKey:prefix});}}><RefreshCw size={13}/></button></div>
    {!enabled&&!(host.state==="offline"&&host.info&&projects.data)?<div className="empty-small">{host.state==="unverified"?"Checking connection…":host.state}</div>:<>
      {!projects.data&&projects.isLoading&&<div className="empty-small">Loading projects…</div>}
      {!projects.data&&projects.isError&&<div className="empty-small error">Projects unavailable. <button onClick={()=>void projects.refetch()}>Retry</button></div>}
      {query&&searching.isLoading&&<div className="empty-small">Searching…</div>}
      {query&&!searching.data&&searching.isError&&<div className="empty-small error">Search unavailable. <button onClick={()=>void searching.refetch()}>Retry</button></div>}
      {visible.map(({key,depth})=>{const project=registered.find(p=>p.id===key)!;return group(key,project.name,project,depth);})}
      {(!archiveRows||archiveRows.some(t=>!t.project))&&!hideLoose&&group("unassigned","No project")}
      {archiveRows?.length===0&&<div className="empty-small">No archived threads</div>}
      {query&&matches.some(t=>t.project&&!registered.some(p=>p.id===t.project!.id))&&<div className="thread-list"><ThreadRows q={query} host={host} rows={matches.filter(t=>t.project&&!registered.some(p=>p.id===t.project!.id))} reads={reads} selected={selectedId} choose={choose}/></div>}
      {query&&searching.hasNextPage&&<button className="nav-button" disabled={!enabled||searching.isFetchingNextPage} onClick={()=>void searching.fetchNextPage()}>More search results</button>}
      {query&&searching.isSuccess&&!searching.hasNextPage&&!matches.length&&!visible.length&&<div className="empty-small">No matching threads or projects</div>}
    </>}
    {enabled&&adding&&<RegisterProject host={host} close={()=>setAdding(false)} registered={id=>{reveal(id);openProject(projectLocation(host,id));}}/>}
    {enabled&&editing&&<ProjectSettings host={host} projectId={editing} up={stepOrder(siblingsOf(editing),editing,-1,saveSiblings)} down={stepOrder(siblingsOf(editing),editing,1,saveSiblings)} close={()=>setEditing(null)} removed={()=>reveal("unassigned")}/>}
  </section>;
}
