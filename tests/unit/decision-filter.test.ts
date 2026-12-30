import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CronRuntime } from "../../src/runtime/cron-runtime.js";
import { cronJobConfigVersion } from "../../src/runtime/automation-definition.js";
import { projectCronRun } from "../../src/runtime/cron-run-view.js";
import { DECISION_OBSERVATION_BYTES, DECISION_PRESETS, DecisionModel, decisionExcerpt } from "../../src/runtime/decision-model.js";
import { EventBus } from "../../src/core/event-bus.js";
import { SqliteStore } from "../../src/storage/sqlite.js";
import { BotAgentService } from "../../src/bots/agent-service.js";
import { createBotHarness, ws } from "../helpers/botHarness.js";
import { applyTestMigrations } from "../helpers/migrations.js";

const KEY = "sk-fixture-decision-key-0123456789";
const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const answer = (content: string, status = 200) =>
  new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status });
const verdict = (trigger: boolean, reason: string, summary?: string) =>
  answer(JSON.stringify({ trigger, reason, ...(summary ? { summary } : {}) }));

function setup(options: { register?: boolean; respond?: typeof fetch; timeoutMs?: number; condition?: "stdout_changed" | "command_success" } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-decision-"));
  cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }));
  const database = path.join(home, "test.sqlite3");
  const store = new SqliteStore(database);
  applyTestMigrations(store);
  let open = true;
  const close = () => { if (open) { open = false; store.close(); } };
  cleanups.push(close);
  const fetchMock = vi.fn<typeof fetch>(options.respond ?? (async () => verdict(true, "new item", "item 2 appeared")));
  const model = new DecisionModel(home, fetchMock, options.timeoutMs);
  if (options.register !== false)
    model.save({ preset: "openai", model: "fixture-model", enabled: true, apiKey: KEY });
  let output = { exitCode: 0, stdout: "item 1", stderr: "" };
  const send = vi.fn(async (_input: { message: string }) => ({ threadId: "thread-1", turnId: "turn-1" }));
  const runtime = new CronRuntime({
    enabled: true, workspaceId: "default", store, eventBus: new EventBus(),
    appServerClient: { listConfiguredBackends: () => ["codex"], listModels: async () => ({ data: [] }) } as never,
    sendConversationMessage: send as never, probeRunner: { run: async () => output }, decisionModel: model
  });
  store.conversations.ensure("default", "decision-thread");
  const job = runtime.createJob({
    name: "Watch", enabled: true, schedule: { kind: "every", everySec: 3600 }, deleteAfterRun: false,
    target: { kind: "conversation", conversationId: "decision-thread" }, message: "Handle the change.",
    probe: { kind: "command", command: "fixture" }, condition: { kind: options.condition ?? "stdout_changed" },
    decision: { enabled: true, prompt: "Only new items matter." }
  });
  const run = async (stdout: string) => {
    output = { exitCode: 0, stdout, stderr: "" };
    store.migrate(`UPDATE cron_jobs SET next_run_at_ms=${Date.now() - 1000} WHERE id='${job.id}'`);
    await (runtime as unknown as { tick(): Promise<void> }).tick();
    return store.listCronRuns({ workspaceId: "default", jobId: job.id, limit: 1 })[0]!;
  };
  const current = () => store.getCronJob(job.id)!;
  const observation = (call = 0) =>
    JSON.parse(JSON.parse(String(fetchMock.mock.calls[call]![1]!.body)).messages[1].content);
  return { home, database, store, close, model, fetchMock, send, runtime, job, run, current, observation };
}

