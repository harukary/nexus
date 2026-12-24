import { afterEach, describe, expect, it, vi } from "vitest";

import { createTestApp, type TestAppContext } from "../../helpers/createTestApp.js";
import { recordedEventTypes } from "../../helpers/recordedEvents.js";

describe("codex read routes (happy + failure)", () => {
  const contexts: TestAppContext[] = [];

  afterEach(async () => {
    while (contexts.length > 0) {
      await contexts.pop()?.close();
    }
  });

  function authed(method: "GET" | "POST", ctx: TestAppContext, url: string, payload?: unknown) {
    return ctx.app.inject({
      method,
      url,
      headers: { authorization: "Bearer test-token" },
      ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {})
    });
  }

  it("lists models through the backend-scoped common catalog with pagination", async () => {
    const item = { id: "fixture", model: "fixture", displayName: "Fixture", description: "", isDefault: true };
    const listModels = vi.fn(async (input: {cursor?:string}) => input.cursor
      ? { data: [{...item, id: "second", model: "second", isDefault: false}], nextCursor: null, hasMore: false }
      : { data: [item], nextCursor: "next", hasMore: true });
    const ctx = createTestApp({backend:{listModels}});
    contexts.push(ctx);
    const response = await authed("GET",ctx,"/api/conversations/models?backend=codex");
    expect(response.statusCode,response.body).toBe(200);
    expect(response.json().data.map((model:{model:string})=>model.model)).toEqual(["fixture","second"]);
    expect(listModels).toHaveBeenNthCalledWith(1,{backend:"codex",limit:100});
    expect(listModels).toHaveBeenNthCalledWith(2,{backend:"codex",limit:100,cursor:"next"});
  });

  describe("GET /api/codex/mcp/servers", () => {
    it("returns the listMcpServerStatus payload and logs codex.mcp_servers_listed", async () => {
      const listMcpServerStatus = vi.fn(async () => ({
        data: [{ name: "test", tools: {}, resources: [], resourceTemplates: [] }],
        nextCursor: null
      }));
      const ctx = createTestApp({ codexControl: { listMcpServerStatus } });
      contexts.push(ctx);

      const response = await authed("GET", ctx, "/api/codex/mcp/servers");
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        data: [{ name: "test" }],
        nextCursor: null
      });
      expect(recordedEventTypes(ctx.store)).toContain("codex.mcp_servers_listed");
    });

    it("returns 503 and logs codex.mcp_servers_list_failed when client throws", async () => {
      const listMcpServerStatus = vi.fn(async () => {
        throw new Error("backend offline");
      });
      const ctx = createTestApp({ codexControl: { listMcpServerStatus } });
      contexts.push(ctx);

      const response = await authed("GET", ctx, "/api/codex/mcp/servers");
      expect(response.statusCode).toBe(503);
      expect(response.json()).toEqual({ error: "codex_mcp_servers_unavailable" });
      expect(recordedEventTypes(ctx.store)).toContain("codex.mcp_servers_list_failed");
    });
  });

  describe("POST /api/codex/mcp/reload", () => {
    it("returns 202 queued and logs codex.mcp_servers_reloaded", async () => {
      const reloadMcpServers = vi.fn(async () => {});
      const ctx = createTestApp({ codexControl: { reloadMcpServers } });
      contexts.push(ctx);

      const response = await authed("POST", ctx, "/api/codex/mcp/reload");
      expect(response.statusCode).toBe(202);
      expect(response.json()).toEqual({ status: "queued" });
      expect(reloadMcpServers).toHaveBeenCalled();
      expect(recordedEventTypes(ctx.store)).toContain("codex.mcp_servers_reloaded");
    });

    it("returns 503 when reload throws", async () => {
      const reloadMcpServers = vi.fn(async () => {
        throw new Error("reload error");
      });
      const ctx = createTestApp({ codexControl: { reloadMcpServers } });
      contexts.push(ctx);

      const response = await authed("POST", ctx, "/api/codex/mcp/reload");
      expect(response.statusCode).toBe(503);
      expect(response.json()).toEqual({ error: "codex_mcp_servers_reload_failed" });
      expect(recordedEventTypes(ctx.store)).toContain("codex.mcp_servers_reload_failed");
    });
  });

  describe("GET /api/codex/config", () => {
    it("returns the readConfig payload and logs codex.config_read", async () => {
      const readConfig = vi.fn(async () => ({
        config: { model: "x" },
        origins: {},
        layers: [],
        merged: { model: "x" }
      }));
      const ctx = createTestApp({ codexControl: { readConfig } });
      contexts.push(ctx);

      const response = await authed("GET", ctx, "/api/codex/config");
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ merged: { model: "x" } });
      expect(recordedEventTypes(ctx.store)).toContain("codex.config_read");
    });
  });

});
