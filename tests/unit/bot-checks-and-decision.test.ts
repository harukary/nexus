import path from "node:path";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BotAgentService } from "../../src/bots/agent-service.js";
import { BotCheckRunner, MAX_DAILY_DECISIONS } from "../../src/bots/check-runner.js";
import { createBotDecisionCaller, type BotDecisionCaller, type BotDecisionResult } from "../../src/bots/decision.js";
import { EventBus } from "../../src/core/event-bus.js";
import { cronJobConfigVersion, CronRuntime } from "../../src/runtime/cron-runtime.js";
import { isMobileOperatorRouteAllowed } from "../../src/server/http/device-auth.js";
import { registerBotRoutes } from "../../src/server/http/routes/bot-routes.js";
import { createBotHarness, ws } from "../helpers/botHarness.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

const decided = (action: "ignore" | "notify" | "ask_user" | "wake_home", options?: string[]): BotDecisionResult =>
  ({ ok: true, decision: { action, reason: "because", ...(options ? { options } : {}) } });

function setup() {
  const harness = createBotHarness();
  const decide = vi.fn<BotDecisionCaller>(async () => decided("wake_home"));
  const onAlert = vi.fn();
  const checks = new BotCheckRunner({ store: harness.store, workspaceId: ws, contextHome: harness.contextHome, decide, onAlert });
  const cron = new CronRuntime({
    enabled: false, workspaceId: ws, store: harness.store, eventBus: new EventBus(), appServerClient: {} as never,
    sendConversationMessage: vi.fn(async () => { throw new Error("Bot runs never send"); })
  });
  cron.setBotCheckRunner(checks);
  const agent = new BotAgentService({
    store: harness.store, workspaceId: ws, bots: harness.bots, conversations: harness.conversations, automations: cron
  });
  cleanups.push(() => harness.close());
  const bot = harness.createBot("one");
  const notify = vi.spyOn(harness.store.bots, "enqueueNotification");
  let sequence = 0;
  const addCheck = (rule: object, decisionRules: string | null = null) => harness.store.bots.upsertCheck({
    id: "check-" + ++sequence, botId: bot.id, name: "check", mechanicalRuleJson: JSON.stringify(rule), decisionRules
  }).id;
  const emit = (checkId: string, text: string, sourceKey = "s" + ++sequence, exitCode?: number) => checks.run({
    botId: bot.id, checkId, sourceKey, reason: "event", observation: { text, ...(exitCode === undefined ? {} : { exitCode }) }
  });
  const wakes = () => harness.store.bots.listWakes(bot.id);
  const check = (id: string) => harness.store.bots.getCheck(bot.id, id)!;
  return { ...harness, bot, decide, onAlert, checks, cron, agent, notify, addCheck, emit, wakes, check };
}

