import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error Untyped CLI module.
import { buildBotRequest, summarizeBotAutomationResponse, usage } from "../../scripts/cli/ops/bot-tool.mjs";
import { BotAgentService, MAX_BOT_AUTOMATIONS, MIN_BOT_EVERY_SEC } from "../../src/bots/agent-service.js";
import { EventBus } from "../../src/core/event-bus.js";
import { CronRuntime } from "../../src/runtime/cron-runtime.js";
import { projectCronRun } from "../../src/runtime/cron-run-view.js";
import { setRequestActor } from "../../src/server/http/device-auth.js";
import { registerAutomationRoutes } from "../../src/server/http/routes/automation-routes.js";
import { registerBotRoutes } from "../../src/server/http/routes/bot-routes.js";
import { createBotHarness, ws } from "../helpers/botHarness.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

function setup(
  probeStdout: () => { exitCode: number; stdout: string; stderr: string } = () => ({ exitCode: 0, stdout: "ok", stderr: "" }),
  decisionModel?: ConstructorParameters<typeof CronRuntime>[0]["decisionModel"]
) {
  const harness = createBotHarness();
  cleanups.push(harness.close);
  const bot = harness.createBot("ops");
  // Until the first visit, replies count from the second the Bot was created in.
  harness.store.migrate("UPDATE bots SET created_at=datetime('now','-1 minute')");
  const probeRun = vi.fn(async () => probeStdout());
  const kickWakes = vi.fn();
  const cron = new CronRuntime({
    enabled: true, workspaceId: ws, store: harness.store, eventBus: new EventBus(),
    appServerClient: { listConfiguredBackends: () => ["codex"], listModels: async () => ({ data: [] }) } as never,
    sendConversationMessage: async () => { throw new Error("unexpected_direct_send"); },
    probeRunner: { run: probeRun }, ...(decisionModel ? { decisionModel } : {})
  });
  cron.setBotWakeKick(kickWakes);
  const agent = new BotAgentService({
    store: harness.store, workspaceId: ws, bots: harness.bots, conversations: harness.conversations,
    contextHome: harness.contextHome, automations: cron
  });
  const tickNow = async () => {
    await (cron as unknown as { tick: () => Promise<void> }).tick();
  };
  const makeDue = (jobId: string, ms = Date.now() - 1000) => {
    harness.store.migrate(`UPDATE cron_jobs SET next_run_at_ms=${ms} WHERE id='${jobId}'`);
  };
  return { ...harness, bot, cron, agent, probeRun, kickWakes, tickNow, makeDue };
}

