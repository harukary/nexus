import { afterEach, describe, expect, it, vi } from "vitest";

import { createTestApp, type TestAppContext } from "../../helpers/createTestApp.js";
import { expectJsonOk } from "../../helpers/expectJsonOk.js";
import { recordedEventTypes } from "../../helpers/recordedEvents.js";

describe("core settings write routes", () => {
  const contexts: TestAppContext[] = [];

  afterEach(async () => {
    while (contexts.length > 0) {
      await contexts.pop()?.close();
    }
  });

  async function readSettings(ctx: TestAppContext, url: string) {
    return expectJsonOk(await ctx.app.inject({ method: "GET", url, headers: { authorization: "Bearer test-token" } }));
  }

  function authedPut(ctx: TestAppContext, url: string, payload: unknown) {
    return ctx.app.inject({
      method: "PUT",
      url,
      headers: { authorization: "Bearer test-token" },
      payload: payload as Record<string, unknown>
    });
  }

  describe("PUT /api/settings", () => {

    it("rejects approval-policy changes through the runtime settings route before native or durable mutation", async () => {
      const writeConfigValue = vi.fn(async () => ({}));
      const ctx = createTestApp({ codexControl: { writeConfigValue } });
      contexts.push(ctx);
      const before = ctx.store.getSettings();
      const response = await authedPut(ctx, "/api/settings", {
        model: "openai-codex/gpt-5",
        approvalPolicy: "never",
        webSearchMode: "cached"
      });
      expect(response.statusCode).toBe(400);
      expect(ctx.store.getSettings()).toEqual(before);
      expect(writeConfigValue).not.toHaveBeenCalled();
    });

    it("applies new settings, syncs codex, and logs settings.updated", async () => {
      const writeConfigValue = vi.fn(async () => ({}));
      const ctx = createTestApp({ codexControl: { writeConfigValue } });
      contexts.push(ctx);

      const before = ctx.store.getSettings();
      expect(await readSettings(ctx, "/api/settings")).toEqual(before);
      const nextModel = before.model === "openai-codex/gpt-5" ? "openai-codex/gpt-5.1" : "openai-codex/gpt-5";

      const response = await authedPut(ctx, "/api/settings", {
        model: nextModel,
        webSearchMode: "cached"
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.model).toBe(nextModel);
      expect(body.approvalPolicy).toBe(before.approvalPolicy);
      expect(body.webSearchMode).toBe("cached");

      const events = recordedEventTypes(ctx.store);
      expect(events).toContain("settings.updated");

      const persisted = ctx.store.getSettings();
      expect(persisted.model).toBe(nextModel);
      expect(persisted.approvalPolicy).toBe(before.approvalPolicy);
      expect(await readSettings(ctx, "/api/settings")).toEqual(persisted);

      // Only the keys that changed are written to codex; we don't assert exact count
      // since defaults may already match, but at least one call should have happened.
      expect(writeConfigValue).toHaveBeenCalled();
      expect(writeConfigValue).not.toHaveBeenCalledWith(expect.objectContaining({keyPath:"approval_policy"}));
    });

    it("clears the Nexus model override without writing an empty model to native Codex",async()=>{
      const writeConfigValue=vi.fn(async()=>({}));
      const ctx=createTestApp({codexControl:{writeConfigValue}});
      contexts.push(ctx);
      ctx.store.updateSettings({...ctx.store.getSettings(),model:"retired-model"});
      const before=ctx.store.getSettings();
      const response=await authedPut(ctx,"/api/settings",{model:"",webSearchMode:before.webSearchMode});
      expect(response.statusCode,response.body).toBe(200);
      expect(ctx.store.getSettings().model).toBe("");
      expect(writeConfigValue).not.toHaveBeenCalled();
      const thread=await ctx.app.inject({method:"POST",url:"/api/conversations",headers:{authorization:"Bearer test-token"},payload:{}});
      expect(thread.statusCode).toBe(201);
      const read=await ctx.app.inject({method:"GET",url:"/api/conversations/"+thread.json().conversationId+"/settings",headers:{authorization:"Bearer test-token"}});
      expect(read.json().effective.model).toBeNull();
    });

    it("stores an OpenRouter Qwen model without changing the shared Codex model", async () => {
      const writeConfigValue = vi.fn(async () => ({}));
      const ctx = createTestApp({
        env: { OPENROUTER_API_KEY: "dummy-test-key" },
        codexControl: { writeConfigValue }
      });
      contexts.push(ctx);
      const current = ctx.store.getSettings();
      const response = await authedPut(ctx, "/api/settings", {
        model: "qwen/qwen3.8-flash",
        webSearchMode: current.webSearchMode
      });
      expect(response.statusCode).toBe(200);
      expect(ctx.store.getSettings().model).toBe("qwen/qwen3.8-flash");
      expect(writeConfigValue).not.toHaveBeenCalledWith(expect.objectContaining({ keyPath: "model" }));
    });

    it("rejects an OpenRouter Qwen model without an API key", async () => {
      const ctx = createTestApp({ env: { OPENROUTER_API_KEY: "" } });
      contexts.push(ctx);
      const current = ctx.store.getSettings();
      const response = await authedPut(ctx, "/api/settings", {
        model: "qwen/qwen3.7-flash",
        webSearchMode: current.webSearchMode
      });
      expect(response.statusCode).toBe(503);
      expect(response.json()).toEqual({ error: "openrouter_api_key_missing" });
      expect(ctx.store.getSettings().model).toBe(current.model);
    });

    it("returns 503 and does not persist when codex model sync fails", async () => {
      const writeConfigValue = vi.fn(async (input: { keyPath: string }) => {
        if (input.keyPath === "model") {
          throw new Error("codex offline");
        }
        return {};
      });
      const ctx = createTestApp({ codexControl: { writeConfigValue } });
      contexts.push(ctx);

      const before = ctx.store.getSettings();
      const response = await authedPut(ctx, "/api/settings", {
        model: "openai-codex/some-new-model-id-xyz",
        webSearchMode: before.webSearchMode
      });

      expect(response.statusCode).toBe(503);
      expect(response.json()).toEqual({ error: "codex_model_sync_failed" });

      const events = recordedEventTypes(ctx.store);
      expect(events).toContain("codex.model_sync_failed");
      expect(events).not.toContain("settings.updated");

      const persisted = ctx.store.getSettings();
      expect(persisted.model).toBe(before.model);
    });
  });

  describe("PUT /api/automation/settings", () => {
    it("rejects out-of-range cronTickSec with 400", async () => {
      const ctx = createTestApp();
      contexts.push(ctx);
      const response = await authedPut(ctx, "/api/automation/settings", {
        cronEnabled: true,
        cronTickSec: 30 // min is 60
      });
      expect(response.statusCode).toBe(400);
    });

    it("updates settings and logs automation.settings_updated", async () => {
      const ctx = createTestApp();
      contexts.push(ctx);
      expect(await readSettings(ctx, "/api/automation/settings")).toEqual(ctx.store.getAutomationSettings());
      const response = await authedPut(ctx, "/api/automation/settings", {
        cronEnabled: true,
        cronTickSec: 120
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ cronEnabled: true, cronTickSec: 120 });

      expect(recordedEventTypes(ctx.store)).toContain("automation.settings_updated");
      expect(ctx.store.getAutomationSettings()).toMatchObject({
        cronEnabled: true,
        cronTickSec: 120
      });
      expect(await readSettings(ctx, "/api/automation/settings")).toEqual(ctx.store.getAutomationSettings());
    });
  });

  describe("PUT /api/heartbeat/settings", () => {
    it("rejects daily schedule without dailyHour with 400", async () => {
      const ctx = createTestApp();
      contexts.push(ctx);
      const response = await authedPut(ctx, "/api/heartbeat/settings", {
        enabled: true,
        intervalHour: 1,
        scheduleKind: "daily",
        workspaceId: "default",
        conversationId: "heartbeat-main",
        runOnStartup: false
      });
      expect(response.statusCode).toBe(400);
    });

    it("updates interval schedule and logs heartbeat.settings_updated", async () => {
      const ctx = createTestApp();
      contexts.push(ctx);
      expect(await readSettings(ctx, "/api/heartbeat/settings")).toEqual(ctx.store.getHeartbeatSettings());
      const response = await authedPut(ctx, "/api/heartbeat/settings", {
        enabled: true,
        intervalHour: 3,
        scheduleKind: "interval",
        workspaceId: "default",
        conversationId: "dm:42",
        runOnStartup: false
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        enabled: true,
        intervalHour: 3,
        conversationId: "dm:42"
      });
      expect(recordedEventTypes(ctx.store)).toContain("heartbeat.settings_updated");
      expect(await readSettings(ctx, "/api/heartbeat/settings")).toMatchObject({ enabled: true, intervalHour: 3, conversationId: "dm:42" });
    });
  });


});
