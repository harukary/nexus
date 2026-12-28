import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createTestApp, type TestAppContext } from "../../helpers/createTestApp.js";
import { CronRuntime } from "../../../src/runtime/cron-runtime.js";
import { DecisionModel } from "../../../src/runtime/decision-model.js";

const KEY = "sk-route-fixture-key-0123456789";
const auth = { authorization: "Bearer test-token" };
const body = { preset: "openrouter", model: "vendor/fixture", enabled: true };

describe("decision model routes", () => {
  const cleanups: Array<() => unknown> = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

  function setup(withRuntime = false) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-decision-routes-"));
    cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }));
    const fetchMock = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: '{"trigger":true,"reason":"ok"}' } }] })));
    const model = new DecisionModel(home, fetchMock);
    const ctx: TestAppContext = createTestApp({
      decisionModel: model,
      ...(withRuntime ? { createCronRuntime: deps => new CronRuntime({ ...deps, enabled: false, workspaceId: "default",
        sendConversationMessage: async () => { throw new Error("unexpected_send"); } }) } : {})
    });
    cleanups.push(() => ctx.close());
    const request = (method: "GET" | "PUT" | "POST" | "DELETE" | "PATCH", url: string, payload?: object,
      extra: { headers?: Record<string, string>; remoteAddress?: string } = {}) =>
      ctx.app.inject({ method, url, headers: { ...auth, ...extra.headers },
        ...(extra.remoteAddress ? { remoteAddress: extra.remoteAddress } : {}), ...(payload ? { payload } : {}) });
    return { ctx, request, fetchMock, model, home };
  }

  it("registers, masks, tests and deletes the key", async () => {
    const h = setup();
    expect((await h.request("GET", "/api/decision-model")).json()).toMatchObject({ apiKeyConfigured: false, apiKeyHint: null });
    expect((await h.request("POST", "/api/decision-model/test")).statusCode).toBe(409);
    expect(h.fetchMock).not.toHaveBeenCalled();
    const saved = await h.request("PUT", "/api/decision-model", { ...body, apiKey: KEY });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.body).not.toContain(KEY);
    const read = await h.request("GET", "/api/decision-model");
    expect(read.body).not.toContain(KEY);
    expect(read.json()).toMatchObject({ apiKeyConfigured: true, effectiveBaseUrl: "https://openrouter.ai/api/v1" });
    expect((await h.request("POST", "/api/decision-model/test")).json()).toEqual({ ok: true, trigger: true, reason: "ok" });
    expect(h.fetchMock).toHaveBeenCalledTimes(1);
    expect((await h.request("DELETE", "/api/decision-model/api-key")).json()).toMatchObject({ apiKeyConfigured: false, model: "vendor/fixture" });
    expect(JSON.stringify(h.ctx.store.listEventLogs({ limit: 50 }))).not.toContain(KEY);
  });

  it("shows an automatic switch-off and clears it when the key is updated", async () => {
    const h = setup();
    await h.request("PUT", "/api/decision-model", { ...body, apiKey: KEY });
    h.fetchMock.mockImplementationOnce(async () => new Response("", { status: 401 }));
    await h.model.decide({ criterion: "New items.", previous: null, current: "item 1", exitCode: 0 });
    expect((await h.request("GET", "/api/decision-model")).json())
      .toMatchObject({ enabled: false, disabledReason: "auth_error" });
    expect((await h.request("PUT", "/api/decision-model", { ...body, enabled: false, apiKey: KEY + "-next" })).json())
      .toMatchObject({ enabled: true, disabledReason: null });
  });

  it("accepts a key only over loopback or a local HTTPS proxy", async () => {
    const h = setup();
    const insecure = [
      { remoteAddress: "192.168.1.20" },
      { remoteAddress: "192.168.1.20", headers: { "x-forwarded-proto": "https" } },
      { headers: { "x-forwarded-proto": "http" } },
      { headers: { host: "host.example" } }
    ];
    for (const extra of insecure) {
      const rejected = await h.request("PUT", "/api/decision-model", { ...body, apiKey: KEY }, extra);
      expect(rejected.json()).toEqual({ error: "secure_connection_required" });
      expect(rejected.body).not.toContain(KEY);
    }
    expect((await h.request("GET", "/api/decision-model")).json().apiKeyConfigured).toBe(false);
    const proxied = await h.request("PUT", "/api/decision-model", { ...body, apiKey: KEY },
      { headers: { host: "host.example", "x-forwarded-proto": "https" } });
    expect(proxied.statusCode, proxied.body).toBe(200);
  });

  it("rejects malformed input without echoing it and requires authentication", async () => {
    const h = setup();
    const invalid = await h.request("PUT", "/api/decision-model", { ...body, preset: KEY, apiKey: KEY });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.body).not.toContain(KEY);
    expect((await h.ctx.app.inject({ method: "GET", url: "/api/decision-model" })).statusCode).toBe(401);
  });

  it("lists catalog and provider models with private no-store headers and never leaks the key", async () => {
    const h = setup();
    const gemini = await h.request("GET", "/api/decision-model/models?preset=gemini");
    expect(gemini.statusCode).toBe(200);
    expect(gemini.headers["cache-control"]).toBe("private, no-store");
    expect(gemini.json()).toEqual({ ok: true, models: ["gemini-decision-2", "gemini-decision-1"], source: "catalog" });
    expect(h.fetchMock).not.toHaveBeenCalled();

    const invalidQuery = await h.request("GET", "/api/decision-model/models?preset=bad");
    expect(invalidQuery.statusCode).toBe(400);
    expect(invalidQuery.headers["cache-control"]).toBe("private, no-store");

    await h.request("PUT", "/api/decision-model", { ...body, apiKey: KEY });
    h.fetchMock.mockImplementationOnce(async () =>
      new Response(JSON.stringify({ data: [{ id: "vendor/b" }, { id: "vendor/a" }] })));
    const listed = await h.request("GET", "/api/decision-model/models");
    expect(listed.statusCode).toBe(200);
    expect(listed.headers["cache-control"]).toBe("private, no-store");
    expect(listed.body).not.toContain(KEY);
    expect(listed.json()).toEqual({ ok: true, models: ["vendor/a", "vendor/b"], source: "provider" });

    h.fetchMock.mockImplementationOnce(async () => new Response(`echo ${KEY}`, { status: 404 }));
    const missing = await h.request("GET", "/api/decision-model/models");
    expect(missing.statusCode).toBe(200);
    expect(missing.body).not.toContain(KEY);
    expect(missing.json()).toEqual({ ok: false, error: "model_not_found" });

    const crossEndpoint = await h.request("GET", "/api/decision-model/models?preset=openai");
    expect(crossEndpoint.statusCode).toBe(409);
    expect(crossEndpoint.json()).toEqual({ error: "api_key_required_for_endpoint_change" });
  });

  it("reads a single-connection file as one active profile", async () => {
    const h = setup();
    fs.mkdirSync(path.join(h.home, "secrets"), { recursive: true });
    fs.writeFileSync(path.join(h.home, "secrets", "decision-model.json"),
      JSON.stringify({ preset: "openai", model: "model-a", enabled: false, apiKey: KEY, disabledReason: "auth_error" }));
    const read = await h.request("GET", "/api/decision-model");
    expect(read.body).not.toContain(KEY);
    expect(read.json()).toMatchObject({ preset: "openai", model: "model-a", enabled: false, apiKeyConfigured: true,
      disabledReason: "auth_error", activeProfileId: "default", profiles: [{ id: "default", label: "OpenAI",
        preset: "openai", baseUrl: null, apiKeyConfigured: true, disabledReason: "auth_error", savedModels: ["model-a"] }] });
    expect((await h.request("PUT", "/api/decision-model/active", { enabled: true })).json())
      .toMatchObject({ enabled: true, disabledReason: null });
  });

  it("switches between saved connections and keeps a rejected one off", async () => {
    const h = setup();
    const first = (await h.request("POST", "/api/decision-model/profiles",
      { label: "Work", preset: "openrouter", model: "vendor/a", apiKey: KEY })).json();
    const firstId = first.activeProfileId as string;
    const second = await h.request("POST", "/api/decision-model/profiles", { preset: "openai", apiKey: KEY + "-openai" });
    expect(second.body).not.toContain(KEY);
    expect(second.json().activeProfileId).toBe(firstId);
    const secondId = second.json().profiles[1].id as string;
    await h.request("PATCH", "/api/decision-model/profiles/" + secondId, { savedModels: ["model-b", "model-c"] });
    const switched = (await h.request("PUT", "/api/decision-model/active", { profileId: secondId, model: "model-c" })).json();
    expect(switched).toMatchObject({ activeProfileId: secondId, preset: "openai", model: "model-c", enabled: true });

    h.fetchMock.mockImplementationOnce(async () => new Response("", { status: 401 }));
    expect(await h.model.decide({ criterion: "New items.", previous: null, current: KEY, exitCode: 0 }))
      .toEqual({ status: "error", code: "auth_failed", autoDisabled: true });
    // No registered key reaches the provider, including another connection's.
    expect(String(h.fetchMock.mock.calls[0]![1]!.body)).not.toContain(KEY);
    expect((await h.request("GET", "/api/decision-model")).json()).toMatchObject({ enabled: false, disabledReason: "auth_error" });
    expect((await h.request("PUT", "/api/decision-model/active", { profileId: firstId })).json())
      .toMatchObject({ enabled: true, disabledReason: null, model: "vendor/a" });
    expect((await h.request("PUT", "/api/decision-model/active", { profileId: secondId })).json())
      .toMatchObject({ enabled: false, disabledReason: "auth_error" });
    expect((await h.request("PATCH", "/api/decision-model/profiles/" + secondId, { apiKey: KEY + "-next" })).json())
      .toMatchObject({ enabled: true, disabledReason: null });

    await h.request("POST", "/api/decision-model/test", { profileId: firstId });
    expect(h.fetchMock.mock.calls.at(-1)![0]).toBe("https://openrouter.ai/api/v1/chat/completions");
    h.fetchMock.mockImplementationOnce(async () => new Response(JSON.stringify({ data: [{ id: "vendor/z" }] })));
    expect((await h.request("GET", "/api/decision-model/models?profileId=" + firstId)).json())
      .toEqual({ ok: true, models: ["vendor/z"], source: "provider" });

    const moved = await h.request("PATCH", "/api/decision-model/profiles/" + firstId, { preset: "openai" });
    expect(moved.json()).toEqual({ error: "api_key_required_for_endpoint_change" });
    expect((await h.request("DELETE", "/api/decision-model/profiles/" + secondId)).json())
      .toMatchObject({ activeProfileId: null, apiKeyConfigured: false, profiles: [{ id: firstId }] });
    expect((await h.request("DELETE", "/api/decision-model/profiles/" + secondId)).statusCode).toBe(404);
  });

  it("stores and removes profile keys only over a secure transport", async () => {
    const h = setup();
    const insecure = { remoteAddress: "192.168.1.20" };
    const create = { preset: "openrouter", model: "vendor/a", apiKey: KEY };
    expect((await h.request("POST", "/api/decision-model/profiles", create, insecure)).json())
      .toEqual({ error: "secure_connection_required" });
    const id = (await h.request("POST", "/api/decision-model/profiles", create)).json().activeProfileId as string;
    const url = "/api/decision-model/profiles/" + id;
    for (const [method, target, payload] of [["PATCH", url, { apiKey: null }], ["DELETE", url, undefined],
      ["DELETE", "/api/decision-model/api-key", undefined]] as const) {
      expect((await h.request(method, target, payload, insecure)).json()).toEqual({ error: "secure_connection_required" });
    }
    expect((await h.request("PATCH", url, { apiKey: null })).json().apiKeyConfigured).toBe(false);
    const invalid = await h.request("POST", "/api/decision-model/profiles", { ...create, preset: KEY });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.body).not.toContain(KEY);
  });

  it("lets a paired device manage the model and edit the filter of a registered probe", async () => {
    const h = setup(true);
    const pairing = h.ctx.store.devices.createPairingRequest({ origin: "https://host.example" });
    const paired = h.ctx.store.devices.consumePairingCode({
      serverId: pairing.serverId, code: pairing.code, deviceName: "Fixture phone" });
    if (!paired.ok) throw new Error(paired.reason);
    const device = { headers: { authorization: "Bearer " + paired.token } };
    for (const [method, url, payload, status] of [
      ["GET", "/api/decision-model", undefined, 200],
      ["GET", "/api/decision-model/models", undefined, 409],
      ["GET", "/api/decision-model/models?preset=gemini", undefined, 200],
      ["PUT", "/api/decision-model", { ...body, apiKey: KEY }, 200],
      ["POST", "/api/decision-model/test", undefined, 200],
      ["POST", "/api/decision-model/profiles", { preset: "gemini" }, 200],
      ["PUT", "/api/decision-model/active", { enabled: false }, 200],
      ["PATCH", "/api/decision-model/profiles/missing", { label: "x" }, 404],
      ["DELETE", "/api/decision-model/profiles/missing", undefined, 404],
      ["DELETE", "/api/decision-model/api-key", undefined, 200]
    ] as const) {
      const response = await h.request(method, url, payload, device);
      expect(response.statusCode, method + url + response.body).toBe(status);
    }

    h.ctx.store.conversations.ensure("default", "decision-thread");
    const schedule = { kind: "schedule", schedule: { kind: "every", everySec: 3600 }, deleteAfterRun: false };
    const definition = { name: "Watch", enabled: false, trigger: schedule,
      action: { kind: "agent", target: { kind: "conversation", conversationId: "decision-thread" }, prompt: "Handle it." } };
    const decision = { enabled: true, prompt: "Only failures." };
    const withoutProbe = await h.request("POST", "/api/automation/definitions", { ...definition, filter: { decision } });
    expect(withoutProbe.json()).toEqual({ error: "decision_requires_probe" });
    const created = await h.request("POST", "/api/automation/definitions",
      { ...definition, filter: { probe: { kind: "command", command: "true" }, condition: { kind: "stdout_changed" } } });
    expect(created.statusCode, created.body).toBe(201);
    const url = "/api/automation/definitions/" + created.json().id;
    const edit = { name: "Watch", enabled: false, trigger: schedule, action: { prompt: "Handle it." } };
    const added = await h.request("PATCH", url, { ...edit, expectedRevision: created.json().revision, filter: { decision } }, device);
    expect(added.statusCode, added.body).toBe(200);
    expect(added.json().filter).toMatchObject({ condition: { kind: "stdout_changed" }, decision });
    const kept = await h.request("PATCH", url, { ...edit, name: "Renamed", expectedRevision: added.json().revision }, device);
    expect(kept.json().filter).toMatchObject({ decision });
    const off = await h.request("PATCH", url,
      { ...edit, expectedRevision: kept.json().revision, filter: { decision: { enabled: false, prompt: "" } } }, device);
    expect(off.json().filter.decision).toBeUndefined();
    const blank = await h.request("PATCH", url,
      { ...edit, expectedRevision: off.json().revision, filter: { decision: { enabled: true, prompt: "  " } } }, device);
    expect(blank.statusCode).toBe(400);
  });
});