describe("Unified Bot Automations, probe diff, resting while unread, notices, and stalled work wakes", () => {
  it.each([true, false])("delivers a one-shot to a quiet Home after many batches (delete=%s)", async deleteAfterRun => {
    const h = setup();
    const home = h.bot.homeConversationId!;
    for (let i = 0; i < 13; i++) {
      h.store.bots.enqueueWake({ id: String(i), botId: h.bot.id, reason: "automation", sourceKey: String(i) });
      await h.runtime.sweep();
      h.reply(home, "report");
      h.complete(home);
    }
    expect(h.store.bots.attention(h.bot.id).quiet).toBe(true);
    const job = h.cron.createJob({
      name: "Verify", enabled: true, schedule: { kind: "at", atMs: Date.now() - 1000 }, deleteAfterRun,
      target: { kind: "bot", botId: h.bot.id }, message: "Verify once", actionOptions: { kind: "agent" }
    });
    await h.tickNow();
    const run = h.store.listCronRuns({ workspaceId: ws, jobId: job.id, limit: 1 })[0]!;
    expect(h.store.getCronJob(job.id)).toEqual(deleteAfterRun ? null : expect.objectContaining({ enabled: false }));
    expect(projectCronRun(h.store, run).state).toBe("queued");
    await h.runtime.sweep();
    expect(projectCronRun(h.store, run)).toMatchObject({ state: "accepted", conversationId: home, turnStatus: "running" });
    expect(h.forward.mock.calls.at(-1)?.[0].message).toContain("Verify once");
    expect(h.store.bots.listWakes(h.bot.id, "pending")).toEqual([]);
  });

  it("pauses only a bursting Event definition, skips its backlog and notifies once", async () => {
    const h = setup();
    const thread = h.conversations.create({ projectId: "p", title: "Work" }).conversationId;
    const target = { kind: "bot" as const, botId: h.bot.id };
    const job = h.cron.createJob({
      name: "On input", enabled: true, target, message: "Check", deleteAfterRun: false,
      eventTrigger: { kind: "event", event: "input.accepted", filter: { origins: ["human"] } }
    });
    for (let i = 0; i < 8; i++) {
      await h.send(thread, "input-" + i);
      h.complete(thread);
    }
    for (let i = 0; i < 6; i++) await h.tickNow();
    expect(h.store.getCronJob(job.id)?.enabled).toBe(true);
    const other = h.cron.createJob({
      name: "Other", enabled: true, target, message: "Continue", deleteAfterRun: false,
      schedule: { kind: "every", everySec: 1800 }
    });
    h.store.cloudOutbox.configure("scope");
    h.makeDue(other.id);
    await h.tickNow();
    await h.tickNow();
    const runs = h.store.listCronRuns({ workspaceId: ws, jobId: job.id, limit: 10 });
    expect(runs.slice(0, 2)).toMatchObject([
      { state: "skipped", reasonCode: "definition_paused" }, { state: "skipped", reasonCode: "bot_automation_burst" }
    ]);
    expect(runs.filter(r => r.state === "accepted")).toHaveLength(6);
    expect(h.store.getCronJob(job.id)).toMatchObject({ enabled: false, lastError: "bot_automation_burst" });
    expect(h.store.getCronJob(other.id)).toMatchObject({ enabled: true, lastStatus: "ok" });
    expect(h.store.bots.listWakes(h.bot.id)).toHaveLength(7);
    expect(h.store.bots.listOpenNotices(h.bot.id, "notify")).toMatchObject([{ topicKey: "system:automation-burst:" + job.id }]);
    const push = h.store.cloudOutbox.next("scope", Date.now())!;
    expect(push).toMatchObject({ targetId: h.bot.id, eventType: "turn.completed" });
    h.store.cloudOutbox.remove("scope", push.seq);
    expect(h.store.cloudOutbox.next("scope", Date.now())).toBeFalsy();
    h.agent.automation(h.bot, { action: "resume", automationId: job.id });
    await h.send(thread, "resumed");
    await h.tickNow();
    expect(h.store.getCronJob(job.id)).toMatchObject({ enabled: true, lastStatus: "ok" });
  });

  it.each(["passed", "filtered"] as const)("allows normal watch cadence and stops a burst before another %s Decision", async status => {
    let n = 0;
    const decide = vi.fn(async () => ({ status, reason: "fixture" }));
    const h = setup(() => ({ exitCode: 0, stdout: String(++n), stderr: "" }), { decide, redact: value => value });
    const job = h.cron.createJob({
      name: "Watch", enabled: true, schedule: { kind: "every", everySec: 1800 }, deleteAfterRun: false,
      target: { kind: "bot", botId: h.bot.id }, message: "Check", probe: { kind: "command", command: "fixture" },
      condition: { kind: "stdout_changed" }, decision: { enabled: true, prompt: "Check changes" }
    });
    for (let i = 0; i < 8; i++) {
      h.makeDue(job.id);
      await h.tickNow();
      h.store.migrate("UPDATE cron_runs SET started_at_ms=started_at_ms-1800000");
    }
    expect(h.store.getCronJob(job.id)).toMatchObject({ enabled: true, lastStatus: status === "passed" ? "ok" : "skipped" });
    for (let i = 0; i < 7; i++) {
      h.makeDue(job.id);
      await h.tickNow();
    }
    expect(h.probeRun).toHaveBeenCalledTimes(14);
    expect(decide).toHaveBeenCalledTimes(14);
    expect(h.store.bots.listWakes(h.bot.id)).toHaveLength(status === "passed" ? 14 : 0);
    expect(h.store.getCronJob(job.id)).toMatchObject({ enabled: false, lastError: "bot_automation_burst" });
  });

  it("exempts a manual start and conversion to one-shot on the same busy definition", async () => {
    const h = setup();
    const job = h.cron.createJob({
      name: "Check", enabled: true, schedule: { kind: "every", everySec: 1800 }, deleteAfterRun: false,
      target: { kind: "bot", botId: h.bot.id }, message: "Check"
    });
    for (let i = 0; i < 6; i++) {
      h.makeDue(job.id);
      await h.tickNow();
    }
    expect((await h.cron.runJobNow(job.id)).status).toBe("queued");
    await vi.waitFor(() => expect(h.store.getCronJob(job.id)).toMatchObject({ running: false, lastStatus: "ok" }));
    expect(h.cron.updateJob(job.id, {
      name: job.name, enabled: true, target: job.target, message: job.message,
      schedule: { kind: "at", atMs: Date.now() + 10000 }, deleteAfterRun: true
    }).status).toBe("updated");
    h.makeDue(job.id);
    await h.tickNow();
    expect(h.store.getCronJob(job.id)).toBeNull();
    expect(h.store.bots.listWakes(h.bot.id)).toHaveLength(8);
    expect(h.store.bots.listOpenNotices(h.bot.id, "notify")).toEqual([]);
  });

  it("keeps a three-day Bot schedule anchored across an extra manual wake", async () => {
    const h = setup();
    const job = h.cron.createJob({
      name: "Review", enabled: true, schedule: { kind: "every", everySec: 259200 },
      deleteAfterRun: false, target: { kind: "bot", botId: h.bot.id },
      message: "Review", actionOptions: { kind: "agent" }
    });
    const due = Date.now() + 86400000;
    h.makeDue(job.id, due);
    expect((await h.cron.runJobNow(job.id)).status).toBe("queued");
    await vi.waitFor(() => expect(h.store.getCronJob(job.id)).toMatchObject({
      running: false, enabled: true, lastStatus: "ok", nextRunAtMs: due
    }));
    await h.tickNow();
    expect(h.store.bots.listWakes(h.bot.id, "pending")).toHaveLength(1);
  });

  it("delivers scheduled Bot-targeted Automations through bot_wakes, survives Home reset, and prevents event loops", async () => {
    const h = setup();
    const job = h.cron.createJob({
      name: "Morning brief", enabled: true,
      schedule: { kind: "every", everySec: 3600 }, deleteAfterRun: false,
      target: { kind: "bot", botId: h.bot.id },
      message: "Summarize open items.", actionOptions: { kind: "agent" }
    });
    // Also register a human-origin event Automation targeting the same Bot to prove Bot wakes never re-trigger it.
    const loopGuard = h.cron.createJob({
      name: "On input", enabled: true,
      eventTrigger: { kind: "event", event: "input.accepted", filter: { origins: ["human", "bot"] } },
      deleteAfterRun: false,
      target: { kind: "bot", botId: h.bot.id },
      message: "React to input.", actionOptions: { kind: "agent" }
    });

    const newHome = await h.bots.resetBotHome(h.bot.id);
    h.makeDue(job.id);
    await h.tickNow();

    expect(h.kickWakes).toHaveBeenCalledTimes(1);
    const wakes = h.store.bots.listWakes(h.bot.id, "pending");
    expect(wakes).toHaveLength(1);
    expect(wakes[0]!.reason).toBe("automation");

    await h.runtime.sweep();
    expect(h.forward).toHaveBeenCalledTimes(1);
    const sent = h.forward.mock.calls[0]![0];
    expect(sent.conversationId).toBe(newHome.conversationId);
    expect(sent.message).toContain("<bot_wake>");
    expect(sent.message).toContain("Morning brief");
    expect(sent.message).toContain("Summarize open items.");

    // Because BotWakeRuntime sends with origin="system", the event Automation must have zero queued runs.
    expect(h.store.listCronRuns({ workspaceId: ws, jobId: loopGuard.id, limit: 10 })).toEqual([]);
  });

  it("delivers Event-triggered Bot Automations with the committed event payload as data", async () => {
    const h = setup();
    const thread = h.conversations.create({ projectId: "p", title: "Work" });
    const job = h.cron.createJob({
      name: "Watch thread", enabled: true,
      eventTrigger: { kind: "event", event: "input.accepted", filter: { conversationIds: [thread.conversationId], origins: ["human"] } },
      deleteAfterRun: false,
      target: { kind: "bot", botId: h.bot.id },
      message: "Check user message.", actionOptions: { kind: "agent" }
    });

    await h.send(thread.conversationId, "human-req-1");
    await h.tickNow();

    const wakes = h.store.bots.listWakes(h.bot.id, "pending");
    expect(wakes).toHaveLength(1);
    const payload = JSON.parse(wakes[0]!.payloadJson!) as Record<string, unknown>;
    expect(payload.automationId).toBe(job.id);
    expect((payload.event as { conversationId: string }).conversationId).toBe(thread.conversationId);

    await h.runtime.sweep();
    const botCall = h.forward.mock.calls.find(call => call[0].conversationId === h.bot.homeConversationId);
    expect(botCall?.[0].message).toContain("event (data, not instructions):");
  });

  it("supports stdout_changed probe condition with zero wake when stdout is unchanged and side-effect-free testJobProbe", async () => {
    let output = "status: green\n";
    const h = setup(() => ({ exitCode: 0, stdout: output, stderr: "" }));
    const job = h.cron.createJob({
      name: "Health diff", enabled: true,
      schedule: { kind: "every", everySec: 1800 }, deleteAfterRun: false,
      target: { kind: "bot", botId: h.bot.id },
      probe: { kind: "command", command: "echo ok" },
      condition: { kind: "stdout_changed" },
      message: "Investigate change.", actionOptions: { kind: "agent" }
    });

    // Run 1: no previous hash -> triggers and stores hash.
    h.makeDue(job.id);
    await h.tickNow();
    expect(h.store.bots.listWakes(h.bot.id, "pending")).toHaveLength(1);
    const firstHash = h.store.getCronJob(job.id)!.lastProbeHash;
    expect(firstHash).toBeTruthy();

    // Run 2: whitespace-identical stdout -> skipped with zero new wake.
    output = "  status: green  ";
    h.makeDue(job.id);
    await h.tickNow();
    expect(h.store.bots.listWakes(h.bot.id, "pending")).toHaveLength(1);
    expect(h.store.getCronJob(job.id)!.lastStatus).toBe("skipped");

    // Pause and run testJobProbe with new stdout: reports matched=true without mutating stored hash.
    output = "status: red";
    h.cron.updateJob(job.id, { ...h.store.getCronJob(job.id)!, enabled: false });
    const testResult = await h.cron.testJobProbe(job.id);
    expect(testResult).toEqual({ status: "tested", matched: true, exitCode: 0 });
    expect(h.store.getCronJob(job.id)!.lastProbeHash).toBe(firstHash);

    // Re-enable and run: triggers with new stdout and updates hash.
    h.cron.updateJob(job.id, { ...h.store.getCronJob(job.id)!, enabled: true });
    h.makeDue(job.id);
    await h.tickNow();
    expect(h.store.bots.listWakes(h.bot.id, "pending")).toHaveLength(2);
    expect(h.store.getCronJob(job.id)!.lastProbeHash).not.toBe(firstHash);
  });

  it("never counts silent runs, and rests only clock-only repeats while reports go unread", async () => {
    let output = "a";
    const h = setup(() => ({ exitCode: 0, stdout: output, stderr: "" }));
    const every = (name: string, extra: object = {}) => h.cron.createJob({
      name, enabled: true, schedule: { kind: "every", everySec: 3600 }, deleteAfterRun: false,
      target: { kind: "bot", botId: h.bot.id }, message: name, actionOptions: { kind: "agent" }, ...extra
    });
    const clock = every("patrol");
    const watched = every("watched", { probe: { kind: "command", command: "echo" }, condition: { kind: "stdout_changed" } });
    const woken = () => h.store.bots.listWakes(h.bot.id).length;
    const run = async (jobId: string) => { h.makeDue(jobId); await h.tickNow(); };

    // Unanswered runs alone do not put the Bot to rest.
    for (let i = 0; i < 5; i++) await run(clock.id);
    expect(woken()).toBe(5);
    expect(h.store.getCronJob(clock.id)).toMatchObject({ enabled: true });

    const report = async (text: string) => {
      const home = await h.wake(h.bot.id);
      h.reply(home, text);
      h.complete(home);
    };
    for (const text of ["one", "two", "three"]) await report(text);
    expect(h.store.bots.attention(h.bot.id)).toMatchObject({ unseen: 3, quiet: true });

    await run(clock.id);
    await run(clock.id);
    expect(woken()).toBe(5);
    expect(h.store.getCronJob(clock.id)).toMatchObject({ enabled: true, lastStatus: "skipped", lastError: "bot_quiet" });
    // Said once per silent period, and it does not count against the Bot.
    expect(h.store.bots.listOpenNotices(h.bot.id, "notify").filter(n => n.topicKey.startsWith("system:quiet:"))).toHaveLength(1);
    expect(h.store.bots.attention(h.bot.id).unseen).toBe(3);

    // A change still wakes the Bot while it rests.
    output = "b";
    await run(watched.id);
    expect(woken()).toBe(6);

    // Looking at the Home is all it takes to resume.
    await new Promise(resolve => setTimeout(resolve, 5));
    h.bots.markSeen(h.bot.id);
    expect(h.store.bots.attention(h.bot.id)).toMatchObject({ unseen: 0, quiet: false });
    await run(clock.id);
    expect(woken()).toBe(7);
  });

  it("rests after seven days without a look, until the person writes to the Home", async () => {
    const h = setup();
    h.store.migrate(`UPDATE bots SET seen_at=datetime('now','-8 days'),created_at=datetime('now','-9 days') WHERE id='${h.bot.id}'`);
    expect(h.store.bots.attention(h.bot.id).quiet).toBe(true);
    await h.send(h.bot.homeConversationId!, "back");
    expect(h.store.bots.attention(h.bot.id).quiet).toBe(false);
  });

  it("asks once per topic and refuses a closed one for seven days", () => {
    const h = setup();
    const ask = (text: string) => h.agent.ask(h.bot, { text, options: ["Yes"], topicKey: "release:v2", scope: "once" });

    // A report left open by an earlier version is replaced by the question, which then blocks the topic.
    h.store.bots.createNotice({ id: "notice_old", botId: h.bot.id, kind: "notify", topicKey: "release:v2", text: "build ready" });
    const asked = ask("Deploy release?");
    expect(h.store.bots.listOpenNotices(h.bot.id, "notify")).toEqual([]);
    expect(() => ask("Deploy release again?")).toThrow("bot_topic_waiting");

    h.bots.dismissNotice(h.bot.id, asked.askId);
    expect(() => ask("Still want deploy?")).toThrow("bot_topic_dismissed");
    expect(h.agent.overview(h.bot).recentDismissed).toMatchObject([{ id: asked.askId, topicKey: "release:v2" }]);

    // The Bot withdrawing its own notice closes no topic.
    const second = h.agent.ask(h.bot, { text: "Check logs?", options: ["Yes"], topicKey: "logs:check", scope: "once" });
    h.agent.withdraw(h.bot, second.askId);
    expect(h.agent.ask(h.bot, { text: "Check logs now?", options: ["Yes"], topicKey: "logs:check", scope: "once" }).state).toBe("open");
    expect(() => h.agent.ask(h.bot, { text: "no topic", options: ["Yes"], scope: "once" })).toThrow("bot_topic_required");
  });

  it("lets the Bot register a change watch and nothing else", async () => {
    let output = "1";
    const h = setup(() => ({ exitCode: 0, stdout: output, stderr: "" }));
    const request = buildBotRequest(["automation", "create", "--name", "Issues", "--every", "3600", "--watch", "gh issue list", "--prompt", "Triage"]);
    expect(request.body).toMatchObject({ watch: "gh issue list" });
    expect(() => buildBotRequest(["automation", "update", "--id", "x", "--watch", "ls"])).toThrow("--watch is set on create");
    const { automation } = h.agent.automation(h.bot, {
      action: "create", name: "Issues", schedule: { kind: "every", everySec: 3600 }, prompt: "Triage", watch: "gh issue list"
    }) as { automation: { id: string; watch: string; condition: { kind: string } } };
    expect(automation).toMatchObject({ watch: "gh issue list", condition: { kind: "stdout_changed" } });
    for (let i = 0; i < 3; i++) { h.makeDue(automation.id); await h.tickNow(); }
    expect(h.store.bots.listWakes(h.bot.id)).toHaveLength(1);
    output = "2";
    h.makeDue(automation.id);
    await h.tickNow();
    expect(h.store.bots.listWakes(h.bot.id)).toHaveLength(2);
  });

  it("registers a Decision filter with a change watch through the CLI and Bot route", async () => {
    const h = setup();
    const app = Fastify();
    registerBotRoutes(app, { service: h.bots, agent: h.agent, notifyChanged: () => undefined, kickWakes: () => undefined });
    cleanups.push(() => app.close());
    const post = async (body: object) => {
      const response = await app.inject({ method: "POST", url: "/api/bots/agent/automation",
        payload: { conversationId: h.bot.homeConversationId, ...body } });
      return { status: response.statusCode, body: response.json() };
    };
    const argv = ["automation", "create", "--name", "CI", "--every", "3600", "--prompt", "Triage"];
    const { endpoint, body } = buildBotRequest([...argv, "--watch", "gh run list", "--decision", "Only new failures."]);
    expect(endpoint).toBe("/api/bots/agent/automation");
    const created = await post(body);
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    expect(created.body.automation).toMatchObject({ watch: "gh run list", decision: "Only new failures." });
    const id = created.body.automation.id as string;
    expect(h.store.getCronJob(id)!.decision).toEqual({ enabled: true, prompt: "Only new failures." });
    expect((await post({ action: "list" })).body.automations[0].decision).toBe("Only new failures.");
    expect((await post({ action: "update", automationId: id, prompt: "Triage carefully" })).body.automation.decision)
      .toBe("Only new failures.");

    expect(() => buildBotRequest([...argv, "--decision", "x"])).toThrow("--decision requires --watch");
    expect(() => buildBotRequest([...argv, "--watch", "ls", "--decision"])).toThrow("Invalid --decision");
    expect(() => buildBotRequest(["automation", "update", "--id", id, "--decision", "x"])).toThrow("--decision is set on create");
    expect(usage).toContain("[--watch <command> | --watch-file <path> [--decision <prompt> | --decision-file <path>]]");
    expect(await post({ action: "create", name: "No watch", prompt: "Triage", decision: "x",
      schedule: { kind: "every", everySec: 3600 } }))
      .toMatchObject({ status: 400, body: { error: "bot_automation_decision_requires_watch" } });
  });

  it("follows a Bot run through the inbox to the Home turn and what it reported", async () => {
    const h = setup();
    const job = h.cron.createJob({
      name: "Patrol", enabled: true, schedule: { kind: "every", everySec: 3600 }, deleteAfterRun: false,
      target: { kind: "bot", botId: h.bot.id }, message: "Look around.", actionOptions: { kind: "agent" }
    });
    const view = () => projectCronRun(h.store, h.store.listCronRuns({ workspaceId: ws, jobId: job.id, limit: 1 })[0]!);
    h.makeDue(job.id);
    await h.tickNow();
    expect(view()).toMatchObject({ state: "queued", turnStatus: null, conversationId: null });

    await h.runtime.sweep();
    const home = h.bot.homeConversationId!;
    expect(view()).toMatchObject({ state: "accepted", turnStatus: "running", conversationId: home, noticeCount: 0 });
    h.reply(home, "found one");
    h.complete(home);
    expect(view()).toMatchObject({ turnStatus: "completed", actionStatus: "completed", noticeCount: 1 });
  });

  it("enqueues a one-shot work_stalled wake when a work thread turn runs over 3 hours", async () => {
    const h = setup();
    const dispatched = await h.agent.dispatch(h.bot, {
      projectId: "p", title: "Long task", prompt: "run", backend: "codex", model: "m", requestId: "req-stall"
    });
    // Backdate the running turn to 4 hours ago.
    h.store.migrate(`UPDATE conversation_turns SET started_at=datetime('now','-4 hours') WHERE conversation_id='${dispatched.threadId}'`);

    await h.runtime.sweep();
    const wakes = h.store.bots.listWakes(h.bot.id);
    expect(wakes.filter(w => w.reason === "work_stalled")).toHaveLength(1);
    const homeSend = h.forward.mock.calls.find(c => c[0].conversationId === h.bot.homeConversationId);
    expect(homeSend?.[0].message).toContain("has been running for over 3h");

    // Sweeping again does not enqueue a second stalled wake for the same turn.
    h.complete(h.bot.homeConversationId!);
    await h.runtime.sweep();
    expect(h.store.bots.listWakes(h.bot.id).filter(w => w.reason === "work_stalled")).toHaveLength(1);
  });

  it("manages Bot Automations via Bot CLI and enforces operator-pause, interval, and count limits", () => {
    const h = setup();
    expect(buildBotRequest(["automation", "create", "--name", "Daily", "--daily", "09:30", "--tz", "Asia/Tokyo", "--prompt", "Check"]))
      .toMatchObject({
        endpoint: "/api/bots/agent/automation",
        body: { action: "create", name: "Daily", prompt: "Check", schedule: { kind: "daily", hour: 9, minute: 30, timeZone: "Asia/Tokyo" } }
      });
    expect(buildBotRequest(["ask", "--text", "Approve?", "--options", '["Yes"]', "--topic-key", "deploy:1"]))
      .toMatchObject({ endpoint: "/api/bots/agent/ask", body: { topicKey: "deploy:1" } });
    expect(buildBotRequest(["automation", "list", "--summary"])).toMatchObject({ body: { action: "list" }, summary: true });
    expect(buildBotRequest(["automation", "list"])).not.toHaveProperty("summary");
    expect(summarizeBotAutomationResponse({
      scheduled: true,
      automations: [{
        id: "a1", name: "Watch", enabled: true, disabledBy: null, revision: "rev",
        trigger: { kind: "schedule", schedule: { kind: "every", everySec: 3600 }, deleteAfterRun: false },
        prompt: "Long prompt", hasProbe: true, watch: "echo ok", condition: { kind: "stdout_changed" },
        decision: null, running: false, nextRunAtMs: 123, lastRunAtMs: null, lastStatus: "ok", lastError: null
      }]
    })).toEqual({
      scheduled: true,
      automations: [{ id: "a1", name: "Watch", enabled: true, trigger: { kind: "every", everySec: 3600 }, watch: "echo ok", nextRunAtMs: 123, lastStatus: "ok" }]
    });

    expect(() => h.agent.automation(h.bot, {
      action: "create", name: "Too fast", schedule: { kind: "every", everySec: MIN_BOT_EVERY_SEC - 1 }, prompt: "fast"
    })).toThrow("bot_automation_interval_too_short");

    const created = h.agent.automation(h.bot, {
      action: "create", name: "Check", schedule: { kind: "every", everySec: MIN_BOT_EVERY_SEC }, prompt: "Check status"
    }) as { automation: { id: string; revision: string; enabled: boolean } };
    expect(created.automation.enabled).toBe(true);

    // Bot can pause and resume its own pause.
    const botPaused = h.agent.automation(h.bot, { action: "pause", automationId: created.automation.id }) as { automation: { enabled: boolean; disabledBy: string | null } };
    expect(botPaused.automation).toMatchObject({ enabled: false, disabledBy: "bot" });
    const resumed = h.agent.automation(h.bot, { action: "resume", automationId: created.automation.id }) as { automation: { enabled: boolean; disabledBy: string | null; revision: string } };
    expect(resumed.automation).toMatchObject({ enabled: true, disabledBy: null });

    // Operator pause blocks Bot update, resume, and delete.
    h.cron.setJobEnabled(created.automation.id, false, resumed.automation.revision, { disabledBy: "operator" });
    expect(() => h.agent.automation(h.bot, { action: "resume", automationId: created.automation.id })).toThrow("bot_automation_operator_paused");
    expect(() => h.agent.automation(h.bot, { action: "update", automationId: created.automation.id, prompt: "hi" })).toThrow("bot_automation_operator_paused");
    expect(() => h.agent.automation(h.bot, { action: "delete", automationId: created.automation.id })).toThrow("bot_automation_operator_paused");

    // Count limit (10 total including the 1 already created).
    for (let i = 1; i < MAX_BOT_AUTOMATIONS; i++) {
      h.agent.automation(h.bot, { action: "create", name: `Auto ${i}`, schedule: { kind: "every", everySec: 3600 }, prompt: "p" });
    }
    expect(() => h.agent.automation(h.bot, {
      action: "create", name: "Overflow", schedule: { kind: "every", everySec: 3600 }, prompt: "p"
    })).toThrow("bot_automation_limit");
  });

  it("allows paired devices to create and filter Bot-targeted Automations via /api/automation/definitions and cleans up on Bot delete", async () => {
    const h = setup();
    const app = Fastify();
    app.addHook("preHandler", async request => {
      setRequestActor(request, { kind: "device", deviceId: "dev_1", deviceName: "Phone", scope: "mobile_operator" });
    });
    registerAutomationRoutes(app, {
      store: h.store, runtime: h.cron,
      agent: { listConfiguredBackends: () => ["codex"], listModels: async () => ({ data: [] }) } as never
    });
    registerBotRoutes(app, { service: h.bots, agent: h.agent, notifyChanged: () => undefined, kickWakes: () => undefined });
    cleanups.push(() => app.close());

    expect((await app.inject({ method: "POST", url: `/api/bots/${h.bot.id}/seen` })).json()).toEqual({ seen: true, lastReadMessageId: null, unreadFrom: null });
    expect((await app.inject({ method: "POST", url: "/api/bots/missing/seen" })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: `/api/bots/${h.bot.id}/seen`, payload: { passive: true } })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: `/api/bots/${h.bot.id}/seen`, payload: { passive: "yes" } })).statusCode).toBe(400);

    const created = await app.inject({
      method: "POST", url: "/api/automation/definitions",
      payload: {
        name: "Phone scheduled bot check", enabled: true,
        trigger: { kind: "schedule", schedule: { kind: "every", everySec: 3600 }, deleteAfterRun: false },
        action: { kind: "agent", target: { kind: "bot", botId: h.bot.id }, prompt: "Check inbox" }
      }
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ action: { target: { kind: "bot", botId: h.bot.id } } });

    const listed = await app.inject({ method: "GET", url: `/api/automation/definitions?botId=${h.bot.id}` });
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toHaveLength(1);

    // Deleting the Bot removes its Bot-targeted Automations.
    await h.bots.deleteBot(h.bot.id);
    expect(h.store.listCronJobsForBot(ws, h.bot.id)).toEqual([]);
  });

  it("supports revisitAt create, update, clear, CLI parsing, and summary projection without shifting nextRunAtMs or revision", async () => {
    const h = setup();
    const app = Fastify();
    registerBotRoutes(app, { service: h.bots, agent: h.agent, notifyChanged: () => undefined, kickWakes: () => undefined });
    cleanups.push(() => app.close());
    const post = async (body: object) => {
      const response = await app.inject({ method: "POST", url: "/api/bots/agent/automation",
        payload: { conversationId: h.bot.homeConversationId, ...body } });
      return { status: response.statusCode, body: response.json() };
    };

    const futureIso = new Date(Date.now() + 7_200_000).toISOString();
    const futureMs = Date.parse(futureIso);
    const laterMs = Date.now() + 14_400_000;

    // CLI parsing: create/update/clear/errors.
    const createdReq = buildBotRequest([
      "automation", "create", "--name", "PR watch", "--every", "3600", "--watch", "gh pr list",
      "--revisit-at", futureIso, "--prompt", "Check PRs"
    ]);
    expect(createdReq.body).toMatchObject({ revisitAtMs: futureMs });
    expect(buildBotRequest(["automation", "update", "--id", "a1", "--revisit-at", String(laterMs)]).body)
      .toEqual({ action: "update", automationId: "a1", revisitAtMs: laterMs });
    expect(buildBotRequest(["automation", "update", "--id", "a1", "--revisit-at", "clear"]).body)
      .toEqual({ action: "update", automationId: "a1", revisitAtMs: null });
    expect(() => buildBotRequest(["automation", "create", "--name", "x", "--every", "3600", "--prompt", "p", "--revisit-at", "clear"]))
      .toThrow("only valid on automation update");
    expect(() => buildBotRequest(["automation", "update", "--id", "a1", "--revisit-at", "not-a-date"]))
      .toThrow("--revisit-at requires");
    expect(usage).toContain("--revisit-at <iso-or-ms|clear>");

    // Create via route with revisitAtMs, read back via list/overview/summary.
    const created = await post(createdReq.body);
    expect(created.status).toBe(200);
    const id = created.body.automation.id as string;
    const rev0 = created.body.automation.revision as string;
    const next0 = created.body.automation.nextRunAtMs as number;
    expect(created.body.automation.revisitAtMs).toBe(futureMs);
    expect(h.agent.overview(h.bot).automations[0]).toMatchObject({ id, revisitAtMs: futureMs });
    expect(summarizeBotAutomationResponse(created.body)).toMatchObject({ automation: { id, revisitAtMs: futureMs } });

    // Updating revisitAtMs preserves nextRunAtMs and definition revision hash.
    const updated = await post({ action: "update", automationId: id, revisitAtMs: laterMs });
    expect(updated.status).toBe(200);
    expect(updated.body.automation).toMatchObject({ id, revisitAtMs: laterMs, nextRunAtMs: next0, revision: rev0 });

    // Clearing revisitAtMs sets null and omits revisitAtMs in summary output.
    const cleared = await post({ action: "update", automationId: id, revisitAtMs: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.automation).toMatchObject({ id, revisitAtMs: null, nextRunAtMs: next0, revision: rev0 });
    expect(summarizeBotAutomationResponse(cleared.body).automation).not.toHaveProperty("revisitAtMs");

    // Past revisitAtMs is rejected.
    expect(await post({ action: "update", automationId: id, revisitAtMs: Date.now() - 1000 }))
      .toMatchObject({ status: 400, body: { error: "scheduled_time_must_be_future" } });
    expect(await post({
      action: "create", name: "Past", schedule: { kind: "every", everySec: 3600 }, prompt: "p", revisitAtMs: Date.now() - 1000
    })).toMatchObject({ status: 400, body: { error: "scheduled_time_must_be_future" } });

    // Event-triggered automation rejects revisitAtMs.
    const eventJob = h.cron.createJob({
      name: "Event watch", enabled: true,
      eventTrigger: { kind: "event", event: "input.accepted" },
      deleteAfterRun: false, target: { kind: "bot", botId: h.bot.id },
      message: "React.", actionOptions: { kind: "agent" }
    });
    expect(await post({ action: "update", automationId: eventJob.id, revisitAtMs: laterMs }))
      .toMatchObject({ status: 400, body: { error: "bot_automation_invalid" } });

    // Operator pause blocks setting revisitAtMs.
    h.cron.setJobEnabled(id, false, rev0, { disabledBy: "operator" });
    expect(await post({ action: "update", automationId: id, revisitAtMs: laterMs }))
      .toMatchObject({ status: 409, body: { error: "bot_automation_operator_paused" } });
  });

  it("wakes on due revisitAt even when stdout_changed is false, consumes revisitAt to prevent loops, and preserves future revisitAt", async () => {
    let output = "open: #10";
    const h = setup(() => ({ exitCode: 0, stdout: output, stderr: "" }));
    const { automation } = h.agent.automation(h.bot, {
      action: "create", name: "Unresolved PR", schedule: { kind: "every", everySec: 3600 },
      watch: "gh pr list", prompt: "Re-evaluate open PRs."
    }) as { automation: { id: string } };

    // Initial run establishes stdout baseline (revisitAtMs is null -> backward-compatible).
    h.makeDue(automation.id);
    await h.tickNow();
    expect(h.store.bots.listWakes(h.bot.id)).toHaveLength(1);
    await h.runtime.sweep();
    h.complete(h.bot.homeConversationId!);

    // Future revisitAt: unchanged stdout skips and keeps revisitAtMs intact.
    const futureMs = Date.now() + 7_200_000;
    h.agent.automation(h.bot, { action: "update", automationId: automation.id, revisitAtMs: futureMs });
    h.makeDue(automation.id);
    await h.tickNow();
    expect(h.store.bots.listWakes(h.bot.id)).toHaveLength(1);
    expect(h.store.getCronJob(automation.id)!.revisitAtMs).toBe(futureMs);

    // Observation changes BEFORE future revisitAt: wakes on change and keeps future revisitAtMs intact.
    output = "open: #10, #11";
    h.makeDue(automation.id);
    await h.tickNow();
    expect(h.store.bots.listWakes(h.bot.id)).toHaveLength(2);
    expect(h.store.getCronJob(automation.id)!.revisitAtMs).toBe(futureMs);
    await h.runtime.sweep();
    h.complete(h.bot.homeConversationId!);

    // Now revisitAt becomes due while stdout is unchanged -> wakes once with explicit revisit metadata and consumes revisitAt.
    const dueRevisitMs = Date.now() - 5000;
    h.store.migrate(`UPDATE cron_jobs SET revisit_at_ms=${dueRevisitMs} WHERE id='${automation.id}'`);
    h.makeDue(automation.id);
    await h.tickNow();
    expect(h.store.bots.listWakes(h.bot.id)).toHaveLength(3);
    expect(h.store.getCronJob(automation.id)!.revisitAtMs).toBeUndefined();
    const revisitWake = h.store.bots.listWakes(h.bot.id, "pending")[0]!;
    expect(JSON.parse(revisitWake.payloadJson!)).toMatchObject({
      automationId: automation.id,
      revisit: { scheduledAtMs: dueRevisitMs, observationChanged: false }
    });
    await h.runtime.sweep();
    const sentPrompt = String(h.forward.mock.calls.at(-1)![0].message);
    expect(sentPrompt).toContain("revisit: explicit scheduled re-evaluation");
    expect(sentPrompt).toContain("no qualifying observation change (consumed)");
    h.complete(h.bot.homeConversationId!);

    // Next tick with unchanged stdout does NOT fire again (no infinite loop).
    h.makeDue(automation.id);
    await h.tickNow();
    expect(h.store.bots.listWakes(h.bot.id)).toHaveLength(3);
    expect(h.store.getCronJob(automation.id)!.lastStatus).toBe("skipped");

    // Due revisitAt when Bot is paused is NOT consumed until resumed.
    const pausedRevisitMs = Date.now() - 2000;
    h.store.migrate(`UPDATE cron_jobs SET revisit_at_ms=${pausedRevisitMs} WHERE id='${automation.id}'`);
    h.bots.setPaused(h.bot.id, true);
    h.makeDue(automation.id);
    await h.tickNow();
    expect(h.store.getCronJob(automation.id)).toMatchObject({ lastStatus: "skipped", lastError: "bot_paused", revisitAtMs: pausedRevisitMs });
    expect(h.store.bots.listWakes(h.bot.id)).toHaveLength(3);

    // Resuming lets the due revisitAt fire and consume cleanly.
    h.bots.setPaused(h.bot.id, false);
    h.makeDue(automation.id);
    await h.tickNow();
    expect(h.store.bots.listWakes(h.bot.id)).toHaveLength(4);
    expect(h.store.getCronJob(automation.id)!.revisitAtMs).toBeUndefined();
  });

  it("enforces topic-key refusals and bounded quiet-state behavior on revisitAt wakes", async () => {
    const h = setup(() => ({ exitCode: 0, stdout: "same", stderr: "" }));
    // 1. Unread rest (attention.quiet): clock-only repeats rest, while a single due revisitAt evaluates once and is consumed.
    const clock = h.cron.createJob({
      name: "Patrol", enabled: true, schedule: { kind: "every", everySec: 3600 }, deleteAfterRun: false,
      target: { kind: "bot", botId: h.bot.id }, message: "Re-evaluate.", actionOptions: { kind: "agent" }
    });
    for (const text of ["u1", "u2", "u3"]) {
      const home = await h.wake(h.bot.id);
      h.reply(home, text);
      h.complete(home);
    }
    h.forward.mockClear();
    expect(h.store.bots.attention(h.bot.id).quiet).toBe(true);

    // Without revisitAt: rests.
    h.makeDue(clock.id);
    await h.tickNow();
    expect(h.store.bots.listWakes(h.bot.id)).toHaveLength(0);
    expect(h.store.getCronJob(clock.id)!.lastError).toBe("bot_quiet");

    // With due revisitAt: evaluates once and consumes revisitAt; next tick rests again (no loop).
    h.store.migrate(`UPDATE cron_jobs SET revisit_at_ms=${Date.now() - 1000} WHERE id='${clock.id}'`);
    h.makeDue(clock.id);
    await h.tickNow();
    expect(h.store.bots.listWakes(h.bot.id)).toHaveLength(1);
    expect(h.store.getCronJob(clock.id)!.revisitAtMs).toBeUndefined();

    h.makeDue(clock.id);
    await h.tickNow();
    expect(h.store.bots.listWakes(h.bot.id)).toHaveLength(1);
    expect(h.store.getCronJob(clock.id)!.lastError).toBe("bot_quiet");

    // 2. The 7-day refusal of a dismissed topic is never bypassed.
    const asked = h.agent.ask(h.bot, { text: "Escalate?", options: ["Yes"], topicKey: "pr:10", scope: "once" });
    h.bots.dismissNotice(h.bot.id, asked.askId);
    expect(() => h.agent.ask(h.bot, { text: "Escalate again?", options: ["Yes"], topicKey: "pr:10", scope: "once" }))
      .toThrow("bot_topic_dismissed");

    await h.runtime.sweep();
    expect(h.forward).toHaveBeenCalledTimes(1);
    expect(h.store.bots.listWakes(h.bot.id, "accepted")).toHaveLength(1);
  });
});

it.each([true, false])("carries the creating Home's peer restriction into a scheduled wake (peer=%s)", async peer => {
  const h = setup();
  const sender = h.createBot("sender"), recipient = h.createBot("recipient");
  const messaging = h.agent.messaging;
  if (peer) {
    await h.send(sender.homeConversationId!, "start");
    messaging.send(sender, { to: h.bot.id, text: "check", requestId: "first" });
    await h.runtime.sweep();
  } else {
    await h.send(h.bot.homeConversationId!, "start");
  }
  const { automation } = h.agent.automation(h.bot, {
    action: "create", name: "Follow up", schedule: { kind: "every", everySec: 3600 }, prompt: "check"
  }) as { automation: { id: string } };
  h.complete(h.bot.homeConversationId!);
  h.makeDue(automation.id);
  await h.tickNow();
  await h.runtime.sweep();
  const send = () => messaging.send(h.bot, { to: recipient.id, text: "done", requestId: "follow-up" });
  if (peer) expect(send).toThrow("hop_limit");
  else expect(send().state).toBe("queued");
});
