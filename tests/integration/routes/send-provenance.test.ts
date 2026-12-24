import { afterEach, describe, expect, it, vi } from "vitest";

import type {RuntimeConversationSender} from "../../../src/conversations/service.js";
import { createTestApp, type TestAppContext } from "../../helpers/createTestApp.js";

describe("canonical send provenance and binding", () => {
  const contexts: TestAppContext[] = [];

  afterEach(async () => {
    while (contexts.length > 0) {
      await contexts.pop()?.close();
    }
  });

  function authedPost(ctx: TestAppContext, url: string, payload: unknown) {
    return ctx.app.inject({
      method: "POST",
      url,
      headers: { authorization: "Bearer test-token" },
      payload: payload as Record<string, unknown>
    });
  }

  it("does not expose the retired chat route", async () => {
    const sendUserMessage=vi.fn();
    const ctx=createTestApp({backend:{sendUserMessage}});contexts.push(ctx);
    expect((await authedPost(ctx,"/api/chat/send",{origin:"system",conversationId:"retired",message:"obsolete"})).statusCode).toBe(404);
    expect(sendUserMessage).not.toHaveBeenCalled();
    expect(ctx.store.conversations.get("default","retired")).toBeNull();
  });

  it("marks system notices ineligible and human steering into that same turn eligible", async () => {
    let sendRuntime!:RuntimeConversationSender;
    const ctx = createTestApp({registerConversationSender:sender=>{sendRuntime=sender;}, backend: {
      sendUserMessage: async () => ({ threadId: "thread-1", turnId: "turn-1" }),
      getActiveTurn: vi.fn(async () => ({ turnId: "turn-1" })),
      steerTurn: vi.fn(async () => ({ turnId: "turn-1" }))
    } }); contexts.push(ctx);
    const conversationId = "dm:chat";
    ctx.store.conversations.ensure("default",conversationId);
    const latestHuman = () => ctx.store.getLatestHumanConversationInput("default", conversationId);
    await sendRuntime({workspaceId:"default",conversationId,origin:"system",inputKey:"runtime-first",message:"system input"});
    expect(latestHuman()).toBe(0);
    const response = await authedPost(ctx, "/api/conversations/"+conversationId+"/messages",{clientRequestId:"human-1",text:"fix this"});
    expect(response.statusCode).toBe(202);
    expect(response.json().mode).toBe("steer");
    const id = latestHuman();
    expect(id).toBeGreaterThan(0);
    await sendRuntime({workspaceId:"default",conversationId,origin:"system",inputKey:"runtime-second",message:"task complete"});
    expect(latestHuman()).toBe(id);
  });

  it("does not create eligibility when a human send fails", async () => {
    const ctx = createTestApp({ backend: { sendUserMessage: vi.fn(async () => { throw new Error("provider unavailable"); }) } });
    contexts.push(ctx);
    ctx.store.conversations.ensure("default","dm:failed");
    expect((await authedPost(ctx,"/api/conversations/dm:failed/messages",{clientRequestId:"human-failed",text:"hello"})).statusCode).toBe(503);
    expect(ctx.store.getLatestHumanConversationInput("default", "dm:failed")).toBe(0);
  });

  it("keeps the existing opencode binding when send fails with idle-timeout", async () => {
    const sendUserMessage = vi.fn(async () => {
      throw new Error("timed out waiting for opencode session to become idle: threadId=thread-1");
    });
    const ctx = createTestApp({
      backend: {
        sendUserMessage,
        resumeConversation: vi.fn(async () => ({ threadId: "thread-1" }))
      }
    });
    contexts.push(ctx);

    ctx.store.upsertBackendSession({
      workspaceId: "default",
      conversationId: "dm:opencode-timeout",
      backendKind: "opencode",
      backendSessionId: "thread-1",
      backendSessionDirectory: "/tmp/opencode-thread-1"
    });

    const response = await authedPost(ctx,"/api/conversations/dm:opencode-timeout/messages",{clientRequestId:"human-1",text:"hello"});

    expect(response.statusCode).toBe(503);
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    expect(
      ctx.store.getBackendSession({
        workspaceId: "default",
        conversationId: "dm:opencode-timeout",
        backendKind: "opencode"
      })
    ).toMatchObject({
      backendSessionId: "thread-1",
      backendSessionDirectory: "/tmp/opencode-thread-1"
    });
  });

  it("preserves opencode session directory on successful chat send", async () => {
    const ctx = createTestApp({
      backend: {
        sendUserMessage: vi.fn(async () => ({ threadId: "thread-1", turnId: "turn-1" })),
        resumeConversation: async () => ({ threadId: "thread-1" })
      }
    });
    contexts.push(ctx);

    ctx.store.upsertBackendSession({
      workspaceId: "default",
      conversationId: "dm:opencode-preserve-dir",
      backendKind: "opencode",
      backendSessionId: "thread-1",
      backendSessionDirectory: "/tmp/opencode-thread-1"
    });

    const response = await authedPost(ctx,"/api/conversations/dm:opencode-preserve-dir/messages",{clientRequestId:"human-1",text:"hello"});

    expect(response.statusCode).toBe(202);
    expect(
      ctx.store.getBackendSession({
        workspaceId: "default",
        conversationId: "dm:opencode-preserve-dir",
        backendKind: "opencode"
      })
    ).toMatchObject({
      backendSessionId: "thread-1",
      backendSessionDirectory: "/tmp/opencode-thread-1"
    });
  });

  it("requires explicit recovery for an incomplete opencode binding without submitting input", async () => {
    const resumeConversation = vi.fn(async () => ({ threadId: "thread-stale" }));
    const sendUserMessage = vi.fn(async () => ({ threadId: "thread-new", turnId: "turn-new" }));
    const clearConversationBinding = vi.fn();
    const ctx = createTestApp({
      backend: {
        resumeConversation,
        sendUserMessage,
        clearConversationBinding
      }
    });
    contexts.push(ctx);

    ctx.store.upsertBackendSession({
      workspaceId: "default",
      conversationId: "dm:opencode-incomplete",
      backendKind: "opencode",
      backendSessionId: "thread-stale",
      backendSessionDirectory: null
    });

    const response = await authedPost(ctx,"/api/conversations/dm:opencode-incomplete/messages",{clientRequestId:"human-1",text:"hello"});

    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({error:"conversation_recovery_required"});
    expect(clearConversationBinding).not.toHaveBeenCalled();
    expect(resumeConversation).not.toHaveBeenCalled();
    expect(sendUserMessage).not.toHaveBeenCalled();
    expect(
      ctx.store.getBackendSession({
        workspaceId: "default",
        conversationId: "dm:opencode-incomplete",
        backendKind: "opencode"
      })
    ).toEqual({ backendSessionId: "thread-stale" });
    expect(ctx.store.conversations.requiresRecovery("default","dm:opencode-incomplete")).toBe(true);
    expect(ctx.store.conversations.listMessages("default","dm:opencode-incomplete",10)).toEqual([]);
  });
});
