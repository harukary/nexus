import {useEffect,useLayoutEffect,useRef,useState,type MutableRefObject,type RefObject} from "react";
import {useQueryClient,type QueryKey} from "@tanstack/react-query";
import {containsBlockMessage,boundTimelineWindow,followAfterScroll,extendVisibleHistory,historyCursor,historyPrefetchDirection,historyRequestLimit,HISTORY_INITIAL_SIZE,TIMELINE_WINDOW_LIMIT,type HistoryDirection} from "@nexus/client/timeline";
import type {TimelineCursor,TimelinePage} from "@nexus/client/types";
import {unwrap,type HostStatus} from "../shared/bridge";

const entries=(feed:HTMLElement)=>Array.from(feed.querySelectorAll<HTMLElement>("[data-entry]"));
const entryOf=(feed:HTMLElement,messageId:number)=>entries(feed).find(node=>messageId>=Number(node.dataset.firstId)&&messageId<=Number(node.dataset.lastId));
const bottomGap=(feed:HTMLElement)=>feed.scrollHeight-feed.scrollTop-feed.clientHeight;

/** Continuous history over a bounded window of input blocks, keeping what the reader sees in place. */
export function useThreadHistory({host,threadId,queryKey,page,feed,following,hold,opensAtMessage}:{
  host:HostStatus;threadId:string;queryKey:QueryKey;page:TimelinePage|undefined;
  feed:RefObject<HTMLDivElement|null>;following:MutableRefObject<boolean>;
  /** Positioning waits, e.g. until an Activity visit has fresh data. */
  hold:boolean;opensAtMessage?:number;
}){
  const qc=useQueryClient();
  const positioned=useRef(false);
  const anchor=useRef<{key:string;offset:number}|null>(null);
  const jump=useRef<"latest"|number|null>(opensAtMessage??null);
  const request=useRef<object|null>(null);
  const lastTop=useRef(0);
  const [loading,setLoading]=useState<HistoryDirection|null>(null);
  const [failed,setFailed]=useState<HistoryDirection|null>(null);
  const read=()=>qc.getQueryData<TimelinePage>(queryKey);
  const fetchPage=async(cursor:TimelineCursor)=>unwrap(await window.nexus.call(host.serverId,"getTimeline",threadId,cursor));

  const record=()=>{
    const node=feed.current;
    if(!node)return;
    const top=node.getBoundingClientRect().top;
    const first=entries(node).find(item=>item.getBoundingClientRect().bottom>top+1);
    anchor.current=first?{key:first.dataset.entry!,offset:first.getBoundingClientRect().top-top}:null;
  };
  const visibleIds=()=>{
    const node=feed.current;
    if(!node)return [];
    const box=node.getBoundingClientRect();
    return entries(node).filter(item=>{const rect=item.getBoundingClientRect();return rect.bottom>box.top&&rect.top<box.bottom;})
      .map(item=>Number(item.dataset.firstId));
  };
  const settle=()=>{
    const node=feed.current;
    if(!node)return;
    following.current=!read()?.hasMoreNewer&&followAfterScroll(following.current,lastTop.current,node.scrollTop,bottomGap(node));
    lastTop.current=node.scrollTop;
    record();
  };
  const stick=()=>{
    const node=feed.current!;
    node.scrollTop=node.scrollHeight;
    lastTop.current=node.scrollTop;
  };
  const alignTop=(item:HTMLElement)=>{
    const node=feed.current!;
    node.scrollTop+=item.getBoundingClientRect().top-node.getBoundingClientRect().top-14;
  };

  useLayoutEffect(()=>{
    const node=feed.current;
    if(!page){positioned.current=false;return;}
    if(!node||hold)return;
    const target=jump.current;
    if(typeof target==="number"){
      const item=entryOf(node,target);
      // Another range is still on its way.
      if(!item)return;
      jump.current=null;positioned.current=true;alignTop(item);
    }else if(target==="latest"){
      jump.current=null;positioned.current=true;node.scrollTop=node.scrollHeight;
    }else if(!positioned.current){
      // A Thread opens at the start of its latest input.
      positioned.current=true;node.scrollTop=0;
      const latest=entries(node).filter(item=>item.classList.contains("user")).at(-1);
      if(latest)alignTop(latest);
    }else if(following.current&&!page.hasMoreNewer){
      stick();
    }else if(anchor.current){
      const item=entries(node).find(entry=>entry.dataset.entry===anchor.current!.key);
      if(item)node.scrollTop+=item.getBoundingClientRect().top-node.getBoundingClientRect().top-anchor.current.offset;
    }
    settle();
  },[page,hold]);

  // Images, an opened work log, a request card or the composer change heights
  // without a new page. Only a reader at the latest end is moved.
  useEffect(()=>{
    const node=feed.current,content=node?.querySelector(".timeline-inner");
    if(!node||!content)return;
    const observer=new ResizeObserver(()=>{
      if(!positioned.current||jump.current!==null||!following.current||read()?.hasMoreNewer)return;
      stick();record();
    });
    observer.observe(node);observer.observe(content);
    return()=>observer.disconnect();
  },[threadId]);

  const load=async(direction:HistoryDirection)=>{
    const basis=read();
    if(!basis||request.current||host.state!=="connected"||jump.current!==null)return;
    const cursor=historyCursor(basis,direction);
    if(cursor===undefined)return;
    const limit=historyRequestLimit(basis,direction,visibleIds());
    if(!limit)return;
    const owner={};request.current=owner;setLoading(direction);setFailed(null);
    try{
      const next=await fetchPage({limit,...(direction==="older"?{before:cursor}:{after:cursor})});
      if(request.current!==owner)return;
      // A refresh in flight must not replace the extended range.
      await qc.cancelQueries({queryKey,exact:true});
      const current=read();
      if(request.current!==owner||!current||historyCursor(current,direction)!==cursor)return;
      const merged=extendVisibleHistory(current,next,direction,visibleIds());
      if(!merged||historyCursor(merged,direction)===cursor)return;
      record();
      if(merged.hasMoreNewer)following.current=false;
      qc.setQueryData(queryKey,merged);
    }catch{
      if(request.current===owner)setFailed(direction);
    }finally{
      if(request.current===owner){request.current=null;setLoading(null);}
    }
  };

  // Fill a short or freshly jumped window without waiting for a scroll. Stops before eviction.
  useEffect(()=>{
    const node=feed.current;
    if(!node||!page||hold||!positioned.current||loading||failed||page.blocks.length>=TIMELINE_WINDOW_LIMIT)return;
    const margin=node.clientHeight*1.5;
    if(page.hasMoreOlder&&node.scrollTop<=margin)void load("older");
    else if(page.hasMoreNewer&&bottomGap(node)<=margin)void load("newer");
  },[page,hold,loading,failed,host.state]);

  const onScroll=()=>{
    const node=feed.current;
    if(!node)return;
    const previous=lastTop.current;
    settle();
    if(!positioned.current||failed)return;
    const direction=historyPrefetchDirection({contentHeight:node.scrollHeight,viewportHeight:node.clientHeight},node.scrollTop,previous);
    if(direction)void load(direction);
  };
  /** A wheel at either edge moves nothing, so no scroll event asks for more. */
  const onWheel=(deltaY:number)=>{
    const node=feed.current;
    if(!node||failed)return;
    if(deltaY<0&&node.scrollTop<=0)void load("older");
    else if(deltaY>0&&bottomGap(node)<=1)void load("newer");
  };

  const replace=async(cursor:TimelineCursor,target:"latest"|number)=>{
    const owner={};request.current=owner;jump.current=target;following.current=false;setFailed(null);setLoading(null);
    try{
      const next=await fetchPage(cursor);
      if(request.current!==owner)return;
      await qc.cancelQueries({queryKey,exact:true});
      if(request.current!==owner)return;
      qc.setQueryData(queryKey,boundTimelineWindow(next,"newer"));
    }catch{
      if(request.current===owner){jump.current=null;setFailed("newer");}
    }finally{
      if(request.current===owner)request.current=null;
    }
  };
  /** Shows the input block holding a message, loading its range when needed. */
  const showMessage=(messageId:number,block:ScrollLogicalPosition="start")=>{
    const node=feed.current,current=read();
    if(node&&current&&containsBlockMessage(current,messageId)){
      const item=node.querySelector<HTMLElement>('[data-message-id="'+messageId+'"]')??entryOf(node,messageId);
      if(item){following.current=false;item.scrollIntoView({block});settle();return;}
    }
    void replace({around:messageId},messageId);
  };
  const toLatest=(smooth=false)=>{
    const node=feed.current,current=read();
    if(!node||!current)return;
    if(current.hasMoreNewer){void replace({limit:HISTORY_INITIAL_SIZE},"latest");return;}
    following.current=true;
    node.scrollTo({top:node.scrollHeight,behavior:smooth?"smooth":"auto"});
  };
  const retry=()=>{const direction=failed;setFailed(null);if(direction)void load(direction);};

  return {loading,failed,retry,onScroll,onWheel,showMessage,toLatest};
}
