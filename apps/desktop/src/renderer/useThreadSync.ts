import {useEffect,useRef,useState} from "react";
import {useQuery,useQueryClient,replaceEqualDeep} from "@tanstack/react-query";
import type {ConversationSnapshot,TimelineCursor,TimelinePage} from "@nexus/client/types";
import {boundTimelineWindow,shareTimelinePage,timelineRefreshCursor,HISTORY_INITIAL_SIZE,TIMELINE_WINDOW_LIMIT} from "@nexus/client/timeline";
import {mergeConversationSnapshot} from "@nexus/client/conversationSync";
import {unwrap,type HostStatus} from "../shared/bridge";

export const threadKey=(host:HostStatus,threadId:string)=>["thread",host.serverId,threadId,host.deviceId];

/** Inspector and central Thread observe the same snapshot and revision policy. */
export function useThreadSnapshot(host:HostStatus,threadId:string,refetchInterval?:number|false){
  return useQuery({
    queryKey:[...threadKey(host,threadId),"snapshot"],
    enabled:host.state==="connected",
    staleTime:0,
    queryFn:async()=>{
      const value=unwrap(await window.nexus.call(host.serverId,"getSnapshot",threadId));
      if(value.conversation.conversationId!==threadId)throw new Error("Invalid Thread snapshot");
      return value;
    },
    structuralSharing:(oldData,newData)=>replaceEqualDeep(oldData,mergeConversationSnapshot(oldData as ConversationSnapshot|undefined,newData as ConversationSnapshot)),
    refetchInterval
  });
}

/** Desktop owns invalidation subscriptions via restricted IPC; history cursor
 * and DOM scroll position remain presentation-owned. */
export function useThreadSync(host:HostStatus,threadId:string,anchorMessageId?:number){
  const qc=useQueryClient(),serverId=host.serverId;
  const [streamState,setStreamState]=useState("connecting");
  const prefix=threadKey(host,threadId);
  const snapshot=useThreadSnapshot(host,threadId,streamState==="connected"?10000:5000);
  const timelineKey=[...prefix,"timeline"];
  // Set by the presentation: true while the reader stays at the latest end.
  const following=useRef(false);
  // A window left in the middle of history is not where a reopened Thread starts.
  useState(()=>{if(qc.getQueryData<TimelinePage>(timelineKey)?.hasMoreNewer)qc.removeQueries({queryKey:timelineKey});});
  const timeline=useQuery({queryKey:timelineKey,structuralSharing:(previous,next)=>shareTimelinePage(previous as TimelinePage|undefined,next as TimelinePage),enabled:host.state==="connected",refetchInterval:streamState==="connected"?false:5000,
    // Refreshes re-read the mounted input range; history paging merges into the same entry.
    queryFn:async()=>{
      const current=qc.getQueryData<TimelinePage>(timelineKey);
      const follow=following.current&&!current?.hasMoreNewer;
      let cursor:TimelineCursor={limit:HISTORY_INITIAL_SIZE};
      if(current?.blocks.length){
        const range=timelineRefreshCursor(current);
        cursor=current.blocks.length<TIMELINE_WINDOW_LIMIT?range:follow?{limit:TIMELINE_WINDOW_LIMIT}:{...range,through:current.blocks.at(-1)!.id};
      }else if(anchorMessageId!==undefined)cursor={around:anchorMessageId};
      const page=unwrap(await window.nexus.call(serverId,"getTimeline",threadId,cursor));
      return boundTimelineWindow(page,current&&!follow?"older":"newer");
    }});
  const canSubscribe=host.state==="connected"&&!!snapshot.data;
  useEffect(()=>{
    if(!canSubscribe)return;
    setStreamState("connecting");
    const subscription=crypto.randomUUID();
    let disposed=false;
    let timer:ReturnType<typeof setTimeout>|undefined;
    const off=window.nexus.onStream(notice=>{
      if(disposed||notice.subscriptionId!==subscription||notice.serverId!==serverId||notice.threadId!==threadId)return;
      if(notice.kind==="state"){
        setStreamState(notice.state);
        if(notice.state==="connected"){void qc.invalidateQueries({queryKey:threadKey(host,threadId)});}
        if(notice.state==="revoked"){void qc.invalidateQueries({queryKey:["hosts"]});}
      }else if(notice.event.type==="sync.reset_required"){
        if(timer){clearTimeout(timer);timer=undefined;}
        void qc.resetQueries({queryKey:threadKey(host,threadId)});
      }else if(!timer)timer=setTimeout(()=>{timer=undefined;void qc.invalidateQueries({queryKey:threadKey(host,threadId)});void qc.invalidateQueries({queryKey:["host",serverId,host.deviceId,"navigation"]});void qc.invalidateQueries({queryKey:["host",serverId,host.deviceId,"activity-index"]});},250);
    });
    const initialSeq=qc.getQueryData<ConversationSnapshot>([...prefix,"snapshot"])?.latestSeq??0;
    void window.nexus.subscribe(serverId,threadId,subscription,initialSeq).then(result=>{
      if(!disposed&&!result.ok)setStreamState("offline");
    }).catch(()=>{if(!disposed)setStreamState("offline");});
    return()=>{disposed=true;off();if(timer)clearTimeout(timer);void window.nexus.unsubscribe(subscription);};
  },[canSubscribe,serverId,host.deviceId,threadId,qc]);
  const refresh=async()=>{await qc.invalidateQueries({queryKey:prefix});void qc.invalidateQueries({queryKey:["host",serverId,host.deviceId,"navigation"]});void qc.invalidateQueries({queryKey:["host",serverId,host.deviceId,"activity-index"]});};
  const readSnapshot=()=>{
    const state=qc.getQueryState<ConversationSnapshot>([...prefix,"snapshot"]);
    return host.state==="connected"&&streamState!=="revoked"&&state?.status==="success"?state.data:undefined;
  };
  return {snapshot,timeline,timelineKey,following,streamState:host.state==="offline"?"offline":streamState,refresh,readSnapshot};
}
