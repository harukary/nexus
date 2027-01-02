import { afterEach, describe, expect, it, vi } from "vitest";
import { BotService } from "../../src/bots/service.js";
import { BotWakeRuntime } from "../../src/bots/wake-runtime.js";
import { createBotHarness, ws } from "../helpers/botHarness.js";

const harnesses: Array<ReturnType<typeof createBotHarness>> = [];
afterEach(() => { for (const harness of harnesses.splice(0)) harness.close(); });

function setup() {
  const harness = createBotHarness();
  harnesses.push(harness);
  const bot = harness.createBot("worker");
  const current = () => harness.store.bots.getBot(ws, bot.id)!;
  const home = () => current().homeConversationId!;
  let wakes = 0;
  const enqueue = () => {
    const key = `check-${++wakes}`;
    return harness.store.bots.enqueueWake({ id: "w-" + key, botId: bot.id, reason: "check", sourceKey: key });
  };
  /** The person has not looked at the Home or written to it for a day. */
  const leave = () => {
    harness.store.migrate(`UPDATE bots SET seen_at=datetime('now','-1 day'),active_seen_at=datetime('now','-1 day');
      UPDATE conversation_inputs SET created_at=datetime('now','-1 day')`);
  };
  /** Token usage as the backend reports it, through the real ingestion path. */
  const measure = (conversationId: string, peak: number) => {
    const turnId = harness.store.bots.runningTurnIds(ws, conversationId)[0]!;
    harness.store.addCodexBackendEvent({
      workspaceId: ws, conversationId, threadId: "native-" + conversationId, turnId, eventMethod: "thread/tokenUsage/updated",
      payloadJson: JSON.stringify({
        threadId: "native-" + conversationId, turnId,
        tokenUsage: { total: { inputTokens: peak, outputTokens: 1 }, last: { totalTokens: peak }, modelContextWindow: 400_000 }
      })
    });
  };
  /** One finished Home turn from a person. */
  const turn = async (peak: number | null, text = "hello") => {
    const conversationId = home();
    await harness.send(conversationId, `${text}-${++wakes}`);
    if (peak !== null) measure(conversationId, peak);
    harness.complete(conversationId);
  };
  const wake = async () => {
    enqueue();
    await harness.runtime.sweep();
    return harness.forward.mock.calls.at(-1)![0];
  };
  const reply = (conversationId: string, turnId: string, kind: string, text: string) => harness.store.migrate(
    `INSERT INTO conversation_messages(workspace_id,conversation_id,generation,item_key,turn_id,direction,kind,phase,draft_text)
     VALUES ('${ws}','${conversationId}',0,'${kind}-${turnId}','${turnId}','outbound','${kind}','final','${text}')`);
  return { ...harness, bot, current, home, enqueue, leave, measure, turn, wake, reply };
}

