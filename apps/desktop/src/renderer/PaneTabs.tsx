import {useEffect,useRef,useState} from "react";
import {useQuery,useQueryClient} from "@tanstack/react-query";
import type {ConversationSnapshot,NavigationConversation,ProjectSummary} from "@nexus/client/types";
import {ChevronsUpDown,Columns2,FileText,File as FileIcon,Folder,X} from "lucide-react";
import {unwrap,type HostStatus} from "../shared/bridge";
import {AnchoredPanel} from "./AnchoredPanel";
import {hostKey,sameHost,threadLabel} from "./Navigation";
import {isUnread,type ReadMarkers} from "./readMarkers";
import {threadKey,useThreadSnapshot} from "./useThreadSync";
import type {PaneId,TabTarget,WorkspacePane,WorkspaceTab} from "./workspaceLayout";

const DRAG="application/x-nexus-tab";
export type TabContext={hosts:HostStatus[];activityRows:(host:HostStatus|undefined)=>NavigationConversation[];reads:ReadMarkers;all:WorkspaceTab[]};
const offline=(target:{serverId:string;deviceId:string}):HostStatus=>({...target,origin:"",name:"",state:"offline"});

/** Restored tabs have no cached snapshot yet, so the title is read on demand. */
function ThreadTabLabel({host,target,rows,reads}:{host:HostStatus|undefined;target:Extract<TabTarget,{kind:"thread"}>;rows:NavigationConversation[];reads:ReadMarkers}){
  const snapshot=useThreadSnapshot(host??offline(target),target.threadId,false);
  const nav=rows.find(r=>r.conversationId===target.threadId);
  const conversation=snapshot.data?.conversation;
  const title=conversation?.title||(nav?threadLabel(nav):conversation?conversation.firstUserMessagePreview||"New thread":"Thread");
  const state=nav?.activityBucket==="needs_attention"?"attention":nav?.activityBucket==="running"?"running":nav&&host&&isUnread(host,nav,reads)?"unread":"";
  return <><span className={"thread-dot "+state} aria-hidden="true"/><span className="pane-tab-label" title={title}>{title}</span></>;
}

/** Follows the title the open viewer loads; the folder name stands in until then. */
function PageTabLabel({target}:{target:Extract<TabTarget,{kind:"page"}>}){
  const {data}=useQuery({queryKey:[...hostKey(target),"pages","content",target.projectId,target.rootId,target.path],enabled:false,
    queryFn:()=>window.nexus.call(target.serverId,"readPage",{projectId:target.projectId,rootId:target.rootId,path:target.path}).then(unwrap)});
  return <><FileText size={13}/><span className="pane-tab-label" title={target.path}>{data?.title??target.path.split("/").at(-2)??target.path}</span></>;
}

function shortHostLabel(host:HostStatus,allHosts:HostStatus[]){
  const name=host.name.trim();
  const first=name.slice(0,1).toUpperCase();
  const collides=allHosts.some(h=>h.serverId!==host.serverId&&h.name.trim().slice(0,1).toUpperCase()===first);
  return collides?name.slice(0,2):first;
}

/** When several hosts are registered, every tab names its host so two side by side stay apart. */
export function TabLabel({tab,context}:{tab:WorkspaceTab;context:TabContext}){
  const host=context.hosts.length>1?context.hosts.find(h=>sameHost(tab.target,h)):undefined;
  return <><TabTitle tab={tab} context={context}/>{host&&<small className="pane-tab-host" title={"Host: "+host.name} data-short={shortHostLabel(host,context.hosts)}><span className="pane-tab-host-full">{host.name}</span></small>}</>;
}

function TabTitle({tab,context}:{tab:WorkspaceTab;context:TabContext}){
  const qc=useQueryClient();
  const target=tab.target;
  const host=context.hosts.find(h=>sameHost(target,h));
  if(target.kind==="project"){
    const projects=qc.getQueryData<{projects:ProjectSummary[]}>([...hostKey(target),"projects"]);
    return <><Folder size={13}/><span className="pane-tab-label">{projects?.projects.find(p=>p.id===target.projectId)?.name??target.projectId}</span></>;
  }
  if(target.kind==="page")return <PageTabLabel target={target}/>;
  if(target.kind==="file"){
    const name=target.path.split("/").at(-1);
    // Two open files with one name are told apart by folder, else by where they were opened from.
    const others=context.all.flatMap(t=>t.id!==tab.id&&t.target.kind==="file"&&t.target.path.split("/").at(-1)===name?[t.target]:[]);
    const hint=!others.length?"":others.some(o=>o.path!==target.path)?target.path.slice(0,-(name?.length??0)-1)||"root":
      target.scope.kind==="project"?"Project":qc.getQueryData<ConversationSnapshot>([...threadKey(host??offline(target),target.scope.threadId),"snapshot"])?.conversation.title??"Thread";
    return <><FileIcon size={13}/><span className="pane-tab-label" title={target.path}>{name}{hint&&<small> · {hint}</small>}</span></>;
  }
  return <ThreadTabLabel host={host} target={target} rows={context.activityRows(host)} reads={context.reads}/>;
}

/** A tab scrolled mostly out of sight must not leave a nameless close button behind. */
function hideClippedClose(node:HTMLButtonElement|null){
  if(!node)return;
  const observer=new IntersectionObserver(([entry])=>node.parentElement?.toggleAttribute("data-clipped",entry!.intersectionRatio<.5),{root:node.closest(".pane-tabs"),threshold:[0,.5,1]});
  observer.observe(node);
  return ()=>observer.disconnect();
}

