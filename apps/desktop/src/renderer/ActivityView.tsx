import {useLayoutEffect, useRef, useState, type ReactNode} from "react";
import {useQueries} from "@tanstack/react-query";
import {buildActivityTimeline} from "@nexus/client/homeActivity";
import {classifyThreadActivity, threadAttentionReason} from "@nexus/client/threadActivity";
import {Activity, AlertCircle, CircleAlert, MessageSquare, RefreshCw} from "lucide-react";
import {HistoryFilter,HostHistory} from "./Home";
import type {ActivityCategory} from "@nexus/client/homeActivity";
import {Modal} from "./Modal";
import {unwrap,type HostStatus} from "../shared/bridge";
import {activityKey,threadLabel} from "./Navigation";
import {isUnread,readKey,visibleReplyReads,type ReadMarkers} from "./readMarkers";

const sections=[
  {id:"attention",label:"Waiting in threads",Icon:CircleAlert},
  {id:"unread",label:"New replies",Icon:MessageSquare},
  {id:"running",label:"Running",Icon:Activity}
] as const;
const labels={approval:"Review approval",question:"View question",failed:"Review failure",attention:"Review request",unread:"Read reply",running:"View progress"};
export type ActivityTab=typeof sections[number]["id"]|"history"|"cloud";
export type ActivityVisit={
  target:keyof typeof labels;seq:number;
  filter:string;scrollTop:number;rowIndex:number;rowKey:string;section:typeof sections[number]["id"];
};

