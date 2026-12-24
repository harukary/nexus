import { afterEach, describe, expect, it } from "vitest";

import { createTestApp, type TestAppContext } from "../../helpers/createTestApp.js";
import { expectJsonOk } from "../../helpers/expectJsonOk.js";

describe("cron and monitoring routes (read-only)", () => {
  const contexts: TestAppContext[] = [];

  afterEach(async () => {
    while (contexts.length > 0) {
      await contexts.pop()?.close();
    }
  });

  function authedGet(ctx: TestAppContext, url: string) {
    return ctx.app.inject({
      method: "GET",
      url,
      headers: { authorization: "Bearer test-token" }
    });
  }


  it("reports unavailable Automation runtime without reviving retired Cron management",async()=>{
    const ctx=createTestApp();
    contexts.push(ctx);
    const headers={authorization:"Bearer test-token"};
    expect((await authedGet(ctx,"/api/automation/definitions")).statusCode).toBe(503);
    expect((await ctx.app.inject({method:"POST",url:"/api/automation/definitions",headers,payload:{}})).statusCode).toBe(503);
    for(const url of ["/api/cron/status","/api/cron/jobs"]){
      expect((await authedGet(ctx,url)).statusCode).toBe(404);
    }
    expect((await ctx.app.inject({method:"POST",url:"/api/cron/jobs",headers,payload:{}})).statusCode).toBe(404);
  });

  describe("GET /api/monitoring/overview", () => {
    it("returns the overview shape", async () => {
      const ctx = createTestApp();
      contexts.push(ctx);
      const body = expectJsonOk(await authedGet(ctx, "/api/monitoring/overview"));
      expect(body).toMatchObject({ overview: { turnCount: 0 }, incidents: [] });
    });
  });

  it.each(["incidents", "backends", "models"])("returns %s with no recorded activity", async (resource) => {
    const ctx = createTestApp();
    contexts.push(ctx);
    const body = expectJsonOk(await authedGet(ctx, `/api/monitoring/${resource}`));
    expect(body).toMatchObject({
      filters: { workspaceId: null, backend: null },
      window: { from: null, to: null },
      items: resource === "backends"
        ? ["codex", "claude", "antigravity", "opencode"].map((backend) => ({ backend, turnCount: 0, successRate: 0 }))
        : []
    });
  });

  describe("GET /api/monitoring/turns", () => {
    it("returns an array of turn entries", async () => {
      const ctx = createTestApp();
      contexts.push(ctx);
      const body = expectJsonOk(await authedGet(ctx, "/api/monitoring/turns"));
      expect(body).toMatchObject({
        items: []
      });
    });

    it("marks completed Claude backend turns as succeeded without outbound delivery", async () => {
      const ctx = createTestApp();
      contexts.push(ctx);
      ctx.store.upsertBackendSession({
        workspaceId: "default",
        conversationId: "api:claude-monitoring",
        backendKind: "claude",
        backendSessionId: "thread-claude-monitoring"
      });
      ctx.store.addClaudeBackendEvent({
        workspaceId: "default",
        conversationId: "api:claude-monitoring",
        threadId: "thread-claude-monitoring",
        turnId: "turn-claude-monitoring",
        requestId: "req-claude-monitoring-start",
        eventType: "backend.claude.turn_started",
        payloadJson: JSON.stringify({
          workspaceId: "default",
          conversationId: "api:claude-monitoring",
          threadId: "thread-claude-monitoring",
          turnId: "turn-claude-monitoring"
        })
      });
      ctx.store.addClaudeBackendEvent({
        workspaceId: "default",
        conversationId: "api:claude-monitoring",
        threadId: "thread-claude-monitoring",
        turnId: "turn-claude-monitoring",
        requestId: "req-claude-monitoring-complete",
        eventType: "backend.claude.turn_completed",
        payloadJson: JSON.stringify({
          workspaceId: "default",
          conversationId: "api:claude-monitoring",
          threadId: "thread-claude-monitoring",
          turnId: "turn-claude-monitoring"
        })
      });

      const body = expectJsonOk(await authedGet(ctx, "/api/monitoring/turns?backend=claude"));

      expect(body).toMatchObject({ items: [{
        backend: "claude",
        conversationId: "api:claude-monitoring",
        threadId: "thread-claude-monitoring",
        turnId: "turn-claude-monitoring",
        turnStatus: "succeeded"
      }] });
    });
  });
});