describe("Bot check runner", () => {
  it("spends nothing on an unchanged observation", async () => {
    const h = setup();
    const id = h.addCheck({ kind: "changed" }, "wake on change");
    expect(await h.emit(id, "one")).toMatchObject({ status: "triggered", action: "wake_home" });
    expect(await h.emit(id, "one \r\n")).toEqual({ status: "ok_unchanged" });
    expect(h.decide).toHaveBeenCalledTimes(1);
    expect(h.wakes()).toHaveLength(1);
    expect(h.check(id)).toMatchObject({ lastStatus: "ok_unchanged" });
    expect(h.check(id).lastCheckedAt).not.toBeNull();
    await h.emit(id, "two");
    expect(h.decide).toHaveBeenCalledTimes(2);
    expect(h.decide.mock.calls[1]![0]).toMatchObject({ previousObservation: "one \r\n", currentObservation: "two" });
  });

  it("applies contains, regex and exit_code rules", async () => {
    const h = setup();
    const contains = h.addCheck({ kind: "contains", text: "ERROR" });
    const regex = h.addCheck({ kind: "regex", pattern: "v\\d+" });
    const exit = h.addCheck({ kind: "exit_code", expected: 2 });
    expect((await h.emit(contains, "fine")).status).toBe("ok_unchanged");
    expect((await h.emit(contains, "an ERROR")).status).toBe("triggered");
    expect((await h.emit(regex, "version")).status).toBe("ok_unchanged");
    expect((await h.emit(regex, "v12")).status).toBe("triggered");
    expect((await h.emit(exit, "out", "e0", 0)).status).toBe("ok_unchanged");
    expect((await h.emit(exit, "out", "e2", 2)).status).toBe("triggered");
    expect(h.decide).not.toHaveBeenCalled();
    expect(h.wakes()).toHaveLength(3);
  });

  it("acts on each Decision outcome without waking Home unless asked", async () => {
    const h = setup();
    const id = h.addCheck({ kind: "always" }, "rules");
    h.decide.mockResolvedValueOnce(decided("ignore"));
    expect((await h.emit(id, "a")).status).toBe("ok_unchanged");
    h.decide.mockResolvedValueOnce(decided("notify"));
    expect((await h.emit(id, "b")).status).toBe("triggered");
    expect(h.notify).toHaveBeenCalledTimes(1);
    h.decide.mockResolvedValueOnce(decided("ask_user", ["yes", "no"]));
    await h.emit(id, "c");
    expect(h.store.bots.listPendingAsks(h.bot.id)).toMatchObject([{ text: "because", optionsJson: '["yes","no"]' }]);
    expect(h.wakes()).toEqual([]);
    await h.emit(id, "d", "same");
    expect(await h.emit(id, "d", "same")).toMatchObject({ status: "triggered", duplicate: true });
    expect(h.wakes()).toHaveLength(1);
    expect(h.decide).toHaveBeenCalledTimes(4);
  });

  it("never fails open, and pauses after three failures with one alert", async () => {
    const h = setup();
    const id = h.addCheck({ kind: "changed" }, "rules");
    h.decide.mockResolvedValue({ ok: false, kind: "auth" });
    for (const text of ["a", "a", "a"]) expect((await h.emit(id, text)).status).toBe("auth_error");
    expect((await h.emit(id, "a")).status).toBe("decision_paused");
    expect(h.decide).toHaveBeenCalledTimes(3);
    expect(h.onAlert).toHaveBeenCalledTimes(1);
    expect(h.notify).toHaveBeenCalledTimes(1);
    expect(h.wakes()).toEqual([]);
    // The change was never evaluated, so it is still a change.
    expect(h.check(id)).toMatchObject({ lastStatus: "decision_paused", lastObservationHash: null });
  });

  it("reports unconfigured without counting it and enforces the daily cap", async () => {
    const h = setup();
    const id = h.addCheck({ kind: "always" }, "rules");
    h.decide.mockResolvedValueOnce({ ok: false, kind: "unconfigured" });
    expect((await h.emit(id, "a")).status).toBe("decision_unconfigured");
    expect(h.store.bots.countDecisionsToday(h.bot.id)).toBe(0);
    for (let index = 0; index < MAX_DAILY_DECISIONS; index += 1) {
      h.store.bots.finishDecision(h.store.bots.startDecision(h.bot.id), true);
    }
    expect((await h.emit(id, "b")).status).toBe("decision_limit");
    expect(h.decide).toHaveBeenCalledTimes(1);
  });

  it("does nothing for a paused Bot", async () => {
    const h = setup();
    const id = h.addCheck({ kind: "always" });
    h.bots.setPaused(h.bot.id, true);
    expect((await h.emit(id, "a")).status).toBe("paused");
    expect(h.wakes()).toEqual([]);
  });
});

