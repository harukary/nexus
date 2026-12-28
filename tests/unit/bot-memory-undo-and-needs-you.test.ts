import fs from "node:fs";
import path from "node:path";
import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { BackendMessageNotSentError } from "../../src/backends/send-error.js";
import { isMobileOperatorRouteAllowed } from "../../src/server/http/device-auth.js";
import { registerBotRoutes } from "../../src/server/http/routes/bot-routes.js";
import { createBotHarness, ws } from "../helpers/botHarness.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

function setup() {
  const harness = createBotHarness();
  const app = Fastify();
  registerBotRoutes(app, { service: harness.bots, agent: harness.agent,
    notifyChanged: () => undefined, kickWakes: () => undefined });
  cleanups.push(async () => { await app.close(); harness.close(); });
  const bot = harness.createBot("one");
  const home = bot.homeConversationId!;
  const memory = path.join(harness.contextHome, "agents", "one", "MEMORY.md");
  const writeMemory = (content: string) => fs.writeFileSync(memory, content);
  const readMemory = () => fs.readFileSync(memory, "utf8");
  const call = async (method: "GET" | "POST", url: string) => {
    const response = await app.inject({ method, url });
    return { status: response.statusCode, body: response.json() };
  };
  const detail = async () => (await call("GET", `/api/bots/${bot.id}`)).body;
  const undo = () => call("POST", `/api/bots/${bot.id}/memory/undo`);
  /** One Home turn that leaves MEMORY.md as `content`. */
  const turn = async (requestId: string, content?: string) => {
    await harness.send(home, requestId);
    if (content !== undefined) writeMemory(content);
    harness.complete(home);
  };
  const lastMessage = () => harness.forward.mock.calls.at(-1)![0].message;
  return { ...harness, bot, home, writeMemory, readMemory, call, detail, undo, turn, lastMessage };
}

describe("Bot MEMORY.md undo", () => {
  it("records the change of a finished Home turn and restores it once", async () => {
    const h = setup();
    h.writeMemory("# Memory\nbefore\n");
    await h.turn("t1", "# Memory\nafter\n");
    expect((await h.detail()).memoryUndo).toMatchObject({ canUndo: true, afterHash: expect.stringMatching(/^[0-9a-f]{64}$/) });

    expect((await h.undo()).status).toBe(200);
    expect(h.readMemory()).toBe("# Memory\nbefore\n");
    expect((await h.detail()).memoryUndo).toBeNull();
    expect((await h.undo()).body.error).toBe("memory_undo_unavailable");

    await h.turn("t2");
    expect(h.lastMessage()).toContain("<bot_correction>");
    expect(h.forward.mock.calls.at(-1)![0].displayText).toBe("t2");
    await h.turn("t3");
    expect(h.lastMessage()).not.toContain("<bot_correction>");
  });

  it("keeps the latest change across turns that do not touch memory", async () => {
    const h = setup();
    await h.turn("t1");
    expect((await h.detail()).memoryUndo).toBeNull();
    await h.turn("t2", "# Memory\nfact\n");
    await h.turn("t3");
    expect((await h.undo()).status).toBe(200);
    expect(h.readMemory()).toBe("# Memory\n");
  });

  it("compares at the terminal transition, not at the next read", async () => {
    const h = setup();
    await h.turn("t1", "# Memory\nfact\n");
    h.writeMemory("# Memory\nedited later\n");
    expect((await h.detail()).memoryUndo).toBeNull();
    expect((await h.undo())).toMatchObject({ status: 409, body: { error: "memory_undo_conflict" } });
    expect(h.readMemory()).toBe("# Memory\nedited later\n");
  });

  it("refuses to undo while the Home turn runs", async () => {
    const h = setup();
    await h.turn("t1", "# Memory\nfact\n");
    await h.send(h.home, "t2");
    expect((await h.undo()).body.error).toBe("bot_home_busy");
  });

  it("keeps the correction for the next input when a send never leaves the Host", async () => {
    const h = setup();
    await h.turn("t1", "# Memory\nfact\n");
    await h.undo();
    h.forward.mockImplementationOnce(async () => { throw new BackendMessageNotSentError("native_unavailable"); });
    await expect(h.send(h.home, "t2")).rejects.toThrow("native_unavailable");
    await h.turn("t3");
    expect(h.lastMessage()).toContain("<bot_correction>");
  });
});

