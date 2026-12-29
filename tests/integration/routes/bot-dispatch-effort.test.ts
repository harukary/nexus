import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error Untyped CLI module.
import { buildBotRequest } from "../../../scripts/cli/ops/bot-tool.mjs";
import type { AgentBackendPort } from "../../../src/backends/port.js";
import { createTestApp, type TestAppContext } from "../../helpers/createTestApp.js";

const auth = { authorization: "Bearer test-token" };
const ws = "default";
const model = "gpt-6.3-astra";
const args = ["dispatch", "--project-id", "p", "--title", "Review", "--prompt", "check",
  "--backend", "codex", "--model", model, "--request-id", "new"];
const contexts: TestAppContext[] = [];
afterEach(async () => { while (contexts.length) await contexts.pop()!.close(); });

async function setup() {
  let turn = 0;
  const send = vi.fn<AgentBackendPort["sendUserMessage"]>(async input =>
    ({ threadId: "native-" + input.conversationId, turnId: "turn-" + ++turn }));
  const listModels = vi.fn<AgentBackendPort["listModels"]>(async () => ({
    data: [{ id: model, model, displayName: model, description: "", isDefault: true,
      supportedReasoningEfforts: ["high", "ultra"].map(reasoningEffort => ({ reasoningEffort, description: "" })) }],
    nextCursor: null
  }));
  const ctx = createTestApp({ backend: { sendUserMessage: send, listModels,
    getThreadRunState: async () => ({ running: false }),
    resumeConversation: async input => ({ threadId: "native-" + input.conversationId }) } });
  contexts.push(ctx);
  const { store, app } = ctx;
  store.createProject({ workspaceId: ws, id: "p", name: "Test", primaryRoot: ctx.env.CODEX_WORKSPACE_PATH });
  const leader = (await app.inject({ url: "/api/bots", headers: auth })).json().bots[0];
  const post = (url: string, payload: object) => app.inject({ url, method: "POST", headers: auth, payload });
  const created = await post("/api/bots/agent/create", { conversationId: leader.homeConversationId,
    requestId: "create", name: "Reviewer", slug: "reviewer", projectIds: ["p"] });
  expect(created.statusCode, created.body).toBe(200);
  const owner = created.json().bot;
  const home: string = owner.homeConversationId;
  const dispatch = (argv: string[], extra = {}) => {
    const { endpoint, body } = buildBotRequest(argv);
    return post(endpoint, { ...body, conversationId: home, ...extra });
  };
  let origin: string | undefined;
  async function cli(argv: string[]) {
    origin ??= await app.listen({host:"127.0.0.1",port:0});
    const root = ctx.env.NEXUS_HOME;
    const { stdout } = await promisify(execFile)(resolve("bin/nexus"), ["bot", ...argv], {
      cwd: root, timeout: 10_000,
      env: { HOME: root, NEXUS_HOME: root, PATH: process.env.PATH, NEXUS_CONVERSATION_ID: home,
        GATEWAY_PORT: new URL(origin).port, GATEWAY_AUTH_TOKEN:"test-token" }
    });
    return JSON.parse(stdout);
  }
  return { store, owner, home, leader, dispatch, send, listModels, post, cli };
}

