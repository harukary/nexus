import {describe,expect,it,vi} from "vitest";
import {NexusApiClient} from "@nexus/client/client";
import {applyConversationSync,mergeConversationSnapshot,readConversationSync} from "@nexus/client/conversationSync";
import type {ConversationSnapshot,ConversationSyncResponse,ConversationSyncUnchanged} from "@nexus/client/types";

type Full=Extract<ConversationSyncResponse,{resetRequired:false}>;
const delta=(cursor:number,conversationId="c")=>({resetRequired:false as const,cursor,latestSeq:cursor,hasMore:false,
  conversation:{conversationId},messages:[],turns:[]});
const full=(cursor:number,extrasRevision:string|undefined,over:Record<string,unknown>={},conversationId="c")=>({
  ...delta(cursor,conversationId),aiSettings:{revision:1},executionContext:null,project:{id:"p",name:"P"},
  interactions:[{id:"ask"}],queue:{revision:2,items:[]},turnSteer:true,recoveryRequired:false,workTarget:null,goal:{id:"g"},
  ...(extrasRevision?{extrasRevision}:{}),...over}) as unknown as Full;
const omitted=(cursor:number,extrasRevision:string)=>({...delta(cursor),extrasRevision}) as unknown as ConversationSyncUnchanged;
const snapshot=(conversationId="c")=>({conversation:{conversationId},messages:[],turns:[],latestSeq:1}) as unknown as ConversationSnapshot;

/** A cache plus a Host that answers with the queued responses. */
function reader(initial:ConversationSnapshot,...responses:(ConversationSyncResponse|ConversationSyncUnchanged)[]){
  const state={cache:initial};
  const read=vi.fn(async(_revision?:string)=>responses.shift()!);
  const sync=async()=>{
    const response=await readConversationSync(state.cache.conversation.conversationId,()=>state.cache.extrasBasis,read);
    if(!response.resetRequired)state.cache=applyConversationSync(state.cache,response);
    return response;
  };
  return {state,read,sync,revisions:()=>read.mock.calls.map(call=>call[0])};
}

describe("timeline sync extras",()=>{
  it("restores omitted extras from the basis and keeps null apart from omission",async()=>{
    const h=reader(snapshot(),full(2,"r1"),omitted(3,"r1"),full(4,"r2",{goal:null,project:null,interactions:[]}),omitted(5,"r2"));
    await h.sync();
    const restored=await h.sync();
    expect(restored).toMatchObject({cursor:3,goal:{id:"g"},project:{id:"p"},interactions:[{id:"ask"}]});
    expect(h.state.cache).toMatchObject({latestSeq:3,goal:{id:"g"}});
    await h.sync();
    await h.sync();
    expect(h.state.cache).toMatchObject({latestSeq:5,goal:null,project:null,interactions:[]});
    expect(h.revisions()).toEqual([undefined,"r1","r1","r2"]);
  });

  it("does not regress a Queue confirmed by a mutation",async()=>{
    const h=reader(snapshot(),full(2,"r1"),omitted(3,"r1"));
    await h.sync();
    h.state.cache={...h.state.cache,queue:{revision:9,items:[]} as never};
    await h.sync();
    expect(h.state.cache.queue?.revision).toBe(9);
  });

  it("reads once more without a revision when the basis was replaced in flight",async()=>{
    for(const replacement of [undefined,"other"]){
      const h=reader(snapshot(),full(2,"r1"));
      await h.sync();
      h.read.mockImplementationOnce(async()=>{
        h.state.cache=replacement?applyConversationSync(h.state.cache,full(2,replacement))
          :mergeConversationSnapshot(h.state.cache,{...snapshot(),latestSeq:2});
        return omitted(3,"r1");
      }).mockImplementationOnce(async()=>full(3,"r3"));
      await h.sync();
      expect(h.revisions()).toEqual([undefined,"r1",undefined]);
      expect(h.state.cache.extrasBasis?.extrasRevision).toBe("r3");
    }
  });

  it("stops after one unconditional read",async()=>{
    const h=reader(snapshot(),omitted(2,"r1"),omitted(2,"r1"));
    await expect(h.sync()).rejects.toThrow("not held");
    expect(h.read).toHaveBeenCalledTimes(2);
  });

  it("never uses the basis of another Thread",async()=>{
    const other=applyConversationSync(snapshot("other"),full(2,"r1",{},"other"));
    const h=reader({...snapshot(),extrasBasis:other.extrasBasis},full(2,"r2"));
    await h.sync();
    expect(h.revisions()).toEqual([undefined]);
  });

  it("treats a Host without revisions as before",async()=>{
    const h=reader(snapshot(),full(2,undefined),full(3,undefined));
    await h.sync();
    await h.sync();
    expect(h.state.cache.extrasBasis).toBeUndefined();
    expect(h.revisions()).toEqual([undefined,undefined]);
  });

  it("sends the revision header only when a basis is held",async()=>{
    const headers:unknown[]=[];
    const client=new NexusApiClient({origin:"https://host.test",token:"fixture",fetchImpl:(async(_url:string,init?:RequestInit)=>{
      headers.push((init?.headers as Record<string,string>)["X-Nexus-Extras-Revision"]);
      return Response.json({});
    }) as unknown as typeof fetch});
    await client.getConversationSync("c",1);
    await client.getConversationSync("c",1,undefined,"r1");
    expect(headers).toEqual([undefined,"r1"]);
  });
});
