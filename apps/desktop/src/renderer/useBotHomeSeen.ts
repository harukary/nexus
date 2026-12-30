import {useQueryClient} from "@tanstack/react-query";
import {unwrap,type HostStatus} from "../shared/bridge";
import {hostKey} from "./Navigation";
import {useEffect,useRef,useState} from "react";
import type {BotUnreadFrom} from "@nexus/client/bots";

/** Tells the Host this Bot's Home is on screen, so its reports count as read. Opening it
 * or returning to the window shows the person is there; a new turn alone does not. */
export function useBotHomeSeen(host:HostStatus,botId:string|null,revision:string):BotUnreadFrom|null{
  const {serverId,deviceId}=host,qc=useQueryClient();
  // Where the unread replies started when the person arrived, kept for the whole
  // visit: marking them seen must not take the divider away while they read.
  const [unread,setUnread]=useState<{key:string;from:BotUnreadFrom}|null>(null);
  const opened=useRef<string|null>(null);
  // An older Host has no such endpoint; nothing depends on the answer.
  const mark=(passive:boolean)=>{
    if(botId&&document.visibilityState==="visible")void window.nexus.call(serverId,"markBotSeen",botId,passive)
      .then(unwrap).then(result=>{
        if(!passive&&result.unreadFrom)setUnread({key:serverId+":"+botId,from:result.unreadFrom});
        return qc.invalidateQueries({queryKey:[...hostKey(host),"bots","list"]});
      }).catch(()=>undefined);
  };
  useEffect(()=>{
    if(!botId){opened.current=null;setUnread(null);return;}
    const key=serverId+":"+botId;
    mark(opened.current===key);
    opened.current=key;
  },[serverId,deviceId,botId,revision]);
  useEffect(()=>{
    if(!botId)return;
    const returned=()=>mark(false);
    document.addEventListener("visibilitychange",returned);
    window.addEventListener("focus",returned);
    return()=>{document.removeEventListener("visibilitychange",returned);window.removeEventListener("focus",returned);};
  },[serverId,deviceId,botId]);
  return unread&&unread.key===serverId+":"+botId?unread.from:null;
}
