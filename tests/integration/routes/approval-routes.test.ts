import { afterEach, describe, expect, it, vi } from "vitest";

import { createTestApp, type TestAppContext } from "../../helpers/createTestApp.js";
import { recordedEventTypes } from "../../helpers/recordedEvents.js";
import { ApprovalContextMissingError } from "../../../src/backends/send-error.js";

const REQUEST_KEY = "req-test-1";

async function seedPendingApproval(ctx: TestAppContext): Promise<string> {
  const headers={authorization:"Bearer test-token"};
  const created=await ctx.app.inject({method:"POST",url:"/api/conversations",headers,payload:{}});
  expect(created.statusCode).toBe(201);
  const id=created.json().conversationId as string;
  const sent=await ctx.app.inject({method:"POST",url:"/api/conversations/"+id+"/messages",headers,payload:{clientRequestId:"approval-fixture",text:"Begin fixture"}});
  expect(sent.statusCode,sent.body).toBe(202);
  ctx.store.addPendingApproval({
    requestKey: REQUEST_KEY,
    workspaceId: "default",
    threadId: "thread-1",
    turnId: "turn-1",
    backendKind: "codex",
    method: "command",
    payloadJson: JSON.stringify({
      method: "command",
      params: {
        commandText: "echo hi",
        cwd: "/tmp/work",
        threadId: "thread-1",
        turnId: "turn-1"
      }
    })
  });
  return id;
}