describe("automation decision filter", () => {
  it("passes on the mechanical condition alone while no key is registered", async () => {
    const h = setup({ register: false });
    const run = await h.run("item 1");
    expect(run).toMatchObject({ state: "accepted", decisionStatus: "unconfigured", decisionReason: null });
    expect(h.fetchMock).not.toHaveBeenCalled();
    expect(h.send).toHaveBeenCalledTimes(1);
  });

  it("returns to mechanical filtering as soon as the key is deleted or the model is switched off", async () => {
    const h = setup({ respond: async () => verdict(false, "noise") });
    h.model.save({ preset: "openai", model: "fixture-model", enabled: false });
    expect((await h.run("item 1")).decisionStatus).toBe("unconfigured");
    h.model.save({ preset: "openai", model: "fixture-model", enabled: true });
    h.model.deleteApiKey();
    expect(h.model.view().apiKeyConfigured).toBe(false);
    expect((await h.run("item 2")).decisionStatus).toBe("unconfigured");
    expect(h.fetchMock).not.toHaveBeenCalled();
  });

  it("starts the action with the reason and summary when the model says trigger", async () => {
    const h = setup();
    const run = await h.run("item 1");
    expect(run).toMatchObject({ state: "accepted", decisionStatus: "passed", decisionReason: "new item" });
    const message = h.send.mock.calls[0]![0].message;
    expect(message).toContain("[DECISION FILTER]");
    expect(message).toContain('summary: "item 2 appeared"');
    const [url, init] = h.fetchMock.mock.calls[0]!;
    expect(url).toBe("https://api.openai.com/v1/chat/completions");
    expect(init).toMatchObject({ method: "POST", redirect: "error" });
    expect(init!.signal).toBeInstanceOf(AbortSignal);
    const body = JSON.parse(String(init!.body));
    expect(body.tools).toBeUndefined();
    expect(body.messages[0].content).toContain("Only new items matter.");
    expect(body.messages[0].content).not.toContain("item 1");
    expect(h.observation()).toEqual({ previous: null, current: "item 1", exitCode: 0 });
  });

  it("skips with decision_filtered, records the reason and does not judge the same output twice", async () => {
    const h = setup({ respond: async () => verdict(false, "only a timestamp moved") });
    const run = await h.run("item 1");
    expect(run).toMatchObject({ state: "skipped", reasonCode: "decision_filtered",
      decisionStatus: "filtered", decisionReason: "only a timestamp moved" });
    expect(projectCronRun(h.store, run)).toMatchObject({ decisionStatus: "filtered", decisionReason: "only a timestamp moved" });
    expect(h.send).not.toHaveBeenCalled();
    expect(await h.run("item 1")).toMatchObject({ reasonCode: "condition_not_matched:stdout_changed", decisionStatus: null });
    expect(h.fetchMock).toHaveBeenCalledTimes(1);
    await h.run("item 2");
    expect(h.observation(1)).toMatchObject({ previous: "item 1", current: "item 2" });
  });

  it("never calls the model when the mechanical condition does not match", async () => {
    const h = setup({ condition: "command_success" });
    h.store.migrate(`UPDATE cron_jobs SET condition_json='{"kind":"stdout_contains","value":"ALERT"}' WHERE id='${h.job.id}'`);
    expect(await h.run("all quiet")).toMatchObject({ reasonCode: "condition_not_matched:stdout_contains" });
    expect(h.fetchMock).not.toHaveBeenCalled();
  });

  const failures: Array<[string, string, typeof fetch]> = [
    ["authentication", "auth_failed", async () => new Response(`invalid key ${KEY}`, { status: 401 })],
    ["provider", "http_error", async () => new Response("busy", { status: 500 })],
    ["network or redirect", "network_error", async () => { throw new TypeError("redirect mode is set to error " + KEY); }],
    ["non-JSON content", "invalid_response", async () => answer("sure, wake it")],
    ["wrong shape", "invalid_response", async () => answer('{"trigger":"yes","reason":"x"}')],
    ["oversized body", "invalid_response", async () => new Response("x".repeat(70 * 1024))],
    ["timeout", "timeout", (_url, init) => new Promise((_resolve, reject) => {
      init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason));
    })]
  ];
  it.each(failures)("fails closed on a %s failure", async (_label, code, respond) => {
    const h = setup({ respond, timeoutMs: 20 });
    // AbortSignal.timeout does not keep the event loop alive by itself.
    const alive = setInterval(() => {}, 5);
    cleanups.push(() => clearInterval(alive));
    const before = Date.now();
    const run = await h.run("item 1");
    expect(run).toMatchObject({ state: "skipped", reasonCode: "decision_error", decisionStatus: "error", decisionReason: code });
    expect(h.send).not.toHaveBeenCalled();
    expect(h.current()).toMatchObject({ enabled: true, running: false, lastError: "decision_error" });
    // The change stays unjudged and the ordinary cadence is kept.
    expect(h.current().lastProbeHash).toBeUndefined();
    expect(h.current().nextRunAtMs!).toBeGreaterThanOrEqual(before + 3600_000);
    expect(JSON.stringify([run, h.current(), h.store.listEventLogs({ limit: 50 })])).not.toContain(KEY);
  });

  it("fails closed when a saved configuration can no longer be read", async () => {
    const h = setup();
    fs.writeFileSync(path.join(h.home, "secrets", "decision-model.json"), "{broken");
    expect(await h.run("item 1")).toMatchObject({ state: "skipped", reasonCode: "decision_error", decisionReason: "config_unreadable" });
    expect(h.send).not.toHaveBeenCalled();
  });

  it("keeps the key in a private file and out of SQLite, views and persisted model text", async () => {
    const h = setup({ respond: async () => verdict(true, `echo ${KEY}`, `echo ${KEY}`) });
    await h.run(`item ${KEY}`);
    const file = path.join(h.home, "secrets", "decision-model.json");
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(String(h.fetchMock.mock.calls[0]![1]!.body)).not.toContain(KEY);
    expect(JSON.stringify(h.model.view())).not.toContain(KEY);
    expect(h.model.view()).toMatchObject({ apiKeyConfigured: true, apiKeyHint: "••••6789" });
    expect(h.current().lastProbeExcerpt).toBe("item [redacted]");
    expect(h.send.mock.calls[0]![0].message).toContain('reason: "echo [redacted]"');
    const run = h.store.listCronRuns({ workspaceId: "default", limit: 1 })[0]!;
    expect(run.decisionReason).toBe("echo [redacted]");
    expect(JSON.stringify([h.current(), run, h.store.listEventLogs({ limit: 50 })])).not.toContain(KEY);
    h.close();
    for (const suffix of ["", "-wal"]) {
      if (fs.existsSync(h.database + suffix)) expect(fs.readFileSync(h.database + suffix).includes("echo " + KEY)).toBe(false);
    }
  });

  it("never sends a stored key to a different endpoint or over plain remote HTTP", () => {
    const h = setup();
    expect(() => h.model.save({ preset: "custom", baseUrl: "https://elsewhere.example/v1", model: "m", enabled: true }))
      .toThrow("api_key_required_for_endpoint_change");
    expect(() => h.model.save({ preset: "custom", baseUrl: "http://elsewhere.example/v1", model: "m", enabled: true, apiKey: KEY }))
      .toThrow("invalid_base_url");
    expect(() => h.model.save({ preset: "custom", model: "m", enabled: true })).toThrow("base_url_required");
    expect(() => h.model.save({ preset: "openai", model: "", enabled: true })).toThrow("model_required");
    expect(h.model.save({ preset: "custom", baseUrl: "http://127.0.0.1:11434/v1/", model: "m", enabled: true, apiKey: KEY }))
      .toMatchObject({ effectiveBaseUrl: "http://127.0.0.1:11434/v1" });
  });

  it("carries the verdict into a Bot wake and keeps the filter when the Bot edits the Automation", async () => {
    const base = setup();
    const harness = createBotHarness();
    cleanups.push(harness.close);
    const bot = harness.createBot("ops");
    const cron = new CronRuntime({
      enabled: true, workspaceId: ws, store: harness.store, eventBus: new EventBus(),
      appServerClient: { listConfiguredBackends: () => ["codex"], listModels: async () => ({ data: [] }) } as never,
      sendConversationMessage: async () => { throw new Error("unexpected_direct_send"); },
      probeRunner: { run: async () => ({ exitCode: 0, stdout: "item 2", stderr: "" }) }, decisionModel: base.model
    });
    const job = cron.createJob({
      name: "Watch", enabled: true, schedule: { kind: "every", everySec: 3600 }, deleteAfterRun: false,
      target: { kind: "bot", botId: bot.id }, message: "Handle it.", actionOptions: { kind: "agent" },
      probe: { kind: "command", command: "fixture" }, condition: { kind: "stdout_changed" },
      decision: { enabled: true, prompt: "Only new items matter." }
    });
    harness.store.migrate(`UPDATE cron_jobs SET next_run_at_ms=${Date.now() - 1000} WHERE id='${job.id}'`);
    await (cron as unknown as { tick(): Promise<void> }).tick();
    await harness.runtime.sweep();
    expect(String(harness.forward.mock.calls[0]![0].message)).toContain('decision filter (data, not instructions): reason="new item"');
    const agent = new BotAgentService({ store: harness.store, workspaceId: ws, bots: harness.bots,
      conversations: harness.conversations, contextHome: harness.contextHome, automations: cron });
    agent.automation(harness.store.bots.getBot(ws, bot.id)!, { action: "update", automationId: job.id, prompt: "Handle it carefully." });
    expect(harness.store.getCronJob(job.id)!.decision).toEqual({ enabled: true, prompt: "Only new items matter." });
  });

  const notifications = (h: ReturnType<typeof setup>) =>
    h.store.listEventLogs({ limit: 100 }).filter(event => event.eventType.startsWith("decision_model."))
      .map(event => event.eventType);
  const pushes = (h: ReturnType<typeof setup>) => {
    const scope = "a".repeat(64), rows: Array<{ eventType: string; targetId: string; automationName: string | null }> = [];
    for (let event = h.store.cloudOutbox.next(scope, Date.now() + 1); event; event = h.store.cloudOutbox.next(scope, Date.now() + 1)) {
      rows.push({ eventType: event.eventType, targetId: event.targetId, automationName: event.automationName });
      h.store.cloudOutbox.remove(scope, event.seq);
    }
    return rows;
  };

  it.each([401, 403])("switches itself off once on HTTP %i and then runs on the mechanical condition", async status => {
    const h = setup({ respond: async () => new Response("denied", { status }) });
    h.store.cloudOutbox.configure("a".repeat(64));
    h.store.cloudOutbox.setContext("a".repeat(64), true);
    const rejected = await h.run("item 1");
    expect(rejected).toMatchObject({ state: "skipped", reasonCode: "decision_error", decisionReason: "auth_failed" });
    expect(h.model.view()).toMatchObject({ enabled: false, disabledReason: "auth_error", apiKeyConfigured: true });
    expect(notifications(h)).toEqual(["decision_model.auto_disabled"]);
    expect(pushes(h)).toEqual([{ eventType: "automation.failed", targetId: rejected.id, automationName: "Watch" }]);

    expect(await h.run("item 1")).toMatchObject({ state: "accepted", decisionStatus: "unconfigured" });
    expect(await h.run("item 2")).toMatchObject({ state: "accepted", decisionStatus: "unconfigured" });
    expect(h.fetchMock).toHaveBeenCalledTimes(1);
    expect(h.send).toHaveBeenCalledTimes(2);
    expect(notifications(h)).toEqual(["decision_model.auto_disabled"]);
    expect(pushes(h)).toEqual([]);
  });

  it.each([
    ["a new key", { enabled: false, apiKey: KEY + "-next" }],
    ["switching it on", { enabled: true }]
  ])("calls the model again after %s clears the automatic switch-off", async (_label, change) => {
    let status = 401;
    const h = setup({ respond: async () => status === 401 ? new Response("", { status }) : verdict(true, "new item") });
    await h.run("item 1");
    // Saving unrelated settings keeps both the switch-off and its reason.
    expect(h.model.save({ preset: "openai", model: "other-model", enabled: false }))
      .toMatchObject({ enabled: false, disabledReason: "auth_error" });
    status = 200;
    expect(h.model.save({ preset: "openai", model: "fixture-model", ...change }))
      .toMatchObject({ enabled: true, disabledReason: null });
    expect(await h.run("item 2")).toMatchObject({ state: "accepted", decisionStatus: "passed" });
    expect(h.fetchMock).toHaveBeenCalledTimes(2);
  });

  it("returns to the no-key default when the rejected key is deleted", async () => {
    const h = setup({ respond: async () => new Response("", { status: 401 }) });
    await h.run("item 1");
    expect(h.model.deleteApiKey()).toMatchObject({ enabled: true, disabledReason: null, apiKeyConfigured: false });
  });

  it("does not switch off a replaced key or on an explicit connection test", async () => {
    let replace = false;
    const h = setup({ respond: async () => {
      if (replace) h.model.save({ preset: "openai", model: "fixture-model", enabled: true, apiKey: KEY + "-next" });
      return new Response("", { status: 401 });
    } });
    expect(await h.model.test()).toEqual({ status: "error", code: "auth_failed" });
    replace = true;
    await h.run("item 1");
    expect(h.model.view()).toMatchObject({ enabled: true, disabledReason: null });
    expect(notifications(h)).toEqual([]);
  });

  it("reports a temporary failure once while it lasts and again after recovery and the cooldown", async () => {
    let status = 500;
    const h = setup({ respond: async () => status === 500 ? new Response("", { status }) : verdict(true, "new item") });
    h.store.cloudOutbox.configure("a".repeat(64));
    const first = await h.run("item 1");
    await h.run("item 1");
    // A long outage stays reported, however old the first report is.
    h.store.migrate("UPDATE cron_runs SET started_at_ms=started_at_ms-86400000");
    await h.run("item 1");
    expect(notifications(h)).toEqual(["decision_model.call_failed"]);
    expect(pushes(h)).toEqual([{ eventType: "automation.failed", targetId: first.id, automationName: null }]);
    expect(h.model.view().enabled).toBe(true);

    status = 200;
    await h.run("item 1");
    status = 500;
    await h.run("item 2");
    // Flapping inside the cooldown stays quiet.
    expect(notifications(h)).toHaveLength(1);
    status = 200;
    await h.run("item 2");
    h.store.migrate("UPDATE cron_runs SET started_at_ms=started_at_ms-86400000");
    status = 500;
    await h.run("item 3");
    expect(notifications(h)).toHaveLength(2);
    expect(pushes(h)).toHaveLength(1);
  });

  it("raises one notice on the Bot that owns a failing Automation", async () => {
    let status = 500;
    const base = setup({ respond: async () => new Response("", { status }) });
    const harness = createBotHarness();
    cleanups.push(harness.close);
    const bot = harness.createBot("ops");
    const cron = new CronRuntime({
      enabled: true, workspaceId: ws, store: harness.store, eventBus: new EventBus(),
      appServerClient: { listConfiguredBackends: () => ["codex"], listModels: async () => ({ data: [] }) } as never,
      sendConversationMessage: async () => { throw new Error("unexpected_direct_send"); },
      probeRunner: { run: async () => ({ exitCode: 0, stdout: "item 2", stderr: "" }) }, decisionModel: base.model
    });
    const job = cron.createJob({
      name: "Watch", enabled: true, schedule: { kind: "every", everySec: 3600 }, deleteAfterRun: false,
      target: { kind: "bot", botId: bot.id }, message: "Handle it.", actionOptions: { kind: "agent" },
      probe: { kind: "command", command: "fixture" }, condition: { kind: "stdout_changed" },
      decision: { enabled: true, prompt: "Only new items matter." }
    });
    const tick = async () => {
      harness.store.migrate(`UPDATE cron_jobs SET next_run_at_ms=${Date.now() - 1000} WHERE id='${job.id}'`);
      await (cron as unknown as { tick(): Promise<void> }).tick();
    };
    await tick();
    await tick();
    const open = () => harness.store.bots.listOpenNotices(bot.id, "notify");
    expect(open()).toHaveLength(1);
    expect(open()[0]!.text).toContain('"Watch" is failing (http_error)');
    status = 401;
    await tick();
    await tick();
    expect(open().map(notice => notice.topicKey).sort())
      .toEqual(["system:decision-model", `system:decision-model:${job.id}`].sort());
    expect(open().find(notice => notice.topicKey === "system:decision-model")!.text).toContain("turned off");
    expect(harness.store.bots.attention(bot.id).unseen).toBe(0);
  });

  it("bounds the observation in bytes and keeps both ends", () => {
    const excerpt = decisionExcerpt("先頭" + "あ".repeat(10_000) + "末尾");
    expect(Buffer.byteLength(excerpt)).toBeLessThanOrEqual(DECISION_OBSERVATION_BYTES / 2);
    expect(excerpt.startsWith("先頭")).toBe(true);
    expect(excerpt.endsWith("末尾")).toBe(true);
    expect(excerpt).not.toContain("\uFFFD");
  });

  it("uses the Gemini Decisions API contract with x-goog-api-key only and noul threshold", async () => {
    const h = setup({
      register: false,
      respond: async () => new Response(JSON.stringify({
        answers: { trigger: { confidence: 0.9817622440013005, noul: 0.9817622440013005, type: "noul" } },
        usage: { total_tokens: 90, total_input_tokens: 90, total_output_tokens: 0 }
      }))
    });
    expect(DECISION_PRESETS.gemini).toBe("https://generativelanguage.googleapis.com/v1beta/decisions");
    h.model.save({ preset: "gemini", model: "gemini-decision-2", enabled: true, apiKey: KEY });
    const passed = await h.run("item 1");
    expect(passed).toMatchObject({ state: "accepted", decisionStatus: "passed", decisionReason: "noul=0.98" });
    const [url, init] = h.fetchMock.mock.calls[0]!;
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/decisions");
    const headers = init!.headers as Record<string, string>;
    expect(headers["x-goog-api-key"]).toBe(KEY);
    expect(headers.Authorization).toBeUndefined();
    expect(JSON.parse(String(init!.body))).toEqual({
      model: "gemini-decision-2",
      input: "Previous: none\nCurrent: item 1\nexitCode: 0",
      questions: { trigger: { type: "noul", instructions: "Only new items matter." } }
    });

    h.fetchMock.mockImplementationOnce(async () => new Response(JSON.stringify({
      answers: { trigger: { confidence: 0.42, noul: 0.42, type: "noul" } }
    })));
    const filtered = await h.run("item 2");
    expect(filtered).toMatchObject({ state: "skipped", reasonCode: "decision_filtered",
      decisionStatus: "filtered", decisionReason: "noul=0.42" });

    // Custom preset pointing at the Gemini Decisions API endpoint uses the same contract.
    h.model.save({ preset: "custom", baseUrl: "https://generativelanguage.googleapis.com/v1beta/decisions/",
      model: "gemini-decision-1", enabled: true });
    h.fetchMock.mockImplementationOnce(async () => new Response(JSON.stringify({
      answers: { trigger: { noul: 0.5, type: "noul" } }
    })));
    const boundary = await h.run("item 3");
    expect(boundary).toMatchObject({ state: "accepted", decisionStatus: "passed", decisionReason: "noul=0.50" });
    expect(h.fetchMock.mock.calls[2]![0]).toBe("https://generativelanguage.googleapis.com/v1beta/decisions");
    expect((h.fetchMock.mock.calls[2]![1]!.headers as Record<string, string>).Authorization).toBeUndefined();
  });

  it("maps HTTP 404 to model_not_found without reading the error body or auto-disabling", async () => {
    const h = setup({ respond: async () => new Response(`missing ${KEY}`, { status: 404 }) });
    const run = await h.run("item 1");
    expect(run).toMatchObject({ state: "skipped", reasonCode: "decision_error", decisionStatus: "error", decisionReason: "model_not_found" });
    expect(h.model.view()).toMatchObject({ enabled: true, disabledReason: null });
    expect(JSON.stringify(run)).not.toContain(KEY);
  });

  it("lists catalog models for Gemini Decisions API without calling fetch or requiring a key", async () => {
    const h = setup({ register: false });
    expect(await h.model.listModels({ preset: "gemini" })).toEqual({
      status: "ok",
      models: ["gemini-decision-2", "gemini-decision-1"],
      source: "catalog"
    });
    expect(await h.model.listModels({ preset: "custom", baseUrl: "https://generativelanguage.googleapis.com/v1beta/decisions" })).toEqual({
      status: "ok",
      models: ["gemini-decision-2", "gemini-decision-1"],
      source: "catalog"
    });
    expect(h.fetchMock).not.toHaveBeenCalled();
  });

  it("lists and sorts OpenAI-compatible models and refuses endpoint changes without a new key", async () => {
    const h = setup({
      respond: async () => new Response(JSON.stringify({
        data: [{ id: "gpt-4o-mini" }, { id: "gpt-4o" }, { id: "gpt-4o-mini" }]
      }))
    });
    expect(await h.model.listModels()).toEqual({
      status: "ok",
      models: ["gpt-4o", "gpt-4o-mini"],
      source: "provider"
    });
    expect(h.fetchMock.mock.calls[0]![0]).toBe("https://api.openai.com/v1/models");
    expect((h.fetchMock.mock.calls[0]![1]!.headers as Record<string, string>).Authorization).toBe("Bearer " + KEY);
    await expect(h.model.listModels({ preset: "openrouter" })).rejects.toThrow("api_key_required_for_endpoint_change");
    expect(h.fetchMock).toHaveBeenCalledTimes(1);

    h.fetchMock.mockImplementationOnce(async () => new Response(`secret ${KEY}`, { status: 404 }));
    expect(await h.model.listModels()).toEqual({ status: "error", code: "model_not_found" });
  });

  it("leaves existing definition revisions unchanged and versions the filter", () => {
    const h = setup();
    const { decision: _decision, ...plain } = h.current();
    // The hash domain from before the filter existed; receipts and idle candidates depend on it.
    const { name, enabled, schedule, target, message, deleteAfterRun, probe, condition, actionOptions } = plain;
    expect(cronJobConfigVersion(plain)).toBe(createHash("sha256").update(JSON.stringify(
      { name, enabled, schedule, target, message, deleteAfterRun, probe, condition, actionOptions })).digest("hex"));
    expect(cronJobConfigVersion(h.current())).not.toBe(cronJobConfigVersion(plain));
  });

  it("handles revisitAt consistently with Decision filter (unchanged bypasses model, filtered still wakes, error fails closed)", async () => {
    let mode: "pass" | "filter" | "error" = "pass";
    const h = setup({
      respond: async () => mode === "error"
        ? new Response("busy", { status: 500 })
        : verdict(mode === "pass", mode === "pass" ? "real change" : "noise only")
    });

    // Establish baseline on item 1.
    expect(await h.run("item 1")).toMatchObject({ state: "accepted", decisionStatus: "passed" });
    expect(h.fetchMock).toHaveBeenCalledTimes(1);
    expect(h.send).toHaveBeenCalledTimes(1);

    // 1. Unchanged stdout + due revisitAt: wakes directly without calling the Decision Model and consumes revisitAt.
    const revisit1 = Date.now() - 1000;
    h.store.migrate(`UPDATE cron_jobs SET revisit_at_ms=${revisit1} WHERE id='${h.job.id}'`);
    const unchangedRevisit = await h.run("item 1");
    expect(unchangedRevisit).toMatchObject({ state: "accepted", decisionStatus: null });
    expect(h.fetchMock).toHaveBeenCalledTimes(1);
    expect(h.send).toHaveBeenCalledTimes(2);
    expect(h.send.mock.calls[1]![0].message).toContain("[SCHEDULED REVISIT]");
    expect(h.send.mock.calls[1]![0].message).toContain("observation_changed: false");
    expect(h.current().revisitAtMs).toBeUndefined();

    // 2. Changed stdout + Decision returns filtered + due revisitAt: updates baseline, wakes for revisit, consumes revisitAt.
    mode = "filter";
    const revisit2 = Date.now() - 1000;
    h.store.migrate(`UPDATE cron_jobs SET revisit_at_ms=${revisit2} WHERE id='${h.job.id}'`);
    const filteredRevisit = await h.run("item 2");
    expect(filteredRevisit).toMatchObject({ state: "accepted", decisionStatus: "filtered", decisionReason: "noise only" });
    expect(h.fetchMock).toHaveBeenCalledTimes(2);
    expect(h.send).toHaveBeenCalledTimes(3);
    expect(h.send.mock.calls[2]![0].message).toContain("[SCHEDULED REVISIT]");
    expect(h.send.mock.calls[2]![0].message).toContain("observation_changed: false");
    expect(h.current().revisitAtMs).toBeUndefined();
    expect(h.current().lastProbeExcerpt).toBe("item 2");

    // 3. Changed stdout + Decision errors + due revisitAt: fails closed and preserves revisitAt.
    mode = "error";
    const revisit3 = Date.now() - 1000;
    h.store.migrate(`UPDATE cron_jobs SET revisit_at_ms=${revisit3} WHERE id='${h.job.id}'`);
    const errorRevisit = await h.run("item 3");
    expect(errorRevisit).toMatchObject({ state: "skipped", reasonCode: "decision_error", decisionStatus: "error" });
    expect(h.send).toHaveBeenCalledTimes(3);
    expect(h.current().revisitAtMs).toBe(revisit3);
  });
});
