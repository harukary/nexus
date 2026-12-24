import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {afterEach,describe,expect,it,vi} from "vitest";
import {createTestStore} from "../helpers/createTestStore.js";
import {ConversationService} from "../../src/conversations/service.js";
import {BrowserMaintenance,createBrowserOwnerPolicy} from "../../src/runtime/browser-maintenance.js";
import {createCodexBackendAdapter} from "../../src/backends/adapters/codex.js";
import {createClaudeBackendAdapter} from "../../src/backends/adapters/claude.js";
import {CompositeBackendClient} from "../../src/backends/composite.js";
import {observeThreadNativeIdle} from "../../src/conversations/native-idle.js";
import type {AgentConversationClient} from "../../src/backends/contract.js";
import {browserSessionIdentity,verifyBrowserScope,type BrowserScope} from "../../scripts/cli/browser/browser-scope.mjs";
import {maintainBrowserSessions,type BrowserDisposition} from "../../scripts/cli/browser/browser-session.mjs";
import {withLock} from "../../scripts/cli/browser/chrome-profiles.mjs";

const ws="default";
const stores:ReturnType<typeof createTestStore>[]=[];
const roots:string[]=[];
afterEach(()=>{for(const store of stores.splice(0))store.close();for(const root of roots.splice(0))fs.rmSync(root,{recursive:true,force:true});});
function home(){
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"nexus-browser-maintenance-")));
  roots.push(root);return root;
}
function thread(id:string):BrowserScope{return {kind:"thread",workspaceId:ws,conversationId:id};}
function execution(conversationId:string,executionId:string):BrowserScope{return {kind:"execution",workspaceId:ws,conversationId,executionId};}
function fixture(){
  const store=createTestStore();stores.push(store);
  const service=new ConversationService({store,workspaceId:ws,forward:async()=>{throw Error("unexpected dispatch");}});
  const probe=vi.fn(async():Promise<{running:boolean;compacting?:boolean}>=>({running:false}));
  const deps={store,workspaceId:ws,service,agent:{getThreadRunState:probe}};
  const policy=createBrowserOwnerPolicy(deps);
  const actions=vi.fn(async(_disposition:BrowserDisposition)=>{});
  function accepted(id:string,requestId="r"){
    const identity={workspaceId:ws,conversationId:id,actorId:"operator",requestId};
    store.conversations.reserveSend({...identity,requestHash:requestId});
    store.conversations.acceptedSend({...identity,origin:"human",inputKey:requestId,text:"fixture",
      backendKind:"codex",backendSessionId:"native-"+id,turnId:requestId,mode:"start"});
  }
  function complete(id:string,requestId="r"){
    store.conversations.markTurn({workspaceId:ws,backendKind:"codex",backendSessionId:"native-"+id,turnId:requestId,status:"completed"});
  }
  return {store,service,probe,deps,policy,actions,accepted,complete};
}