describe("Bot asks in the Home chat", () => {
  it("lists open asks with each Home input until the Bot withdraws them", async () => {
    const h = setup();
    await h.turn("t1");
    expect(h.lastMessage()).not.toContain("<bot_asks>");
    const { askId } = h.agent.ask(h.bot, { text: "Ship?", options: ["yes"], topicKey: "ship", scope: "once" });
    await h.turn("t2");
    expect(h.lastMessage()).toContain(`- ${askId}: "Ship?"`);
    expect(h.lastMessage()).toContain("nexus bot ask --withdraw");
    expect(h.forward.mock.calls.at(-1)![0].displayText).toBe("t2");

    expect(h.agent.withdraw(h.bot, askId)).toEqual({ noticeId: askId, kind: "ask", state: "withdrawn" });
    expect(h.agent.withdraw(h.bot, askId).state).toBe("withdrawn");
    expect((await h.call("GET", "/api/bots/needs-you")).body.totalCount).toBe(0);
    expect((await h.call("POST", `/api/bots/${h.bot.id}/asks/${askId}/dismiss`)).body.error).toBe("bot_ask_closed");
    await h.turn("t3");
    expect(h.lastMessage()).not.toContain("<bot_asks>");
  });

  it("tells the Bot once that a dismissed ask was not approved, without starting a turn", async () => {
    const h = setup();
    const { askId } = h.agent.ask(h.bot, { text: "Publish?", options: ["yes"], topicKey: "ship", scope: "once" });
    const dismiss = () => h.call("POST", `/api/bots/${h.bot.id}/asks/${askId}/dismiss`);
    expect(await dismiss()).toEqual({ status: 200, body: { ask: { id: askId, state: "dismissed" } } });
    expect((await dismiss()).status).toBe(200);
    expect(() => h.agent.withdraw(h.bot, askId)).toThrow("bot_ask_closed");
    expect((await h.call("GET", "/api/bots/needs-you")).body.totalCount).toBe(0);
    await h.runtime.sweep();
    expect(h.forward).not.toHaveBeenCalled();

    h.forward.mockImplementationOnce(async () => { throw new BackendMessageNotSentError("offline"); });
    await expect(h.send(h.home, "t1")).rejects.toThrow("offline");
    await h.turn("t2");
    expect(h.lastMessage()).toContain("not approval");
    expect(h.lastMessage()).toContain(`- ${askId}: "Publish?"`);
    await h.turn("t3");
    expect(h.lastMessage()).not.toContain("<bot_asks>");
  });

  it("keeps asks of another Bot out of reach", () => {
    const h = setup();
    const { askId } = h.agent.ask(h.createBot("two"), { text: "Ship?", options: ["yes"], topicKey: "ship", scope: "once" });
    expect(() => h.agent.withdraw(h.bot, askId)).toThrow("bot_ask_not_found");
  });
});

describe("Bot needs-you feed", () => {
  it("aggregates asks, uncertain wakes, approvals and questions", async () => {
    const h = setup();
    const other = h.createBot("two");
    expect((await h.call("GET", "/api/bots/needs-you")).body).toEqual({ items: [], totalCount: 0 });

    h.agent.ask(h.bot, { text: "Ship?", options: ["yes", "no"], topicKey: "feed", scope: "once" });

    const { threadId } = await h.agent.dispatch(other, { projectId: "p", title: "stream", prompt: "work", requestId: "d1" });
    const session = "native-" + threadId;
    const [turnId] = h.store.bots.runningTurnIds(ws, threadId);
    h.store.addPendingApproval({
      workspaceId: ws, backendKind: "codex", requestKey: "approval-1", method: "command",
      threadId: session, turnId: turnId!, payloadJson: "{}"
    });
    h.store.conversations.ensureQuestion({
      workspaceId: ws, conversationId: threadId, requestId: "question-1", backendKind: "codex", backendSessionId: session
    });

    h.store.bots.enqueueWake({ id: "wake_1", botId: h.bot.id, reason: "event", sourceKey: "s1" });
    h.forward.mockImplementationOnce(async input => {
      input.beforeDispatch?.();
      throw new Error("connection_lost");
    });
    await h.runtime.sweep();
    expect(h.store.bots.listWakes(h.bot.id, "uncertain")).toHaveLength(1);

    const all = (await h.call("GET", "/api/bots/needs-you")).body;
    expect(all.items.map((item: { kind: string }) => item.kind)).toEqual(["approval", "question", "bot_ask", "uncertain"]);
    expect(all.totalCount).toBe(4);
    expect(all.items[0]).toMatchObject({ id: "approval-1", botId: other.id, botName: "two", threadId, threadRole: "work" });
    expect(all.items[2]).toMatchObject({ botId: h.bot.id, text: "Ship?", options: ["yes", "no"], scope: "once" });
    expect(all.items[3]).toMatchObject({ source: "wake", botId: h.bot.id, threadId: h.home });

    const filtered = (await h.call("GET", `/api/bots/needs-you?botId=${h.bot.id}`)).body;
    expect(filtered.totalCount).toBe(2);
    expect((await h.call("GET", "/api/bots/needs-you?botId=missing")).status).toBe(404);
  });

  it("is open to paired devices", () => {
    expect(isMobileOperatorRouteAllowed("GET", "/api/bots/needs-you")).toBe(true);
    expect(isMobileOperatorRouteAllowed("POST", "/api/bots/b/memory/undo")).toBe(true);
  });
});
