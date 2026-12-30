import {useQueryClient} from "@tanstack/react-query";
import {unwrap,type HostStatus} from "../shared/bridge";
import {hostKey} from "./Navigation";
import {useEffect,useRef} from "react";

/** Tells the Host this Bot's Home is on screen, so its reports count as read. Opening it
 * or returning to the window shows the person is there; a new turn alone does not. */
export function useBotHomeSeen(host:HostStatus,botId:string|null,revision:string){
  const {serverId,deviceId}=host,qc=useQueryClient();
  const opened=useRef<string|null>(null);
  // An older Host has no such endpoint; nothing depends on the answer.
  const mark=(passive:boolean)=>{
    if(botId&&document.visibilityState==="visible")void window.nexus.call(serverId,"markBotSeen",botId,passive)
      .then(unwrap).then(()=>qc.invalidateQueries({queryKey:[...hostKey(host),"bots","list"]})).catch(()=>undefined);
  };
  useEffect(()=>{
    if(!botId){opened.current=null;return;}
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
}
