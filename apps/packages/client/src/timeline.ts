import type { BackendKind, ConversationMessage, TimelineBlock, TimelineBlockRef, TimelineCursor, TimelineDeltaPage, TimelinePage, TimelinePart } from "./types";

export type TimelineEntry=
  | {kind:"user"|"assistant"|"automated";msg:ConversationMessage;firstId:number;lastId:number;running:boolean}
  | {kind:"work";parts:TimelinePart[];firstId:number;lastId:number;running:boolean;backend:BackendKind|null;count:number};

export const entryKey=(entry:TimelineEntry)=>`${entry.kind}:${entry.firstId}`;
export const containsMessage=(entry:TimelineEntry,id:number)=>id>=entry.firstId&&id<=entry.lastId;

/** The entry the "unread" divider goes above. Null when there is nothing unread, or
 * when the boundary may still be in older history that is not loaded. */
export function unreadStartKey(entries:readonly TimelineEntry[],unreadFrom:{messageId:number}|null|undefined,hasMoreOlder:boolean):string|null{
  if(!unreadFrom)return null;
  const index=entries.findIndex(entry=>entry.lastId>=unreadFrom.messageId);
  const entry=entries[index];
  if(!entry||(index===0&&hasMoreOlder&&entry.firstId!==unreadFrom.messageId))return null;
  return entryKey(entry);
}

const firstId=(part:TimelinePart)=>part.kind==="work"?part.firstId:part.message.messageId;
const lastId=(part:TimelinePart)=>part.kind==="work"?part.lastId:part.message.messageId;

const hasArtifacts=(msg:ConversationMessage)=>msg.artifactIds.length>0||(msg.artifacts?.length??0)>0;

/** Preserve the canonical order, including when two display blocks share a native turn.
 * Errors, finalized artifact replies, and the terminal answer stay in the main feed; only progress is nested. */
export function buildTimeline(blocks:TimelineBlock[]):TimelineEntry[]{
  const entries:TimelineEntry[]=[];
  for(const block of blocks){
    // A provider may not distinguish completed commentary from a final answer.
    // The trailing non-commentary assistant response of a closed block is the answer.
    const lastContent=block.parts.findLastIndex(part=>part.kind==="work"||
      (part.message.direction==="outbound"&&part.message.kind!=="error"));
    const tail=block.parts[lastContent];
    const hasWork=block.parts.some(part=>part.kind==="work"||part.message.phase==="intermediate");
    const finalId=tail?.kind==="message"&&tail.message.kind==="assistant"&&tail.message.phase!=="intermediate"&&
      (!block.running||!hasWork||tail.message.phase==="partial")?tail.message.messageId:null;
    let progress:Extract<TimelineEntry,{kind:"work"}>|undefined;
    const flush=()=>{if(progress)entries.push(progress);progress=undefined;};
    for(const part of block.parts){
      const main=part.kind==="message"&&(part.message.direction==="inbound"||
        part.message.kind!=="assistant"||part.message.messageId===finalId||
        (part.message.phase==="final"&&hasArtifacts(part.message)));
      if(main&&part.kind==="message"){
        flush();
        const msg=part.message;
        entries.push({kind:msg.direction!=="inbound"?"assistant":msg.automated?"automated":"user",msg,firstId:msg.messageId,lastId:msg.messageId,running:block.running});
      }else{
        if(!progress)progress={kind:"work",parts:[],firstId:firstId(part),lastId:lastId(part),running:block.running,backend:block.backend,count:0};
        progress.parts.push(part);
        progress.lastId=lastId(part);
        progress.count+=part.kind==="work"?part.count:1;
      }
    }
    flush();
  }
  return entries;
}

/** The reply still being written. It is drawn without the source label and
 * message actions so that moving into the work log when a tool starts does not
 * shrink what the reader is looking at; both appear once it is final. */
export const isLiveReply=(entry:TimelineEntry)=>
  entry.kind==="assistant"&&entry.running&&entry.msg.kind==="assistant"&&entry.msg.phase==="partial";

function share<T>(previous:unknown,next:T):T{
  if(Object.is(previous,next))return next;
  if(!previous||!next||typeof previous!=="object"||typeof next!=="object"||Array.isArray(previous)!==Array.isArray(next))return next;
  const before=previous as Record<string,unknown>,after=next as Record<string,unknown>;
  const keys=Object.keys(after);
  let same=keys.length===Object.keys(before).length;
  const result=(Array.isArray(next)?[]:{}) as Record<string,unknown>;
  for(const key of keys){
    result[key]=share(before[key],after[key]);
    if(!(key in before)||result[key]!==before[key])same=false;
  }
  return (same?previous:result) as T;
}

