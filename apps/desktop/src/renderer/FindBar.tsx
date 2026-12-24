import {useEffect,useRef,useState} from "react";
import {useQuery} from "@tanstack/react-query";
import {ChevronDown,ChevronUp,X} from "lucide-react";
import {unwrap,type HostStatus} from "../shared/bridge";
import {threadKey} from "./useThreadSync";

/** Searches the whole Thread on the host, then steps through matching messages (newest first). */
export function FindBar({host,threadId,initialQuery,initialMessageId,focusToken,show,close}:{
  host:HostStatus;threadId:string;initialQuery:string;initialMessageId?:number;focusToken:number;
  show:(messageId:number|null,query:string)=>void;close:()=>void;
}){
  const supported=host.info?.capabilities.messageSearch===true;
  const [text,setText]=useState(initialQuery),[query,setQuery]=useState(initialQuery.trim()),[index,setIndex]=useState(0);
  const input=useRef<HTMLInputElement>(null),wanted=useRef(initialMessageId);
  useEffect(()=>{input.current?.select();},[focusToken]);
  useEffect(()=>{const timer=setTimeout(()=>setQuery(text.trim().slice(0,200)),200);return()=>clearTimeout(timer);},[text]);
  const result=useQuery({queryKey:[...threadKey(host,threadId),"search",query],enabled:supported&&host.state==="connected"&&!!query,staleTime:15000,
    queryFn:()=>window.nexus.call(host.serverId,"searchMessages",threadId,query).then(unwrap)});
  const matches=query?result.data?.matches??[]:[];
  useEffect(()=>{
    if(!result.data)return;
    const at=result.data.matches.findIndex(m=>m.messageId===wanted.current);
    wanted.current=undefined;setIndex(Math.max(0,at));
  },[query,!!result.data]);
  const current=matches[index]?.messageId??null;
  useEffect(()=>{show(current,query);},[current,query]);
  const step=(delta:number)=>{if(matches.length)setIndex((index+delta+matches.length)%matches.length);};
  const status=!supported?"Update this host to search whole threads.":!query?"":result.isError?"Search unavailable":!result.data?"Searching…":
    matches.length?(index+1)+" of "+matches.length+(matches.length>=50?"+":"")+" messages":"No matches";
  return <div className="find-bar" role="search" aria-label="Find in thread">
    <input ref={input} autoFocus aria-label="Find in thread" placeholder="Find in this thread" value={text} disabled={!supported} onChange={e=>setText(e.target.value)}
      onKeyDown={e=>{
        if(e.nativeEvent.isComposing)return;
        if(e.key==="Escape"){e.preventDefault();close();}
        else if(e.key==="Enter"){e.preventDefault();step(e.shiftKey?-1:1);}
      }}/>
    <span className="meta" role="status">{status}</span>
    <button className="icon-button" aria-label="Older match" title="Older match (Enter)" disabled={matches.length<2} onClick={()=>step(1)}><ChevronUp size={15}/></button>
    <button className="icon-button" aria-label="Newer match" title="Newer match (⇧Enter)" disabled={matches.length<2} onClick={()=>step(-1)}><ChevronDown size={15}/></button>
    <button className="icon-button" aria-label="Close find" onClick={close}><X size={15}/></button>
  </div>;
}

/** Paints matches without touching React-owned DOM (CSS Custom Highlight API). */
export function highlightMatches(root:HTMLElement,query:string){
  CSS.highlights?.delete("thread-find");
  const needle=query.toLowerCase();
  if(!needle||!CSS.highlights)return;
  const ranges:Range[]=[];
  const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);
  for(let node=walker.nextNode();node;node=walker.nextNode()){
    const text=(node.textContent??"").toLowerCase();
    for(let at=text.indexOf(needle);at>=0;at=text.indexOf(needle,at+needle.length)){
      const range=new Range();range.setStart(node,at);range.setEnd(node,at+needle.length);ranges.push(range);
    }
  }
  CSS.highlights.set("thread-find",new Highlight(...ranges));
}
