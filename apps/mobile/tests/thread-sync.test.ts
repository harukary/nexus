import {QueryClient} from "@tanstack/react-query";
import {NexusApiError} from "@nexus/client/client";
import type {SseConnectionState} from "@nexus/client/sse";
import type {ConversationEvent} from "@nexus/client/types";
import {afterEach,beforeEach,describe,expect,it,vi} from "vitest";
import {createSyncScheduler,createSyncUrgency} from "../src/features/conversation/syncScheduler";
import {useThreadSync} from "../src/features/conversation/useThreadSync";

// The hook runs without a renderer: effects are captured and started by hand.
const harness=vi.hoisted(()=>({
  effects:[] as (()=>void|(()=>void))[],
  sse:null as null|{onEvent:(event:ConversationEvent)=>void;onStateChange:(state:SseConnectionState)=>void},
  appState:null as null|((state:string)=>void),
  auth:null as unknown,
  queryClient:null as unknown
}));
vi.mock("react",()=>({
  useState:(initial:unknown)=>[initial,()=>undefined],
  useMemo:(create:()=>unknown)=>create(),
  useCallback:(callback:unknown)=>callback,
  useEffect:(effect:()=>void)=>{harness.effects.push(effect);}
}));
vi.mock("react-native",()=>({AppState:{addEventListener:(_:string,listener:(state:string)=>void)=>{
  harness.appState=listener;
  return {remove:()=>{harness.appState=null;}};
}}}));
vi.mock("@tanstack/react-query",async importOriginal=>({
  ...await importOriginal<typeof import("@tanstack/react-query")>(),
  useQueryClient:()=>harness.queryClient,
  useQuery:({queryKey}:{queryKey:readonly unknown[]})=>({data:(harness.queryClient as QueryClient).getQueryData(queryKey)})
}));
vi.mock("@nexus/client/sse",()=>({ConversationSseClient:class{
  constructor(options:NonNullable<typeof harness.sse>){harness.sse=options;}
  start(){} pause(){} resume(){} close(){}
}}));
vi.mock("../src/state/authStore",()=>({useAuth:()=>harness.auth}));
vi.mock("../src/state/screenActivity",()=>({useScreenActive:()=>true}));

const event=(type:string,payload:Record<string,unknown>={}):ConversationEvent=>
  ({seq:1,conversationId:"c",type,payload,createdAt:""});
const partial=(messageId=1)=>event("message.upserted",{messageId,phase:"streaming"});
const deferred=<T>()=>{
  let resolve!:(value:T)=>void;
  const promise=new Promise<T>(done=>{resolve=done;});
  return {promise,resolve};
};
const tick=(ms=0)=>vi.advanceTimersByTimeAsync(ms);

beforeEach(()=>{vi.useFakeTimers();});
afterEach(()=>{vi.useRealTimers();});

describe("sync urgency",()=>{
  it("delays only repeated reply checkpoints and Turn metadata",()=>{
    const urgency=createSyncUrgency();
    expect(urgency(partial(1))).toBe("immediate");
    expect(urgency(partial(1))).toBe("throttled");
    expect(urgency(partial(2))).toBe("immediate");
    expect(urgency(event("message.upserted",{messageId:2,phase:"delta"}))).toBe("throttled");
    expect(urgency(event("turn.metadata",{turnId:"t"}))).toBe("throttled");
    for(const phase of ["final","partial","intermediate","unconfirmed"]){
      expect(urgency(event("message.upserted",{messageId:1,phase}))).toBe("immediate");
    }
    for(const type of ["turn.started","turn.completed","turn.failed","turn.interrupted","interaction.opened",
      "interaction.updated","interaction.resolved","queue.changed","sync.reset_required","future.event"]){
      expect(urgency(event(type))).toBe("immediate");
    }
  });
});