describe("canonical Thread approval routes", () => {
  const contexts: TestAppContext[] = [];

  afterEach(async () => {
    while (contexts.length > 0) {
      await contexts.pop()?.close();
    }
  });

  function fixture(submitApproval = vi.fn(async (_input: {requestKey:string;decision:"accept"|"decline"}) => {})) {
    const ctx=createTestApp({backend:{
      sendUserMessage:async()=>({threadId:"thread-1",turnId:"turn-1"}),
      submitApproval,
      getThreadRunState:async()=>({running:false})
    }});
    contexts.push(ctx);
    return ctx;
  }

  function resolve(ctx:TestAppContext,id:string,requestKey:string,decision:"accept"|"decline"="accept") {
    return ctx.app.inject({
      method:"POST",url:"/api/conversations/"+id+"/interactions/"+requestKey+"/resolve",
      headers:{authorization:"Bearer test-token"},payload:{kind:"approval",decision}
    });
  }

  describe("backend capabilities", () => {
    it("rejects an answer the request does not offer, without submitting it", async () => {
      const submitApproval = vi.fn(async () => {});
      const ctx = fixture(submitApproval);
      const id=await seedPendingApproval(ctx);
      for (const extra of [{decision:"accept",action:"accept_always"},{decision:"decline",message:"why"},{decision:"accept",action:"decline"}]) {
        const response=await ctx.app.inject({method:"POST",url:"/api/conversations/"+id+"/interactions/"+REQUEST_KEY+"/resolve",
          headers:{authorization:"Bearer test-token"},payload:{kind:"approval",...extra}});
        expect(response.statusCode).toBe(400);
      }
      expect(submitApproval).not.toHaveBeenCalled();
    });

    it("settles an observed native rejection once, and lets an ended turn's uncertainty go", async () => {
      const ctx = fixture(vi.fn(async () => { throw new Error("lost"); }));
      const id=await seedPendingApproval(ctx);
      const approval=ctx.store.getApprovalByRequestKey(REQUEST_KEY)!;
      const owner={workspaceId:"default",backendKind:approval.backendKind,threadId:approval.threadId,turnId:approval.turnId};
      await resolve(ctx,id,REQUEST_KEY);
      expect(ctx.store.conversations.requiresRecovery("default",id)).toBe(true);
      ctx.store.conversations.markTurn({workspaceId:"default",backendKind:approval.backendKind,backendSessionId:approval.threadId,turnId:approval.turnId,status:"interrupted"});
      expect(ctx.store.conversations.requiresRecovery("default",id)).toBe(false);
      // An observed reply only settles a request nobody has answered.
      expect(ctx.store.confirmApprovalReceipt({...owner,requestId:REQUEST_KEY,decision:"decline",observed:true})).toBe(false);
      expect(ctx.store.addPendingApproval({requestKey:"sibling",workspaceId:"default",threadId:approval.threadId,turnId:approval.turnId,
        backendKind:approval.backendKind,method:"permission",payloadJson:"{}"})).toBe(true);
      expect(ctx.store.confirmApprovalReceipt({...owner,requestId:"sibling",decision:"decline",observed:true})).toBe(true);
      expect(ctx.store.getApprovalByRequestKey("sibling")).toMatchObject({status:"declined",attemptedDecision:"decline"});
    });
  });

  describe("accept", () => {

    it("returns 404 when the request key does not exist", async () => {
      const ctx = fixture();
      const id=await seedPendingApproval(ctx);
      const response=await resolve(ctx,id,"missing-key");
      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ error: "interaction_not_found" });
    });

    it("accepts a pending approval, forwards to backend, and logs approval.accepted", async () => {
      const submitApproval = vi.fn(async () => {});
      const ctx = fixture(submitApproval);
      const id=await seedPendingApproval(ctx);

      const response = await resolve(ctx,id,REQUEST_KEY);

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ status: "accepted" });
      expect(submitApproval).toHaveBeenCalledWith({ requestKey: REQUEST_KEY, decision: "accept" });

      const events = recordedEventTypes(ctx.store);
      expect(events).toContain("approval.accepted");

      const stored = ctx.store.getApprovalByRequestKey(REQUEST_KEY);
      expect(stored?.status).toBe("accepted");
    });

    it("records uncertainty and never resends when backend submission throws", async () => {
      const submitApproval = vi.fn(async () => {
        throw new Error("backend down");
      });
      const ctx = fixture(submitApproval);
      const id=await seedPendingApproval(ctx);

      const response = await resolve(ctx,id,REQUEST_KEY);

      expect(response.statusCode).toBe(503);
      expect(response.json()).toEqual({ error: "approval_resolution_uncertain" });

      const events = recordedEventTypes(ctx.store);
      expect(events).toContain("approval.resolution_uncertain");
      expect(events).not.toContain("approval.accepted");

      expect(ctx.store.getApprovalByRequestKey(REQUEST_KEY)).toMatchObject({status:"uncertain",attemptedDecision:"accept"});
      expect((await resolve(ctx,id,REQUEST_KEY)).statusCode).toBe(409);
      expect((await resolve(ctx,id,REQUEST_KEY,"decline")).statusCode).toBe(409);
      expect(submitApproval).toHaveBeenCalledOnce();
    });

    it("records an explicitly missing native approval context as orphaned", async () => {
      const submitApproval = vi.fn(async () => { throw new ApprovalContextMissingError(REQUEST_KEY); });
      const ctx = fixture(submitApproval);
      const id=await seedPendingApproval(ctx);
      const response = await resolve(ctx,id,REQUEST_KEY);
      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({error:"approval_context_lost"});
      expect(ctx.store.getApprovalByRequestKey(REQUEST_KEY)).toMatchObject({status:"orphaned",attemptedDecision:"accept"});
      expect(submitApproval).toHaveBeenCalledOnce();
    });

    it("returns 200 with the existing status when re-accepting an already-accepted approval", async () => {
      const submitApproval = vi.fn(async () => {});
      const ctx = fixture(submitApproval);
      const id=await seedPendingApproval(ctx);

      const first = await resolve(ctx,id,REQUEST_KEY);
      expect(first.statusCode).toBe(200);

      const second = await resolve(ctx,id,REQUEST_KEY);
      expect(second.statusCode).toBe(200);
      expect(second.json()).toEqual({ status: "accepted" });
      expect(submitApproval).toHaveBeenCalledOnce();
    });
  });

  describe("decline", () => {
    it("declines a pending approval and logs approval.declined", async () => {
      const submitApproval = vi.fn(async () => {});
      const ctx = fixture(submitApproval);
      const id=await seedPendingApproval(ctx);

      const response = await resolve(ctx,id,REQUEST_KEY,"decline");
      expect(submitApproval).toHaveBeenCalledExactlyOnceWith({ requestKey: REQUEST_KEY, decision: "decline" });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ status: "declined" });
      expect(recordedEventTypes(ctx.store)).toContain("approval.declined");
      expect(ctx.store.getApprovalByRequestKey(REQUEST_KEY)?.status).toBe("declined");
    });
  });
});
