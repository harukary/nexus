import { afterEach, describe, expect, it } from "vitest";
import { CronRuntime } from "../../../src/runtime/cron-runtime.js";
import { createTestApp, type TestAppContext } from "../../helpers/createTestApp.js";

const ws = "default";
const auth = { authorization: "Bearer test-token" };

describe("Bot work Threads route", () => {
  const contexts: TestAppContext[] = [];
  afterEach(async () => { while (contexts.length) await contexts.pop()!.close(); });

  async function setup(cronEnabled: boolean) {
    let cron!: CronRuntime;
    const ctx = createTestApp({ createCronRuntime: deps => {
      cron = new CronRuntime({ ...deps, enabled: cronEnabled, workspaceId: ws,
        sendConversationMessage: async () => { throw new Error("unexpected_send"); } });
      return cron;
    } });
    contexts.push(ctx);
    const get = (url: string, headers: Record<string, string> = auth) => ctx.app.inject({ method: "GET", url, headers });
    const botId = (await get("/api/bots")).json().bots[0].id as string;
    let serial = 0;
    const thread = (title: string, owner = botId) => ctx.store.conversations.createThread({
      workspaceId: ws, conversationId: "conv_work_" + ++serial, origin: "system", title, bot: { id: owner, role: "work" }
    }).conversationId;
    return { ctx, cron, get, botId, thread };
  }

  it("classifies the Bot's own work Threads in Thread list order without message or Bot file text", async () => {
    const h = await setup(true);
    const { store } = h.ctx;
    const turn = (id: string, status: "running" | "completed" | "failed" | "unknown") => {
      const session = { workspaceId: ws, backendKind: "codex" as const, backendSessionId: "native-" + id };
      store.conversations.reserveSend({ workspaceId: ws, conversationId: id, actorId: "fixture", requestId: id, requestHash: id });
      store.conversations.acceptedSend({ ...session, workspaceId: ws, conversationId: id, actorId: "fixture", requestId: id,
        origin: "human", inputKey: id, text: "MESSAGE-SENTINEL", turnId: "turn-" + id, mode: "start" });
      if (status !== "running") store.conversations.markTurn({ ...session, turnId: "turn-" + id, status });
    };
    const done = h.thread("done"), running = h.thread("running"), failed = h.thread("failed"),
      approval = h.thread("approval"), question = h.thread("question"), idle = h.thread(""),
      unknown = h.thread("unknown");
    turn(unknown, "unknown");
    turn(done, "completed");
    turn(running, "running");
    const summary = (await h.get("/api/bots")).json().bots[0];
    expect(summary).toMatchObject({ id: h.botId, running: true, pendingAskCount: 0, unreadCount: 0,
      seenAt: expect.any(String), lastActivity: null });
    expect(JSON.stringify(summary)).not.toContain("MESSAGE-SENTINEL");
    turn(failed, "failed");
    turn(approval, "running");
    turn(question, "completed");
    turn(idle, "completed");
    store.addPendingApproval({ workspaceId: ws, backendKind: "codex", requestKey: "a1", method: "command",
      threadId: "native-" + approval, turnId: "turn-" + approval, payloadJson: "{}" });
    store.conversations.ensureQuestion({ workspaceId: ws, conversationId: question, requestId: "q1",
      backendKind: "codex", backendSessionId: "native-" + question });

    const other = store.bots.createBot({ id: "bot_other", workspaceId: ws, slug: "other", name: "Other" });
    h.thread("someone else's", other.id);
    h.cron.createJob({ name: "Patrol", enabled: true, schedule: { kind: "every", everySec: 3600 }, deleteAfterRun: false,
      target: { kind: "bot", botId: h.botId }, message: "PROMPT-SENTINEL", actionOptions: { kind: "agent" } });
    const patched = await h.ctx.app.inject({ method: "PATCH", url: "/api/bots/" + h.botId, headers: auth,
      payload: { agentsMd: "AGENTS-SENTINEL", memoryMd: "MEMORY-SENTINEL" } });
    expect(patched.statusCode, patched.body).toBe(200);

    const response = await h.get(`/api/bots/${h.botId}/work-threads`);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.body).not.toContain("SENTINEL");
    const { threads } = response.json() as { threads: Array<{ conversationId: string; state: string; title: string | null }> };
    const detail = (await h.get("/api/bots/" + h.botId)).json();
    expect(threads.map(row => row.conversationId)).toEqual(detail.workThreads.map((row: { conversationId: string }) => row.conversationId));
    expect(Object.fromEntries(threads.map(row => [row.conversationId, row.state]))).toEqual({
      [done]: "done", [running]: "running", [failed]: "failed",
      [approval]: "attention", [question]: "attention", [idle]: "done",
      [unknown]: "unknown"
    });
    expect(threads.find(row => row.conversationId === idle)!.title).toBeNull();
    expect(Object.keys(threads[0]!).sort()).toEqual(["conversationId", "projectName", "state", "title", "updatedAt"]);
    expect(detail.cronEnabled).toBe(true);
  });

  it("returns at most 200 rows", async () => {
    const h = await setup(false);
    for (let i = 0; i < 201; i++) h.thread("t" + i);
    expect((await h.get(`/api/bots/${h.botId}/work-threads`)).json().threads).toHaveLength(200);
    expect((await h.get("/api/bots/" + h.botId)).json().cronEnabled).toBe(false);
  });

  it("requires authentication, admits a paired device and hides unknown or deleted Bots", async () => {
    const h = await setup(true);
    const url = `/api/bots/${h.botId}/work-threads`;
    expect((await h.get(url, {})).statusCode).toBe(401);
    const pairing = await h.ctx.app.inject({ method: "POST", url: "/api/devices/pairing", headers: auth,
      payload: { origin: "https://bot-threads.test" } });
    const paired = await h.ctx.app.inject({ method: "POST", url: "/api/devices/pair", payload: {
      serverId: pairing.json().serverId, code: pairing.json().code, deviceName: "Bot fixture", platform: "android" } });
    expect((await h.get(url, { authorization: "Bearer " + paired.json().token })).statusCode).toBe(200);
    const gone = h.ctx.store.bots.createBot({ id: "bot_gone", workspaceId: ws, slug: "gone", name: "Gone" });
    h.ctx.store.bots.updateBot({ workspaceId: ws, id: gone.id, status: "deleted" });
    for (const id of ["missing", gone.id]) {
      const response = await h.get(`/api/bots/${id}/work-threads`);
      expect([response.statusCode, response.json().error]).toEqual([404, "bot_not_found"]);
    }
  });
});
