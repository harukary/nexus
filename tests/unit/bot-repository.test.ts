import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BotService } from "../../src/bots/service.js";
import { BOT_MEMORY_MAX_BYTES } from "../../src/bots/files.js";
import { ConversationService, type ForwardMessage } from "../../src/conversations/service.js";
import { isProtectedProjectPath } from "../../src/projects/project-directory.js";
import { SqliteStore } from "../../src/storage/sqlite.js";
import { applyTestMigrations } from "../helpers/migrations.js";

const ws = "default";
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

function setup() {
  const store = new SqliteStore(":memory:");
  applyTestMigrations(store);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-bots-")));
  const contextHome = path.join(root, ".nexus");
  fs.mkdirSync(contextHome);
  cleanups.push(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const forward = vi.fn<ForwardMessage>(async () => ({ threadId: "native", turnId: "turn", mode: "start", backend: "codex" }));
  const conversations = new ConversationService({ store, workspaceId: ws, contextHome, forward, resolveBackend: () => "codex" });
  const bots = new BotService({ store, workspaceId: ws, contextHome, conversations });
  return { store, contextHome, conversations, bots, forward };
}

describe("bot storage and Home", () => {
  it("creates the Leader Bot once and enforces one Leader per workspace", () => {
    const { store, contextHome, bots } = setup();
    const leader = bots.ensureLeaderBot();
    expect(bots.ensureLeaderBot()).toEqual(leader);
    expect(leader).toMatchObject({ slug: "leader", isLeader: true, status: "active", dailyWakeLimit: 12 });
    expect(store.bots.listBots(ws)).toHaveLength(1);
    expect(store.conversations.get(ws, leader.homeConversationId!)).toMatchObject({ botId: leader.id, botRole: "home" });
    expect(fs.readFileSync(path.join(contextHome, "agents", "leader", "CLAUDE.md"), "utf8")).toBe("@AGENTS.md\n");
    expect(() => store.bots.createBot({ id: "b2", workspaceId: ws, slug: "other", name: "Other", isLeader: true })).toThrow(/UNIQUE/);
    expect(() => store.bots.createBot({ id: "b3", workspaceId: ws, slug: "leader", name: "Again" })).toThrow(/UNIQUE/);
  });

  it("summarizes final Home replies and open reports without marking them seen or counting asks twice", async () => {
    const { store, bots } = setup();
    const leader = bots.ensureLeaderBot();
    const base = { workspaceId: ws, conversationId: leader.homeConversationId!, backendKind: "codex" as const,
      backendSessionId: "native", turnId: "turn" };
    const repo = store.conversations;
    const input = { ...base, actorId: "bot-wake:" + leader.id, requestId: "wake" };
    repo.reserveSend({ ...input, requestHash: "hash" });
    repo.acceptedSend({ ...input, origin: "system", inputKey: "wake", text: "<bot_wake>secret</bot_wake>", mode: "start" });
    const output = (kind: "assistant" | "tool", phase: string, text: string) => repo.upsertOutput({
      ...base, generation: 0, mediaUrls: [], kind, phase, text, itemKey: text, sourceKey: text
    });
    output("assistant", "intermediate", "draft");
    output("tool", "final", "internal log");
    expect(bots.list()[0]).toMatchObject({ unreadCount: 0, lastActivity: null });
    output("assistant", "final", "**完了**\n[結果](nexus://thread/conv_one)");
    store.migrate("UPDATE conversation_turns SET status='completed'; UPDATE bots SET seen_at=datetime('now','-1 minute')");
    expect(bots.list()[0]).toMatchObject({ unreadCount: 1, lastActivity: { kind: "assistant", text: "完了 結果" } });
    await bots.resetBotHome(leader.id);
    expect(bots.list()[0]?.lastActivity?.text).toBe("完了 結果");
    store.bots.createNotice({ botId: leader.id, id: "a", kind: "ask", topicKey: "a", text: "OK?" });
    store.bots.createNotice({ botId: leader.id, id: "n", kind: "notify", topicKey: "n", text: "Report" });
    store.migrate("UPDATE bot_notices SET updated_at=datetime('now','-10 seconds') WHERE id='a'");
    const summary = bots.list()[0]!;
    expect(summary).toMatchObject({ pendingAskCount: 1, counts: { pendingAsks: 1 }, unreadCount: 2,
      lastActivity: { kind: "notify", text: "Report" } });
    expect(bots.list()[0]).toEqual(summary);
    bots.markSeen(leader.id);
    expect(bots.list()[0]).toMatchObject({ unreadCount: 0, pendingAskCount: 1, revision: summary.revision });
  });

  it("keeps one wake per source", () => {
    const { store, bots } = setup();
    const botId = bots.ensureLeaderBot().id;
    const first = store.bots.enqueueWake({ id: "w1", botId, reason: "check", sourceKey: "s" });
    expect(store.bots.enqueueWake({ id: "w2", botId, reason: "check", sourceKey: "s" })).toEqual(first);
    expect(store.bots.transitionWake({ id: "w1", from: "pending", to: "claimed" })).toBe(true);
    expect(store.bots.transitionWake({ id: "w1", from: "pending", to: "claimed" })).toBe(false);
  });

  it("resolves the Home cwd from the slug without loosening protected paths", async () => {
    const { contextHome, bots, conversations, forward } = setup();
    const leader = bots.ensureLeaderBot();
    const home = path.join(contextHome, "agents", "leader");
    expect(conversations.resolveConversationWorkTarget(leader.homeConversationId!)).toEqual({ projectId: null, workingDir: home });
    expect(isProtectedProjectPath(home)).toBe(true);
    expect(() => conversations.create({ cwd: home })).toThrow();

    await conversations.send({ conversationId: leader.homeConversationId!, message: "hello", actorId: "user",
      clientRequestId: "r1", origin: "human", inputKey: "r1" });
    const sent = forward.mock.calls[0]![0];
    expect(sent.overrides?.cwd).toBe(home);
    expect(sent.message).toContain("<bot_memory>");
    expect(sent.displayText).toBe("hello");
  });

  it("refuses a Home folder that is a symlink", () => {
    const { contextHome, bots, conversations } = setup();
    const leader = bots.ensureLeaderBot();
    const home = path.join(contextHome, "agents", "leader");
    fs.renameSync(home, home + "-moved");
    fs.symlinkSync(os.tmpdir(), home);
    expect(() => conversations.resolveConversationWorkTarget(leader.homeConversationId!)).toThrow();
  });

  it("caps MEMORY.md", async () => {
    const { bots } = setup();
    const leader = bots.ensureLeaderBot();
    await expect(bots.update(leader.id, { memoryMd: "x".repeat(BOT_MEMORY_MAX_BYTES + 1) })).rejects.toThrow("bot_file_too_large");
  });

  it("resets Home while keeping Bot state and moving schedules", async () => {
    const { store, bots, conversations } = setup();
    const leader = bots.ensureLeaderBot();
    const previous = leader.homeConversationId!;
    await bots.update(leader.id, { memoryMd: "remember" });
    store.addCronJob({ id: "bot-job", workspaceId: ws, name: "inbox", enabled: true,
      schedule: { kind: "every", everySec: 1800 },
      target: { kind: "bot", botId: leader.id }, message: "check inbox", deleteAfterRun: false,
      actionOptions: { kind: "agent" } });
    store.addCronJob({ id: "job", workspaceId: ws, name: "wake", enabled: true,
      schedule: { kind: "every", everySec: 900 },
      target: { kind: "conversation", conversationId: previous }, message: "wake", deleteAfterRun: false });
    expect(() => store.conversations.patchAttributes({ workspaceId: ws, conversationId: previous,
      expectedRevision: store.conversations.get(ws, previous)!.attrRevision, archived: true })).toThrow();

    const next = await bots.resetBotHome(leader.id);

    expect(next.conversationId).not.toBe(previous);
    expect(store.bots.getBot(ws, leader.id)?.homeConversationId).toBe(next.conversationId);
    expect(store.conversations.get(ws, previous)?.archivedAt).not.toBeNull();
    expect(bots.detail(leader.id)).toMatchObject({ memoryMd: "remember", automations: [{ id: "bot-job", name: "inbox" }] });
    expect(store.countCronJobsForConversation(ws, next.conversationId)).toBe(1);
    expect(conversations.resolveConversationWorkTarget(next.conversationId)?.workingDir).toContain("leader");
  });

  it("keeps showing the history of replaced Homes in the current one", async () => {
    const { store, bots } = setup();
    const repo = store.conversations;
    const leader = bots.ensureLeaderBot();
    const say = (conversationId: string, text: string) => {
      const base = { workspaceId: ws, conversationId, backendKind: "codex" as const, backendSessionId: "s-" + conversationId, turnId: "t-" + text };
      repo.reserveSend({ workspaceId: ws, conversationId, actorId: "operator", requestId: text, requestHash: text });
      repo.acceptedSend({ ...base, actorId: "operator", requestId: text, origin: "human", inputKey: text, text, mode: "start" });
      repo.upsertOutput({ ...base, generation: 0, mediaUrls: [], itemKey: "tool-" + text, kind: "tool", phase: "final", text: "log " + text, sourceKey: "tool-" + text });
      repo.upsertOutput({ ...base, generation: 0, mediaUrls: [], itemKey: "re-" + text, phase: "final", text: "re " + text, sourceKey: "re-" + text });
      store.migrate("UPDATE conversation_turns SET status='completed'");
    };
    const first = leader.homeConversationId!;
    say(first, "one");
    const second = (await bots.resetBotHome(leader.id)).conversationId;
    // A Home without messages of its own still opens on the earlier history.
    expect(repo.listTimeline(ws, second, { limit: 5 })?.blocks).toHaveLength(1);
    say(second, "two");
    const third = (await bots.resetBotHome(leader.id)).conversationId;
    say(third, "three");

    const latest = repo.listTimeline(ws, third, { limit: 1 })!;
    expect(latest).toMatchObject({ hasMoreOlder: true, hasMoreNewer: false });
    const older = repo.listTimeline(ws, third, { before: latest.blocks[0]!.id, limit: 5 })!;
    expect(older).toMatchObject({ hasMoreOlder: false, hasMoreNewer: true });
    const texts = [...older.blocks, ...latest.blocks].map(block => block.parts.flatMap(part => part.kind === "message" ? [part.message.text] : []));
    expect(texts).toEqual([["one", "re one"], ["two", "re two"], ["three", "re three"]]);
    expect(repo.listTimeline(ws, third, { after: older.blocks[0]!.id, limit: 5 })?.blocks).toHaveLength(2);
    expect(repo.listTimeline(ws, third, { from: older.blocks[0]!.id, limit: 1 })?.blocks).toHaveLength(3);

    const work = older.blocks[0]!.parts.find(part => part.kind === "work")!;
    if (work.kind !== "work") throw new Error("missing work group");
    expect(repo.listTimelineWork(ws, third, { first: work.firstId, last: work.lastId, limit: 5 })?.messages[0]?.text).toBe("log one");
    const match = repo.searchMessages(ws, third, "re one", 5)[0]!;
    expect(repo.listTimeline(ws, third, { around: match.messageId, limit: 1 })?.blocks[0]?.id).toBe(older.blocks[0]!.id);
    expect(repo.findInputMessageId(ws, third, latest.blocks[0]!.id)).toBe(older.blocks[1]!.id);

    // A replaced Home opened by itself stays one Thread.
    expect(repo.listTimeline(ws, second, { limit: 5 })?.blocks).toHaveLength(1);
    expect(repo.listMessages(ws, third, 10)).toHaveLength(3);
  });

  it("carries over what a person said even when automated wakes came later", async () => {
    const { store, bots } = setup();
    const repo = store.conversations;
    const leader = bots.ensureLeaderBot();
    const say = (conversationId: string, actorId: string, text: string) => {
      const base = { workspaceId: ws, conversationId, backendKind: "codex" as const, backendSessionId: "s-" + conversationId, turnId: "t-" + text };
      repo.reserveSend({ workspaceId: ws, conversationId, actorId, requestId: text, requestHash: text });
      repo.acceptedSend({ ...base, actorId, requestId: text, origin: actorId === "operator" ? "human" : "system", inputKey: JSON.stringify([actorId, text]), text, mode: "start" });
      for (let i = 0; i < 20; i++) repo.upsertOutput({ ...base, generation: 0, mediaUrls: [], itemKey: `tool-${i}-${text}`, kind: "tool", phase: "final", text: "log", sourceKey: `tool-${i}-${text}` });
      repo.upsertOutput({ ...base, generation: 0, mediaUrls: [], itemKey: "re-" + text, phase: "final", text: "re " + text, sourceKey: "re-" + text });
      store.migrate("UPDATE conversation_turns SET status='completed'");
    };
    const home = leader.homeConversationId!;
    say(home, "operator", "topic " + "x".repeat(1200));
    for (let i = 1; i <= 8; i++) say(home, "bot-wake:" + leader.id, "wake " + i);

    const excerpts = async () => (await bots.resetBotHome(leader.id), store.bots.getBot(ws, leader.id)!.homeSeed!.excerpts);
    const first = await excerpts();
    expect(first.map(item => [item.role, item.text.slice(0, 9)])).toEqual([
      ["user", "topic xxx"], ["assistant", "re topic "], ["assistant", "re wake 7"], ["assistant", "re wake 8"]]);
    expect(first[0]!.text).toHaveLength(1001);
    expect(first[0]!.at).toMatch(/^\d{4}-\d\d-\d\dT[\d:]+Z$/);
    // The next reset still reaches the earlier Home, even without a message in between.
    expect(await excerpts()).toEqual(first);
    expect(repo.searchMessages(ws, store.bots.getBot(ws, leader.id)!.homeConversationId!, "wake 8", 5, false).map(match => match.snippet)).toEqual(["re wake 8"]);
  });

  it("rejects reset while the Home has unfinished work", async () => {
    const { store, bots } = setup();
    const leader = bots.ensureLeaderBot();
    store.migrate(`INSERT INTO conversation_turns(workspace_id,conversation_id,generation,backend_kind,backend_session_id,turn_id,status)
      VALUES ('default','${leader.homeConversationId}',0,'codex','thread','turn','running')`);
    await expect(bots.resetBotHome(leader.id)).rejects.toThrow("conversation_has_pending_work");
    expect(store.bots.getBot(ws, leader.id)?.homeConversationId).toBe(leader.homeConversationId);
    expect(store.conversations.list(ws, 10)).toHaveLength(1);
  });

  it("targets the durable Bot ID in cloud notifications and exposes archived Home IDs in list()", async () => {
    const { store, bots } = setup();
    const leader = bots.ensureLeaderBot();
    const firstHome = leader.homeConversationId!;

    // Without Cloud enrollment, notice creation does not enqueue push notifications.
    expect(store.bots.createNotice({ id: "notice_offline", botId: leader.id, kind: "notify", topicKey: "t:0", text: "offline" }).pushed).toBe(false);

    // With Cloud enrollment + context opt-in, target_id is the stable Bot ID and thread_name is the Bot name.
    store.cloudOutbox.configure("scope-1");
    store.cloudOutbox.setContext("scope-1", true);
    expect(store.bots.createNotice({ id: "notice_1", botId: leader.id, kind: "notify", topicKey: "t:1", text: "report" }).pushed).toBe(true);
    expect(store.bots.createNotice({ id: "ask_1", botId: leader.id, kind: "ask", topicKey: "t:2", text: "confirm?" }).pushed).toBe(true);

    const drained: Array<{ eventType: string; targetId: string; threadName: string | null }> = [];
    for (let ev = store.cloudOutbox.next("scope-1", Date.now()); ev; ev = store.cloudOutbox.next("scope-1", Date.now())) {
      drained.push({ eventType: ev.eventType, targetId: ev.targetId, threadName: ev.threadName });
      store.cloudOutbox.remove("scope-1", ev.seq);
    }
    expect(drained).toEqual([
      { eventType: "turn.completed", targetId: leader.id, threadName: leader.name },
      { eventType: "question.requested", targetId: leader.id, threadName: leader.name }
    ]);

    // When context opt-in is off, thread_name is omitted.
    store.cloudOutbox.setContext("scope-1", false);
    store.bots.createNotice({ id: "notice_2", botId: leader.id, kind: "notify", topicKey: "t:3", text: "quiet" });
    const noContext = store.cloudOutbox.next("scope-1", Date.now());
    expect(noContext).toMatchObject({ eventType: "turn.completed", targetId: leader.id, threadName: null });

    // Create a work thread and archive it; it must never appear in previousHomeConversationIds.
    const work = store.conversations.createThread({
      workspaceId: ws, conversationId: "conv_work_1", origin: "system", title: "Work",
      bot: { id: leader.id, role: "work" }
    });
    store.conversations.patchAttributes({ workspaceId: ws, conversationId: work.conversationId, expectedRevision: work.attrRevision, archived: true });

    expect(bots.list()[0]?.previousHomeConversationIds).toEqual([]);
    const secondHome = (await bots.resetBotHome(leader.id)).conversationId;
    const thirdHome = (await bots.resetBotHome(leader.id)).conversationId;
    const listed = bots.list().find(item => item.id === leader.id)!;
    expect(listed.homeConversationId).toBe(thirdHome);
    expect(listed.previousHomeConversationIds).toEqual([secondHome, firstHome]);
  });
});
