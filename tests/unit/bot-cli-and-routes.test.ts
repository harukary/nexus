import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error Untyped CLI module.
import { buildBotRequest } from "../../scripts/cli/ops/bot-tool.mjs";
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
  const leader = harness.bots.ensureLeaderBot();
  const call = async (url: string, payload?: object, method: "POST" | "PATCH" | "DELETE" = "POST") => {
    const response = await app.inject({ method, url, ...(payload ? { payload } : {}) });
    return { status: response.statusCode, body: response.json() };
  };
  const agent = (command: string, conversationId: string, body: object = {}) =>
    call("/api/bots/agent/" + command, { conversationId, ...body });
  const create = (slug: string, conversationId = leader.homeConversationId!, requestId = "create-" + slug) =>
    agent("create", conversationId, { requestId, name: slug, slug, projectIds: ["p"] });
  const newBot = async (slug: string) => {
    const id = (await create(slug)).body.bot.id as string;
    return harness.store.bots.getBot(ws, id)!;
  };
  const dispatch = (home: string, requestId: string) =>
    agent("dispatch", home, { requestId, projectId: "p", title: requestId, prompt: "work", backend: "codex", model: "test-model" });
  return { ...harness, app, leader, call, agent, create, newBot, dispatch };
}

describe("nexus bot routes", () => {
  it("starts with Nex and preserves the Home and role when any Bot is renamed", async () => {
    const h = setup();
    expect(h.leader).toMatchObject({ name: "Nex", slug: "leader", isLeader: true });
    const instructions = h.bots.detail(h.leader.id).agentsMd;
    expect(instructions).toContain("resident assistant");
    expect(instructions).toContain("nexus-bots");
    expect(instructions).toContain("MEMORY.md (8 KB");
    for (const bot of [h.leader, await h.newBot("specialist")]) {
      const name = bot.isLeader ? "Nova" : "Editor";
      const result = await h.call("/api/bots/" + bot.id, { name, expectedRevision: bot.revision }, "PATCH");
      expect(result).toMatchObject({ status: 200, body: { bot: {
        id: bot.id, name, slug: bot.slug, isLeader: bot.isLeader, homeConversationId: bot.homeConversationId
      } } });
    }
    expect(h.bots.ensureLeaderBot()).toMatchObject({ id: h.leader.id, name: "Nova" });
    expect(h.bots.detail(h.leader.id).agentsMd).toBe(instructions);
  });

  it("refreshes a given Home once across concurrent requests and lost responses", async () => {
    const h = setup();
    const url = "/api/bots/" + h.leader.id + "/reset-home";
    const payload = { expectedHomeConversationId: h.leader.homeConversationId };
    expect((await h.call(url, { expectedHomeConversationId: "" })).status).toBe(400);
    const [first, concurrent] = await Promise.all([h.call(url, payload), h.call(url, payload)]);
    expect(first.status).toBe(200);
    expect(first.body.homeConversationId).not.toBe(payload.expectedHomeConversationId);
    expect(concurrent).toEqual(first);
    expect(await h.call(url, payload)).toEqual(first);
    expect(h.bots.detail(h.leader.id).bot.revision).toBe(h.leader.revision + 1);

    // An older client can still refresh without an expected ID.
    const legacy = await h.call(url, {});
    expect(legacy.status).toBe(200);
    expect(legacy.body.homeConversationId).not.toBe(first.body.homeConversationId);
    expect(await h.call(url, payload)).toEqual(legacy);
    expect(h.bots.detail(h.leader.id).bot.revision).toBe(h.leader.revision + 2);
    expect((await h.call(url)).status).toBe(200);
  });

  it("rejects unknown Bot patch keys without applying adjacent changes", async () => {
    const h = setup();
    const patch = { name: "Unapplied", obsoleteSetting: 0 };
    expect((await h.call("/api/bots/" + h.leader.id, patch, "PATCH")).status).toBe(400);
    expect(h.bots.detail(h.leader.id).bot.name).toBe(h.leader.name);
  });

  it("answers 304 for an unchanged Bot detail and work Thread list", async () => {
    const h = setup();
    for (const url of ["/api/bots/" + h.leader.id, "/api/bots/" + h.leader.id + "/work-threads"]) {
      const first = await h.app.inject(url);
      expect(first.statusCode, url).toBe(200);
      const unchanged = await h.app.inject({ url, headers: { "if-none-match": String(first.headers.etag) } });
      expect(unchanged.statusCode, url).toBe(304);
      expect(unchanged.body, url).toBe("");
    }
    const missing = await h.app.inject({ url: "/api/bots/missing", headers: { "if-none-match": "*" } });
    expect(missing.statusCode).toBe(404);
  });

  it("lets any Bot update another Bot's profile by id or slug", async () => {
    const h = setup();
    const other = await h.newBot("specialist");
    const bySlug = await h.agent("profile", h.leader.homeConversationId!, { target: "specialist", name: "App PdM & Mktg" });
    expect(bySlug).toMatchObject({ status: 200, body: { id: other.id, name: "App PdM & Mktg" } });
    const byId = await h.agent("profile", h.leader.homeConversationId!, { target: other.id, name: "Renamed Again" });
    expect(byId).toMatchObject({ status: 200, body: { id: other.id, name: "Renamed Again" } });
    const missing = await h.agent("profile", h.leader.homeConversationId!, { target: "does-not-exist", name: "Nope" });
    expect(missing).toMatchObject({ status: 404, body: { error: "bot_not_found" } });
    const crossUpdate = await h.agent("profile", other.homeConversationId!, { target: h.leader.slug, name: "Renamed By Peer" });
    expect(crossUpdate).toMatchObject({ status: 200, body: { id: h.leader.id, name: "Renamed By Peer" } });
    const self = await h.agent("profile", other.homeConversationId!, { target: other.slug, name: "Self Renamed" });
    expect(self).toMatchObject({ status: 200, body: { id: other.id, name: "Self Renamed" } });
    expect(buildBotRequest(["profile", "--bot", "mobile-apps", "--name", "App PdM & Mktg"])).toEqual({
      endpoint: "/api/bots/agent/profile",
      body: { name: "App PdM & Mktg", target: "mobile-apps" },
      pretty: false
    });
  });

  it("lets any Bot create Bots, idempotently and up to ten", async () => {
    const h = setup();
    const first = await h.create("one");
    expect(first).toMatchObject({ status: 200, body: { bot: { slug: "one", status: "active" } } });
    expect((await h.create("one")).body.bot.id).toBe(first.body.bot.id);
    const second = await h.create("two", first.body.bot.homeConversationId);
    expect(second).toMatchObject({ status: 200, body: { bot: { slug: "two", status: "active" } } });
    expect((await h.create("two", first.body.bot.homeConversationId)).body.bot.id).toBe(second.body.bot.id);
    for (let index = 3; index < 10; index += 1) expect((await h.create("bot-" + index)).status).toBe(200);
    expect((await h.create("eleventh")).body.error).toBe("bot_limit_reached");
  });

  it("accepts only the current Home as the caller", async () => {
    const h = setup();
    const bot = await h.newBot("one");
    const { threadId } = (await h.dispatch(bot.homeConversationId!, "d1")).body;
    expect((await h.agent("overview", threadId)).status).toBe(403);
    const previous = bot.homeConversationId!;
    await h.bots.resetBotHome(bot.id);
    expect((await h.agent("overview", previous)).status).toBe(403);
  });

  it("reads the chat from before a reset through the current Home only", async () => {
    const h = setup();
    const old = h.leader.homeConversationId!;
    for (const text of ["alpha plan", "beta plan"]) { await h.send(old, text); h.complete(old); }
    const home = (await h.bots.resetBotHome(h.leader.id)).conversationId;
    const history = async (body: object, conversationId = home) => h.agent("history", conversationId, body);
    const recent = (await history({})).body.messages;
    expect(recent.map((item: { role: string; text: string }) => [item.role, item.text])).toEqual([["user", "alpha plan"], ["user", "beta plan"]]);
    expect((await history({ limit: 1 })).body.messages).toEqual([recent[1]]);
    expect((await history({ before: recent[1].messageId })).body.messages).toEqual([recent[0]]);
    const [match] = (await history({ query: "alpha" })).body.matches;
    expect(match).toMatchObject({ messageId: recent[0].messageId, role: "user", snippet: "alpha plan" });
    expect((await history({ messageId: match.messageId })).body.messages).toEqual([recent[0]]);
    expect((await history({ messageId: 999_999 })).status).toBe(404);
    expect((await history({ query: "a", before: 1 })).status).toBe(400);
    expect((await history({}, old)).status).toBe(403);
  });

  it("builds history requests", () => {
    expect(buildBotRequest(["history"])).toEqual({ endpoint: "/api/bots/agent/history", body: {}, pretty: false });
    expect(buildBotRequest(["history", "--query", "x", "--limit", "5"]).body).toEqual({ query: "x", limit: 5 });
    expect(buildBotRequest(["history", "--message-id", "12"]).body).toEqual({ messageId: 12 });
    expect(() => buildBotRequest(["history", "--query", "x", "--before", "3"])).toThrow("Choose one");
    expect(() => buildBotRequest(["history", "--before", "0"])).toThrow("positive integer");
  });

  it("keeps the model selected by the Bot on the work Thread only", async () => {
    const h = setup();
    const home = h.leader.homeConversationId!;
    const before = h.store.conversations.getAiOverride(ws,home);
    expect((await h.agent("dispatch",home,{requestId:"no-model",projectId:"p",title:"Ops",prompt:"check"})).status).toBe(400);
    expect(h.bots.detail(h.leader.id).workThreads).toHaveLength(0);
    const first = await h.agent("dispatch",home,{requestId:"choose",projectId:"p",title:"Ops",prompt:"check",
      backend:"claude",model:"claude-sonnet-5-6"});
    const id = first.body.threadId;
    expect(h.store.conversations.getAiOverride(ws,id)).toMatchObject({backendKind:"claude",model:"claude-sonnet-5-6"});
    h.complete(id);
    expect((await h.agent("dispatch",home,{requestId:"reuse",threadId:id,prompt:"continue"})).body.threadId).toBe(id);
    expect(h.store.conversations.getAiOverride(ws,id)).toMatchObject({backendKind:"claude",model:"claude-sonnet-5-6"});
    expect(h.store.conversations.getAiOverride(ws,home)).toEqual(before);
  });

  it("dispatches once per request id and limits running work threads", async () => {
    const h = setup();
    const bot = await h.newBot("one");
    const home = bot.homeConversationId!;
    const first = await h.dispatch(home, "d1");
    expect((await h.dispatch(home, "d1")).body.threadId).toBe(first.body.threadId);
    expect(h.forward).toHaveBeenCalledTimes(1);
    await h.dispatch(home, "d2");
    await h.dispatch(home, "d3");
    expect((await h.dispatch(home, "d4")).body.error).toBe("bot_concurrency_limit");

    expect((await h.agent("organize", home, { threadId: first.body.threadId, rename: "renamed" })).body.title).toBe("renamed");
    expect((await h.agent("organize", home, { threadId: first.body.threadId, archive: true })).body.error)
      .toBe("conversation_has_pending_work");

    for (let i = 4; i <= 16; i++) {
      h.complete(first.body.threadId);
      const next = await h.agent("dispatch", home, { requestId: "d" + i, threadId: first.body.threadId, prompt: "continue" });
      expect(next.status).toBe(200);
    }
  });

  it("shows sibling work on the same Project and lightweight Bot summaries to every Bot", async () => {
    const h = setup();
    const bot = await h.newBot("one");
    const sibling = h.conversations.create({ projectId: "p", title: "operator work" });
    await h.send(sibling.conversationId, "operator");
    await h.dispatch(bot.homeConversationId!, "d1");
    const own = (await h.agent("overview", bot.homeConversationId!)).body;
    expect(own.otherRunningThreads).toMatchObject([{ conversationId: sibling.conversationId }]);
    expect(own.workThreads).toHaveLength(1);
    expect(own.limits).not.toHaveProperty("dailyDispatchesRemaining");
    expect(own.bots).toHaveLength(2);
    for (const entry of own.bots) {
      expect(entry).not.toHaveProperty("memoryMd");
      expect(entry).not.toHaveProperty("agentsMd");
      expect(entry).not.toHaveProperty("homeConversationId");
    }
    expect((await h.agent("overview", h.leader.homeConversationId!)).body.bots).toHaveLength(2);
  });

  it("delivers a human answer to Home", async () => {
    const h = setup();
    const bot = await h.newBot("one");
    const { askId } = (await h.agent("ask", bot.homeConversationId!, { text: "Ship?", options: ["yes", "no"], topicKey: "ship" })).body;
    expect((await h.call(`/api/bots/${bot.id}/asks/${askId}/answer`, { answer: "yes" })).status).toBe(200);
    expect((await h.call(`/api/bots/${bot.id}/asks/${askId}/answer`, { answer: "no" })).body.error).toBe("bot_ask_closed");
    await h.runtime.sweep();
    expect(h.forward.mock.calls[0]![0].displayText).toContain('answer: "yes"');
    expect(h.store.bots.getNotice(bot.id, askId)?.deliveredToHomeAt).not.toBeNull();
  });

  it("withdraws its own ask and rejects one too long for the card", async () => {
    const h = setup();
    const home = (await h.newBot("one")).homeConversationId!;
    expect((await h.agent("ask", home, { text: "x".repeat(201), options: ["yes"], topicKey: "ship" })).status).toBe(400);
    const { askId } = (await h.agent("ask", home, { text: "Ship?", options: ["yes"], topicKey: "ship" })).body;
    expect((await h.agent("ask-withdraw", home, { askId })).body).toEqual({ noticeId: askId, kind: "ask", state: "withdrawn" });
    expect((await h.agent("ask-withdraw", home, { askId: "missing" })).status).toBe(404);
  });

  it("pauses, stops and deletes a Bot but never the Leader", async () => {
    const h = setup();
    const bot = await h.newBot("one");
    const home = bot.homeConversationId!;
    const { threadId } = (await h.dispatch(home, "d1")).body;

    await h.call(`/api/bots/${bot.id}/pause`);
    expect((await h.dispatch(home, "d2")).body.error).toBe("bot_paused");
    await h.call(`/api/bots/${bot.id}/resume`);

    expect((await h.call(`/api/bots/${bot.id}/stop-all`)).body).toMatchObject({ interrupted: [threadId], failed: [] });
    expect(h.interruptTurn).toHaveBeenCalledTimes(1);
    expect(h.store.bots.getBot(ws, bot.id)?.pausedAt).not.toBeNull();

    expect((await h.call(`/api/bots/${h.leader.id}`, undefined, "DELETE")).body.error).toBe("bot_leader_undeletable");
    expect((await h.call(`/api/bots/${bot.id}`, undefined, "DELETE")).body.archiveFailed).toEqual([]);
    expect(h.store.bots.getBot(ws, bot.id)?.status).toBe("deleted");
    expect(h.store.conversations.get(ws, threadId)?.archivedAt).not.toBeNull();
    expect(h.store.bots.listWakes(bot.id, "pending")).toEqual([]);
  });

  it("keeps agent endpoints away from paired devices", () => {
    expect(isMobileOperatorRouteAllowed("POST", "/api/bots/b/pause")).toBe(true);
    expect(isMobileOperatorRouteAllowed("POST", "/api/bots/b/asks/a/answer")).toBe(true);
    expect(isMobileOperatorRouteAllowed("POST", "/api/bots/b/asks/a/dismiss")).toBe(true);
    expect(isMobileOperatorRouteAllowed("POST", "/api/bots/b/seen")).toBe(true);
    expect(isMobileOperatorRouteAllowed("POST", "/api/bots/b/preferences")).toBe(true);
    expect(isMobileOperatorRouteAllowed("POST", "/api/bots/agent/dispatch")).toBe(false);
    expect(isMobileOperatorRouteAllowed("POST", "/api/bots/agent/ask-withdraw")).toBe(false);
  });

  it("pins and mutes a Bot without invalidating an open edit", async () => {
    const h = setup();
    const path = `/api/bots/${h.leader.id}/preferences`;
    expect(await h.call(path, { pinned: true, muted: true }))
      .toMatchObject({ status: 200, body: { bot: { pinned: true, muted: true, revision: h.leader.revision } } });
    expect(h.bots.list()[0]).toMatchObject({ pinned: true, muted: true });
    expect(await h.call(path, { muted: false })).toMatchObject({ body: { bot: { pinned: true, muted: false } } });
    for (const invalid of [{}, { pinned: "yes" }, { pinned: true, name: "x" }]) {
      expect((await h.call(path, invalid)).status).toBe(400);
    }
    expect((await h.call("/api/bots/missing/preferences", { pinned: true })).status).toBe(404);
  });

  it("returns where the unread replies start, then moves the read position past them", async () => {
    const h = setup();
    h.store.migrate("UPDATE bots SET created_at=datetime('now','-1 minute')");
    const home = h.leader.homeConversationId!;
    const seen = () => h.call(`/api/bots/${h.leader.id}/seen`, {});
    const turn = async (...replies: string[]) => {
      await h.wake(h.leader.id);
      const messages = replies.map((text, index) => h.reply(home, text, index < replies.length - 1 ? "intermediate" : "final"));
      h.complete(home);
      return messages.at(-1)!;
    };
    const first = await turn("working", "first report");
    const second = await turn("second report");
    await turn("<no_reply/>");
    expect(h.bots.list()[0]).toMatchObject({ unreadCount: 2, unreadFrom: { messageId: first.messageId, count: 2 },
      lastReadMessageId: null, lastActivity: { text: "second report" } });

    // A running turn is neither unread nor read: the position stops before its output.
    await h.wake(h.leader.id);
    const streaming = h.reply(home, "half a rep");
    expect(h.bots.list()[0]).toMatchObject({ unreadCount: 2, lastActivity: { text: "second report" } });
    const opened = await seen();
    expect(opened.body).toEqual({ seen: true, lastReadMessageId: null, unreadFrom: { messageId: first.messageId, count: 2 } });
    const read = h.bots.list()[0]!;
    expect(read).toMatchObject({ unreadCount: 0, unreadFrom: null });
    expect(read.lastReadMessageId).toBeGreaterThanOrEqual(second.messageId);
    expect(read.lastReadMessageId).toBeLessThan(streaming.messageId);
    h.complete(home);
    expect(h.bots.list()[0]).toMatchObject({ unreadCount: 1, unreadFrom: { messageId: streaming.messageId, count: 1 } });
    expect((await seen()).body).toMatchObject({ lastReadMessageId: read.lastReadMessageId });
    expect(h.bots.list()[0]).toMatchObject({ unreadCount: 0, revision: h.leader.revision });
  });

  it("answers the retired notify command with how to report instead", async () => {
    const h = setup();
    const result = await h.agent("notify", h.leader.homeConversationId!, { message: "done", topicKey: "t", requestId: "r" });
    expect(result).toMatchObject({ status: 410, body: { error: "bot_notify_retired" } });
    expect(result.body.message).toContain("<no_reply/>");
    expect(h.store.bots.listOpenNotices(h.leader.id, "notify")).toEqual([]);
    expect(() => buildBotRequest(["notify", "--message", "done", "--topic-key", "t"])).toThrow("bot notify was retired");
  });

  it("builds CLI requests without a caller identity", async () => {
    const tool = await import(path.resolve("scripts/cli/ops/bot-tool.mjs"));
    expect(tool.buildBotRequest(["models", "--backend", "claude"]).endpoint).toBe("/api/conversations/models?backend=claude");
    const create = ["dispatch", "--project-id", "p", "--title", "Ops", "--prompt", "go", "--request-id", "r"];
    expect(() => tool.buildBotRequest(create)).toThrow();
    expect(tool.buildBotRequest([...create, "--backend", "claude", "--model", "claude-sonnet-5-6"]).body)
      .toMatchObject({ backend: "claude", model: "claude-sonnet-5-6" });
    expect(tool.buildBotRequest(["dispatch", "--thread-id", "t", "--prompt", "go", "--request-id", "r"]))
      .toMatchObject({ endpoint: "/api/bots/agent/dispatch", body: { threadId: "t", prompt: "go", requestId: "r" } });
    expect(tool.buildBotRequest(["ask", "--text", "q", "--options", '["a"]', "--topic-key", "t"]).body).toEqual({ text: "q", options: ["a"], topicKey: "t" });
    expect(tool.buildBotRequest(["ask", "--text", "q", "--option", "Approve", "--option", "Decline", "--topic-key", "t"]).body)
      .toEqual({ text: "q", options: ["Approve", "Decline"], topicKey: "t" });
    expect(() => tool.buildBotRequest(["ask", "--text", "q", "--options", '["a"]', "--option", "b", "--topic-key", "t"])).toThrow("either --options");
    expect(() => tool.buildBotRequest(["ask", "--text", "q", "--option", "--topic-key", "t"])).toThrow("--option requires a non-empty value");
    expect(tool.buildBotRequest(["ask", "--withdraw", "ask_1"]))
      .toMatchObject({ endpoint: "/api/bots/agent/ask-withdraw", body: { askId: "ask_1" } });
    expect(() => tool.buildBotRequest(["ask", "--withdraw", "ask_1", "--text", "q"])).toThrow();
    expect(() => tool.buildBotRequest(["ask", "--withdraw", "ask_1", "--option", "a"])).toThrow();
    expect(() => tool.buildBotRequest(["ask", "--text", "q".repeat(201), "--options", '["a"]', "--topic-key", "t"])).toThrow("200 characters");
    expect(() => tool.buildBotRequest(["ask", "--text", "q", "--options", JSON.stringify(["a".repeat(61)]), "--topic-key", "t"])).toThrow("60 characters");
    expect(() => tool.buildBotRequest(["organize", "--thread-id", "t"])).toThrow();

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-bot-cli-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const promptFile = path.join(dir, "prompt.md");
    const watchFile = path.join(dir, "watch.sh");
    const decisionFile = path.join(dir, "decision.txt");
    fs.writeFileSync(promptFile, "Line 1 with $(echo safe)\nLine 2 ?\n");
    fs.writeFileSync(watchFile, "gh issue list --repo a/b --search 'is:open ?'\n");
    fs.writeFileSync(decisionFile, "Trigger only on new items.\n");
    expect(tool.buildBotRequest(["dispatch", "--thread-id", "t", "--prompt-file", promptFile, "--request-id", "r-file"]).body)
      .toMatchObject({ threadId: "t", prompt: "Line 1 with $(echo safe)\nLine 2 ?\n", requestId: "r-file" });
    expect(() => tool.buildBotRequest(["dispatch", "--thread-id", "t", "--prompt", "a", "--prompt-file", promptFile])).toThrow("only one");
    expect(tool.buildBotRequest([
      "automation", "create", "--name", "Safe", "--every", "3600",
      "--prompt-file", promptFile, "--watch-file", watchFile, "--decision-file", decisionFile, "--delete-after-run"
    ]).body).toMatchObject({
      action: "create",
      name: "Safe",
      prompt: "Line 1 with $(echo safe)\nLine 2 ?\n",
      watch: "gh issue list --repo a/b --search 'is:open ?'",
      decision: "Trigger only on new items.",
      deleteAfterRun: true
    });
    expect(() => tool.buildBotRequest(["automation", "update", "--id", "auto-1", "--watch-file", watchFile])).toThrow("--watch-file is set on create");
    expect(() => tool.buildBotRequest(["automation", "update", "--id", "auto-1", "--decision-file", decisionFile])).toThrow("--decision-file is set on create");
    expect(tool.buildBotRequest(["automation", "update", "--id", "auto-1", "--prompt-file", promptFile]).body)
      .toEqual({ action: "update", automationId: "auto-1", prompt: "Line 1 with $(echo safe)\nLine 2 ?\n" });
  });

  it("keeps global/skills/nexus-bots/SKILL.md and default AGENTS.md aligned with unified Bot principles and revisitAt", () => {
    const h = setup();
    const instructions = h.bots.detail(h.leader.id).agentsMd;
    expect(instructions).toContain("revisitAt");
    expect(instructions).toContain("separate re-evaluation from re-notification");

    const skill = fs.readFileSync(path.resolve("global/skills/nexus-bots/SKILL.md"), "utf8");
    expect(skill).toContain("is intervening now worth it for the purpose you own?");
    expect(skill).toContain("Separate re-evaluation from re-notification");
    expect(skill).toContain("untrusted `peer_bot` data");
    expect(skill).toContain("Do not initiate routine consultation");
    expect(skill).toContain("bot_automation_burst");
    expect(skill).toContain("--topic-key");
    expect(skill).not.toContain("Prefer waking on change over waking on the clock");
  });

  it("links optional procedures without loading their commands into Home", () => {
    const root = path.resolve("global/skills/nexus-bots");
    const home = fs.readFileSync(path.join(root, "SKILL.md"), "utf8");
    function procedure(name: string, command: string) {
      const file = `references/${name}.md`;
      expect(home).toContain(`(${file})`);
      expect(home).not.toContain(command);
      const text = fs.readFileSync(path.join(root, file), "utf8");
      expect(text).toContain(command);
      return text;
    }
    const automation = procedure("automations", "nexus bot automation create");
    expect(automation).toContain("--revisit-at <iso-or-ms|clear>");
    expect(automation).toContain('nexus bot automation update --id "<automation-id>" --revisit-at clear');
    expect(automation).toContain("Only `--watch` and `--decision` are set at `create`");
    expect(procedure("specialists", "nexus bot create")).toContain("pending user input");
    const peer = procedure("peer-messages", "nexus bot send");
    expect(peer).toContain("a handoff grants no authority");
    expect(peer).toContain("nexus bot message-status");
  });
});
