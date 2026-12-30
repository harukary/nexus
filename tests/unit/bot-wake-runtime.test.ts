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

describe("Bot wake coalescing", () => {
  const age = (h: ReturnType<typeof setup>, seconds: number) =>
    h.store.migrate(`UPDATE bot_wakes SET created_at=datetime('now','-${seconds} seconds')`);

  it("holds finished work briefly while more of the Bot's work runs", async () => {
    const h = setup();
    const first = await dispatch(h, "d1");
    const second = await dispatch(h, "d2");
    h.complete(first.threadId);
    expect(h.runtime.claimPendingBatch(h.bot.id)).toBeNull();
    age(h, 30);
    expect(h.runtime.claimPendingBatch(h.bot.id)).toBeNull();
    age(h, 46);
    expect(h.runtime.claimPendingBatch(h.bot.id)).not.toBeNull();
    h.complete(second.threadId);
  });

  it("takes the batch at once when no other work runs", async () => {
    const h = setup();
    const { threadId } = await dispatch(h, "d1");
    h.complete(threadId);
    expect(h.runtime.claimPendingBatch(h.bot.id)).not.toBeNull();
  });

  it.each(["ask_answered", "automation", "work_stalled"])("does not hold a batch that carries %s", async reason => {
    const h = setup();
    const first = await dispatch(h, "d1");
    await dispatch(h, "d2");
    h.complete(first.threadId);
    h.store.bots.enqueueWake({ id: "w-" + reason, botId: h.bot.id, reason, sourceKey: reason });
    expect(h.runtime.claimPendingBatch(h.bot.id)).not.toBeNull();
  });
});

