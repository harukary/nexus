import {useEffect,useRef,useState} from "react";
import {useQueries} from "@tanstack/react-query";
import {Bot,Folder,MessageSquare,TerminalSquare} from "lucide-react";
import {COMMANDS,shortcutLabel,type CommandId} from "../shared/commands";
import {unwrap,type HostStatus} from "../shared/bridge";
import {Highlighted,hostKey,navigationRows,projectLocation,threadLabel,threadLocation,type ProjectLocation} from "./Navigation";
import type {ThreadJump} from "./workspaceLayout";
import type {ThreadLocation} from "../shared/bridge";

type Item={key:string;group:"Actions"|"Threads"|"Projects";label:string;detail?:string;bot?:boolean;hint?:string;run:()=>void};
const HIDDEN:ReadonlySet<CommandId>=new Set(["palette","next-tab","previous-tab"]);

export function CommandPalette({hosts,available,run,openThread,openProject,close}:{
  hosts:HostStatus[];available:(id:CommandId)=>boolean;run:(id:CommandId)=>void;close:()=>void;
  openThread:(target:ThreadLocation,jump?:ThreadJump)=>void;openProject:(target:ProjectLocation)=>void;
}){
  const dialog=useRef<HTMLDialogElement>(null),list=useRef<HTMLDivElement>(null);
  const [text,setText]=useState(""),[query,setQuery]=useState(""),[index,setIndex]=useState(0);
  useEffect(()=>{dialog.current?.showModal();return()=>dialog.current?.close();},[]);
  useEffect(()=>{const timer=setTimeout(()=>setQuery(text.trim().slice(0,200)),200);return()=>clearTimeout(timer);},[text]);
  const connected=hosts.filter(h=>h.state==="connected");
  const threads=useQueries({queries:connected.map(host=>({queryKey:[...hostKey(host),"navigation","palette",query],
    queryFn:()=>window.nexus.call(host.serverId,"listNavigation",{limit:8,...(query?{q:query}:{})}).then(unwrap)}))});
  const projects=useQueries({queries:connected.map(host=>({queryKey:[...hostKey(host),"projects"],queryFn:()=>window.nexus.call(host.serverId,"listProjects").then(unwrap)}))});
  const needle=text.trim().toLowerCase();
  const where=(host:HostStatus,project?:string)=>[connected.length>1?host.name:"",project??""].filter(Boolean).join(" · ");
  const items:Item[]=[
    ...COMMANDS.filter(c=>!HIDDEN.has(c.id)&&!c.id.startsWith("tab-")&&available(c.id)&&c.label.toLowerCase().includes(needle))
      .map(c=>({key:c.id,group:"Actions" as const,label:c.label.replace("…",""),hint:shortcutLabel(c.id),run:()=>run(c.id)})),
    ...connected.flatMap((host,i)=>navigationRows(threads[i]?.data?[threads[i]!.data!]:undefined).map(row=>({
      key:host.serverId+row.conversationId,group:"Threads" as const,label:threadLabel(row),bot:!!row.botId,
      detail:query&&row.match?row.match.snippet:where(host,row.project?.name),
      run:()=>openThread(threadLocation(host,row.conversationId),query&&row.match?{messageId:row.match.messageId,query}:undefined)}))),
    ...(needle?connected.flatMap((host,i)=>(projects[i]?.data?.projects??[]).filter(p=>p.name.toLowerCase().includes(needle)).slice(0,6).map(p=>({
      key:host.serverId+"project"+p.id,group:"Projects" as const,label:p.name,detail:where(host),run:()=>openProject(projectLocation(host,p.id))}))):[]),
  ];
  const active=Math.min(index,items.length-1);
  useEffect(()=>setIndex(0),[text]);
  useEffect(()=>{list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({block:"nearest"});},[active]);
  const choose=(item:Item)=>{dialog.current?.close();close();item.run();};
  return <dialog ref={dialog} className="palette" aria-label="Command palette" onCancel={e=>{e.preventDefault();close();}} onClick={e=>{if(e.target===e.currentTarget)close();}}>
    <input autoFocus role="combobox" aria-label="Search commands, threads and projects" aria-expanded="true" aria-controls="palette-list" aria-activedescendant={items[active]?"palette-"+active:undefined}
      placeholder="Search commands, threads and projects" value={text} onChange={e=>setText(e.target.value)}
      onKeyDown={e=>{
        if(e.nativeEvent.isComposing)return;
        if(e.key==="ArrowDown"||e.key==="ArrowUp"){e.preventDefault();if(items.length)setIndex((active+(e.key==="ArrowDown"?1:-1)+items.length)%items.length);}
        else if(e.key==="Enter"&&items[active]){e.preventDefault();choose(items[active]!);}
      }}/>
    <div className="palette-list" id="palette-list" role="listbox" ref={list}>
      {items.map((item,i)=>{const Icon=item.group==="Actions"?TerminalSquare:item.group==="Threads"?item.bot?Bot:MessageSquare:Folder;return <div key={item.key} role="presentation">
        {item.group!==items[i-1]?.group&&<div className="palette-group" role="presentation">{item.group}</div>}
        <button id={"palette-"+i} role="option" aria-selected={i===active} tabIndex={-1} onMouseMove={()=>setIndex(i)} onClick={()=>choose(item)}>
          <Icon size={14} aria-hidden="true"/><span><span>{item.label}</span>{item.detail&&<small><Highlighted text={item.detail} query={item.group==="Threads"?query:""}/></small>}</span>{item.hint&&<kbd>{item.hint}</kbd>}
        </button></div>;})}
      {!items.length&&<p className="empty-small">{threads.some(q=>q.isLoading)?"Searching…":"No results"}</p>}
    </div>
  </dialog>;
}
