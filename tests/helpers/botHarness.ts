import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { vi } from "vitest";
import { BotAgentService } from "../../src/bots/agent-service.js";
import { BotService } from "../../src/bots/service.js";
import { BotWakeRuntime } from "../../src/bots/wake-runtime.js";
import { ConversationService, type ForwardMessage } from "../../src/conversations/service.js";
import { createTestStore } from "./createTestStore.js";

export const ws = "default";

/** Bot services over a real store, with a fake native backend. */
export function createBotHarness() {
  const store = createTestStore();
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-bot-harness-")));
  const contextHome = path.join(root, ".nexus");
  const projectRoot = path.join(root, "project");
  fs.mkdirSync(contextHome);
  fs.mkdirSync(projectRoot);
  store.createProject({ workspaceId: ws, id: "p", name: "Project", primaryRoot: projectRoot });

  let turns = 0;
  const forward = vi.fn<ForwardMessage>(async input => {
    input.beforeDispatch?.();
    return { threadId: "native-" + input.conversationId, turnId: `turn-${++turns}`, mode: "start", backend: "codex" };
  });
  const conversations = new ConversationService({ store, workspaceId: ws, contextHome, forward, resolveBackend: () => "codex" });
  const interruptTurn = vi.fn(async () => undefined);
  const cancelTask = vi.fn();
  const bots = new BotService({
    store, workspaceId: ws, contextHome, conversations,
    work: {
      agent: {
        listModels: async () => ({ data: [], nextCursor: null }),
        getActiveTurn: async ({ threadId }: { threadId: string }) => {
          const [turnId] = store.bots.runningTurnIds(ws, threadId.slice("native-".length));
          return turnId ? { turnId } : null;
        },
        interruptTurn,
        waitUntilThreadIdle: async () => undefined
      },
      pauseQueue: () => undefined,
      cancelTask
    }
  });
  const agent = new BotAgentService({ store, workspaceId: ws, bots, conversations, contextHome });
  const createRuntime = () => new BotWakeRuntime({ store, workspaceId: ws, conversations,
    beforeWake: botId => bots.autoResetHome(botId) });
  const runtime = createRuntime();

  const complete = (conversationId: string, status: "completed" | "failed" | "interrupted" = "completed") => {
    for (const turnId of store.bots.runningTurnIds(ws, conversationId)) {
      store.conversations.markTurn({ workspaceId: ws, backendKind: "codex", backendSessionId: "native-" + conversationId, turnId, status });
    }
  };
  const send = (conversationId: string, requestId: string, actorId = "authenticated_operator") =>
    conversations.send({ conversationId, message: requestId, actorId, clientRequestId: requestId, origin: "human", inputKey: requestId });
  let sequence = 0;
  /** Assistant output in the Thread's running turn. */
  const reply = (conversationId: string, text: string, phase = "final") => {
    const [turnId] = store.bots.runningTurnIds(ws, conversationId);
    const key = `reply-${++sequence}`;
    return store.conversations.upsertOutput({ workspaceId: ws, conversationId,
      generation: store.conversations.get(ws, conversationId)!.generation, backendKind: "codex",
      backendSessionId: "native-" + conversationId, turnId: turnId!, kind: "assistant", phase, text, mediaUrls: [],
      itemKey: key, sourceKey: key })!;
  };
  /** Starts a wake turn in the Bot's Home without a queued wake; returns the Home. */
  const wake = async (botId: string) => {
    const home = store.bots.getBot(ws, botId)!.homeConversationId!;
    const key = `wake-${++sequence}`;
    await conversations.send({ conversationId: home, message: "<bot_wake>", actorId: "bot-wake:" + botId,
      clientRequestId: key, origin: "system", inputKey: key });
    return home;
  };
  const createBot = (slug: string) => bots.createBot({ slug, name: slug, projectIds: ["p"], requestId: "create-" + slug });
  const close = () => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  };
  return { store, contextHome, forward, conversations, bots, agent, runtime, createRuntime, complete, send, reply, wake, createBot,
    interruptTurn, cancelTask, close };
}