describe("Browser owner lifecycle",()=>{
  it("retains live, unknown and recovering Thread states, and throttles only verified terminal work",async()=>{
    const f=fixture();f.accepted("owner");
    await f.policy(thread("owner"),false,f.actions);
    expect(f.actions).not.toHaveBeenCalled();expect(f.probe).not.toHaveBeenCalled();
    f.complete("owner");
    f.probe.mockResolvedValue({running:true});
    await f.policy(thread("owner"),false,f.actions);
    f.probe.mockResolvedValue({running:false,compacting:true});
    await f.policy(thread("owner"),false,f.actions);
    expect(f.actions).not.toHaveBeenCalled();
    f.probe.mockResolvedValue({running:false});
    await f.policy(thread("owner"),false,f.actions);
    expect(f.actions).toHaveBeenCalledExactlyOnceWith("throttle");
    await f.policy(thread("owner"),true,f.actions);
    f.store.conversations.reserveSend({workspaceId:ws,conversationId:"owner",actorId:"operator",requestId:"next",requestHash:"next"});
    await f.policy(thread("owner"),false,f.actions);
    await f.policy(thread("unknown"),false,f.actions);
    expect(f.actions).toHaveBeenCalledTimes(1);
  });
  it("checks the current owner and skips an inactive historical binding",async()=>{
    const f=fixture();f.accepted("owner");f.complete("owner");
    f.store.upsertBackendSession({workspaceId:ws,conversationId:"owner",backendKind:"claude",backendSessionId:"claude-owner"});
    const idle=vi.fn(async()=>({running:false}));
    const raw:AgentConversationClient={getThreadRunState:idle,sendUserMessage:async()=>{throw Error("unexpected dispatch");},
      resumeConversation:async()=>{throw Error("unexpected resume");},waitUntilThreadIdle:async()=>{},
      submitApproval:async()=>{},listModels:async()=>({data:[],nextCursor:null}),close:async()=>{}};
    const questions=vi.fn(async():Promise<import("../../src/backends/port.js").BackendQuestionRequest[]>=>[]);
    const agent=new CompositeBackendClient({defaultBackend:"codex",backendSessionStore:f.store,backends:{
      codex:createCodexBackendAdapter({...raw,listPendingQuestions:questions,replyQuestion:async()=>true,rejectQuestion:async()=>true}),
      claude:createClaudeBackendAdapter(raw)
    }});
    const policy=createBrowserOwnerPolicy({...f.deps,agent});
    questions.mockResolvedValueOnce([{id:"question",threadId:"native-owner",prompts:[]}]);
    await policy(thread("owner"),false,f.actions);
    expect(f.actions).not.toHaveBeenCalled();
    questions.mockRejectedValueOnce(Error("native question probe failed"));
    await expect(policy(thread("owner"),false,f.actions)).rejects.toThrow("native question probe failed");
    expect(f.actions).not.toHaveBeenCalled();
    await policy(thread("owner"),false,f.actions);
    expect(f.actions).toHaveBeenCalledExactlyOnceWith("throttle");
    expect(questions).toHaveBeenCalledTimes(3);
    expect(idle).not.toHaveBeenCalledWith({workspaceId:ws,backend:"claude",threadId:"claude-owner"});
    expect(idle).toHaveBeenCalledWith({workspaceId:ws,backend:"codex",threadId:"native-owner"});
    await expect(agent.listPendingQuestions({backend:"claude"})).rejects.toThrow("does not support question list");
    await expect(observeThreadNativeIdle(f.store,{getThreadRunState:idle,getCapabilities:()=>agent.getCapabilities({backend:"codex"})},
      f.store.conversations.get(ws,"owner")!)).rejects.toThrow("backend_questions_unavailable");
  });

  it("does not throttle when a new dispatch is claimed during native observation",async()=>{
    const f=fixture();f.accepted("owner");f.complete("owner");
    let finish!: (value:{running:boolean})=>void;
    f.probe.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));
    const pending=f.policy(thread("owner"),false,f.actions);
    await vi.waitFor(()=>expect(f.probe).toHaveBeenCalled());
    f.accepted("owner","new");
    finish({running:false});await pending;
    expect(f.actions).not.toHaveBeenCalled();
    f.complete("owner","new");
    let unlock!:()=>void;
    const lock=f.service.withThreadLock("owner",()=>new Promise<void>(resolve=>{unlock=resolve;}));
    await vi.waitFor(()=>expect(unlock).toBeTypeOf("function"));
    await f.policy(thread("owner"),false,f.actions);
    expect(f.actions).not.toHaveBeenCalled();
    unlock();await lock;
    await f.policy(thread("owner"),false,f.actions);
    expect(f.actions).toHaveBeenCalledExactlyOnceWith("throttle");
  });
  it("closes only exact terminal tasks or deleted Thread tombstones",async()=>{
    const f=fixture(),root=home();
    f.store.conversations.ensure(ws,"parent");
    f.store.conversations.ensure(ws,"deleted");
    f.store.createTask({id:"task",workspaceId:ws,conversationId:"parent",command:["true"],commandDisplay:"true",cwd:root,
      logPath:path.join(root,"task.log"),resultPath:path.join(root,"result.json")});
    await f.policy(execution("parent","task"),false,f.actions);
    f.store.markTaskFinished({id:"task",status:"succeeded",exitCode:0});
    for(const scope of [execution("other","task"),execution("parent","missing"),thread("parent"),{kind:"manual",name:"work"} as const])
      await f.policy(scope,false,f.actions);
    expect(f.actions).not.toHaveBeenCalled();
    await f.policy(execution("parent","task"),true,f.actions);
    f.store.conversations.delete(ws,"deleted",0);
    await f.policy(thread("deleted"),true,f.actions);
    expect(f.actions.mock.calls).toEqual([["close"],["close"]]);
  });
  it("rechecks the managed execution when a previously authorized invocation acquires its lock",async()=>{
    const scope=execution("parent","task");
    let status="running";
    const lookup=async(endpoint:string)=>endpoint.startsWith("/api/tasks/")?
      {task:{id:"task",workspaceId:ws,conversationId:"parent",status}}:{conversationId:"parent",workspaceId:ws,archivedAt:null};
    await verifyBrowserScope(scope,lookup);
    status="succeeded";
    await expect(verifyBrowserScope(scope,lookup)).rejects.toMatchObject({code:"BROWSER_SCOPE_UNVERIFIED"});
  });
  it("runs bounded cursor passes without a second in-flight sweep and stops cleanly",async()=>{
    const f=fixture();let enabled=false;
    let finish!:()=>void;
    const sweep=vi.fn(async(_root:string,options:Parameters<typeof maintainBrowserSessions>[1])=>{
      if(!options.after)await new Promise<void>(resolve=>{finish=resolve;});
      return {after:options.after?"":"cursor",visited:1,throttled:0,closed:0,failures:0};
    });
    const maintenance=new BrowserMaintenance({...f.deps,repoRoot:home(),nexusHome:home(),enabled:()=>enabled,onFailure:vi.fn(),sweep});
    await maintenance.tick(1);expect(sweep).not.toHaveBeenCalled();
    enabled=true;const first=maintenance.tick(2);
    await vi.waitFor(()=>expect(sweep).toHaveBeenCalledOnce());
    await maintenance.tick(40_000);expect(sweep).toHaveBeenCalledOnce();
    finish();await first;
    await maintenance.tick(40_001);expect(sweep.mock.calls[1]?.[1].after).toBe("cursor");
    await maintenance.stop();await maintenance.tick(80_000);
    expect(sweep).toHaveBeenCalledTimes(2);
  });
});

