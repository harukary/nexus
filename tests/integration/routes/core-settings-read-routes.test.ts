import { afterEach, describe, expect, it } from "vitest";

import { createTestApp, type TestAppContext } from "../../helpers/createTestApp.js";
import { expectJsonOk } from "../../helpers/expectJsonOk.js";

describe("core settings read routes", () => {
  const contexts: TestAppContext[] = [];

  afterEach(async () => {
    while (contexts.length > 0) {
      await contexts.pop()?.close();
    }
  });

  function setup(envOverrides: Record<string, string> = {}): TestAppContext {
    const ctx = createTestApp({ env: envOverrides });
    contexts.push(ctx);
    return ctx;
  }

  function authedGet(ctx: TestAppContext, url: string) {
    return ctx.app.inject({
      method: "GET",
      url,
      headers: { authorization: "Bearer test-token" }
    });
  }

  describe("GET /api/secrets/status", () => {
    it("returns a summary plus per-secret status without leaking values", async () => {
      const ctx = setup();
      const body = expectJsonOk(await authedGet(ctx, "/api/secrets/status"));
      expect(body).toMatchObject({
        summary: {
          total: expect.any(Number),
          missingRequired: expect.any(Number),
          missingRecommended: expect.any(Number)
        },
        status: expect.any(Array)
      });
      const flattened = JSON.stringify(body);
      expect(flattened).not.toContain("test-token");
    });
  });


});
