import type {ConversationSnapshot,TimelineBlock,TimelineDeltaPage,TimelinePage} from "@nexus/client/types";
import {afterEach,beforeEach,describe,expect,it,vi} from "vitest";
import {useThreadTimeline} from "../src/features/conversation/useThreadTimeline";
import {timelineRetryDelayMs} from "../src/utils/pollingPolicy";

// The hook runs without a renderer: a minimal hook store re-renders until state settles.
const harness=vi.hoisted(()=>({
  slots:[] as any[],index:0,dirty:false,effects:[] as {cleanup:()=>void;run:()=>void}[],auth:null as unknown,screenActive:true
}));
vi.mock("react",()=>{
  const slot=(create:()=>unknown)=>{
    const index=harness.index++;
    if(!(index in harness.slots))harness.slots[index]=create();
    return harness.slots[index];
  };
  const changed=(before:unknown[]|undefined,next:unknown[]|undefined)=>
    !before||!next||next.some((value,index)=>!Object.is(value,before[index]));
  return {
    useState:(initial:unknown)=>{
      const state=slot(()=>({value:typeof initial==="function"?initial():initial}));
      return [state.value,(next:unknown)=>{
        const value=typeof next==="function"?next(state.value):next;
        if(!Object.is(value,state.value)){state.value=value;harness.dirty=true;}
      }];
    },
    useRef:(initial:unknown)=>slot(()=>({current:initial})),
    useMemo:(create:()=>unknown)=>create(),
    useEffect:(effect:()=>void|(()=>void),deps?:unknown[])=>{
      const state=slot(()=>({}));
      if(!changed(state.deps,deps))return;
      state.deps=deps;
      harness.effects.push({cleanup:()=>state.cleanup?.(),run:()=>{state.cleanup=effect()||undefined;}});
    }
  };
});
vi.mock("react-native",()=>({Alert:{alert:()=>undefined},Platform:{OS:"ios"}}));
vi.mock("../src/state/authStore",()=>({useAuth:()=>harness.auth}));
vi.mock("../src/state/screenActivity",()=>({useScreenActive:()=>harness.screenActive}));
vi.mock("../src/i18n/I18nProvider",()=>({useI18n:()=>({locale:"en"})}));

const block=(id:number,running=false):TimelineBlock=>({id,lastId:id,backend:"codex",running,parts:[]});
const page=(blocks:TimelineBlock[],latestSeq:number,hasMoreNewer=false):TimelinePage=>
  ({blocks,latestSeq,hasMoreOlder:false,hasMoreNewer});
const digest=(char:string)=>char.repeat(32);
const deferred=<T>()=>{
  let resolve!:(value:T)=>void;
  const promise=new Promise<T>(done=>{resolve=done;});
  return {promise,resolve};
};

let latestSeq=1;
let hook:ReturnType<typeof useThreadTimeline>;
const render=()=>{
  do{
    harness.dirty=false;harness.index=0;harness.effects=[];
    hook=useThreadTimeline({conversationId:"c",activeTab:"chat",markReadSeq:()=>undefined,
      snapshot:{latestSeq} as ConversationSnapshot});
    // As React does: every stale cleanup runs before any new effect.
    harness.effects.forEach(effect=>effect.cleanup());
    harness.effects.forEach(effect=>effect.run());
  }while(harness.dirty);
};
const tick=async(ms=0)=>{
  for(let step=0;step<3;step++){
    await vi.advanceTimersByTimeAsync(step?0:ms);
    render();
  }
};
const client={getTimeline:vi.fn(),getTimelineDelta:vi.fn()};
const open=async(initial:TimelinePage)=>{
  client.getTimeline.mockResolvedValueOnce(initial);
  render();
  await tick();
};
const advance=async(seq:number)=>{latestSeq=seq;await tick();};
const scroll=(y:number)=>hook.onScroll({nativeEvent:{contentOffset:{x:0,y},
  contentSize:{width:1,height:2000},layoutMeasurement:{width:1,height:500}}} as never);

beforeEach(()=>{
  vi.useFakeTimers();
  vi.stubGlobal("requestAnimationFrame",(run:()=>void)=>setTimeout(run,0));
  vi.stubGlobal("cancelAnimationFrame",(id:ReturnType<typeof setTimeout>)=>clearTimeout(id));
  client.getTimeline.mockReset();client.getTimelineDelta.mockReset();
  Object.assign(harness,{slots:[],screenActive:true,auth:{apiClient:client,activeProfile:{serverId:"s"}}});
  latestSeq=1;
});
afterEach(()=>{vi.useRealTimers();vi.unstubAllGlobals();});