describe("sync scheduler",()=>{
  it("flushes at the deadline of the first request, without extending it",async()=>{
    const run=vi.fn(async()=>undefined);
    const scheduler=createSyncScheduler(run,1_000);
    for(let i=0;i<9;i+=1){scheduler.request("throttled");await tick(100);}
    expect(run).not.toHaveBeenCalled();
    await tick(100);
    expect(run).toHaveBeenCalledTimes(1);
    scheduler.request("throttled");
    await tick(999);
    expect(run).toHaveBeenCalledTimes(1);
    await tick(1);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("lets an immediate request replace a waiting one",async()=>{
    const run=vi.fn(async()=>undefined);
    const scheduler=createSyncScheduler(run,1_000);
    scheduler.request("throttled");
    scheduler.request("immediate");
    scheduler.request("immediate");
    await tick();
    expect(run).toHaveBeenCalledTimes(1);
    await tick(2_000);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("reruns right after the flight for an immediate request or an expired deadline",async()=>{
    const flights:ReturnType<typeof deferred<void>>[]=[];
    const run=vi.fn(()=>{const flight=deferred<void>();flights.push(flight);return flight.promise;});
    const scheduler=createSyncScheduler(run,1_000);
    scheduler.request("immediate");
    await tick();
    scheduler.request("immediate");
    scheduler.request("throttled");
    flights[0]!.resolve();
    await tick();
    expect(run).toHaveBeenCalledTimes(2);
    scheduler.request("throttled");
    await tick(1_000);
    expect(run).toHaveBeenCalledTimes(2);
    flights[1]!.resolve();
    await tick();
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("cancels timers and reruns on dispose",async()=>{
    const flight=deferred<void>();
    const run=vi.fn(()=>flight.promise);
    const scheduler=createSyncScheduler(run,1_000);
    scheduler.request("immediate");
    await tick();
    scheduler.request("immediate");
    scheduler.dispose();
    flight.resolve();
    await tick(2_000);
    expect(run).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("useThreadSync",()=>{
  const queue=(revision:number)=>({revision,items:[]});
  const response=(cursor:number,extra:Record<string,unknown>={})=>({
    resetRequired:false,cursor,latestSeq:cursor,hasMore:false,conversation:{conversationId:"c"},
    messages:[],turns:[],queue:queue(1),...extra
  });
  let client:QueryClient;
  const sync=vi.fn();
  const open=()=>{
    const hook=useThreadSync("c");
    client.setQueryData(hook.snapshotKey,{conversation:{conversationId:"c"},messages:[],turns:[],latestSeq:1,queue:queue(5)});
    // The effect reads the snapshot presence captured at render time.
    harness.effects.length=0;
    useThreadSync("c");
    const close=harness.effects.at(-1)!() as ()=>void;
    const read=()=>client.getQueryData<{latestSeq:number;queue:{revision:number}}>(hook.snapshotKey);
    return {key:hook.snapshotKey,read,close};
  };

  beforeEach(()=>{
    client=new QueryClient();
    harness.queryClient=client;
    harness.effects.length=0;
    sync.mockReset().mockImplementation(async()=>response(2));
    harness.auth={apiClient:{getConversationSync:sync},activeProfile:{serverId:"s",deviceId:"d",origin:"https://host"},
      activeToken:"token",markRevoked:vi.fn()};
  });
  afterEach(()=>{client.clear();});

  it("syncs a new reply at once, then coalesces its checkpoints",async()=>{
    const {close}=open();
    await tick();
    harness.sse!.onEvent(partial());
    await tick();
    expect(sync).toHaveBeenCalledTimes(2);
    for(let i=0;i<4;i+=1){harness.sse!.onEvent(partial());await tick(250);}
    expect(sync).toHaveBeenCalledTimes(3);
    harness.sse!.onEvent(partial());
    harness.sse!.onEvent(event("turn.completed"));
    await tick();
    expect(sync).toHaveBeenCalledTimes(4);
    close();
  });

  it("drains pages without waiting and advances only to the received cursor",async()=>{
    sync.mockImplementationOnce(async()=>response(2,{latestSeq:9,hasMore:true,queue:queue(4)}))
      .mockImplementationOnce(async()=>response(3,{latestSeq:9}));
    const {read,close}=open();
    await tick();
    expect(sync.mock.calls.map(call=>call[1])).toEqual([1,2]);
    expect(read()).toMatchObject({latestSeq:3,queue:{revision:5}});
    close();
  });

  it("reads the snapshot again when a page makes no progress or a request fails",async()=>{
    const refetch=vi.spyOn(client,"refetchQueries");
    sync.mockImplementationOnce(async()=>response(1,{hasMore:true}));
    const {close}=open();
    await tick();
    expect(refetch).toHaveBeenCalledTimes(1);
    sync.mockRejectedValueOnce(new NexusApiError("network","offline"));
    harness.sse!.onStateChange("offline");
    harness.sse!.onStateChange("connected");
    await tick();
    expect(refetch).toHaveBeenCalledTimes(2);
    close();
  });

  it("does not answer a rejected credential with a snapshot read",async()=>{
    const refetch=vi.spyOn(client,"refetchQueries");
    sync.mockRejectedValueOnce(new NexusApiError("unauthenticated","revoked",401));
    const {close}=open();
    await tick();
    expect(refetch).not.toHaveBeenCalled();
    close();
  });

  it("resets only the cache the request was based on",async()=>{
    const reset=vi.spyOn(client,"resetQueries");
    const flight=deferred<unknown>();
    sync.mockImplementationOnce(()=>flight.promise);
    const {key,read,close}=open();
    await tick();
    client.setQueryData(key,{...read(),latestSeq:7});
    flight.resolve({resetRequired:true});
    await tick();
    expect(reset).not.toHaveBeenCalled();
    sync.mockImplementationOnce(async()=>({resetRequired:true}));
    harness.sse!.onEvent(event("sync.reset_required"));
    await tick();
    expect(reset).toHaveBeenCalledTimes(1);
    close();
  });

  it("syncs on reconnect and foreground, but not twice on the first connection",async()=>{
    const {close}=open();
    harness.sse!.onStateChange("connecting");
    harness.sse!.onStateChange("connected");
    await tick();
    expect(sync).toHaveBeenCalledTimes(1);
    harness.sse!.onStateChange("reconnecting");
    harness.sse!.onStateChange("connected");
    await tick();
    expect(sync).toHaveBeenCalledTimes(2);
    harness.appState!("background");
    await tick(20_000);
    expect(sync).toHaveBeenCalledTimes(2);
    harness.appState!("active");
    await tick();
    expect(sync).toHaveBeenCalledTimes(3);
    await tick(10_001);
    expect(sync).toHaveBeenCalledTimes(4);
    close();
  });

  it("drops the pending timer and late responses of a closed connection",async()=>{
    const flight=deferred<unknown>();
    sync.mockImplementationOnce(()=>flight.promise);
    const {read,close}=open();
    await tick();
    harness.sse!.onEvent(event("turn.metadata"));
    close();
    expect((sync.mock.calls[0]![2] as AbortSignal).aborted).toBe(true);
    flight.resolve(response(8));
    await tick(20_000);
    expect(read()!.latestSeq).toBe(1);
    expect(sync).toHaveBeenCalledTimes(1);
  });
});
