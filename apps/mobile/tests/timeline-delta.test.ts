import {describe,expect,it,vi} from "vitest";
import {NexusApiClient} from "@nexus/client/client";
import {createTimelineRefresher,restoreTimelinePage,shareTimelinePage,UNKNOWN_BLOCK_DIGEST} from "@nexus/client/timeline";
import type {TimelineBlock,TimelineDeltaBlock,TimelineDeltaPage,TimelinePage} from "@nexus/client/types";

const block=(id:number,lastId=id):TimelineBlock=>({id,lastId,backend:"codex",running:false,parts:[]});
const page=(blocks:TimelineBlock[],latestSeq=1):TimelinePage=>({blocks,latestSeq,hasMoreOlder:false,hasMoreNewer:false});
const delta=(blocks:TimelineDeltaBlock[],latestSeq=2):TimelineDeltaPage=>({view:"delta",blocks,latestSeq,hasMoreOlder:true,hasMoreNewer:false});
const digest=(char:string)=>char.repeat(32);
const full=(id:number,char:string,lastId=id):TimelineDeltaBlock=>({id,digest:digest(char),block:block(id,lastId)});
const same=(id:number,char:string):TimelineDeltaBlock=>({id,digest:digest(char),unchanged:true});

describe("timeline delta restore",()=>{
  const held=block(1),basis=new Map([[1,{digest:digest("a"),block:held}]]);
  it("follows the Host's order and reuses the held block",()=>{
    const restored=restoreTimelinePage(delta([full(2,"b"),same(1,"a")]),basis)!;
    expect(restored).toEqual({blocks:[block(2),held],latestSeq:2,hasMoreOlder:true,hasMoreNewer:false});
    expect(restored.blocks[1]).toBe(held);
  });
  it.each([
    ["a reference that was not held",[same(2,"a")]],
    ["a digest that does not match",[same(1,"b")]],
    ["a repeated ID",[same(1,"a"),full(1,"b")]],
    ["a block under another ID",[{id:3,digest:digest("c"),block:block(4)}]]
  ])("rejects %s",(_,entries)=>{
    expect(restoreTimelinePage(delta(entries),basis)).toBeNull();
  });
});

describe("timeline refresher",()=>{
  const reader=(...answers:(TimelinePage|TimelineDeltaPage)[])=>({
    getTimeline:vi.fn(async()=>page([block(9)],3)),
    getTimelineDelta:vi.fn(async(..._:unknown[])=>answers.shift()!)
  });
  const offered=(client:ReturnType<typeof reader>,call:number)=>client.getTimelineDelta.mock.calls[call]![2];

  it("offers the digests of the published blocks, only to their client and Thread",async()=>{
    const refresh=createTimelineRefresher();
    const client=reader(delta([full(1,"a"),full(2,"b")]),delta([same(1,"a"),full(2,"c",5)],3),delta([]),delta([]));
    const mounted=page([block(1),block(2)]);
    const first=await refresh(client,"thread",{},mounted);
    expect(offered(client,0)).toEqual([{id:1,digest:UNKNOWN_BLOCK_DIGEST},{id:2,digest:UNKNOWN_BLOCK_DIGEST}]);
    const published=shareTimelinePage(mounted,first.page);
    first.remember(published);
    const second=await refresh(client,"thread",{},published);
    expect(offered(client,1)).toEqual([{id:1,digest:digest("a")},{id:2,digest:digest("b")}]);
    expect(second.page.blocks[0]).toBe(published.blocks[0]);
    const next=shareTimelinePage(published,second.page);
    second.remember(next);
    await refresh(client,"other",{},next);
    expect(offered(client,2)).toEqual([{id:1,digest:UNKNOWN_BLOCK_DIGEST},{id:2,digest:UNKNOWN_BLOCK_DIGEST}]);
    const otherHost=reader(delta([]));
    await refresh(otherHost,"thread",{},next);
    expect(offered(otherHost,0)).toEqual(offered(client,2));
    await refresh(client,"thread",{},next);
    expect(offered(client,3)).toEqual([{id:1,digest:digest("a")},{id:2,digest:digest("c")}]);
  });

  it("offers at most the newest 20 blocks",async()=>{
    const client=reader(delta([]));
    await createTimelineRefresher()(client,"thread",{},page(Array.from({length:25},(_,index)=>block(index+1))));
    expect((offered(client,0) as {id:number}[]).map(entry=>entry.id)).toEqual(Array.from({length:20},(_,index)=>index+6));
  });

  it("accepts an older Host's full page as it is",async()=>{
    const answer=page([block(1)],2),client=reader(answer);
    expect((await createTimelineRefresher()(client,"thread",{},page([block(1)]))).page).toBe(answer);
    expect(client.getTimeline).not.toHaveBeenCalled();
  });

  it.each([
    ["a missing reference",[same(7,"a")]],
    ["a mismatched digest",[same(1,"a")]],
    ["a repeated ID",[full(1,"a"),full(1,"a")]]
  ])("reads the full page exactly once after %s",async(_,entries)=>{
    const client=reader(delta(entries));
    const result=await createTimelineRefresher()(client,"thread",{from:1},page([block(1)]));
    expect(result.page).toEqual(page([block(9)],3));
    expect(client.getTimeline).toHaveBeenCalledTimes(1);
    expect(client.getTimeline).toHaveBeenCalledWith("thread",{from:1},undefined);
    expect(client.getTimelineDelta).toHaveBeenCalledTimes(1);
  });
});

describe("timeline requests",()=>{
  it("sends the header only when offering held blocks",async()=>{
    const fetchImpl=vi.fn(async(_url:unknown,_init?:RequestInit)=>new Response(JSON.stringify(page([]))));
    const client=new NexusApiClient({origin:"https://host.example",token:"t",fetchImpl:fetchImpl as unknown as typeof fetch});
    await client.getTimeline("c",{limit:20});
    await client.getTimelineDelta("c",{from:1},[{id:1,digest:digest("a")},{id:2,digest:digest("b")}]);
    await client.getTimelineDelta("c",{},[]);
    const sent=fetchImpl.mock.calls.map(([url,init])=>[String(url),(init!.headers as Record<string,string>)["X-Nexus-Timeline-Blocks"]]);
    expect(sent).toEqual([
      ["https://host.example/api/conversations/c/timeline?limit=20",undefined],
      ["https://host.example/api/conversations/c/timeline?from=1",`1.${digest("a")},2.${digest("b")}`],
      ["https://host.example/api/conversations/c/timeline?",undefined]
    ]);
  });
});