describe("Bot Home automatic reset", () => {
  it("keeps the Home below the limit or without a measurement", async () => {
    const h = setup();
    const first = h.home();
    await h.turn(119_999);
    h.leave();
    // Recent turn (< 60m): cache is still warm, so below soft limit stays.
    expect((await h.wake()).conversationId).toBe(first);
    h.complete(first);

    const belowIdle = setup();
    const idleHome = belowIdle.home();
    await belowIdle.turn(59_999);
    belowIdle.leave();
    belowIdle.store.migrate("UPDATE conversation_turns SET updated_at=datetime('now','-61 minutes')");
    expect((await belowIdle.wake()).conversationId).toBe(idleHome);
    belowIdle.complete(idleHome);

    const unmeasured = setup();
    const home = unmeasured.home();
    await unmeasured.turn(null);
    unmeasured.leave();
    unmeasured.store.migrate("UPDATE conversation_turns SET updated_at=datetime('now','-61 minutes')");
    expect((await unmeasured.wake()).conversationId).toBe(home);
  });

  it("judges by the latest measured turn, not an earlier larger one", async () => {
    const h = setup();
    const first = h.home();
    await h.turn(200_000);
    h.store.migrate("UPDATE usage_turn_ledger SET started_at='2000-01-01T00:00:00.000Z'");
    await h.turn(50_000);
    h.leave();
    expect((await h.wake()).conversationId).toBe(first);
  });

  it("starts the wake in a new Home that carries the excerpts without tool calls", async () => {
    const h = setup();
    const first = h.home();
    await h.send(first, "remember the launch date");
    const [turnId] = h.store.bots.runningTurnIds(ws, first);
    h.reply(first, turnId!, "assistant", "Noted the launch date");
    h.reply(first, turnId!, "tool", "cat secrets-and-logs");
    h.measure(first, 120_000);
    h.complete(first);
    h.leave();

    const sent = await h.wake();
    expect(sent.conversationId).not.toBe(first);
    expect(sent.conversationId).toBe(h.home());
    expect(sent.message).toContain("remember the launch date");
    expect(sent.message).toContain("Noted the launch date");
    expect(sent.message).toContain("<bot_wake>");
    expect(sent.message).not.toContain("cat secrets-and-logs");
    expect(h.current().homeSeed).toMatchObject({ previousConversationId: first, automatic: true });
    expect(h.store.conversations.get(ws, first)!.archivedAt).not.toBeNull();
    expect(h.store.bots.listWakes(h.bot.id).map(wake => wake.state)).toEqual(["accepted"]);
  });

  it("does not replace a new or just-created Home again", async () => {
    const h = setup();
    await h.turn(150_000);
    h.leave();
    await h.wake();
    const second = h.home();
    // The new Home has run nothing, and its first turn is already over the limit.
    expect(await h.bots.autoResetHome(h.bot.id)).toBeNull();
    h.measure(second, 150_000);
    h.complete(second);
    h.leave();
    expect((await h.wake()).conversationId).toBe(second);
    h.measure(second, 150_000);
    h.complete(second);
    h.leave();
    expect((await h.wake()).conversationId).not.toBe(second);
  });

  it("never replaces a Home on a person's send", async () => {
    const h = setup();
    const first = h.home();
    await h.turn(300_000);
    h.leave();
    await h.turn(300_000, "again");
    expect(h.home()).toBe(first);
  });

  it("leaves a Home the person just used, is using, or has work waiting in", async () => {
    const h = setup();
    const first = h.home();
    await h.turn(150_000);
    expect(await h.bots.autoResetHome(h.bot.id)).toBeNull();
    h.leave();
    h.bots.markSeen(h.bot.id);
    expect(await h.bots.autoResetHome(h.bot.id)).toBeNull();
    h.leave();

    await h.send(first, "still running");
    expect(await h.bots.autoResetHome(h.bot.id)).toBeNull();
    h.complete(first);
    h.leave();

    let release!: () => void;
    const held = h.conversations.withThreadLock(first, () => new Promise<void>(resolve => { release = resolve; }));
    await Promise.resolve();
    await Promise.resolve();
    expect(await h.bots.autoResetHome(h.bot.id)).toBeNull();
    release();
    await held;

    h.bots.setPaused(h.bot.id, true);
    expect(await h.bots.autoResetHome(h.bot.id)).toBeNull();
    h.bots.setPaused(h.bot.id, false);
    expect(h.home()).toBe(first);
    expect(await h.bots.autoResetHome(h.bot.id)).toMatchObject({ previousConversationId: first, peakContextUsed: 150_000 });
  });

  it("replaces an idle Home on a sweep with no wake, and reports the change at once", async () => {
    const h = setup();
    const first = h.home();
    await h.turn(150_000);
    h.leave();
    const notifyChanged = vi.fn();
    const runtime = new BotWakeRuntime({ store: h.store, workspaceId: ws, conversations: h.conversations,
      beforeWake: botId => h.bots.autoResetHome(botId), notifyChanged });
    const sends = h.forward.mock.calls.length;
    await runtime.sweep();
    expect(h.home()).not.toBe(first);
    expect(notifyChanged).toHaveBeenCalledTimes(1);
    expect(h.forward.mock.calls.length).toBe(sends);
    await runtime.sweep();
    expect(notifyChanged).toHaveBeenCalledTimes(1);
  });

  it("keeps the measurement when the latest turn has none", async () => {
    const h = setup();
    const first = h.home();
    await h.turn(150_000);
    h.store.migrate("UPDATE usage_turn_ledger SET started_at='2000-01-01T00:00:00.000Z'");
    await h.turn(null);
    h.leave();
    expect((await h.wake()).conversationId).not.toBe(first);
  });

  it("does not count a passive read as the person being there", async () => {
    const h = setup();
    const first = h.home();
    await h.turn(150_000);
    h.leave();
    h.bots.markSeen(h.bot.id, true);
    expect(await h.bots.autoResetHome(h.bot.id)).toMatchObject({ previousConversationId: first, level: "soft" });
  });

  it("keeps the earlier presence when the first read after upgrade is passive", async () => {
    const h = setup();
    await h.turn(150_000);
    h.leave();
    h.store.migrate("UPDATE bots SET active_seen_at=NULL,seen_at=datetime('now')");
    expect(await h.bots.autoResetHome(h.bot.id)).toBeNull();
    h.store.migrate("UPDATE bots SET seen_at=datetime('now','-1 day')");
    h.bots.markSeen(h.bot.id, true);
    expect(await h.bots.autoResetHome(h.bot.id)).not.toBeNull();
  });

  it("past the hard limit keeps the Home only for input typed just now", async () => {
    const h = setup();
    const first = h.home();
    await h.turn(180_000);
    h.bots.markSeen(h.bot.id);
    expect(await h.bots.autoResetHome(h.bot.id)).toBeNull();
    h.store.migrate("UPDATE conversation_inputs SET created_at=datetime('now','-3 minutes')");
    expect(await h.bots.autoResetHome(h.bot.id)).toMatchObject({ previousConversationId: first, level: "hard" });
  });

  it("resets a soft-limit Home after 5 minutes of view-only quiet, while protecting human conversations for 30 minutes", async () => {
    const h = setup();
    const first = h.home();
    await h.turn(150_000);
    // Human wrote 29 minutes ago: still protected even though view presence expired after 5m.
    h.store.migrate("UPDATE bots SET seen_at=datetime('now','-29 minutes'),active_seen_at=datetime('now','-29 minutes'); UPDATE conversation_inputs SET created_at=datetime('now','-29 minutes')");
    expect(await h.bots.autoResetHome(h.bot.id)).toBeNull();
    // Human input is now 31 minutes old, but the person opened the Home 4 minutes ago.
    h.store.migrate("UPDATE bots SET seen_at=datetime('now','-4 minutes'),active_seen_at=datetime('now','-4 minutes'); UPDATE conversation_inputs SET created_at=datetime('now','-31 minutes')");
    expect(await h.bots.autoResetHome(h.bot.id)).toBeNull();
    // View-only presence expired after 5 minutes: queued work still defers it, otherwise soft reset runs.
    h.store.migrate("UPDATE bots SET seen_at=datetime('now','-6 minutes'),active_seen_at=datetime('now','-6 minutes')");
    h.store.migrate(`INSERT INTO conversation_queue_items(id,workspace_id,conversation_id,actor_id,request_id,request_hash,generation,position,status,input_json,settings_json)
      VALUES ('q1','${ws}','${first}','u1','req1','hash1',0,1,'queued','{"message":"queued","artifactIds":[],"references":[]}','{"backend":"codex","model":"gpt-5","reasoningEffort":null}')`);
    expect(await h.bots.autoResetHome(h.bot.id)).toBeNull();
    h.store.migrate("DELETE FROM conversation_queue_items WHERE id='q1'");
    expect(await h.bots.autoResetHome(h.bot.id)).toMatchObject({ previousConversationId: first, level: "soft" });
  });

  it("resets an idle mid-sized Home only after 60 minutes since the last ended turn, keeping warm caches", async () => {
    const h = setup();
    const log = vi.fn();
    const bots = new BotService({ store: h.store, workspaceId: ws, contextHome: h.contextHome, conversations: h.conversations, log });
    const first = h.home();
    await h.turn(60_000);
    h.leave();
    // Last turn ended 59 minutes ago: cache is still warm, no reset and no deferral spam.
    h.store.migrate("UPDATE conversation_turns SET updated_at=datetime('now','-59 minutes')");
    expect(await bots.autoResetHome(h.bot.id)).toBeNull();
    expect(log).not.toHaveBeenCalled();

    // A recent wake turn keeps the cache warm even when the earlier measured turn is > 60m old and the wake is unmeasured.
    expect((await h.wake()).conversationId).toBe(first);
    h.complete(first);
    h.store.migrate(`UPDATE conversation_turns SET updated_at=datetime('now','-2 hours')
      WHERE rowid=(SELECT MIN(rowid) FROM conversation_turns WHERE conversation_id='${first}')`);
    expect(await bots.autoResetHome(h.bot.id)).toBeNull();
    expect(log).not.toHaveBeenCalled();

    // Once > 60m pass after the last ended turn, active viewing defers it for 5m, then idle reset runs.
    h.store.migrate("UPDATE conversation_turns SET updated_at=datetime('now','-61 minutes')");
    bots.markSeen(h.bot.id);
    expect(await bots.autoResetHome(h.bot.id)).toBeNull();
    expect(log.mock.calls).toMatchObject([["bot.home_auto_reset_deferred", "bot_home_auto_reset_deferred",
      { botId: h.bot.id, conversationId: first, level: "idle", reason: "person_present", peakContextUsed: 60_000 }]]);

    h.store.migrate("UPDATE bots SET seen_at=datetime('now','-6 minutes'),active_seen_at=datetime('now','-6 minutes')");
    expect(await bots.autoResetHome(h.bot.id)).toMatchObject({ previousConversationId: first, level: "idle", peakContextUsed: 60_000 });
    expect(log.mock.calls.at(-1)).toMatchObject(["bot.home_auto_reset", "bot_home_auto_reset",
      { botId: h.bot.id, level: "idle", reason: "context_idle_limit", peakContextUsed: 60_000 }]);
  });

  it("at the idle limit waits for two ended turns on a Host-created Home and honors safety guards", async () => {
    const h = setup();
    await h.turn(150_000);
    h.leave();
    await h.wake();
    const second = h.home();
    // Turn 1 of the auto-created Home reaches 80k and ages past 60m: still waits for a second turn.
    h.measure(second, 80_000);
    h.complete(second);
    h.leave();
    h.store.migrate("UPDATE conversation_turns SET updated_at=datetime('now','-61 minutes')");
    expect(await h.bots.autoResetHome(h.bot.id)).toBeNull();

    // Turn 2 finishes and ages past 60m: paused blocks it, resuming allows idle reset.
    await h.wake();
    h.measure(second, 80_000);
    h.complete(second);
    h.leave();
    h.store.migrate("UPDATE conversation_turns SET updated_at=datetime('now','-61 minutes')");
    h.bots.setPaused(h.bot.id, true);
    expect(await h.bots.autoResetHome(h.bot.id)).toBeNull();
    h.bots.setPaused(h.bot.id, false);
    expect(await h.bots.autoResetHome(h.bot.id)).toMatchObject({ previousConversationId: second, level: "idle", peakContextUsed: 80_000 });
  });

  it("past the hard limit does not give a Host-created Home a second turn, but waits for its first", async () => {
    const h = setup();
    await h.turn(150_000);
    h.leave();
    await h.wake();
    const second = h.home();
    expect(await h.bots.autoResetHome(h.bot.id)).toBeNull();
    h.measure(second, 260_000);
    expect(await h.bots.autoResetHome(h.bot.id)).toBeNull();
    h.complete(second);
    h.leave();
    expect(await h.bots.autoResetHome(h.bot.id)).toMatchObject({ previousConversationId: second, level: "hard" });
  });

  it("logs why a large Home stays once per reason, and the replacement", async () => {
    const h = setup();
    const log = vi.fn();
    const bots = new BotService({ store: h.store, workspaceId: ws, contextHome: h.contextHome, conversations: h.conversations, log });
    await h.turn(150_000);
    await bots.autoResetHome(h.bot.id);
    await bots.autoResetHome(h.bot.id);
    expect(log.mock.calls).toMatchObject([["bot.home_auto_reset_deferred", "bot_home_auto_reset_deferred",
      { botId: h.bot.id, level: "soft", reason: "recent_input", peakContextUsed: 150_000 }]]);
    // Once human input expires (>30m), an active visit logs person_present once.
    h.store.migrate("UPDATE conversation_inputs SET created_at=datetime('now','-31 minutes')");
    bots.markSeen(h.bot.id);
    await bots.autoResetHome(h.bot.id);
    await bots.autoResetHome(h.bot.id);
    expect(log.mock.calls.at(-1)).toMatchObject(["bot.home_auto_reset_deferred", "bot_home_auto_reset_deferred",
      { botId: h.bot.id, level: "soft", reason: "person_present", peakContextUsed: 150_000 }]);
    expect(log.mock.calls).toHaveLength(2);
    h.leave();
    await bots.autoResetHome(h.bot.id);
    expect(log.mock.calls.at(-1)).toMatchObject(["bot.home_auto_reset", "bot_home_auto_reset",
      { botId: h.bot.id, reason: "context_soft_limit" }]);
  });

  it("backs off an idle preparation that failed", async () => {
    const h = setup();
    const beforeWake = vi.fn(async () => { throw new Error("blocked"); });
    const onFailure = vi.fn();
    const runtime = new BotWakeRuntime({ store: h.store, workspaceId: ws, conversations: h.conversations, beforeWake, onFailure });
    await runtime.sweep();
    await runtime.sweep();
    // One attempt per Bot (this one and the Leader), not one per sweep.
    const bots = h.store.bots.listBots(ws).length;
    expect(beforeWake).toHaveBeenCalledTimes(bots);
    expect(onFailure).toHaveBeenCalledTimes(bots);
  });

  it("logs a heavy Home turn once, without replacing a Home in use", async () => {
    const h = setup();
    const log = vi.fn();
    const bots = new BotService({ store: h.store, workspaceId: ws, contextHome: h.contextHome, conversations: h.conversations, log });
    const heavy = () => log.mock.calls.filter(([type]) => type === "bot.home_heavy_turn");
    await h.turn(199_999);
    await bots.autoResetHome(h.bot.id);
    expect(heavy()).toHaveLength(0);
    h.store.migrate("UPDATE usage_turn_ledger SET step_count=15");
    await bots.autoResetHome(h.bot.id);
    await bots.autoResetHome(h.bot.id);
    expect(heavy()).toMatchObject([["bot.home_heavy_turn", "bot_home_heavy_turn", { botId: h.bot.id, stepCount: 15 }]]);
    h.store.migrate("UPDATE usage_turn_ledger SET started_at='2000-01-01T00:00:00.000Z'");
    await h.turn(200_000);
    await bots.autoResetHome(h.bot.id);
    expect(heavy()).toHaveLength(2);
  });

  it("delivers the wake to the current Home when the reset fails", async () => {
    const h = setup();
    const first = h.home();
    await h.turn(150_000);
    h.leave();
    h.store.migrate("CREATE TRIGGER block_reset BEFORE UPDATE OF home_conversation_id ON bots BEGIN SELECT RAISE(ABORT,'blocked'); END");
    expect((await h.wake()).conversationId).toBe(first);
  });

  it("links a finished work Thread and its reply in the wake", async () => {
    const h = setup();
    const { threadId } = await h.agent.dispatch(h.current(), { requestId: "d1", prompt: "work", projectId: "p", title: "work" });
    const [turnId] = h.store.bots.runningTurnIds(ws, threadId);
    h.reply(threadId, turnId!, "assistant", "done");
    h.complete(threadId);
    const { messageId } = h.store.bots.latestReply(ws, threadId)!;
    await h.runtime.sweep();
    expect(h.forward.mock.calls.at(-1)![0].message).toContain(`link: nexus://thread/${threadId}?message=${messageId}`);
  });
});
