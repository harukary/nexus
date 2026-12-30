import {useQueryClient} from "@tanstack/react-query";
import {unwrap,type HostStatus} from "../shared/bridge";
import {hostKey} from "./Navigation";
import {useEffect,useMemo,useRef,useState} from "react";
import type {BotSummary,BotUnreadFrom} from "@nexus/client/bots";
import type {ConversationSnapshot} from "@nexus/client/types";
import {clearBotUnread,replyBoundary,seenQueue} from "./botSeen";

export function useBotHomeSeen(host:HostStatus,botId:string|null,snapshot?:ConversationSnapshot):BotUnreadFrom|null{
  const {serverId,deviceId}=host,qc=useQueryClient();
  const home=snapshot?.conversation.conversationId;
  const key=JSON.stringify([serverId,deviceId,botId,home]);
  const boundary=useMemo(()=>botId?replyBoundary(snapshot?.turns??[]):0,[botId,snapshot?.turns]);
  const [unread,setUnread]=useState<{key:string;from:BotUnreadFrom}|null>(null);
  const visit=useRef<ReturnType<typeof seenQueue>|null>(null);
  const latest=useRef(0);
  useEffect(()=>{
    setUnread(null);
    if(!botId||!home)return;
    const listKey=[...hostKey(host),"bots","list"];
    const mark=seenQueue(async passive=>{
      if(visit.current!==mark||document.visibilityState!=="visible")return;
      const target=qc.getQueryData<{bots:BotSummary[]}>(listKey)?.bots.find(b=>b.id===botId&&b.homeConversationId===home);
      const result=unwrap(await window.nexus.call(serverId,"markBotSeen",botId,passive));
      if(visit.current!==mark)return;
      // Preserve the arrival divider even after the badge clears.
      const from=result.unreadFrom;
      if(!passive&&from)setUnread(previous=>previous??{key,from});
      // A newer list may include unread replies that arrived during the POST.
      if(target)qc.setQueryData<{bots:BotSummary[]}>(listKey,list=>clearBotUnread(list,target));
    });
    visit.current=mark;
    let away=document.visibilityState!=="visible"||!document.hasFocus();
    const left=()=>{away=true;};
    const returned=()=>{
      if(document.visibilityState!=="visible"){left();return;}
      if(away)void mark(latest.current,true);
      away=false;
    };
    document.addEventListener("visibilitychange",returned);
    window.addEventListener("blur",left);
    window.addEventListener("focus",returned);
    return()=>{
      visit.current=null;
      document.removeEventListener("visibilitychange",returned);
      window.removeEventListener("blur",left);
      window.removeEventListener("focus",returned);
    };
  },[key,qc]);
  useEffect(()=>{
    latest.current=boundary;
    const mark=visit.current;
    // Let synchronous effect cleanup retire a replayed visit before posting.
    queueMicrotask(()=>{
      if(mark===visit.current&&document.visibilityState==="visible")void mark?.(boundary);
    });
  },[key,boundary,qc]);
  return unread?.key===key?unread.from:null;
}
