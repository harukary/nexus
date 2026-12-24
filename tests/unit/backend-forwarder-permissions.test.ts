import { expect, it, vi } from "vitest";

import { createClaudeBackendAdapter } from "../../src/backends/adapters/claude.js";
import { createBackendConversationForwarder } from "../../src/conversations/backend-forwarder.js";
import type { SqliteStore } from "../../src/storage/sqlite.js";
import type { AgentBackendPort } from "../../src/backends/port.js";
import { SqliteStore as Store } from "../../src/storage/sqlite.js";
import { ConversationService } from "../../src/conversations/service.js";
import { applyTestMigrations } from "../helpers/migrations.js";
import { BackendTurnConflictError } from "../../src/backends/send-error.js";

it.each([
  ["ambiguous",new Error("no active turn to steer"),undefined,false,"uncertain"],
  ["inactive",new BackendTurnConflictError("inactive"),undefined,true,"accepted"],
  ["explicit",new BackendTurnConflictError("inactive"),"steer",false,null]
] as const)("distinguishes %s steer refusal from uncertain delivery",async(_name,error,intent,retry,status)=>{
  const store=new Store(":memory:");
  applyTestMigrations(store);
  try {
    const steerTurn=vi.fn(async()=>{throw error;});
    const sendUserMessage=vi.fn(async()=>({threadId:"session",turnId:"next"}));
    const backend={getActiveTurn:async()=>({turnId:"active"}),steerTurn,sendUserMessage,
      resumeConversation:async()=>({threadId:"session"})} as unknown as AgentBackendPort;
    const forward=createBackendConversationForwarder({store,appServerClient:backend,
      resolveBackendForConversation:()=>"codex",
      getExistingBackendSessionForConversation:()=>({threadId:"session"}),
      hasCompleteBackendSessionBinding:()=>true,isRecoverableBackendSessionError:()=>false,
      scheduleMonitoringTurnExecution:vi.fn(),logSystemEvent:vi.fn()});
    const service=new ConversationService({store,workspaceId:"default",forward});
    const input={conversationId:"c",message:"once",actorId:"a",clientRequestId:"r",inputKey:"r",origin:"human" as const,...(intent?{intent}:{})};
    if(retry) await expect(service.send(input)).resolves.toMatchObject({status:"accepted"});
    else await expect(service.send(input)).rejects.toBe(error);
    expect(steerTurn).toHaveBeenCalledOnce();
    expect(sendUserMessage).toHaveBeenCalledTimes(retry?1:0);
    expect(service.getSendRequest("c","a","r")?.status??null).toBe(status);
  }finally{store.close();}
});

it("rejects unsupported permissions before the common sender steers an active Claude turn", async () => {
  const steerTurn = vi.fn(async () => ({ turnId: "turn" }));
  const sendUserMessage = vi.fn(async () => ({ threadId: "session", turnId: "turn" }));
  const backend = createClaudeBackendAdapter({ sendUserMessage, steerTurn,
    getActiveTurn: async () => ({ turnId: "turn" }), resumeConversation: async () => ({ threadId: "session" }),
    waitUntilThreadIdle: async () => {}, submitApproval: async () => {},
    listModels: async () => ({ data: [], nextCursor: null }), close: async () => {} });
  const forward = createBackendConversationForwarder({ store: {} as SqliteStore, appServerClient: backend,
    resolveBackendForConversation: () => "claude",
    getExistingBackendSessionForConversation: () => ({ threadId: "session" }), hasCompleteBackendSessionBinding: () => true,
    isRecoverableBackendSessionError: () => false, scheduleMonitoringTurnExecution: vi.fn(), logSystemEvent: vi.fn() });
  await expect(forward({ conversationId: "conversation", message: "restricted", overrides: { sandboxMode: "read-only" } }))
    .rejects.toThrow("does not support per-turn permission overrides");
  expect(steerTurn).not.toHaveBeenCalled();
  expect(sendUserMessage).not.toHaveBeenCalled();
});

it("rejects Codex permission changes while busy without steering", async () => {
  const steerTurn = vi.fn();
  const sendUserMessage = vi.fn();
  const backend = { getCapabilities: () => ({ perTurnPermissions: true }),
    getActiveTurn: async () => ({ turnId: "active" }), steerTurn, sendUserMessage } as unknown as AgentBackendPort;
  const forward = createBackendConversationForwarder({ store: { conversations: { get: () => null } } as unknown as SqliteStore, appServerClient: backend,
    resolveBackendForConversation: () => "codex",
    getExistingBackendSessionForConversation: () => ({ threadId: "session" }), hasCompleteBackendSessionBinding: () => true,
    isRecoverableBackendSessionError: () => false, scheduleMonitoringTurnExecution: vi.fn(), logSystemEvent: vi.fn() });
  await expect(forward({ conversationId: "c", message: "restricted", overrides: { sandboxMode: "read-only" } }))
    .rejects.toThrow("cannot change permissions while a turn is active");
  expect(steerTurn).not.toHaveBeenCalled();
  expect(sendUserMessage).not.toHaveBeenCalled();
});

it("allows the same request to retry after a pre-dispatch state probe fails", async () => {
  const store = new Store(":memory:");
  applyTestMigrations(store);
  try {
    const steerTurn = vi.fn(async () => ({turnId: "active"}));
    const backend = { getActiveTurn: vi.fn().mockRejectedValueOnce(new Error("temporary timeout"))
      .mockResolvedValueOnce({turnId: "active"}), steerTurn, sendUserMessage: vi.fn() } as unknown as AgentBackendPort;
    const forward = createBackendConversationForwarder({store, appServerClient: backend,
      resolveBackendForConversation: () => "codex",
      getExistingBackendSessionForConversation: () => ({threadId: "session"}), hasCompleteBackendSessionBinding: () => true,
      isRecoverableBackendSessionError: () => false, scheduleMonitoringTurnExecution: vi.fn(), logSystemEvent: vi.fn()});
    const service = new ConversationService({store, workspaceId: "default", forward});
    const input = {conversationId: "c", message: "hi", actorId: "a", clientRequestId: "same", inputKey: "same", origin: "human" as const};
    await expect(service.send(input)).rejects.toMatchObject({name: "BackendMessageNotSentError"});
    expect(await service.send(input)).toMatchObject({status: "accepted", mode: "steer"});
    expect(steerTurn).toHaveBeenCalledTimes(1);
  } finally { store.close(); }
});
