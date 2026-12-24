import { afterEach, describe, expect, it, vi } from "vitest";

import type { CodexControlClient } from "../../src/backends/appserver/client.js";
import type { AgentBackendPort } from "../../src/backends/port.js";
import { ApprovalManager } from "../../src/approval/manager.js";
import { loadEnv } from "../../src/config/env.js";
import { EventBus } from "../../src/core/event-bus.js";
import { createTestHttpApp as createApp } from "../helpers/createTestApp.js";
import { SqliteStore } from "../../src/storage/sqlite.js";
import { applyTestMigrations } from "../helpers/migrations.js";

function createStore(): SqliteStore {
  const store = new SqliteStore(":memory:");
  applyTestMigrations(store);
  return store;
}

function createBackendStub(): AgentBackendPort {
  return {
    async sendUserMessage() {
      return { turnId: "turn-1", threadId: "thread-1" };
    },
    async resumeConversation() {
      return { threadId: "thread-1" };
    },
    async waitUntilThreadIdle() {},
    async submitApproval() {},
    async listModels() {
      return { data: [], hasMore: false, nextCursor: null };
    },
    async close() {}
  };
}

function createCodexControlStub(): CodexControlClient {
  return {
    async listSkills() {
      return [];
    },
    async listMcpServerStatus() {
      return { data: [], nextCursor: null };
    },
    async reloadMcpServers() {},
    async readConfig() {
      return { config: {}, origins: {}, layers: [], merged: {} };
    },
    async writeConfigValue() {
      return {};
    }
  };
}