describe.skipIf(!["darwin","linux"].includes(process.platform))("Browser maintenance metadata",()=>{
  it("skips manual, unknown legacy, fresh, uncertain and locked sessions; validates the exact owner",async()=>{
    const root=home();
    function record(scope:BrowserScope,extra:Record<string,unknown>={}){
      const {session}=browserSessionIdentity(root,scope,null);
      const dir=path.join(root,"browser","sessions",session);
      fs.mkdirSync(dir,{recursive:true,mode:0o700});
      fs.writeFileSync(path.join(dir,"state.json"),JSON.stringify({version:1,session,scope,profile:null,domains:null,
        daemonSession:"s"+"a".repeat(32),phase:"ready",generation:null,daemonPid:null,daemonStart:null,
        pendingTarget:false,lastUsedAt:0,throttled:false,targets:[],active:null,...extra}),{mode:0o600});
      return dir;
    }
    const eligible=thread("eligible");
    record(eligible);record({kind:"manual",name:"manual"});
    record(thread("legacy"),{scope:undefined});
    record(thread("fresh"),{lastUsedAt:Date.now()});
    record(thread("uncertain"),{phase:"uncertain"});
    record(thread("tampered"),{scope:thread("different")});
    const locked=record(thread("locked"));
    let release!:()=>void;
    const held=withLock(path.join(locked,"session.lock"),()=>new Promise<void>(resolve=>{release=resolve;}));
    await vi.waitFor(()=>expect(release).toBeTypeOf("function"));
    const seen=vi.fn(async(_scope:BrowserScope)=>{});
    try{
      const first=await maintainBrowserSessions(root,{limit:3,withOwner:seen});
      expect(first.visited).toBe(3);
      const next=await maintainBrowserSessions(root,{after:first.after,limit:8,withOwner:seen});
      expect(first.failures+next.failures).toBe(1);
      expect(next.after).toBe("");
      expect(seen.mock.calls).toEqual([[eligible,false,expect.any(Function)]]);
    }finally{release();await held;}
  });
});