describe("Bot Decision caller", () => {
  const input = {
    botName: "n", roleSummary: "", decisionRules: "r", previousObservation: null,
    currentObservation: "c", activeWorkSummary: "", reason: "event"
  };
  const reply = (content: string, status = 200) =>
    vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status }));

  it("calls nothing unless both URL and model are explicit", async () => {
    const request = reply("{}");
    expect(await createBotDecisionCaller({ url: "http://127.0.0.1/x", fetch: request })(input))
      .toEqual({ ok: false, kind: "unconfigured" });
    expect(request).not.toHaveBeenCalled();
  });

  it("validates the reply strictly", async () => {
    const call = (request: typeof fetch) => createBotDecisionCaller({ url: "http://127.0.0.1/x", model: "m", fetch: request })(input);
    expect(await call(reply('{"action":"ignore","reason":"ok"}'))).toMatchObject({ ok: true });
    expect(await call(reply("not json"))).toEqual({ ok: false, kind: "invalid_output" });
    expect(await call(reply('{"action":"run","reason":"x"}'))).toEqual({ ok: false, kind: "invalid_output" });
    expect(await call(reply("{}", 401))).toEqual({ ok: false, kind: "auth" });
    expect(await call(reply("{}", 500))).toEqual({ ok: false, kind: "error" });
  });
});

describe("Bot event ingest", () => {
  it("is idempotent per source key, capped at 64 KB and Host-only", async () => {
    const h = setup();
    const id = h.addCheck({ kind: "always" });
    const app = Fastify();
    cleanups.unshift(() => app.close());
    registerBotRoutes(app, {
      service: h.bots, agent: h.agent, checks: h.checks, notifyChanged: () => undefined, kickWakes: () => undefined
    });
    const post = async (payload: object) => {
      const response = await app.inject({ method: "POST", url: `/api/bots/${h.bot.id}/events`, payload });
      return { status: response.statusCode, body: response.json() };
    };
    const event = { sourceKey: "k", payload: { a: 1 }, checkId: id };
    expect(await post(event)).toMatchObject({ status: 200, body: { status: "triggered" } });
    expect(await post(event)).toMatchObject({ status: 200, body: { duplicate: true } });
    expect(h.wakes()).toHaveLength(1);
    expect((await post({ sourceKey: "big", payload: "x".repeat(64 * 1024 + 1) })).status).toBe(413);
    expect((await post({ payload: "x" })).status).toBe(400);
    expect((await post({ sourceKey: "missing", payload: "x", checkId: "none" })).status).toBe(404);
    expect(isMobileOperatorRouteAllowed("POST", `/api/bots/${h.bot.id}/events`)).toBe(false);
  });

  it("builds the host CLI request", async () => {
    const tool = await import(path.resolve("scripts/cli/ops/bot-tool.mjs"));
    expect(tool.buildBotEmitRequest(["emit", "bot_1", "--source-key", "k", "--payload", '{"a":1}', "--check-id", "c"]))
      .toMatchObject({ endpoint: "/api/bots/bot_1/events", body: { sourceKey: "k", payload: { a: 1 }, checkId: "c" } });
    expect(() => tool.buildBotEmitRequest(["emit", "bot_1", "--payload", "x"])).toThrow();
  });
});

