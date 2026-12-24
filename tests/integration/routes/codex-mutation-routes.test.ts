import { afterEach, describe, expect, it, vi } from "vitest";

import { createTestApp, type TestAppContext } from "../../helpers/createTestApp.js";
import { recordedEventTypes } from "../../helpers/recordedEvents.js";

describe("Codex diagnostic routes", () => {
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

  it("does not expose implicit Codex resume or kick", async () => {
    const resumeConversation = vi.fn(async () => ({ threadId: "native-thread" }));
    const sendUserMessage = vi.fn(async () => ({ threadId: "native-thread", turnId: "unexpected-turn" }));
    const ctx = createTestApp({ backend: { resumeConversation, sendUserMessage } });
    contexts.push(ctx);
    ctx.store.upsertBackendSession({
      workspaceId: "default", conversationId: "conv-resume", backendKind: "codex", backendSessionId: "native-thread"
    });
    for (const payload of [{}, { conversationId: "conv-resume", kick: true }, { threadId: "native-thread" }]) {
      expect((await authed("POST", ctx, "/api/codex/conversations/resume", payload)).statusCode).toBe(404);
    }
    expect(resumeConversation).not.toHaveBeenCalled();
    expect(sendUserMessage).not.toHaveBeenCalled();
  });

  describe("GET /api/codex/web-search-mode", () => {

    it("returns inSync=false when codex config has no web_search key", async () => {
      const readConfig = vi.fn(async () => ({
        config: {},
        origins: {},
        layers: [],
        merged: {}
      }));
      const ctx = createTestApp({ codexControl: { readConfig } });
      contexts.push(ctx);
      const response = await authed("GET", ctx, "/api/codex/web-search-mode");
      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body).toMatchObject({
        runtimeMode: expect.stringMatching(/^(disabled|cached|live)$/),
        codexMode: null,
        inSync: false
      });
    });

    it("returns inSync=true when codex web_search matches runtime mode", async () => {
      const ctx = createTestApp();
      contexts.push(ctx);
      const current = ctx.store.getSettings();
      const readConfig = vi.fn(async () => ({
        config: { web_search: current.webSearchMode },
        origins: {},
        layers: [],
        merged: {}
      }));
      const ctx2 = createTestApp({ codexControl: { readConfig } });
      contexts.push(ctx2);
      const response = await authed("GET", ctx2, "/api/codex/web-search-mode");
      expect(response.json()).toMatchObject({ inSync: true });
    });

    it("returns 503 codex_web_search_mode_unavailable when readConfig throws", async () => {
      const readConfig = vi.fn(async () => {
        throw new Error("backend offline");
      });
      const ctx = createTestApp({ codexControl: { readConfig } });
      contexts.push(ctx);
      const response = await authed("GET", ctx, "/api/codex/web-search-mode");
      expect(response.statusCode).toBe(503);
      expect(recordedEventTypes(ctx.store)).toContain("codex.web_search_mode_read_failed");
    });
  });

});