/** Keeps the identity of unchanged blocks, parts and messages across a re-read,
 * matching blocks by ID because a sliding window shifts their positions. The
 * page itself stays a new object unless nothing at all changed. */
export function shareTimelinePage(previous:TimelinePage|null|undefined,next:TimelinePage):TimelinePage{
  if(!previous)return next;
  const byId=new Map(previous.blocks.map(block=>[block.id,block]));
  const blocks=next.blocks.map(block=>share(byId.get(block.id),block));
  const unchanged=blocks.length===previous.blocks.length&&blocks.every((block,index)=>block===previous.blocks[index]);
  if(unchanged&&previous.latestSeq===next.latestSeq&&previous.hasMoreOlder===next.hasMoreOlder&&previous.hasMoreNewer===next.hasMoreNewer)return previous;
  return {...next,blocks:unchanged?previous.blocks:blocks};
}

/** Offered for a block whose digest is not known yet; no content matches it. */
export const UNKNOWN_BLOCK_DIGEST="0".repeat(32);

/** Rebuilds the complete page from the blocks that were offered. Returns null
 * when the answer cannot be trusted against that basis, so the caller reads the
 * full page instead. The Host's block order is authoritative.
 */
export function restoreTimelinePage(delta:TimelineDeltaPage,basis:ReadonlyMap<number,{digest:string;block:TimelineBlock}>):TimelinePage|null{
  const seen=new Set<number>(),blocks:TimelineBlock[]=[];
  for(const entry of delta.blocks){
    if(seen.has(entry.id))return null;
    seen.add(entry.id);
    if("block" in entry){
      if(entry.block.id!==entry.id)return null;
      blocks.push(entry.block);
    }else{
      const known=basis.get(entry.id);
      if(!known||known.digest!==entry.digest)return null;
      blocks.push(known.block);
    }
  }
  return {blocks,latestSeq:delta.latestSeq,hasMoreOlder:delta.hasMoreOlder,hasMoreNewer:delta.hasMoreNewer};
}

interface TimelineReader {
  getTimeline(id:string,cursor:TimelineCursor,signal?:AbortSignal):Promise<TimelinePage>;
  getTimelineDelta(id:string,cursor:TimelineCursor,known:readonly TimelineBlockRef[],signal?:AbortSignal):Promise<TimelinePage|TimelineDeltaPage>;
}

/** Re-reads a mounted range, receiving only the blocks that changed. Digests
 * belong to the block objects they arrived with, and to the client and Thread
 * that read them, so a replaced block or another owner is simply unknown.
 */
export function createTimelineRefresher(){
  const digests=new WeakMap<TimelineBlock,{client:TimelineReader;id:string;digest:string}>();
  return async function refresh(client:TimelineReader,id:string,cursor:TimelineCursor,
    mounted:TimelinePage,signal?:AbortSignal):Promise<{page:TimelinePage;remember:(published:TimelinePage)=>void}>{
    const basis=new Map<number,{digest:string;block:TimelineBlock}>();
    for(const block of mounted.blocks.slice(-TIMELINE_WINDOW_LIMIT)){
      const known=digests.get(block);
      basis.set(block.id,{block,digest:known&&known.client===client&&known.id===id?known.digest:UNKNOWN_BLOCK_DIGEST});
    }
    const response=await client.getTimelineDelta(id,cursor,[...basis].map(([blockId,value])=>({id:blockId,digest:value.digest})),signal);
    // An older Host ignores the header and answers with the full page.
    if(!("view" in response))return {page:response,remember:()=>undefined};
    const page=restoreTimelinePage(response,basis);
    // One full read without the header, which cannot answer with a delta again.
    if(!page)return {page:await client.getTimeline(id,cursor,signal),remember:()=>undefined};
    return {page,remember:published=>{
      const received=new Map(response.blocks.map(entry=>[entry.id,entry.digest]));
      // Publishing may rebuild a changed block to share its unchanged parts.
      for(const block of published.blocks){
        const digest=received.get(block.id);
        if(digest)digests.set(block,{client,id,digest});
      }
    }};
  };
}

/** Whether a scroll position keeps following the latest content. Only moving
 * up leaves it: content that grew before the scroll event arrived must not. */
export function followAfterScroll(following:boolean,previousTop:number,top:number,bottomGap:number):boolean{
  if(bottomGap<=1)return true;
  if(top<previousTop)return false;
  if(top>previousTop&&bottomGap<64)return true;
  return following;
}

export const TIMELINE_WINDOW_LIMIT=20;

/** Bound mounted history to complete input blocks, keeping the newly read
 * edge. The opposite edge remains navigable, not deleted from history.
 */
