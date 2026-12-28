import {useEffect} from "react";

/** Tells the Host the person is looking at this Bot's Home, so its reports count as read. */
export function useBotHomeSeen(serverId:string,botId:string|null,revision:string){
  useEffect(()=>{
    if(!botId)return;
    // An older Host has no such endpoint; nothing depends on the answer.
    const mark=()=>{if(document.visibilityState==="visible")void window.nexus.call(serverId,"markBotSeen",botId).catch(()=>undefined);};
    mark();
    document.addEventListener("visibilitychange",mark);
    return()=>document.removeEventListener("visibilitychange",mark);
  },[serverId,botId,revision]);
}