describe("Bot schedules", () => {
  const upsert = (h: ReturnType<typeof setup>, extra: object = {}) =>
    h.agent.schedule(h.bot, { action: "upsert", name: "s", everySec: 1800, ...extra }) as {
      check: { id: string; paused: boolean; everySec: number | null };
    };
  const jobFor = (h: ReturnType<typeof setup>, checkId: string) => h.store.getCronJob(h.check(checkId).automationId!)!;
  const fire = async (h: ReturnType<typeof setup>, checkId: string) => {
    const result = await h.cron.runJobNow(jobFor(h, checkId).id);
    if (result.status !== "queued") throw new Error(result.status);
    await vi.waitFor(() => expect(["accepted", "skipped", "failed"]).toContain(h.store.getCronRun(ws, result.runId)?.state));
    return h.store.getCronRun(ws, result.runId)!;
  };

  it("fires a Bot Automation through the check runner", async () => {
    const h = setup();
    const { check } = upsert(h, { rule: { kind: "changed" } });
    expect(jobFor(h, check.id).actionOptions).toEqual({ kind: "bot", botId: h.bot.id, checkId: check.id });
    expect(await fire(h, check.id)).toMatchObject({ state: "skipped", reasonCode: "bot_ok_unchanged", actionKind: "bot" });
    expect(await fire(h, check.id)).toMatchObject({ state: "skipped", reasonCode: "bot_ok_unchanged", actionKind: "bot" });
    expect(h.wakes()).toHaveLength(0);
    const { threadId } = await h.agent.dispatch(h.store.bots.getBot(ws, h.bot.id)!, { requestId: "d", projectId: "p", title: "work", prompt: "go" });
    // The Bot started this turn, and its completion wakes the Bot by itself.
    expect(await fire(h, check.id)).toMatchObject({ state: "skipped", reasonCode: "bot_ok_unchanged" });
    h.complete(threadId);
    expect(h.wakes().map(wake => wake.reason)).toEqual(["turn_completed"]);
    expect(await fire(h, check.id)).toMatchObject({ state: "skipped", reasonCode: "bot_ok_unchanged" });
    // An operator turn in the work Thread wakes nobody, so the check reports it once.
    await h.send(threadId, "operator follow-up");
    h.complete(threadId);
    expect(await fire(h, check.id)).toMatchObject({ state: "accepted", actionKind: "bot" });
    expect(await fire(h, check.id)).toMatchObject({ state: "skipped", reasonCode: "bot_ok_unchanged" });
    expect(h.wakes().map(wake => wake.reason).sort()).toEqual(["scheduled_check", "turn_completed"]);
    expect(h.check(check.id).lastStatus).toBe("ok_unchanged");
  });

  it("reports work that has been running for hours once", async () => {
    const h = setup();
    const { check } = upsert(h, { rule: { kind: "changed" } });
    await fire(h, check.id);
    await h.agent.dispatch(h.store.bots.getBot(ws, h.bot.id)!, { requestId: "d", projectId: "p", title: "work", prompt: "go" });
    h.store.migrate("UPDATE conversation_turns SET started_at=datetime('now','-2 hours')");
    expect(await fire(h, check.id)).toMatchObject({ state: "skipped" });
    h.store.migrate("UPDATE conversation_turns SET started_at=datetime('now','-4 hours')");
    expect(await fire(h, check.id)).toMatchObject({ state: "accepted" });
    expect(await fire(h, check.id)).toMatchObject({ state: "skipped" });
    expect(h.wakes()[0]!.payloadJson).toContain("running for over 3 hours");
  });

  it("enforces the 30 minute interval, ten schedules and strict rules", () => {
    const h = setup();
    expect(() => upsert(h, { everySec: 1799 })).toThrow("bot_schedule_interval_too_short");
    expect(() => upsert(h, { rule: { kind: "command", command: "ls" } })).toThrow("bot_rule_invalid");
    for (let index = 0; index < 10; index += 1) upsert(h);
    expect(() => upsert(h)).toThrow("bot_schedule_limit");
  });

  it("resumes its own pause but never the operator's", () => {
    const h = setup();
    const { check } = upsert(h);
    h.agent.schedule(h.bot, { action: "pause", checkId: check.id });
    expect(jobFor(h, check.id).enabled).toBe(false);
    expect(upsert(h, { checkId: check.id }).check.paused).toBe(false);

    const job = jobFor(h, check.id);
    h.cron.setJobEnabled(job.id, false, cronJobConfigVersion(job));
    expect(upsert(h, { checkId: check.id }).check.paused).toBe(true);
    h.agent.schedule(h.bot, { action: "pause", checkId: check.id });
    expect(upsert(h, { checkId: check.id }).check.paused).toBe(true);
    expect(() => h.agent.schedule(h.bot, { action: "delete", checkId: check.id })).toThrow("bot_schedule_user_paused");
  });

  it("removes schedules with the check or the Bot", async () => {
    const h = setup();
    const first = upsert(h).check;
    const second = upsert(h).check;
    h.agent.schedule(h.bot, { action: "delete", checkId: first.id });
    expect(h.cron.listJobs({ includeDisabled: true })).toHaveLength(1);
    expect(h.check(second.id)).not.toBeNull();
    await h.bots.deleteBot(h.bot.id);
    expect(h.cron.listJobs({ includeDisabled: true })).toEqual([]);
  });
});
