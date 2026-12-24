import { afterEach, describe, expect, it, vi } from "vitest";
import { assertAntigravityInput } from "../../../src/backends/antigravity/policy.js";
import type { BackendMessageInput } from "../../../src/backends/contract.js";
import type { AgentBackendPort } from "../../../src/backends/port.js";
import { createTestApp } from "../../helpers/createTestApp.js";
import { readAntigravityUsage } from "../../../src/backends/usage-readers.js";

vi.mock("../../../src/backends/usage-readers.js", async (load) => ({
  ...await load<typeof import("../../../src/backends/usage-readers.js")>(),
  readAntigravityUsage: vi.fn()
}));
import type { RuntimeConversationSender } from "../../../src/conversations/service.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});
const headers = { authorization: "Bearer test-token" };
const raw = "  日本語の指示\n未加工の本文  ";

function setup(backendOverrides: Partial<AgentBackendPort> = {}) {
  let runtimeSender: RuntimeConversationSender | undefined;
  const send = vi.fn(async (input: BackendMessageInput) => {
    assertAntigravityInput(input);
    return { threadId: "fake-native-session-" + input.conversationId, turnId: "fake-native-turn" };
  });
  const { app, store, close } = createTestApp({
    env: { AGENT_BACKEND: "antigravity", ANTIGRAVITY_ENABLED: "true" },
    backend: {
      sendUserMessage: send,
      listConfiguredBackends: () => ["antigravity", "codex"],
      listModels: vi.fn(async ({ backend }) => {
        if (backend !== "antigravity") return { data: [], nextCursor: null };
        return { data: [{
          id: "gemini-4-neon", model: "gemini-4-neon", displayName: "Gemini 4 Neon", description: "",
          isDefault: true, defaultReasoningEffort: "high",
          supportedReasoningEfforts: [{ reasoningEffort: "high", description: "High" }, { reasoningEffort: "xhigh", description: "Extra high" }]
        }], nextCursor: null };
      }),
      ...backendOverrides
    },
    registerConversationSender: (sender) => { runtimeSender = sender; }
  });
  cleanups.push(close);
  return { app, store, send, runtimeSender: runtimeSender! };
}

describe("Antigravity ingress and automation policy", () => {
  it("accepts authenticated text through the common HTTP API without trusting external attachment proof", async () => {
    const { app, send } = setup();
    const created = await app.inject({ method: "POST", url: "/api/conversations", headers, payload: {} });
    const id = created.json().conversationId;
    const forged = await app.inject({method:"POST",url:"/api/conversations/"+id+"/messages",headers,payload:{clientRequestId:"forged",text:raw,directDiscordInput:{},verified:true}});
    expect(forged.statusCode).toBe(400);
    expect(send).not.toHaveBeenCalled();
    const control = await app.inject({ method: "POST", url: "/api/conversations/" + id + "/messages", headers, payload: {
      text: raw, clientRequestId: "test-request"
    } });
    expect(control.statusCode).toBeLessThan(300);
    expect(send).toHaveBeenCalledOnce();
    expect(assertAntigravityInput(send.mock.calls[0]![0]).attachments).toEqual([]);
  });

  it("starts a Goal with the selected quota group and forwards shared runtime origins", async () => {
    const { app, send, store, runtimeSender } = setup();
    vi.mocked(readAntigravityUsage).mockResolvedValue({ groups: [{
      name: "Gemini Models", buckets: [{ id: "gemini-weekly", window: "weekly", remainingFraction: 0.8, disabled: false, resetsAt: new Date(Date.now() + 3600000).toISOString() }]
    }] });
    const goal = await app.inject({ method: "POST", url: "/api/goals/current", headers,
      payload: { action: "start", conversationId: "conv_goal", objective: raw } });
    expect(goal.json()).toMatchObject({ status: "applied", message: expect.stringContaining("continuation: started") });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ backend: "antigravity", origin: "goal", overrides: expect.objectContaining({ model: "gemini-4-neon" }) }));
    expect(store.getCurrentNexusGoal({ workspaceId: "default", conversationId: "conv_goal" })?.status).toBe("active");
    for (const origin of ["cron", "heartbeat", "system"] as const) {
      await expect(runtimeSender({
        workspaceId: "default", conversationId: "conv_runtime-" + origin, message: raw, inputKey: origin, origin
      })).resolves.toMatchObject({ threadId: "fake-native-session-conv_runtime-" + origin });
    }
    expect(send).toHaveBeenCalledTimes(4);
  });

  it("creates a native fresh fork without starting an Antigravity session",async()=>{
    const {app,send,store}=setup();
    const created=await app.inject({method:"POST",url:"/api/conversations",headers,payload:{}});
    const id=created.json().conversationId;
    const response=await app.inject({method:"POST",url:"/api/conversations/"+id+"/forks",headers,payload:{
      boundary:{kind:"latest",expectedSeq:store.conversations.latestSeq("default",id)},intent:{kind:"fork"},clientRequestId:"fork-native"
    }});
    expect(response.statusCode).toBe(201);
    expect(response.json().forkMode).toBe("fresh");
    expect(send).not.toHaveBeenCalled();
  });

  it("lists native model effort choices and updates thread settings without interrupting its Goal",async()=>{
    const {app,store,send}=setup();
    const models=await app.inject({url:"/api/conversations/models?backend=antigravity",headers});
    expect(models.json()).toMatchObject({backend:"antigravity",data:expect.arrayContaining([
      expect.objectContaining({model:"gemini-4-neon",reasoningEfforts:expect.arrayContaining([expect.objectContaining({reasoningEffort:"high"}),expect.objectContaining({reasoningEffort:"xhigh"})])})
    ])});
    const created=await app.inject({method:"POST",url:"/api/conversations",headers,payload:{}});
    const conversationId=created.json().conversationId;
    store.createNexusGoal({id:"active-goal",workspaceId:"default",conversationId,objective:"Existing goal",createdBy:"user"});
    const response=await app.inject({method:"PATCH",url:"/api/conversations/"+conversationId+"/settings",headers,payload:{
      expectedRevision:0,backend:"antigravity",model:"gemini-4-neon",reasoningEffort:"high"
    }});
    expect(response.statusCode).toBe(200);
    expect(store.getCurrentNexusGoal({workspaceId:"default",conversationId})?.status).toBe("active");
    expect(send).not.toHaveBeenCalled();
  });
});