describe("mounted timeline refresh",()=>{
  it("restores a delta over the mounted window and keeps unchanged blocks",async()=>{
    await open(page([block(1)],1));
    client.getTimelineDelta.mockResolvedValueOnce({view:"delta",latestSeq:2,hasMoreOlder:false,hasMoreNewer:false,
      blocks:[{id:1,digest:digest("a"),block:block(1)},{id:2,digest:digest("b"),block:block(2,true)}]} satisfies TimelineDeltaPage);
    await advance(2);
    const first=hook.timelineWindow!.blocks[0];
    client.getTimelineDelta.mockResolvedValueOnce({view:"delta",latestSeq:3,hasMoreOlder:false,hasMoreNewer:false,
      blocks:[{id:1,digest:digest("a"),unchanged:true},{id:2,digest:digest("c"),block:block(2)}]} satisfies TimelineDeltaPage);
    await advance(3);
    expect(client.getTimelineDelta.mock.calls[1]![2]).toEqual([{id:1,digest:digest("a")},{id:2,digest:digest("b")}]);
    expect(hook.timelineWindow).toEqual(page([block(1),block(2)],3));
    expect(hook.timelineWindow!.blocks[0]).toBe(first);
    expect(client.getTimeline).toHaveBeenCalledTimes(1);
  });

  it("retries a failed refresh with backoff until the stream catches up",async()=>{
    await open(page([block(1)],1));
    client.getTimelineDelta.mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(page([block(1),block(2)],2));
    await advance(2);
    expect(hook.timelineRefreshError).toBe(true);
    await tick(999);
    expect(client.getTimelineDelta).toHaveBeenCalledTimes(1);
    await tick(1);
    expect(client.getTimelineDelta).toHaveBeenCalledTimes(2);
    await tick(1999);
    expect(client.getTimelineDelta).toHaveBeenCalledTimes(2);
    await tick(1);
    expect(hook.timelineRefreshError).toBe(false);
    expect(hook.timelineWindow!.latestSeq).toBe(2);
  });

  it("retries at once on returning to the screen, and not while away",async()=>{
    await open(page([block(1)],1));
    client.getTimelineDelta.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(page([block(1)],2));
    await advance(2);
    harness.screenActive=false;
    await tick(60_000);
    expect(client.getTimelineDelta).toHaveBeenCalledTimes(1);
    harness.screenActive=true;
    await tick();
    expect(client.getTimelineDelta).toHaveBeenCalledTimes(2);
    expect(hook.timelineWindow!.latestSeq).toBe(2);
  });

  it("keeps the reader's range when they scroll up during a latest refresh",async()=>{
    const blocks=Array.from({length:20},(_,index)=>block(index+1));
    await open(page(blocks,1));
    hook.onScrollBeginDrag({} as never);
    render();
    scroll(1500);
    await tick();
    const response=deferred<TimelinePage>();
    client.getTimelineDelta.mockReturnValueOnce(response.promise).mockReturnValue(new Promise(()=>undefined));
    await advance(2);
    expect(client.getTimelineDelta.mock.calls[0]![1]).toEqual({limit:20});
    scroll(900);
    response.resolve(page([...blocks.slice(1),block(21)],2));
    await tick();
    expect(hook.timelineWindow!.blocks.map(entry=>entry.id)).toEqual(blocks.map(entry=>entry.id));
    expect(hook.timelineWindow!.latestSeq).toBe(1);
    expect(client.getTimelineDelta.mock.calls[1]![1]).toEqual({from:1,through:20});
  });

  it("drops a refresh that completes after navigation replaced the window",async()=>{
    await open(page([block(1)],1,true));
    const response=deferred<TimelinePage>();
    client.getTimelineDelta.mockReturnValueOnce(response.promise);
    await advance(2);
    client.getTimeline.mockResolvedValueOnce(page([block(9)],2));
    await hook.returnToLatest();
    response.resolve(page([block(1),block(2)],2,true));
    await tick();
    expect(hook.timelineWindow!.blocks.map(entry=>entry.id)).toEqual([9]);
  });

  it("caps the retry delay",()=>{
    expect([1,2,3,5,6,20].map(timelineRetryDelayMs)).toEqual([1000,2000,4000,16000,30000,30000]);
  });
});
