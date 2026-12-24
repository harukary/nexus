import {describe,expect,it,vi} from "vitest";
vi.mock("@react-native-async-storage/async-storage",()=>({default:{}}));
import {LocalStateStore} from "../src/state/localStore";

function storage(initial:Record<string,string>){
  const data=new Map(Object.entries(initial));
  return {
    getAllKeys:async()=>[...data.keys()],
    multiGet:async(keys:readonly string[])=>keys.map(key=>[key,data.get(key)??null] as [string,string|null]),
    multiSet:async()=>{},
    setItem:async(key:string,value:string)=>{data.set(key,value);},
    removeItem:async(key:string)=>{data.delete(key);}
  };
}

describe("thread draft markers",()=>{
  it("restores saved drafts and notifies lists only when a marker changes",async()=>{
    const saved=JSON.stringify({text:"unsent",fileRefs:[],artifactIds:[],updatedAt:1});
    const blank=JSON.stringify({text:"  ",fileRefs:[],artifactIds:[],updatedAt:1});
    const store=new LocalStateStore(storage({"nexus.draft.host::saved":saved,"nexus.draft.host::blank":blank}) as never);
    await store.hydrateDraftMarkers();
    expect([store.hasDraft("host","saved"),store.hasDraft("host","blank")]).toEqual([true,false]);
    const listener=vi.fn();
    store.subscribeDraftMarkers(listener);
    store.setDraft("host","typed",{text:"a"});
    store.setDraft("host","typed",{text:"ab"});
    expect(listener).toHaveBeenCalledTimes(1);
    store.clearDraft("host","typed");
    expect(store.hasDraft("host","typed")).toBe(false);
    await store.clearHost("host");
    expect(store.hasDraft("host","saved")).toBe(false);
  });
});
