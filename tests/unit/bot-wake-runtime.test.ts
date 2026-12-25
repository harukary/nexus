import { afterEach, describe, expect, it } from "vitest";
import { createBotHarness, ws } from "../helpers/botHarness.js";

const harnesses: Array<ReturnType<typeof createBotHarness>> = [];
afterEach(() => { for (const harness of harnesses.splice(0)) harness.close(); });

function setup() {
  const harness = createBotHarness();
  harnesses.push(harness);
  const bot = harness.createBot("worker");
  const home = bot.homeConversationId!;
  const enqueue = (key: string) => harness.store.bots.enqueueWake({ id: "w-" + key, botId: bot.id, reason: "check", sourceKey: key });
  const states = () => harness.store.bots.listWakes(bot.id).map(wake => wake.state);
  return { ...harness, bot, home, enqueue, states };
}

const dispatch = (harness: ReturnType<typeof setup>, requestId: string, threadId?: string) =>
  harness.agent.dispatch(harness.store.bots.getBot(ws, harness.bot.id)!, {
    requestId, prompt: "work " + requestId, ...(threadId ? { threadId } : { projectId: "p", title: requestId })
  });

describe("Bot wake creation", () => {
  it("wakes only for turns the Bot started in its work threads", async () => {
    const h = setup();
    const { threadId } = await dispatch(h, "d1");
    h.complete(threadId);
    h.complete(threadId);
    expect(h.store.bots.listWakes(h.bot.id)).toMatchObject([{ reason: "turn_completed", state: "pending" }]);

    await h.send(threadId, "operator");
    h.complete(threadId);
    await h.send(h.home, "home");
    h.complete(h.home);
    expect(h.store.bots.listWakes(h.bot.id)).toHaveLength(1);
  });

  it("follows a task continuation back to the Bot dispatch", async () => {
    const h = setup();
    const { threadId } = await dispatch(h, "d1");
    h.complete(threadId);
    await h.send(threadId, "task-finished", "legacy:task");
    h.complete(threadId, "failed");
    expect(h.store.bots.listWakes(h.bot.id).map(wake => wake.reason).sort()).toEqual(["turn_completed", "turn_failed"]);
  });
});

describe("Bot wake dispatch", () => {
  it("sends a fixed batch and keeps later wakes for the next one", async () => {
    const h = setup();
    h.enqueue("a");
    h.enqueue("b");
    const claimed = h.runtime.claimPendingBatch(h.bot.id)!;
    h.enqueue("c");
    expect(h.runtime.claimPendingBatch(h.bot.id)).toBeNull();
    expect(h.store.bots.listBatch(h.bot.id, claimed.batchId).map(wake => wake.batchPrompt)).toEqual([claimed.prompt, claimed.prompt]);

    expect(await h.runtime.dispatchBatch(h.bot.id, claimed.batchId)).toBe("accepted");
    expect(h.forward.mock.calls[0]![0]).toMatchObject({ conversationId: h.home, origin: "system", displayText: claimed.prompt });
    expect(h.states().sort()).toEqual(["accepted", "accepted", "pending"]);
    expect(h.runtime.claimPendingBatch(h.bot.id)).toBeNull();
    h.complete(h.home);
    expect(h.runtime.claimPendingBatch(h.bot.id)).not.toBeNull();
  });

  it("returns a stale batch to pending and cancels it only on delete", async () => {
    const h = setup();
    h.enqueue("a");

    let claimed = h.runtime.claimPendingBatch(h.bot.id)!;
    h.bots.setPaused(h.bot.id, true);
    expect(await h.runtime.dispatchBatch(h.bot.id, claimed.batchId)).toBe("pending");
    h.bots.setPaused(h.bot.id, false);

    claimed = h.runtime.claimPendingBatch(h.bot.id)!;
    await h.bots.update(h.bot.id, { name: "renamed" });
    expect(await h.runtime.dispatchBatch(h.bot.id, claimed.batchId)).toBe("pending");

    claimed = h.runtime.claimPendingBatch(h.bot.id)!;
    await h.bots.resetBotHome(h.bot.id);
    expect(await h.runtime.dispatchBatch(h.bot.id, claimed.batchId)).toBe("pending");
    expect(h.forward).not.toHaveBeenCalled();

    claimed = h.runtime.claimPendingBatch(h.bot.id)!;
    h.store.bots.updateBot({ workspaceId: ws, id: h.bot.id, status: "deleted" });
    expect(await h.runtime.dispatchBatch(h.bot.id, claimed.batchId)).toBe("cancelled");
    expect(h.states()).toEqual(["cancelled"]);
  });

  it("revalidates immediately before the native send", async () => {
    const h = setup();
    h.enqueue("a");
    h.forward.mockImplementationOnce(async input => {
      h.bots.setPaused(h.bot.id, true);
      input.beforeDispatch?.();
      throw new Error("unreachable");
    });
    const claimed = h.runtime.claimPendingBatch(h.bot.id)!;
    expect(await h.runtime.dispatchBatch(h.bot.id, claimed.batchId)).toBe("pending");
    expect(h.states()).toEqual(["pending"]);
  });

  it("stops an uncertain send without retrying", async () => {
    const h = setup();
    h.enqueue("a");
    h.forward.mockImplementationOnce(async input => {
      input.beforeDispatch?.();
      throw new Error("connection lost");
    });
    await h.runtime.sweep();
    await h.runtime.sweep();
    expect(h.states()).toEqual(["uncertain"]);
    expect(h.forward).toHaveBeenCalledTimes(1);
  });

  it("recovers claims after a crash", () => {
    const h = setup();
    h.enqueue("a");
    h.runtime.claimPendingBatch(h.bot.id);
    h.createRuntime().recoverStaleClaims();
    expect(h.states()).toEqual(["pending"]);

    h.runtime.claimPendingBatch(h.bot.id);
    h.store.bots.transitionWake({ id: "w-a", from: "claimed", to: "dispatching", sendRequestId: "unknown" });
    h.createRuntime().recoverStaleClaims();
    expect(h.states()).toEqual(["uncertain"]);
  });

  it("holds autonomous wakes past the daily limit", async () => {
    const h = setup();
    await h.bots.update(h.bot.id, { dailyWakeLimit: 1 });
    h.enqueue("a");
    await h.runtime.sweep();
    h.complete(h.home);
    h.enqueue("b");
    await h.runtime.sweep();
    expect(h.states().sort()).toEqual(["accepted", "pending"]);
  });
});

describe("Bot dispatch guards", () => {
  it("refuses a third attempt after two failed turns", async () => {
    const h = setup();
    const { threadId } = await dispatch(h, "d1");
    h.complete(threadId, "failed");
    await dispatch(h, "d2", threadId);
    h.complete(threadId, "failed");
    await expect(dispatch(h, "d3", threadId)).rejects.toThrow("bot_thread_repeated_failure");
  });

  it("refuses to repeat work after a declined approval", async () => {
    const h = setup();
    const { threadId } = await dispatch(h, "d1");
    const [turnId] = h.store.bots.runningTurnIds(ws, threadId);
    h.store.migrate(`INSERT INTO pending_approvals(request_key,workspace_id,thread_id,turn_id,backend_kind,method,payload_json,status,created_at,status_updated_at)
      VALUES ('a','default','native-${threadId}','${turnId}','codex','method','{}','declined',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`);
    h.complete(threadId);
    await expect(dispatch(h, "d2", threadId)).rejects.toThrow("bot_approval_declined");
  });
});