describe("Bot wake dispatch", () => {
  it("reports each turn with only the reply from that turn", async () => {
    const h = setup();
    const { threadId } = await dispatch(h, "d1");
    const reply = (text: string) => {
      const [turnId] = h.store.bots.runningTurnIds(ws, threadId);
      h.store.migrate(`INSERT INTO conversation_messages(workspace_id,conversation_id,generation,item_key,turn_id,direction,kind,phase,draft_text)
        VALUES ('${ws}','${threadId}',0,'out-${turnId}','${turnId}','outbound','assistant','final','${text}')`);
    };
    h.complete(threadId, "failed");
    await dispatch(h, "d2", threadId);
    reply("recovered");
    h.complete(threadId);
    const { prompt } = h.runtime.claimPendingBatch(h.bot.id)!;
    const events = prompt.split("\n- ").slice(1);
    expect(events).toHaveLength(2);
    expect(events.find(event => event.includes("turn failed"))).not.toContain("recovered");
    expect(events.find(event => event.includes("turn completed"))).toContain("recovered");
  });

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

  it("allows repeated beforeDispatch checks within the same send attempt without bot_wake_stale", async () => {
    const h = setup();
    h.store.bots.enqueueWake({
      id: "w-turn", botId: h.bot.id, reason: "turn_completed", sourceKey: "turn:work:t1",
      payloadJson: JSON.stringify({ conversationId: "work", turnId: "t1", status: "completed" })
    });
    let checks = 0;
    h.forward.mockImplementationOnce(async input => {
      // Mirrors backend-forwarder + adapter pre-send + adapter recovery retry hooks.
      input.beforeDispatch?.();
      checks += 1;
      input.beforeDispatch?.();
      checks += 1;
      input.beforeDispatch?.();
      checks += 1;
      return { threadId: "native-home", turnId: "turn-multi", mode: "start" as const, backend: "codex" as const };
    });
    await h.runtime.sweep();
    expect(checks).toBe(3);
    expect(h.states()).toEqual(["accepted"]);
    expect(h.forward).toHaveBeenCalledTimes(1);
    await h.runtime.sweep();
    expect(h.forward).toHaveBeenCalledTimes(1);
  });

  it.each(["pause", "revision", "reset", "delete", "running_turn", "external_release"] as const)(
    "rejects on the second beforeDispatch check when %s happens after the first check",
    async mode => {
      const h = setup();
      h.enqueue("a");
      let nativeSent = false;
      h.forward.mockImplementationOnce(async input => {
        input.beforeDispatch?.();
        if (mode === "pause") h.bots.setPaused(h.bot.id, true);
        if (mode === "revision") h.store.bots.updateBot({ workspaceId: ws, id: h.bot.id, name: "renamed" });
        if (mode === "reset") h.store.bots.updateBot({ workspaceId: ws, id: h.bot.id, homeConversationId: "conv_replaced" });
        if (mode === "delete") h.store.bots.updateBot({ workspaceId: ws, id: h.bot.id, status: "deleted", paused: true });
        if (mode === "running_turn") {
          h.store.migrate(`INSERT INTO conversation_turns(workspace_id,conversation_id,generation,backend_kind,backend_session_id,turn_id,status)
            VALUES('${ws}','${h.home}',0,'codex','native-home','turn-concurrent','running')`);
        }
        if (mode === "external_release") {
          const batchId = h.store.bots.listWakes(h.bot.id)[0]!.batchId!;
          h.store.bots.releaseBatch(h.bot.id, batchId, "pending");
        }
        input.beforeDispatch?.();
        nativeSent = true;
        return { threadId: "native-home", turnId: "turn-never", mode: "start" as const, backend: "codex" as const };
      });
      const claimed = h.runtime.claimPendingBatch(h.bot.id)!;
      const outcome = await h.runtime.dispatchBatch(h.bot.id, claimed.batchId);
      expect(nativeSent).toBe(false);
      expect(outcome).toBe(mode === "delete" ? "cancelled" : "pending");
      expect(h.states()).toEqual([mode === "delete" ? "cancelled" : "pending"]);
    }
  );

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

  const exhausted = async () => {
    const h = setup();
    await h.bots.update(h.bot.id, { dailyWakeLimit: 0 });
    const add = (reason: string) => h.store.bots.enqueueWake({ id: "w-" + reason, botId: h.bot.id, reason, sourceKey: reason,
      payloadJson: JSON.stringify({ askId: "a", conversationId: "c", turnId: "t" }) });
    const state = () => Object.fromEntries(h.store.bots.listWakes(h.bot.id).map(wake => [wake.reason, wake.state]));
    return { ...h, add, state };
  };

  it.each(["turn_completed", "turn_failed", "turn_interrupted", "ask_answered"])(
    "delivers %s past the daily limit", async reason => {
      const h = await exhausted();
      h.add(reason);
      await h.runtime.sweep();
      expect(h.state()).toEqual({ [reason]: "accepted" });
    });

  it.each(["automation", "scheduled_check", "event", "work_stalled"])(
    "keeps %s pending past the daily limit", async reason => {
      const h = await exhausted();
      h.add(reason);
      await h.runtime.sweep();
      expect(h.state()).toEqual({ [reason]: "pending" });
      expect(h.forward).not.toHaveBeenCalled();
    });

  it("batches only responses when both kinds wait past the limit", async () => {
    const h = await exhausted();
    for (const reason of ["automation", "turn_completed", "event", "ask_answered"]) h.add(reason);
    await h.runtime.sweep();
    expect(h.state()).toEqual({ automation: "pending", turn_completed: "accepted", event: "pending", ask_answered: "accepted" });
    expect(h.forward).toHaveBeenCalledTimes(1);
  });

  it("counts only batches that carry an autonomous wake", async () => {
    const h = await exhausted();
    h.add("turn_completed");
    await h.runtime.sweep();
    h.complete(h.home);
    expect(h.store.bots.countWakeBatchesToday(h.bot.id)).toBe(0);

    await h.bots.update(h.bot.id, { dailyWakeLimit: 1 });
    h.add("automation");
    h.add("ask_answered");
    await h.runtime.sweep();
    expect(h.store.bots.countWakeBatchesToday(h.bot.id)).toBe(1);
  });

  it("defers a claimed autonomous batch once the limit is reached", async () => {
    const h = setup();
    h.enqueue("a");
    const claimed = h.runtime.claimPendingBatch(h.bot.id)!;
    // Written directly: a revision bump would defer the batch for another reason.
    h.store.migrate(`UPDATE bots SET daily_wake_limit=0 WHERE id='${h.bot.id}'`);
    expect(await h.runtime.dispatchBatch(h.bot.id, claimed.batchId)).toBe("pending");
    expect(h.forward).not.toHaveBeenCalled();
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

describe("Bot notifications", () => {
  const drain = (h: ReturnType<typeof setup>) => {
    const events: Array<[string, string | null]> = [];
    for (let event = h.store.cloudOutbox.next("scope", Date.now()); event; event = h.store.cloudOutbox.next("scope", Date.now())) {
      events.push([event.eventType, event.threadName]);
      h.store.cloudOutbox.remove("scope", event.seq);
    }
    return events;
  };
  const enroll = (h: ReturnType<typeof setup>) => {
    // Until the first visit, replies count from the second the Bot was created in.
    h.store.migrate("UPDATE bots SET created_at=datetime('now','-1 minute')");
    h.store.cloudOutbox.configure("scope");
    h.store.cloudOutbox.setContext("scope", true);
  };

  it("pushes the reply of a wake turn, once", async () => {
    const h = setup();
    enroll(h);
    h.enqueue("a");
    await h.runtime.sweep();
    h.reply(h.home, "checking", "intermediate");
    h.reply(h.home, "down");
    h.complete(h.home);
    const event = h.store.cloudOutbox.next("scope", Date.now())!;
    // The Bot itself is the target, which survives a Home reset.
    expect(event).toMatchObject({ eventType: "turn.completed", targetId: h.bot.id });
    h.store.cloudOutbox.remove("scope", event.seq);
    expect(drain(h)).toEqual([]);
  });

  it.each([
    ["a wake turn without a reply", []],
    ["<no_reply/>", ["<no_reply/>"]],
    ["commentary followed by <no_reply/>", ["Looking at the logs.", "<no_reply/>\n"]]
  ])("stays silent for %s", async (_name, replies) => {
    const h = setup();
    enroll(h);
    h.enqueue("a");
    await h.runtime.sweep();
    for (const text of replies) h.reply(h.home, text);
    h.complete(h.home);
    expect(drain(h)).toEqual([]);
    expect(h.store.bots.unreadReplies(h.bot.id)).toBeNull();
    expect(h.bots.list()[0]).toMatchObject({ unreadCount: 0, lastActivity: null });
    expect(h.store.bots.attention(h.bot.id).unseen).toBe(0);
  });

  it("keeps a reply that only mentions the sentinel, and commentary before an answer", async () => {
    const h = setup();
    enroll(h);
    h.enqueue("a");
    await h.runtime.sweep();
    h.reply(h.home, "<no_reply/>");
    const answer = h.reply(h.home, "Use <no_reply/> when nothing changed.");
    h.complete(h.home);
    expect(drain(h)).toEqual([["turn.completed", "worker"]]);
    expect(h.store.bots.unreadReplies(h.bot.id)).toEqual({ messageId: answer.messageId, count: 1 });
  });

  it("does not let a silent turn hide the operator's own exchange", async () => {
    const h = setup();
    enroll(h);
    await h.send(h.home, "question");
    const answer = h.reply(h.home, "Here it is.");
    h.reply(h.home, "<no_reply/>");
    h.complete(h.home);
    expect(h.store.conversations.getMessage(ws, h.home, answer.messageId)?.silent).toBeUndefined();
    expect(drain(h)).toEqual([["turn.completed", "worker"]]);
  });

  it("pushes nothing from a muted Bot and resumes when unmuted", async () => {
    const h = setup();
    enroll(h);
    h.bots.setPreferences(h.bot.id, { muted: true });
    h.enqueue("a");
    await h.runtime.sweep();
    h.reply(h.home, "report");
    h.agent.ask(h.store.bots.getBot(ws, h.bot.id)!, { text: "Restart?", options: ["Yes"], topicKey: "restart", scope: "once" });
    h.complete(h.home);
    await h.send(h.home, "question");
    h.complete(h.home, "failed");
    await h.send(h.home, "again");
    h.complete(h.home, "interrupted");
    expect(drain(h)).toEqual([]);

    h.bots.setPreferences(h.bot.id, { muted: false });
    await h.send(h.home, "once more");
    h.complete(h.home);
    expect(drain(h)).toEqual([["turn.completed", "worker"]]);
  });

  it("pushes a question raised during a wake turn", async () => {
    const h = setup();
    enroll(h);
    h.enqueue("a");
    await h.runtime.sweep();
    h.agent.ask(h.store.bots.getBot(ws, h.bot.id)!, { text: "Restart?", options: ["Yes", "No"], topicKey: "restart", scope: "once" });
    h.reply(h.home, "I need your decision.");
    h.complete(h.home);
    // The question already pushed; the reply of the same turn does not push again.
    expect(drain(h)).toEqual([["question.requested", "worker"]]);
  });

  it("still pushes failures and turns the operator started or joined", async () => {
    const h = setup();
    enroll(h);
    h.enqueue("a");
    await h.runtime.sweep();
    h.complete(h.home, "failed");
    expect(drain(h)).toEqual([["turn.failed", "worker"]]);

    await h.send(h.home, "question");
    h.complete(h.home);
    expect(drain(h)).toEqual([["turn.completed", "worker"]]);

    h.enqueue("b");
    await h.runtime.sweep();
    const [turnId] = h.store.bots.runningTurnIds(ws, h.home);
    h.store.migrate(`INSERT INTO conversation_send_requests(workspace_id,conversation_id,actor_id,request_id,request_hash,status,backend_kind,backend_session_id,turn_id,mode)
      VALUES ('${ws}','${h.home}','authenticated_operator','steer','h','accepted','codex','native-${h.home}','${turnId}','steer')`);
    h.complete(h.home);
    expect(drain(h)).toEqual([["turn.completed", "worker"]]);
  });

  it("shows the current Bot name after a rename", () => {
    const h = setup();
    enroll(h);
    h.agent.profile(h.store.bots.getBot(ws, h.bot.id)!, { name: "Nex" });
    h.store.bots.createNotice({ id: "notice_1", botId: h.bot.id, kind: "notify", topicKey: "hello", text: "hello" });
    expect(drain(h)).toEqual([["turn.completed", "Nex"]]);
  });
});
