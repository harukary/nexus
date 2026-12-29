import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { CronRuntime } from "../../../src/runtime/cron-runtime.js";
import { createTestApp, type TestAppContext } from "../../helpers/createTestApp.js";

const contexts: TestAppContext[] = [];
afterEach(async () => { while (contexts.length > 0) await contexts.pop()!.close(); });

const auth = { authorization: "Bearer test-token" };

function setup() {
  const ctx = createTestApp({
    createCronRuntime: (deps) => new CronRuntime({ ...deps, enabled: false, workspaceId: "default",
      sendConversationMessage: async () => ({ threadId: "native", turnId: "turn" }) })
  });
  contexts.push(ctx);
  return ctx.app;
}

describe("conditional GET on polling JSON routes", () => {
  it("revalidates each route only after authentication", async () => {
    const app = setup();
    const created = await app.inject({ method: "POST", url: "/api/conversations", headers: auth, payload: {} });
    expect(created.statusCode).toBeLessThan(300);
    const id = created.json().conversationId as string;
    for (const url of [
      "/api/automation/definitions",
      "/api/client/info",
      "/api/conversations/navigation",
      `/api/conversations/${id}/branches`,
      "/api/system/activity?mode=live",
      "/api/system/activity?mode=live&view=compact",
      "/api/system/activity?mode=history"
    ]) {
      const first = await app.inject({ url, headers: auth });
      expect(first.statusCode, url).toBe(200);
      expect(first.headers["content-type"], url).toContain("application/json");
      expect(first.headers["cache-control"], url).toBe("private, no-store");
      const etag = String(first.headers.etag);
      expect(etag, url).toMatch(/^W\/"[0-9a-f]{32}"$/);

      const unauthenticated = await app.inject({ url, headers: { "if-none-match": "*" } });
      expect(unauthenticated.statusCode, url).toBe(401);

      const second = await app.inject({ url, headers: { ...auth, "if-none-match": etag, "accept-encoding": "gzip" } });
      expect(second.statusCode, url).toBe(304);
      expect(second.body, url).toBe("");
      expect(second.headers.etag, url).toBe(etag);
      expect(second.headers["cache-control"], url).toBe("private, no-store");
      expect(String(second.headers.vary), url).toContain("Accept-Encoding");
      expect(second.headers["content-encoding"], url).toBeUndefined();

      const stale = await app.inject({ url, headers: { ...auth, "if-none-match": 'W/"stale"' } });
      expect(stale.statusCode, url).toBe(200);
      expect(stale.json(), url).toEqual(first.json());
    }
  });

  it("keeps errors unvalidated and compresses a weakly tagged representation", async () => {
    const app = setup();
    const missing = await app.inject({ url: "/api/conversations/missing/branches", headers: { ...auth, "if-none-match": "*" } });
    expect(missing.statusCode).toBe(404);
    expect(missing.headers.etag).toBeUndefined();
    for (let index = 0; index < 10; index += 1) {
      await app.inject({ method: "POST", url: "/api/conversations", headers: auth, payload: { title: `Thread ${index}` } });
    }
    const compressed = await app.inject({ url: "/api/conversations/navigation", headers: { ...auth, "accept-encoding": "gzip" } });
    expect(compressed.headers["content-encoding"]).toBe("gzip");
    expect(String(compressed.headers.etag)).toMatch(/^W\//);
    const plain = await app.inject({ url: "/api/conversations/navigation", headers: auth });
    expect(plain.headers.etag).toBe(compressed.headers.etag);
    expect(JSON.parse(gunzipSync(compressed.rawPayload).toString("utf8"))).toEqual(plain.json());
  });
});
