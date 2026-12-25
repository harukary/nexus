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
    store.bots.upsertCheck({ id: "c1", botId: leader.id, name: "inbox" });
    store.addCronJob({ id: "job", workspaceId: ws, name: "wake", enabled: true,
      schedule: { kind: "every", everySec: 900 },
      target: { kind: "conversation", conversationId: previous }, message: "wake", deleteAfterRun: false });
    expect(() => store.conversations.patchAttributes({ workspaceId: ws, conversationId: previous,
      expectedRevision: store.conversations.get(ws, previous)!.attrRevision, archived: true })).toThrow();

    const next = await bots.resetBotHome(leader.id);

    expect(next.conversationId).not.toBe(previous);
    expect(store.bots.getBot(ws, leader.id)?.homeConversationId).toBe(next.conversationId);
    expect(store.conversations.get(ws, previous)?.archivedAt).not.toBeNull();
    expect(bots.detail(leader.id)).toMatchObject({ memoryMd: "remember", checks: [{ id: "c1" }] });
    expect(store.countCronJobsForConversation(ws, next.conversationId)).toBe(1);
    expect(conversations.resolveConversationWorkTarget(next.conversationId)?.workingDir).toContain("leader");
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
});