export function boundTimelineWindow(page:TimelinePage,direction:"older"|"newer"):TimelinePage{
  if(page.blocks.length<=TIMELINE_WINDOW_LIMIT)return page;
  return {...page,
    blocks:direction==="older"?page.blocks.slice(0,TIMELINE_WINDOW_LIMIT):page.blocks.slice(-TIMELINE_WINDOW_LIMIT),
    hasMoreOlder:page.hasMoreOlder||direction==="newer",
    hasMoreNewer:page.hasMoreNewer||direction==="older"};
}

/** Pages are complete input blocks. Preserve the opposite edge, and do not
 * advance the refresh watermark for previously loaded blocks on a partial read. */
export function extendTimelineWindow(current:TimelinePage,page:TimelinePage,direction:"older"|"newer"):TimelinePage{
  const blocks=new Map(current.blocks.map(block=>[block.id,block]));
  for(const block of page.blocks)if(!blocks.has(block.id)||page.latestSeq>=current.latestSeq)blocks.set(block.id,block);
  return boundTimelineWindow({
    blocks:[...blocks.values()].sort((a,b)=>a.id-b.id),
    latestSeq:Math.min(current.latestSeq,page.latestSeq),
    hasMoreOlder:direction==="older"?page.hasMoreOlder:current.hasMoreOlder,
    hasMoreNewer:direction==="newer"?page.hasMoreNewer:current.hasMoreNewer
  },direction);
}

export function timelineRefreshCursor(page:TimelinePage){
  const first=page.blocks[0]?.id,last=page.blocks.at(-1)?.id;
  return first===undefined?{}:{from:first,...(page.hasMoreNewer&&last!==undefined?{through:last}:{})};
}

export function containsBlockMessage(page:TimelinePage,id:number):boolean{
  return page.blocks.some(block=>id>=block.id&&id<=block.lastId);
}

/** Scroll-driven history loading, shared by the Mobile and Desktop timelines. */
export type HistoryDirection="older"|"newer";
export const HISTORY_PAGE_SIZE=5;
export const HISTORY_INITIAL_SIZE=HISTORY_PAGE_SIZE+1;
export interface TimelineMetrics {
  contentHeight: number;
  viewportHeight: number;
}

// Prefetch before the visible edge, not only when a scroll reaches the end.
export function historyPrefetchDirection(metrics:TimelineMetrics,offsetY:number,previousY:number):HistoryDirection|null{
  if(metrics.viewportHeight<=0||metrics.contentHeight<=0)return null;
  const delta=offsetY-previousY;
  const threshold=metrics.viewportHeight*1.5;
  if(delta<0&&offsetY<=threshold)return "older";
  if(delta>0&&Math.max(0,metrics.contentHeight-metrics.viewportHeight)-offsetY<=threshold)return "newer";
  return null;
}

export type HistoryCursors=Partial<Record<HistoryDirection,number>>;
export function historyCursor(page:TimelinePage|null,direction:HistoryDirection):number|undefined{
  if(!page||(direction==="older"?!page.hasMoreOlder:!page.hasMoreNewer))return undefined;
  return direction==="older"?page.blocks[0]?.id:page.blocks.at(-1)?.id;
}
export function historyFailed(page:TimelinePage|null,errors:HistoryCursors,direction:HistoryDirection):boolean{
  const cursor=historyCursor(page,direction);
  return cursor!==undefined&&errors[direction]===cursor;
}

// Limit the request to what can safely be retained without removing visible input.
export function historyRequestLimit(current:TimelinePage,direction:HistoryDirection,visibleMessageIds:readonly number[]):number{
  const evictionOrder=direction==="older"?[...current.blocks].reverse():current.blocks;
  const protectedIndex=evictionOrder.findIndex(block=>visibleMessageIds.some(id=>id>=block.id&&id<=block.lastId));
  const safeEvictions=protectedIndex<0?evictionOrder.length:protectedIndex;
  return Math.max(0,Math.min(HISTORY_PAGE_SIZE,TIMELINE_WINDOW_LIMIT-current.blocks.length+safeEvictions));
}

// A bounded window may discard the opposite edge, but never the reader's
// currently visible input block. Defer that merge until they move away.
export function extendVisibleHistory(current:TimelinePage,page:TimelinePage,direction:HistoryDirection,visibleMessageIds:readonly number[]):TimelinePage|null{
  const merged=extendTimelineWindow(current,page,direction);
  if(visibleMessageIds.some(id=>!merged.blocks.some(block=>id>=block.id&&id<=block.lastId)))return null;
  return merged;
}