export function PaneTabBar({pane,isSplit,current,canSplit,context,select,close,toOtherPane,drop}:{
  pane:WorkspacePane;isSplit:boolean;current:WorkspaceTab|null;canSplit:boolean;context:TabContext;
  select:(tabId:string)=>void;close:(tab:WorkspaceTab)=>void;toOtherPane:(tabId:string)=>void;
  drop:(from:PaneId,tabId:string,before:string|null)=>void;
}){
  const strip=useRef<HTMLDivElement>(null);
  const [overflowing,setOverflowing]=useState(false),[menu,setMenu]=useState(false),[marker,setMarker]=useState<string|null|undefined>(undefined);
  const [fade,setFade]=useState<{left:boolean;right:boolean}>({left:false,right:false});
  useEffect(()=>{
    const node=strip.current;if(!node)return;
    const measure=()=>{
      setOverflowing(node.scrollWidth>node.clientWidth+1);
      setFade({left:node.scrollLeft>1,right:node.scrollLeft+node.clientWidth<node.scrollWidth-1});
    };
    const observer=new ResizeObserver(measure);observer.observe(node);
    for(const child of node.children)observer.observe(child);
    node.addEventListener("scroll",measure,{passive:true});
    measure();return()=>{observer.disconnect();node.removeEventListener("scroll",measure);};
  },[pane.tabs.length]);
  useEffect(()=>{if(!overflowing)setMenu(false);},[overflowing]);
  useEffect(()=>{
    const node=strip.current;
    if(!node||!current)return;
    const activeEl=node.querySelector<HTMLElement>(`[data-tab="${CSS.escape(current.id)}"]`);
    if(!activeEl)return;
    const stripRect=node.getBoundingClientRect();
    const tabRect=activeEl.getBoundingClientRect();
    if(tabRect.left<stripRect.left)node.scrollLeft-=stripRect.left-tabRect.left+6;
    else if(tabRect.right>stripRect.right)node.scrollLeft+=tabRect.right-stripRect.right+6;
  },[current?.id,pane.tabs.length]);
  /** The tab the dragged one would land before; null is the end of the strip. */
  const target=(event:React.DragEvent)=>{
    const tabs=[...strip.current!.querySelectorAll<HTMLElement>("[data-tab]")];
    return tabs.find(node=>{const box=node.getBoundingClientRect();return event.clientX<box.left+box.width/2;})?.dataset.tab??null;
  };
  return <div className={"pane-tab-bar"+(marker===null?" drop-end":"")} role="tablist" aria-label={isSplit?(pane.id==="primary"?"Left tabs":"Right tabs"):"Open tabs"}
    onDragOver={e=>{if(e.dataTransfer.types.includes(DRAG)){e.preventDefault();e.dataTransfer.dropEffect="move";setMarker(target(e));}}}
    onDragLeave={e=>{if(!(e.relatedTarget instanceof Node)||!e.currentTarget.contains(e.relatedTarget))setMarker(undefined);}}
    onDrop={e=>{
      const raw=e.dataTransfer.getData(DRAG);setMarker(undefined);if(!raw)return;
      e.preventDefault();const [from,tabId]=JSON.parse(raw) as [PaneId,string];drop(from,tabId,target(e));
    }}>
    <div className="pane-tabs" ref={strip} data-scroll-left={fade.left||undefined} data-scroll-right={fade.right||undefined}>
      {pane.tabs.map(tab=>{
        const active=tab.id===current?.id,labelId="pane-tab-"+pane.id+"-"+tab.id;
        return <div key={tab.id} data-tab={tab.id} draggable className={"pane-tab "+(active?"active":"")+(marker===tab.id?" drop-before":"")} role="presentation"
          onDragStart={e=>{e.dataTransfer.setData(DRAG,JSON.stringify([pane.id,tab.id]));e.dataTransfer.effectAllowed="move";}}
          onDragEnd={()=>setMarker(undefined)}
          onAuxClick={e=>{if(e.button===1){e.preventDefault();close(tab);}}}>
          <button className="pane-tab-select" ref={hideClippedClose} id={labelId} role="tab" aria-selected={active} onClick={()=>select(tab.id)}><TabLabel tab={tab} context={context}/></button>
          <button className="icon-button pane-tab-close" aria-label="Close tab" aria-describedby={labelId} onClick={e=>{e.stopPropagation();close(tab);}}><X size={12}/></button>
        </div>;
      })}
    </div>
    <div className={"pane-tab-actions"+(overflowing?" is-overflowing":"")}>
      {overflowing&&<div className="popover-anchor"><button className="icon-button" title="All tabs" aria-label="All tabs" aria-expanded={menu} onClick={()=>setMenu(v=>!v)}><ChevronsUpDown size={14}/></button>
        {menu&&<AnchoredPanel label="All tabs" className="action-menu tab-menu" close={()=>setMenu(false)}>{pane.tabs.map(tab=><button key={tab.id} aria-current={tab.id===current?.id?"page":undefined} onClick={()=>{setMenu(false);select(tab.id);}}><TabLabel tab={tab} context={context}/></button>)}</AnchoredPanel>}
      </div>}
      {current&&<button className="icon-button" title={isSplit?"Move tab to other pane":"Open tab in split pane"} aria-label={isSplit?"Move tab to other pane":"Open tab in split pane"} disabled={!isSplit&&!canSplit} onClick={()=>toOtherPane(current.id)}><Columns2 size={14}/></button>}
    </div>
  </div>;
}
