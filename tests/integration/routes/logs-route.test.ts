import { afterEach, describe, expect, it } from "vitest";

import { createTestApp, type TestAppContext } from "../../helpers/createTestApp.js";

describe("GET /api/logs", () => {
  const contexts: TestAppContext[] = [];

  afterEach(async () => {
    while (contexts.length > 0) {
      await contexts.pop()?.close();
    }
  });

  function setupWithLogs(): TestAppContext {
    const ctx = createTestApp();
    contexts.push(ctx);
    ctx.store.addEventLog({ workspaceId: "default", source: "ui", eventType: "settings.updated", payloadJson: "{}" });
    ctx.store.addEventLog({ workspaceId: "default", source: "system", eventType: "outbound.enqueued", payloadJson: "{}" });
    ctx.store.addEventLog({ workspaceId: "default", source: "discord", eventType: "inbound.accepted", payloadJson: "{}" });
    ctx.store.addEventLog({ workspaceId: "default", source: "system", eventType: "outbound.sent", payloadJson: "{}" });
    return ctx;
  }

  function authedGet(ctx: TestAppContext, url: string) {
    return ctx.app.inject({
      method: "GET",
      url,
      headers: { authorization: "Bearer test-token" }
    });
  }


  it("returns recent logs without filters", async () => {
    const ctx = setupWithLogs();
    const response = await authedGet(ctx, "/api/logs");
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(Array.isArray(body)).toBe(true);
    expect(body.length).toBeGreaterThanOrEqual(4);
  });

  it("returns metadata only when explicitly requested and rejects invalid projection",async()=>{
    const ctx=setupWithLogs();
    ctx.store.addEventLog({workspaceId:"default",source:"system",eventType:"fixture.private",payloadJson:JSON.stringify({secret:"fixture-value"})});
    const response=await authedGet(ctx,"/api/logs?eventType=fixture.private&includePayload=false");
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("private, no-store");
    expect(response.json()).toEqual([{id:expect.any(Number),workspaceId:"default",source:"system",eventType:"fixture.private",createdAt:expect.any(String)}]);
    expect(response.body).not.toContain("fixture-value");
    expect((await authedGet(ctx,"/api/logs?includePayload=maybe")).statusCode).toBe(400);
  });

  it("filters by source", async () => {
    const ctx = setupWithLogs();
    const body = (await authedGet(ctx, "/api/logs?source=discord")).json();
    expect(body.every((row: { source: string }) => row.source === "discord")).toBe(true);
    expect(body.length).toBe(1);
  });

  it("filters by eventType", async () => {
    const ctx = setupWithLogs();
    const body = (await authedGet(ctx, "/api/logs?eventType=outbound.enqueued")).json();
    expect(body.every((row: { eventType: string }) => row.eventType === "outbound.enqueued")).toBe(true);
    expect(body.length).toBe(1);
  });

  it("respects limit query parameter", async () => {
    const ctx = setupWithLogs();
    const body = (await authedGet(ctx, "/api/logs?limit=2")).json();
    expect(body.length).toBeLessThanOrEqual(2);
  });

  it("rejects out-of-range limit with 400 and logs http.validation_failed", async () => {
    const ctx = createTestApp();
    contexts.push(ctx);
    const response = await authedGet(ctx, "/api/logs?limit=9999");
    expect(response.statusCode).toBe(400);
    expect(ctx.store.listEventLogs({ limit: 10 }).some((e) => e.eventType === "http.validation_failed")).toBe(true);
  });

  it("rejects invalid source enum with 400", async () => {
    const ctx = createTestApp();
    contexts.push(ctx);
    const response = await authedGet(ctx, "/api/logs?source=bogus");
    expect(response.statusCode).toBe(400);
  });
});