export function ActivityView({hosts,hostsConfirmed,reads,markRepliesRead,restore,openThread,botRequests,cloud,initialTab}:{
  hosts:HostStatus[];hostsConfirmed:boolean;reads:ReadMarkers;restore?:ActivityVisit;
  markRepliesRead:(updates:ReadMarkers)=>boolean;
  openThread:(host:HostStatus,id:string,visit?:ActivityVisit)=>void;
  /** Bot requests that are not already a waiting thread, shown with the waiting ones. */
  botRequests?:{count:number;content:(serverId:string)=>ReactNode};
  cloud?:{unread:number;content:ReactNode};
  initialTab?:ActivityTab;
}){
  const [serverId,setServerId]=useState(()=>hosts.some(h=>h.serverId===restore?.filter)?restore!.filter:"");
  const [section,setSection]=useState<ActivityTab>(initialTab??restore?.section??"attention");
  const [historyFilter,setHistoryFilter]=useState<ActivityCategory|"all">("all");
  const [confirmingRead,setConfirmingRead]=useState(false);
  const [readError,setReadError]=useState("");
  const view=useRef<HTMLDivElement>(null);
  const previous=useRef<HTMLButtonElement>(null);
  const fallback=useRef<HTMLHeadingElement>(null);
  useLayoutEffect(()=>{
    if(!restore||!view.current)return;
    view.current.scrollTop=restore.scrollTop;
    // A read or resolved row can disappear while the thread is open.
    const remaining=fallback.current?.closest("section")?.querySelectorAll<HTMLButtonElement>(".activity-row");
    const node=previous.current??remaining?.[restore.rowIndex]??remaining?.[remaining.length-1]??fallback.current;
    node?.focus({preventScroll:true});
    node?.scrollIntoView({block:"nearest"});
  },[]);
  const queries=useQueries({queries:hosts.map(host=>({queryKey:activityKey(host),queryFn:()=>window.nexus.call(host.serverId,"listNavigation",{activity:true}).then(unwrap),enabled:host.state==="connected",refetchInterval:15000}))});
  const system=useQueries({queries:hosts.map(host=>({queryKey:["host",host.serverId,host.deviceId,"activity"],queryFn:()=>window.nexus.call(host.serverId,"getSystemActivity").then(unwrap),enabled:host.state==="connected",refetchInterval:5000}))});
  const operations=buildActivityTimeline(hosts.map((host,i)=>({serverId:host.serverId,deviceId:host.deviceId,name:host.name,online:host.state==="connected",paired:true,connecting:false,data:system[i]!.data,history:[]}))).running.filter(item=>!serverId||item.serverId===serverId);
  const selected=hosts.map((host,i)=>({host,result:queries[i]!})).filter(({host})=>!serverId||host.serverId===serverId);
  const sources=selected.map(({host,result})=>{
    const readable=host.state==="connected"||host.state==="offline"&&!!host.info;
    const network=!result.error||result.error instanceof Error&&"kind" in result.error&&result.error.kind==="network";
    const confirmed=hostsConfirmed&&host.state==="connected"&&result.isSuccess&&result.fetchStatus!=="paused"&&!!result.data;
    const conversations=!readable||!network||!result.data?[]:
      result.data.conversations.filter(row=>!row.archivedAt&&!row.conversationId.startsWith("system:"));
    return {host,confirmed,conversations};
  });
  const rows=sources.flatMap(({host,confirmed,conversations})=>conversations.map(row=>({
    host,row,stale:!confirmed,bucket:classifyThreadActivity(row,isUnread(host,row,reads))
  })));
  const groups=sections.map(section=>({...section,rows:rows.filter(item=>item.bucket===section.id)}));
  const incomplete=sources.filter(source=>!source.confirmed);
  const batch=section==="unread"?visibleReplyReads(sources,reads):null;
  function commitMarkRead(){
    if(!batch?.count)return;
    setConfirmingRead(false);
    setReadError("");
    if(!markRepliesRead(batch.updates)){
      setReadError("Could not save read status on this device. Please try again.");
      return;
    }
    fallback.current?.focus({preventScroll:true});
  }
  function markRead(){
    if(!batch?.count)return;
    setReadError("");
    if(!serverId&&selected.length>1){setConfirmingRead(true);return;}
    commitMarkRead();
  }
  const botCount=serverId?0:botRequests?.count??0;
  return <div ref={view} className="activity-view">
    <div className="section-title"><div className="workspace-tabs" role="tablist" aria-label="Activity views">{groups.map(({id,rows})=>{
      const confirmed=rows.filter(item=>!item.stale).length;
      const total=confirmed+(id==="running"?operations.filter(item=>!item.stale).length:id==="attention"?botCount:0);
      return <button key={id} role="tab" aria-selected={section===id} onClick={()=>{setReadError("");setSection(id);}}>{id==="attention"?"Needs you":id==="unread"?"Unread":"Running"} <span className="tab-count">{!incomplete.length?total:total?total+"+":"—"}</span></button>;
    })}<button role="tab" aria-selected={section==="history"} onClick={()=>{setReadError("");setSection("history");}}>History</button>{cloud&&<button role="tab" aria-selected={section==="cloud"} onClick={()=>{setReadError("");setSection("cloud");}}>Cloud{cloud.unread>0&&<span className="tab-count">{cloud.unread}</span>}</button>}</div>{section!=="cloud"&&<div className="inline-actions"><select aria-label="Activity host" value={serverId} onChange={e=>setServerId(e.target.value)}><option value="">All hosts</option>{hosts.map(host=><option key={host.serverId} value={host.serverId}>{host.name}</option>)}</select><button className="icon-button" aria-label="Refresh activity" onClick={()=>selected.forEach(({host,result})=>{if(host.state==="connected")void result.refetch();})}><RefreshCw size={16}/></button></div>}</div>
    {readError&&<div role="alert" className="ui-banner is-error" style={{marginBottom:10}}><AlertCircle size={15}/><span>{readError}</span></div>}
    {section==="attention"&&botRequests?.content(serverId)}
    {section==="cloud"?cloud?.content:section==="history"?<><HistoryFilter value={historyFilter} change={setHistoryFilter}/>{selected.filter(({host})=>host.state==="connected").map(({host})=><section className="activity-section" key={host.serverId+":"+host.deviceId}><HostHistory host={host} title={host.name} filter={historyFilter} openThread={id=>openThread(host,id)} includeTasks/></section>)}</>:groups.filter(group=>group.id===section).map(({id,label,rows,Icon})=><section className="activity-section" key={id}>
      <div style={{display:"flex",alignItems:"center",gap:8,flexWrap:"wrap",minHeight:32,marginBottom:7}}>
        <h2 tabIndex={-1} ref={fallback} style={{margin:0}}><Icon size={16}/> {label}</h2>
        <p className="meta activity-status" role="status" title={incomplete.map(({host})=>host.name).join(", ")}>{incomplete.length?"Unconfirmed: "+incomplete.map(({host})=>host.name).join(", "):" "}</p>
        {id==="unread"&&batch?.count?<button className="secondary" onClick={markRead}
          title={"Mark replies as read on this device: "+batch.names.join(", ")}>
          Mark {batch.count} as read
        </button>:null}
      </div>
      {rows.length?rows.map(({host,row,stale},rowIndex)=>{
        const rowKey=readKey(host,row.conversationId);
        const target=id==="attention"?threadAttentionReason(row)??id:id;
        return <button className="activity-row" key={rowKey} ref={rowKey===restore?.rowKey?previous:undefined}
          onClick={()=>openThread(host,row.conversationId,{target,seq:row.latestSeq??0,filter:serverId,scrollTop:view.current?.scrollTop??0,rowIndex,rowKey,section:id})}>
          <span className={"thread-dot "+id}/>
          <span><strong>{threadLabel(row)}</strong><small>{[host.name,row.project?.name,labels[target]].filter(Boolean).join(" · ")}{stale?" · Last observed":""}</small></span>
        </button>;
      }):id==="running"&&operations.length?null:<p className="meta">{incomplete.length?"No confirmed items":"Nothing here"}</p>}
      {id==="running"&&operations.length?<><h3 className="day-heading">Host operations</h3>{operations.map(item=>{
        const host=hosts.find(entry=>entry.serverId===item.serverId)!;
        const target=item.kind==="execution"?item.execution.conversationId:null;
        return <button className="activity-row" key={item.key} disabled={!target} onClick={()=>openThread(host,target!)}>
          <span className="thread-dot running"/><span><strong>{item.title}</strong><small>{[item.hostName,item.category,item.status].join(" · ")}</small></span>
        </button>;
      })}</>:null}
    </section>)}
    {confirmingRead&&batch&&<Modal title={"Mark "+batch.count+" as read on this device?"} close={()=>setConfirmingRead(false)}>
      <p className="long-text">{batch.names.join(", ")}</p>
      <p className="meta">Only replies in this list from confirmed hosts will be marked. New arrivals stay unread.</p>
      <div className="modal-actions"><button className="secondary" onClick={()=>setConfirmingRead(false)}>Cancel</button><button className="primary" onClick={commitMarkRead}>Mark as read</button></div>
    </Modal>}
  </div>;
}