describe("Work Thread reasoning effort", () => {
  it("persists the CLI choice before the first turn, wakes its Home once and reuses the settings", async () => {
    const h = await setup();
    const repo = h.store.conversations;
    const before = repo.getAiOverride(ws, h.home);
    const argv = [...args, "--reasoning-effort", "ultra"];
    const first = await h.dispatch(argv);
    expect(first.statusCode, first.body).toBe(200);
    const { threadId, turnId } = first.json();
    expect(first.json().status).toBe("accepted");
    expect(repo.get(ws, threadId)).toMatchObject({ botRole: "work", botId: h.owner.id });
    const saved = repo.getAiOverride(ws, threadId);
    expect(saved).toMatchObject({ backendKind: "codex", model, reasoningEffort: "ultra" });
    const expected = { conversationId: threadId, backend: "codex", overrides: { model, reasoningEffort: "ultra" } };
    expect(h.send.mock.calls[0]![0]).toMatchObject(expected);
    const backendSessionId = "native-" + threadId;
    expect(repo.findTurn(ws, "codex", backendSessionId, turnId)).toMatchObject({ requestedModel: model, requestedEffort: "ultra" });
    h.listModels.mockRejectedValue(new Error("catalog offline"));
    expect((await h.dispatch(argv)).json()).toMatchObject({ threadId, turnId });
    expect((await h.dispatch(args)).statusCode).toBe(409);
    expect((await h.dispatch(argv, { reasoningEffort: "high" })).statusCode).toBe(409);
    expect(h.send).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 2; ++i) {
      repo.markTurn({ workspaceId: ws, backendKind: "codex", backendSessionId, turnId, status: "completed" });
      await h.post("/api/bots/" + h.owner.id + "/resume", {});
    }
    await vi.waitFor(() => expect(h.store.bots.listWakes(h.owner.id)).toMatchObject([
      { reason: "turn_completed", state: "accepted" }
    ]));
    expect(h.store.bots.listWakes(h.leader.id)).toHaveLength(0);
    expect(h.send.mock.calls[1]![0]).toMatchObject({ conversationId: h.home, origin: "system",
      message: expect.stringContaining("nexus://thread/" + threadId) });
    const reuse = ["dispatch", "--thread-id", threadId, "--prompt", "continue"];
    expect(() => buildBotRequest([...reuse, "--reasoning-effort", "high"])).toThrow("--thread-id");
    expect((await h.dispatch(reuse, { reasoningEffort: "high" })).statusCode).toBe(400);
    const next = await h.dispatch(reuse);
    expect(next.statusCode, next.body).toBe(200);
    expect(h.send).toHaveBeenCalledTimes(3);
    expect(h.send.mock.calls[2]![0]).toMatchObject(expected);
    expect(repo.getAiOverride(ws, threadId)).toEqual(saved);
    expect(repo.getAiOverride(ws, h.home)).toEqual(before);
  });

  it("runs the actual CLI against only the loopback fixture and lists supported strengths", async () => {
    const h = await setup();
    const catalog = await h.cli(["models", "--backend", "codex"]);
    expect(catalog.models).toContainEqual(expect.objectContaining({model,reasoningEfforts:["high","ultra"]}));
    const result = await h.cli([...args, "--reasoning-effort", "ultra"]);
    expect(result.status).toBe("accepted");
    expect(h.store.conversations.get(ws, result.threadId)).toMatchObject({ botId:h.owner.id, botRole:"work" });
    expect(h.send.mock.calls[0]![0].overrides).toMatchObject({model,reasoningEffort:"ultra"});
  }, 20_000);

  it("rechecks admission after catalog I/O and coalesces competing receipts", async () => {
    const h = await setup();
    const argv = [...args, "--reasoning-effort", "ultra"];
    const catalog = h.listModels.getMockImplementation()!;
    let release!: () => void;
    const delayed = new Promise<void>(resolve => { release = resolve; });
    h.listModels.mockImplementationOnce(async input => { await delayed; return catalog(input); });
    const first = Promise.resolve(h.dispatch(argv));
    await vi.waitFor(() => expect(h.listModels).toHaveBeenCalled());
    const retry = await h.dispatch(argv);
    release();
    const replay = await first;
    expect(retry.statusCode).toBe(200);
    expect(replay.json()).toEqual(retry.json());
    expect(h.store.bots.listWorkThreads(ws, h.owner.id)).toHaveLength(1);
    expect(h.send).toHaveBeenCalledTimes(1);

    h.listModels.mockImplementationOnce(async input => {
      expect((await h.post("/api/bots/" + h.owner.id + "/pause", {})).statusCode).toBe(200);
      return catalog(input);
    });
    const paused = await h.dispatch(argv, { requestId:"paused" });
    expect(paused.statusCode).toBe(409);
    expect(paused.json()).toMatchObject({error:"bot_paused"});
    expect(h.store.bots.listWorkThreads(ws, h.owner.id)).toHaveLength(1);
    expect(h.send).toHaveBeenCalledTimes(1);
  });

  it("rejects invalid or unlisted effort and unavailable catalogs without creating work", async () => {
    const h = await setup();
    expect(() => buildBotRequest([...args, "--reasoning-effort", " "])).toThrow("--reasoning-effort");
    expect((await h.dispatch(args, { reasoningEffort: "extreme" })).statusCode).toBe(400);
    expect((await h.dispatch([...args, "--reasoning-effort", "low"])).json()).toEqual({ error: "invalid_reasoning_effort" });
    expect((await h.dispatch(args, { model: "missing", reasoningEffort: "high" })).json()).toEqual({ error: "invalid_ai_model" });
    h.listModels.mockRejectedValue(new Error("offline"));
    expect((await h.dispatch([...args, "--reasoning-effort", "ultra"])).statusCode).toBe(503);
    expect(h.store.bots.listWorkThreads(ws, h.owner.id)).toHaveLength(0);
    expect(h.send).not.toHaveBeenCalled();
    expect(buildBotRequest(args).body).not.toHaveProperty("reasoningEffort");
    const legacy = await h.dispatch(args);
    expect(legacy.statusCode, legacy.body).toBe(200);
    expect(h.store.conversations.getAiOverride(ws, legacy.json().threadId).reasoningEffort).toBeNull();
    expect(h.send.mock.calls[0]![0].overrides).not.toHaveProperty("reasoningEffort");
  });
});
