import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error Untyped CLI module.
import { buildBotRequest } from "../../scripts/cli/ops/bot-tool.mjs";
import { BotAgentService, MAX_BOT_AUTOMATIONS, MIN_BOT_EVERY_SEC } from "../../src/bots/agent-service.js";
import { EventBus } from "../../src/core/event-bus.js";
import { CronRuntime, MAX_UNANSWERED_BOT_AUTOMATION_RUNS } from "../../src/runtime/cron-runtime.js";
import { setRequestActor } from "../../src/server/http/device-auth.js";
import { registerAutomationRoutes } from "../../src/server/http/routes/automation-routes.js";
import { registerBotRoutes } from "../../src/server/http/routes/bot-routes.js";
import { createBotHarness, ws } from "../helpers/botHarness.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

function setup(probeStdout: () => { exitCode: number; stdout: string; stderr: string } = () => ({ exitCode: 0, stdout: "ok", stderr: "" })) {
  const harness = createBotHarness();
  cleanups.push(harness.close);
  const bot = harness.createBot("ops");
  const probeRun = vi.fn(async () => probeStdout());
  const kickWakes = vi.fn();
  const cron = new CronRuntime({
    enabled: true, workspaceId: ws, store: harness.store, eventBus: new EventBus(),
    appServerClient: { listConfiguredBackends: () => ["codex"], listModels: async () => ({ data: [] }) } as never,
    sendConversationMessage: async () => { throw new Error("unexpected_direct_send"); },
    probeRunner: { run: probeRun }
  });
  cron.setBotWakeKick(kickWakes);
  const agent = new BotAgentService({
    store: harness.store, workspaceId: ws, bots: harness.bots, conversations: harness.conversations, automations: cron
  });
  const tickNow = async () => {
    await (cron as unknown as { tick: () => Promise<void> }).tick();
  };
  const makeDue = (jobId: string, ms = Date.now() - 1000) => {
    harness.store.migrate(`UPDATE cron_jobs SET next_run_at_ms=${ms} WHERE id='${jobId}'`);
  };
  return { ...harness, bot, cron, agent, probeRun, kickWakes, tickNow, makeDue };
}

describe("Unified Bot Automations, probe diff, unresponsive auto-pause, ask cooldown, and stalled work wakes", () => {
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

    // Run 2: whitespace-identical stdout -> skipped with zero new wake and unansweredRuns unchanged.
    output = "  status: green  ";
    h.makeDue(job.id);
    await h.tickNow();
    expect(h.store.bots.listWakes(h.bot.id, "pending")).toHaveLength(1);
    expect(h.store.getCronJob(job.id)!.lastStatus).toBe("skipped");
    expect(h.store.getCronJob(job.id)!.unansweredRuns).toBe(1);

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

  it("auto-pauses Bot Automation after 3 unresponsive runs without running probe, and resets when operator engages", async () => {
    const h = setup();
    const job = h.cron.createJob({
      name: "Daily nudge", enabled: true,
      schedule: { kind: "every", everySec: 3600 }, deleteAfterRun: false,
      target: { kind: "bot", botId: h.bot.id },
      probe: { kind: "command", command: "echo ping" },
      condition: { kind: "always" },
      message: "Send update.", actionOptions: { kind: "agent" }
    });

    for (let i = 1; i <= MAX_UNANSWERED_BOT_AUTOMATION_RUNS; i++) {
      h.makeDue(job.id);
      await h.tickNow();
      expect(h.store.getCronJob(job.id)!.unansweredRuns).toBe(i);
    }
    expect(h.probeRun).toHaveBeenCalledTimes(3);

    // 4th due trigger: auto-pauses with zero probe and zero wake.
    h.makeDue(job.id);
    await h.tickNow();
    expect(h.probeRun).toHaveBeenCalledTimes(3);
    expect(h.store.bots.listWakes(h.bot.id, "pending")).toHaveLength(3);
    expect(h.store.getCronJob(job.id)).toMatchObject({
      enabled: false,
      disabledBy: "unresponsive",
      lastStatus: "skipped",
      lastError: "bot_unresponsive_paused"
    });
    // Bot CLI cannot override an unresponsive auto-pause.
    expect(() => h.agent.automation(h.bot, { action: "resume", automationId: job.id }))
      .toThrow("bot_automation_unresponsive_paused");

    // Operator re-enables -> resets unansweredRuns to 0 and clears disabledBy.
    const reenabled = h.cron.setJobEnabled(job.id, true, h.bots.detail(h.bot.id).automations[0]!.revision);
    expect(reenabled.status).toBe("updated");
    const afterReenable = h.store.getCronJob(job.id)!;
    expect(afterReenable).toMatchObject({ enabled: true, unansweredRuns: 0 });
    expect(afterReenable.disabledBy).toBeUndefined();

    // Run 3 times again, then operator replies on Home -> 4th run proceeds instead of auto-pausing!
    for (let i = 0; i < MAX_UNANSWERED_BOT_AUTOMATION_RUNS; i++) {
      h.makeDue(job.id);
      await h.tickNow();
    }
    await new Promise(resolve => setTimeout(resolve, 15));
    await h.send(h.bot.homeConversationId!, "operator-reply-1");
    h.complete(h.bot.homeConversationId!);

    h.makeDue(job.id);
    await h.tickNow();
    expect(h.store.getCronJob(job.id)).toMatchObject({ enabled: true, unansweredRuns: 1 });
  });

  it("prevents duplicate pending asks and enforces 7-day dismiss cooldown by topicKey", () => {
    const h = setup();
    const first = h.agent.ask(h.bot, { text: "Deploy release?", options: ["Yes", "No"], topicKey: "release:v2", scope: "once" });
    expect(first.topicKey).toBe("release:v2");

    // Duplicate while pending -> rejected.
    expect(() => h.agent.ask(h.bot, { text: "Deploy release again?", options: ["Yes"], topicKey: "release:v2", scope: "once" }))
      .toThrow("bot_ask_duplicate");

    // Dismissing triggers 7-day cooldown and appears in overview.recentDismissedAsks.
    h.bots.dismissAsk(h.bot.id, first.askId);
    expect(() => h.agent.ask(h.bot, { text: "Still want deploy?", options: ["Yes"], topicKey: "release:v2", scope: "once" }))
      .toThrow("bot_ask_dismissed_cooldown");
    expect(h.agent.overview(h.bot).recentDismissedAsks).toMatchObject([{ id: first.askId, topicKey: "release:v2" }]);

    // Withdrawing an ask (not operator dismissal) allows asking again on the same topicKey.
    const second = h.agent.ask(h.bot, { text: "Check logs?", options: ["Yes"], topicKey: "logs:check", scope: "once" });
    h.agent.withdrawAsk(h.bot, second.askId);
    expect(h.agent.ask(h.bot, { text: "Check logs now?", options: ["Yes"], topicKey: "logs:check", scope: "once" }).state).toBe("pending");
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
});