describe("native restart requests", () => {
  const apps: Array<{ close: () => Promise<unknown> }> = [];
  const stores: SqliteStore[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      await apps.pop()?.close();
    }
    while (stores.length > 0) {
      stores.pop()?.close();
    }
  });

  it.each([true, false])("requests authenticated restart (force=%s)", async (force) => {
    const store = createStore();
    stores.push(store);
    const env = loadEnv({ GATEWAY_AUTH_TOKEN: "test-token", DISCORD_ENABLED: "false" });
    const backend = createBackendStub();
    backend.getThreadRunState = vi.fn(async () => ({ running: true }));
    backend.waitUntilThreadIdle = vi.fn(async () => {});
    store.upsertBackendSession({workspaceId:"default",conversationId:"conv_restart",backendKind:"codex",backendSessionId:"active-thread"});
    const identity={workspaceId:"default",conversationId:"conv_restart",actorId:"qa",requestId:"uncertain"};
    store.conversations.reserveSend({...identity,requestHash:"fixture"});
    store.conversations.markSendUncertain(identity);
    const restartScheduler = vi.fn(async ({requestId}:{requestId:string}) => {
      // The restart receipt must be durable before asking the supervisor to replace the process.
      const event=store.listEventLogsByTypes({eventTypes:["system.restart_scheduled"],limit:1})[0];
      expect(JSON.parse(event!.payloadJson)).toMatchObject({requestId,operationKind:"restart",ownerPid:process.pid});
    });
    const app = createApp({
      env, repoRoot:"/tmp/nexus-test",store,approvalManager:new ApprovalManager(store),
      appServerClient:backend,codexControlClient:createCodexControlStub(),eventBus:new EventBus(),
      restartScheduler
    });
    apps.push(app);
    const request = (authenticated: boolean) => app.inject({
      method:"POST",url:"/api/system/activity/restart",headers:authenticated?{authorization:"Bearer test-token"}:{},payload:{force}
    });
    expect((await request(false)).statusCode).toBe(401);
    expect(restartScheduler).not.toHaveBeenCalled();
    const response = await request(true);
    expect(response.statusCode).toBe(202);
    const body = response.json();
    expect(body).toMatchObject({status:"requested"});
    await vi.waitFor(()=>expect(restartScheduler).toHaveBeenCalledExactlyOnceWith({requestId:body.requestId,operationKind:"restart"}));
    expect(store.host.getRestartRuntimeState()).toMatchObject({state:"restarting",requestId:body.requestId});
    expect(store.host.maintenanceActive()).toBe(true);
    expect((await request(true)).statusCode).toBe(409);
    expect(restartScheduler).toHaveBeenCalledTimes(1);
    expect(backend.getThreadRunState).toHaveBeenCalledTimes(force?0:1);
    expect(backend.waitUntilThreadIdle).toHaveBeenCalledTimes(force?0:1);
  });

  it("marks a failed restart schedule and clears the draining state", async () => {
    const store = createStore();
    stores.push(store);
    const env = loadEnv({GATEWAY_AUTH_TOKEN:"test-token",DISCORD_ENABLED:"false"});
    const app = createApp({
      env,repoRoot:"/tmp/nexus-test",store,approvalManager:new ApprovalManager(store),
      appServerClient:createBackendStub(),codexControlClient:createCodexControlStub(),eventBus:new EventBus(),
      restartScheduler:async()=>{throw new Error("schedule failed");}
    });
    apps.push(app);
    const response = await app.inject({method:"POST",url:"/api/system/activity/restart",headers:{authorization:"Bearer test-token"},payload:{force:true}});
    expect(response.statusCode).toBe(202);
    await vi.waitFor(()=>expect(store.host.getRestartRuntimeState()).toMatchObject({state:"failed",requestId:response.json().requestId,failureReason:"schedule failed"}));
    expect(store.host.maintenanceActive()).toBe(false);
    const event=store.listEventLogsByTypes({eventTypes:["system.restart_mobile_failed"],limit:1})[0];
    expect(JSON.parse(event!.payloadJson)).toMatchObject({requestId:response.json().requestId,operationKind:"restart",reason:"schedule failed"});
  });

  it("rejects restart before admission when no supervisor is available",async()=>{
    const store=createStore();stores.push(store);
    const app=createApp({env:loadEnv({GATEWAY_AUTH_TOKEN:"test-token"}),repoRoot:"/tmp/nexus-test",store,
      approvalManager:new ApprovalManager(store),appServerClient:createBackendStub(),codexControlClient:createCodexControlStub(),eventBus:new EventBus()});
    apps.push(app);
    for(const force of [false,true]){
      const response=await app.inject({method:"POST",url:"/api/system/activity/restart",
        headers:{authorization:"Bearer test-token"},payload:{force}});
      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({error:"restart_supervisor_unavailable"});
    }
    expect(store.host.getRestartRuntimeState().state).toBe("idle");
    expect(store.host.maintenanceActive()).toBe(false);
    expect(store.listEventLogsByTypes({eventTypes:["system.restart_requested_mobile","system.restart_scheduled"],limit:10})).toEqual([]);
  });

  it("clears draining after direct restart drain succeeds", async () => {
    const store = createStore();
    stores.push(store);
    const env = loadEnv({
      GATEWAY_AUTH_TOKEN: "test-token",
      DISCORD_ENABLED: "false"
    });

    const app = createApp({
      env,
      repoRoot: "/tmp/nexus-test",
      store,
      approvalManager: new ApprovalManager(store),
      appServerClient: createBackendStub(),
      codexControlClient: createCodexControlStub(),
      eventBus: new EventBus()
    });
    apps.push(app);

    const response = await app.inject({
      method: "POST",
      url: "/api/system/drain-for-restart",
      headers: {
        authorization: "Bearer test-token"
      },
      payload: {
        timeoutMs: 1000
      }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status: "ready" });
    expect(store.host.getRestartRuntimeState()).toMatchObject({state:"idle",failureReason:"direct_restart_drain_completed"});
    expect(store.host.maintenanceActive()).toBe(false);
  });

  function directDrain(store:SqliteStore,backend:AgentBackendPort){
    const app=createApp({env:loadEnv({GATEWAY_AUTH_TOKEN:"test-token"}),repoRoot:"/tmp/nexus-test",store,
      approvalManager:new ApprovalManager(store),appServerClient:backend,codexControlClient:createCodexControlStub(),eventBus:new EventBus()});
    apps.push(app);
    return {drain:(timeoutMs=1000)=>app.inject({method:"POST",url:"/api/system/drain-for-restart",headers:{authorization:"Bearer test-token"},payload:{timeoutMs}})};
  }
  function acceptTurn(store:SqliteStore,name:string){
    const identity={workspaceId:"default",conversationId:name,actorId:"qa",requestId:"request"};
    store.upsertBackendSession({workspaceId:"default",conversationId:name,backendKind:"opencode",backendSessionId:name+"-native"});
    store.conversations.reserveSend({...identity,requestHash:"fixture"});
    store.conversations.acceptedSend({...identity,origin:"human",inputKey:"input",text:"QA",backendKind:"opencode",backendSessionId:name+"-native",turnId:"turn",mode:"start"});
    return {workspaceId:"default",backendKind:"opencode" as const,backendSessionId:name+"-native",turnId:"turn"};
  }
  it("does not probe or prune a large historical catalog",async()=>{
    const store=createStore();stores.push(store);
    for(let i=0;i<1600;i++)store.upsertBackendSession({workspaceId:"default",conversationId:"history-"+i,backendKind:"opencode",backendSessionId:"past-"+i});
    store.conversations.markTurn({...acceptTurn(store,"finished"),status:"completed"});
    const backend=createBackendStub();backend.getThreadRunState=vi.fn(async()=>{throw Error("historical probe");});
    const f=directDrain(store,backend),response=await f.drain();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({status:"ready",threadCount:0,runningThreadCount:0});
    expect(backend.getThreadRunState).not.toHaveBeenCalled();
    expect(store.listBackendSessions({limit:2000})).toHaveLength(1601);
  });
  it("waits for a durable running turn and pre-admitted reservation to settle",async()=>{
    const store=createStore();stores.push(store);
    const turn=acceptTurn(store,"active");
    const identity={workspaceId:"default",conversationId:"reserved",actorId:"qa",requestId:"request"};
    store.conversations.reserveSend({...identity,requestHash:"fixture"});
    const backend=createBackendStub();backend.getThreadRunState=vi.fn(async()=>({running:false}));
    const f=directDrain(store,backend);let settled=false;
    const pending=f.drain(10000).then(result=>{settled=true;return result;});
    await vi.waitFor(()=>expect(store.host.getRestartRuntimeState().state).toBe("draining"),{timeout:3000});
    expect(settled).toBe(false);
    expect(store.host.maintenanceActive()).toBe(true);
    expect((await f.drain()).statusCode).toBe(409);
    store.conversations.markTurn({...turn,status:"completed"});
    await new Promise(resolve=>setTimeout(resolve,300));expect(settled).toBe(false);
    store.conversations.releaseUnsentSend(identity);
    expect((await pending).statusCode).toBe(200);
    expect(backend.getThreadRunState).not.toHaveBeenCalled();
  });
  it("retains unknown turns and refuses an unconfirmed busy native session",async()=>{
    const store=createStore();stores.push(store);
    const turn=acceptTurn(store,"uncertain");store.conversations.markTurn({...turn,status:"unknown"});
    const backend=createBackendStub();backend.getThreadRunState=vi.fn(async()=>({running:true}));
    backend.waitUntilThreadIdle=vi.fn(async()=>{throw Error("timed out waiting for opencode session to become idle: threadId=uncertain-native");});
    const f=directDrain(store,backend),response=await f.drain();
    expect(response.statusCode).toBe(409);expect(response.json()).toMatchObject({error:"restart_drain_busy"});
    expect(store.host.getRestartRuntimeState()).toMatchObject({state:"failed",failureReason:"restart_drain_busy"});
    expect(store.listBackendSessionsBySessionId({workspaceId:"default",backendKind:"opencode",backendSessionId:"uncertain-native"})).toHaveLength(1);
    expect(store.conversations.findTurn("default","opencode","uncertain-native","turn")?.status).toBe("unknown");
  });
  it("does not let an expired drain schedule or settle a newer restart",async()=>{
    const store=createStore();stores.push(store);
    const turn=acceptTurn(store,"old");store.conversations.markTurn({...turn,status:"unknown"});
    const backend=createBackendStub();
    let release!:(value:{running:boolean})=>void;
    backend.getThreadRunState=vi.fn(()=>new Promise<{running:boolean}>(resolve=>{release=resolve;}));
    const schedule=vi.fn(async()=>{});
    const app=createApp({env:loadEnv({GATEWAY_AUTH_TOKEN:"test-token"}),repoRoot:"/tmp/nexus-test",store,
      approvalManager:new ApprovalManager(store),appServerClient:backend,codexControlClient:createCodexControlStub(),
      eventBus:new EventBus(),restartScheduler:schedule});
    apps.push(app);
    const request=(force:boolean)=>app.inject({method:"POST",url:"/api/system/activity/restart",
      headers:{authorization:"Bearer test-token"},payload:{force}});
    const first=await request(false);
    expect(first.statusCode).toBe(202);
    await vi.waitFor(()=>expect(backend.getThreadRunState).toHaveBeenCalledTimes(1));
    const previous=store.host.getRestartRuntimeState();
    store.host.updateRestartRuntimeState({...previous,deadlineAt:new Date(Date.now()-1).toISOString()});
    expect(store.host.maintenanceActive()).toBe(false);
    const second=await request(true);
    expect(second.statusCode).toBe(202);
    const newer=second.json().requestId;
    expect(newer).not.toBe(first.json().requestId);
    release({running:false});
    await vi.waitFor(()=>expect(store.listEventLogsByTypes({eventTypes:["system.restart_mobile_failed"],limit:10})
      .some(event=>JSON.parse(event.payloadJson).requestId===first.json().requestId)).toBe(true));
    expect(schedule).toHaveBeenCalledExactlyOnceWith({requestId:newer,operationKind:"restart"});
    expect(store.host.getRestartRuntimeState()).toMatchObject({state:"restarting",requestId:newer});
  });

  it("fails closed when an unresolved native probe cannot be confirmed",async()=>{
    const store=createStore();stores.push(store);
    const turn=acceptTurn(store,"unknown");store.conversations.markTurn({...turn,status:"unknown"});
    const backend=createBackendStub();backend.getThreadRunState=vi.fn(async()=>{throw Error("opencode server exited: fixture");});
    const f=directDrain(store,backend),response=await f.drain();
    expect(response.statusCode).toBe(503);expect(response.json()).toMatchObject({error:"restart_drain_probe_failed"});
    expect(store.host.getRestartRuntimeState()).toMatchObject({state:"failed",failureReason:"restart_drain_probe_failed"});
  });
});
