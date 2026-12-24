import { describe, expect, it, vi } from "vitest";
vi.mock("@react-native-async-storage/async-storage", () => ({ default: {} }));
import { LocalStateStore, createPendingSend,pendingQueueRequest } from "../src/state/localStore";
import { clearFileRangeCache, fileRangeCache, mergeFileRange } from "../src/utils/incrementalContent";
import type { FileContentResponse } from "@nexus/client/types";

function fixture(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  const storage = {
    getAllKeys: vi.fn(async () => [...data.keys()]),
    multiGet: vi.fn(async (keys: readonly string[]) => keys.map(key => [key, data.get(key) ?? null] as [string, string|null])),
    multiSet: vi.fn(async (pairs: readonly (readonly [string,string])[]) => { for(const [key,value] of pairs)data.set(key,value); }),
    setItem: vi.fn(async (key: string, value: string) => { data.set(key, value); }),
    removeItem: vi.fn(async (key: string) => { data.delete(key); })
  };
  const store = new LocalStateStore(storage as unknown as ConstructorParameters<typeof LocalStateStore>[0]);
  return {store, storage, data};
}
const draft = (text: string) => JSON.stringify({text, fileRefs: [], artifactIds: [], updatedAt: 1});

describe("bounded conversation local state", () => {
  it("hydrates read markers and only the opened conversation's private draft and send record", async () => {
    const {store, storage} = fixture({
      "nexus.draft.a::one": draft("one"),
      "nexus.draft.a::two": draft("two"),
      "nexus.read.a::one": "12"
    });
    await store.hydrateReadMarkers();
    expect(storage.multiGet).toHaveBeenCalledWith(["nexus.read.a::one"]);
    expect(store.getReadSeq("a","one")).toBe(12);
    await store.hydrateThread("a","one");
    expect(storage.multiGet).toHaveBeenLastCalledWith(["nexus.draft.a::one","nexus.pending.a::one"]);
    expect(store.getDraft("a","one").text).toBe("one");
    expect(store.getDraft("a","two").text).toBe("");
    expect(store.isThreadHydrated("a","two")).toBe(false);
    const coldReads=storage.multiGet.mock.calls.length;
    await store.hydrateThread("a","one");
    expect(storage.multiGet).toHaveBeenCalledTimes(coldReads); // Warm reopen reads no storage.
  });

  it("marks a backlog in one write and one notification without touching other hosts or drafts",async()=>{
    const {store,storage,data}=fixture({"nexus.read.a::seen":"16","nexus.read.b::t0":"2","nexus.draft.a::t0":draft("draft")});
    await store.hydrateReadMarkers();
    const listener=vi.fn();
    store.subscribeReads(listener);
    const backlog=new Map(Array.from({length:500},(_,i)=>["t"+i,i+1] as const));
    backlog.set("seen",4);
    await store.markRepliesRead("a",backlog);
    await store.markRepliesRead("a",backlog);
    expect(storage.multiSet).toHaveBeenCalledTimes(1);
    expect(storage.multiSet.mock.calls[0]![0]).toHaveLength(500);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(data.get("nexus.draft.a::t0")).toBe(draft("draft"));
    const reopened=new LocalStateStore(storage as unknown as ConstructorParameters<typeof LocalStateStore>[0]);
    await reopened.hydrateReadMarkers();
    expect([reopened.getReadSeq("a","t499"),reopened.getReadSeq("a","seen"),reopened.getReadSeq("b","t0")]).toEqual([500,16,2]);
  });

  it("does not regress either a bulk or an individual read racing on the same queue",async()=>{
    const {store,storage,data}=fixture();
    const gate=Promise.withResolvers<void>(),started=Promise.withResolvers<void>();
    storage.multiSet.mockImplementationOnce(async pairs=>{
      started.resolve();await gate.promise;
      for(const [key,value] of pairs)data.set(key,value);
    });
    const snapshot=new Map([["lower",7],["higher",7]]);
    const batch=store.markRepliesRead("a",snapshot);
    snapshot.set("lower",100); // A later projection must not enlarge the queued operation.
    await started.promise;
    store.markReadSeq("a","lower",4);
    store.markReadSeq("a","higher",12);
    gate.resolve();
    await batch;
    await vi.waitFor(()=>expect(data.get("nexus.read.a::higher")).toBe("12"));
    expect(data.get("nexus.read.a::lower")).toBe("7");
    expect([store.getReadSeq("a","lower"),store.getReadSeq("a","higher")]).toEqual([7,12]);
  });

  it("fails closed on hydration or storage failure and allows a retry",async()=>{
    const {store,storage,data}=fixture({"nexus.read.a::seen":"14"});
    const replies=new Map([["seen",2],["new",6]]);
    storage.getAllKeys.mockRejectedValueOnce(new Error("busy"));
    await expect(store.markRepliesRead("a",replies)).rejects.toThrow("load read markers");
    expect(storage.multiSet).not.toHaveBeenCalled();
    storage.multiSet.mockRejectedValueOnce(new Error("full"));
    await expect(store.markRepliesRead("a",replies)).rejects.toThrow("full");
    expect(store.getReadSeq("a","new")).toBe(0);
    await store.markRepliesRead("a",replies);
    expect([data.get("nexus.read.a::seen"),data.get("nexus.read.a::new")]).toEqual(["14","6"]);
  });

  it("drops obsolete queued reads and removes in-flight writes on unpair",async()=>{
    const {store,storage,data}=fixture({"nexus.read.b::one":"8"});
    const gate=Promise.withResolvers<void>(),started=Promise.withResolvers<void>();
    const generation=store.generation("a");
    storage.multiSet.mockImplementationOnce(async pairs=>{
      started.resolve();await gate.promise;
      for(const [key,value] of pairs)data.set(key,value);
    });
    const replies=new Map([["one",5]]);
    const batch=store.markRepliesRead("a",replies,generation);
    await started.promise;
    const clear=store.clearHost("a");
    gate.resolve();
    await Promise.all([batch,clear]);
    await store.markRepliesRead("a",replies,generation);
    expect(store.getReadSeq("a","one")).toBe(0);
    expect([...data]).toEqual([["nexus.read.b::one","8"]]);
    expect(storage.multiSet).toHaveBeenCalledTimes(1);
  });

  it("100 typing updates notify only the current thread and coalesce into one storage write", async () => {
    vi.useFakeTimers();
    try {
      const {store, storage, data} = fixture();
      const own=vi.fn(), other=vi.fn(), reads=vi.fn();
      const unsub=store.subscribeThread("a","one",own);
      const unsubOther=store.subscribeThread("a","two",other);
      const unsubReads=store.subscribeReads(reads);
      await store.hydrateThread("a","one");
      own.mockClear();
      for(let i=0;i<100;i++)store.setDraft("a","one",{text:String(i)});
      expect(storage.setItem).not.toHaveBeenCalled();
      expect(own).toHaveBeenCalledTimes(100);
      expect(other).not.toHaveBeenCalled();
      expect(reads).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(350);
      expect(storage.setItem).toHaveBeenCalledTimes(1);
      expect(JSON.parse(data.get("nexus.draft.a::one")!).text).toBe("99");
      unsub();unsubOther();unsubReads();
    } finally {vi.useRealTimers();}
  });

  it("flushes drafts on leave without delaying durable send reservations", async () => {
    const {store, storage, data}=fixture();
    await store.hydrateThread("a","one");
    store.setDraft("a","one",{text:"draft"});
    await store.flushThread("a","one");
    expect(storage.setItem).toHaveBeenCalledTimes(1);
    const pending=createPendingSend({clientRequestId:"id",text:"message"});
    await store.setPendingSendPersisted("a","one",pending);
    expect(JSON.parse(data.get("nexus.pending.a::one")!)).toEqual(pending);
    store.setDraft("a","one",{text:"obsolete"});
    store.clearDraft("a","one");
    await store.setPendingSendPersisted("a","one",null);
    expect(data.has("nexus.draft.a::one")).toBe(false);
    expect(data.has("nexus.pending.a::one")).toBe(false);
  });

  it("persists queue identity before consuming a draft, preserves it on failed storage removal, and never deletes newer drafts",async()=>{
    const {store,storage,data}=fixture({"nexus.draft.a::one":draft("queued text"),"nexus.draft.b::one":draft("other host")});
    await store.hydrateThread("a","one");
    const pending=createPendingSend({clientRequestId:"queue-fixture",text:"queued text",queue:{
      deviceId:"device",expectedSettings:{backend:"codex",model:"fixture",reasoningEffort:"high",revision:3},draftUpdatedAt:1
    }});
    await store.setPendingSendPersisted("a","one",pending);
    storage.removeItem.mockRejectedValueOnce(new Error("disk unavailable"));
    await expect(store.clearDraftIfUnchanged("a","one",1)).rejects.toThrow("disk unavailable");
    expect(store.getDraft("a","one").text).toBe("queued text");
    expect(JSON.parse(data.get("nexus.pending.a::one")!)).toEqual(pending);
    const reopened=new LocalStateStore(storage as unknown as ConstructorParameters<typeof LocalStateStore>[0]);
    await reopened.hydrateThread("a","one");
    expect(pendingQueueRequest(reopened.getPendingSend("a","one")!)).toEqual(pendingQueueRequest(pending));
    await reopened.clearDraftIfUnchanged("a","one",1);
    expect(data.has("nexus.draft.a::one")).toBe(false);
    reopened.setDraft("a","one",{text:"newer input"});
    await reopened.flushThread("a","one");
    await reopened.clearDraftIfUnchanged("a","one",1);
    await reopened.setPendingSendPersisted("a","one",null);
    expect(JSON.parse(data.get("nexus.draft.a::one")!).text).toBe("newer input");
    expect(data.has("nexus.pending.a::one")).toBe(false);
    expect(data.get("nexus.draft.b::one")).toBe(draft("other host"));
  });

  it("clears only disconnected host data and rejects old generation writes", async () => {
    const {store,data}=fixture({"nexus.draft.b::one":draft("keep"),"nexus.read.a::one":"7"});
    await store.hydrateReadMarkers();
    const generation=store.generation("a");
    store.setDraft("a","one",{text:"private"},generation);
    await store.flushThread("a","one");
    await store.setPendingSendPersisted("a","one",createPendingSend({clientRequestId:"id",text:"private"}),generation);
    store.setDraft("a","one",{text:"queued"},generation);
    await store.clearHost("a");
    store.setDraft("a","one",{text:"stale"},generation);
    await expect(store.setPendingSendPersisted("a","one",null,generation)).rejects.toThrow("Host connection changed");
    expect([...data.keys()]).toEqual(["nexus.draft.b::one"]);
    expect(store.getReadSeq("a","one")).toBe(0);
    await store.hydrateThread("a","one");
    expect(store.getDraft("a","one").text).toBe("");
    await store.hydrateThread("b","one");
    expect(store.getDraft("b","one").text).toBe("keep");
  });

  it("reserves one input and never lets a late receipt clear a newer reservation",async()=>{
    const {store,data}=fixture();
    await store.hydrateThread("a","one");
    const generation=store.generation("a");
    const first=createPendingSend({clientRequestId:"first",text:"one",deviceId:"device",draftUpdatedAt:1});
    const next=createPendingSend({clientRequestId:"next",text:"two",deviceId:"device",draftUpdatedAt:2});
    const attempts=await Promise.allSettled([
      store.setPendingSendPersisted("a","one",first,generation,null),
      store.setPendingSendPersisted("a","one",next,generation,null)
    ]);
    expect(attempts.map(result=>result.status)).toEqual(["fulfilled","rejected"]);
    expect(store.getPendingSend("a","one")).toEqual(first);
    await store.setPendingSendPersisted("a","one",null,generation,"first");
    await store.setPendingSendPersisted("a","one",next,generation,null);
    await expect(store.setPendingSendPersisted("a","one",null,generation,"first")).rejects.toThrow("Pending request changed");
    expect(JSON.parse(data.get("nexus.pending.a::one")!)).toEqual(next);
    expect(store.getPendingSend("a","one")).toEqual(next);
  });

  it("hydrates a cold child before reserving its input",async()=>{
    const first=createPendingSend({clientRequestId:"child-request",text:"one",deviceId:"original-device",draftUpdatedAt:1});
    const {store}=fixture({"nexus.pending.a::child":JSON.stringify(first)});
    await expect(store.setPendingSendPersisted("a","child",createPendingSend({clientRequestId:"different",text:"two"}),store.generation("a"),null)).rejects.toThrow("Pending request changed");
    expect(store.getPendingSend("a","child")).toEqual(first);
  });

  it("leaves hydration unconfirmed on storage failure and permits retry", async () => {
    const {store,storage}=fixture({"nexus.draft.a::one":draft("recover")});
    storage.multiGet.mockRejectedValueOnce(new Error("unavailable"));
    await store.hydrateThread("a","one");
    expect(store.isThreadHydrated("a","one")).toBe(false);
    expect(store.threadHydrationError("a","one")).toBe(true);
    await store.hydrateThread("a","one");
    expect(store.isThreadHydrated("a","one")).toBe(true);
    expect(store.getDraft("a","one").text).toBe("recover");
  });

  it("evicts cached file ranges for a disconnected host without evicting other hosts", () => {
    const range=mergeFileRange(null,{rootId:"r",path:"a",revision:"1",startLine:1,endLine:1,totalLines:1,lines:["text"],hasMore:false} as FileContentResponse);
    const a=JSON.stringify(["a","device1","p","r","a"]),b=JSON.stringify(["b","device2","p","r","a"]);
    fileRangeCache.set(a,range);
    fileRangeCache.set(b,range);
    clearFileRangeCache("a");
    expect(fileRangeCache.get(a)).toBeNull();
    expect(fileRangeCache.get(b)).toEqual(range);
    clearFileRangeCache("b");
  });
});
