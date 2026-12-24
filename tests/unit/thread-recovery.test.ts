import {afterEach,describe,expect,it,vi} from "vitest";
import {EventBus} from "../../src/core/event-bus.js";
import {ThreadRecoveryManager} from "../../src/execution/thread-recovery.js";
import {SqliteStore} from "../../src/storage/sqlite.js";
import {applyTestMigrations} from "../helpers/migrations.js";

describe("native session recovery observation",()=>{
  const stores:SqliteStore[]=[];
  afterEach(()=>{for(const store of stores.splice(0))store.close();});
  function setup(getThreadRunState:()=>Promise<{running:boolean}>){
    const store=new SqliteStore(":memory:");stores.push(store);applyTestMigrations(store);
    const ws="default",conversationId="thread-owner",threadId="native-id";
    const identity={workspaceId:ws,conversationId,actorId:"operator",requestId:"r"};
    store.conversations.reserveSend({...identity,requestHash:"hash"});
    store.conversations.acceptedSend({...identity,origin:"human",inputKey:"r",text:"Question",backendKind:"codex",backendSessionId:threadId,turnId:"turn",mode:"start"});
    store.conversations.markTurn({workspaceId:ws,backendKind:"codex",backendSessionId:threadId,turnId:"turn",status:"completed"});
    const probe=vi.fn(getThreadRunState);
    const manager=new ThreadRecoveryManager({workspaceId:ws,store,eventBus:new EventBus(),appServerClient:{getThreadRunState:probe}});
    const hint=()=>manager.noteRolloutMissingHint({threadId});
    return {store,ws,conversationId,threadId,probe,hint};
  }
  it("does not mark recovery from a hint when the native session is available",async()=>{
    const {store,ws,conversationId,probe,hint}=setup(async()=>({running:false}));
    hint();hint();
    await vi.waitFor(()=>expect(store.listEventLogs(10).some(x=>x.eventType==="codex.recovery_probe_succeeded")).toBe(true));
    expect(probe).toHaveBeenCalledTimes(1);
    expect(store.conversations.requiresRecovery(ws,conversationId)).toBe(false);
  });
  it("marks explicit recovery without deleting the binding or history",async()=>{
    const {store,ws,conversationId,threadId,hint}=setup(async()=>{throw new Error("no rollout found for thread id native-id");});
    hint();
    await vi.waitFor(()=>expect(store.conversations.requiresRecovery(ws,conversationId)).toBe(true));
    expect(store.getBackendSession({workspaceId:ws,conversationId,backendKind:"codex"})?.backendSessionId).toBe(threadId);
    expect(store.conversations.listMessages(ws,conversationId,10).map(m=>m.text)).toEqual(["Question"]);
  });
  it("does not mark recovery on transient errors",async()=>{
    const {store,ws,conversationId,hint}=setup(async()=>{throw new Error("temporary rpc timeout");});
    hint();
    await vi.waitFor(()=>expect(store.listEventLogs(10).some(x=>x.eventType==="codex.recovery_probe_failed")).toBe(true));
    expect(store.conversations.requiresRecovery(ws,conversationId)).toBe(false);
  });
  it("does not apply a delayed missing-session probe after native head replacement",async()=>{
    let reject!:(error:Error)=>void;
    const {store,ws,conversationId,probe,hint}=setup(()=>new Promise((_resolve,fail)=>{reject=fail;}));
    hint();
    await vi.waitFor(()=>expect(probe).toHaveBeenCalledOnce());
    const next={workspaceId:ws,conversationId,actorId:"operator",requestId:"next"};
    store.conversations.reserveSend({...next,requestHash:"next"});
    store.conversations.acceptedSend({...next,origin:"human",inputKey:"next",text:"Follow up",backendKind:"claude",backendSessionId:"new-native",turnId:"next-turn",mode:"start"});
    reject(new Error("thread not found"));
    await new Promise(resolve=>setImmediate(resolve));
    expect(store.conversations.requiresRecovery(ws,conversationId)).toBe(false);
  });
});
