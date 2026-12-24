import {replyReadSnapshot} from "@nexus/client/threadActivity";
import type {NavigationConversation} from "@nexus/client/types";
import type {HostStatus} from "../shared/bridge";

type HostKey=Pick<HostStatus,"serverId"|"deviceId">;
export type ReadMarkers=Record<string,number>;
export const readKey=(host:HostKey,id:string)=>JSON.stringify([host.serverId,host.deviceId,id]);
export const isUnread=(host:HostKey,row:NavigationConversation,reads:ReadMarkers)=>
  row.activityBucket==="unread"&&(row.latestSeq??0)>(reads[readKey(host,row.conversationId)]??0);

/** Sources are the current Activity filter, not every paired host or every cached page. */
export function visibleReplyReads(sources:readonly {
  host:HostKey&{name:string}; confirmed:boolean; conversations:readonly NavigationConversation[];
}[],reads:ReadMarkers){
  const updates:ReadMarkers={};
  const names:string[]=[];
  for(const {host,confirmed,conversations} of sources){
    if(!confirmed)continue;
    const snapshot=replyReadSnapshot(conversations.filter(row=>isUnread(host,row,reads)));
    if(snapshot.size)names.push(host.name);
    for(const [id,seq] of snapshot)updates[readKey(host,id)]=seq;
  }
  return {updates,names,count:Object.keys(updates).length};
}

/** Reconcile against current markers even when the UI captured a batch before confirmation. */
export function advanceReadMarkers(reads:ReadMarkers,updates:ReadMarkers):ReadMarkers{
  let next=reads;
  for(const [key,seq] of Object.entries(updates)){
    if(!Number.isSafeInteger(seq)||seq<=(reads[key]??0))continue;
    if(next===reads)next={...reads};
    next[key]=seq;
  }
  return next;
}
