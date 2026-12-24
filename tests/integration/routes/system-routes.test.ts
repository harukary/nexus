import { afterEach, describe, expect, it } from "vitest";

import { createTestApp, type TestAppContext } from "../../helpers/createTestApp.js";

describe("system routes", () => {
  const contexts: TestAppContext[] = [];

  afterEach(async () => {
    while (contexts.length > 0) {
      await contexts.pop()?.close();
    }
  });

  function setup(): TestAppContext {
    const ctx = createTestApp();
    contexts.push(ctx);
    return ctx;
  }

  describe("GET /health (public)", () => {
    it("returns ok payload without auth", async () => {
      const { app } = setup();
      const response = await app.inject({ method: "GET", url: "/health" });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      // Allowlist: operational detail must not reach unauthenticated clients.
      expect(Object.keys(body).sort()).toEqual(["apiVersion", "ok", "serverId", "status"]);
      expect(body).toMatchObject({ status: "ok", ok: true });
    });

  });

  describe("GET /api/worker/health (public)", () => {
    it("returns the same allowlisted payload", async () => {
      const { app } = setup();
      const response = await app.inject({ method: "GET", url: "/api/worker/health" });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.status).toMatch(/^(ok|degraded)$/);
      expect(Object.keys(body).sort()).toEqual(["apiVersion", "ok", "serverId", "status"]);
    });
  });

  describe("GET /api/health (authenticated)", () => {

    it("returns 401 with wrong bearer token", async () => {
      const { app } = setup();
      const response = await app.inject({
        method: "GET",
        url: "/api/health",
        headers: { authorization: "Bearer wrong-token" }
      });

      expect(response.statusCode).toBe(401);
    });

    it("does not trust the Host header as authentication", async () => {
      const { app } = setup();
      const response = await app.inject({
        method: "GET",
        url: "/api/health",
        headers: { host: "trusted.example" }
      });

      expect(response.statusCode).toBe(401);
    });

    it("returns the full health payload with correct token", async () => {
      const { app } = setup();
      const response = await app.inject({
        method: "GET",
        url: "/api/health",
        headers: { authorization: "Bearer test-token" }
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body).toMatchObject({
        ok: true,
        appServer: { processStarted: true },
        pendingApprovals: { pending: 0, forwarding: 0 },
        restart: expect.any(Object),
        automation: expect.any(Object),
        heartbeat: expect.any(Object)
      });
    });
  });
});
