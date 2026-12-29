import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { createTestApp } from "../../helpers/createTestApp.js";

it("runs the local CLI against an isolated Host with device-only approval, delivery and reply", async () => {
  let turn = 0;
  const messages: string[] = [];
  const ctx = createTestApp({ backend: {
    sendUserMessage: async input => {
      messages.push(input.message);
      return { threadId: "native-" + input.conversationId, turnId: "turn-" + ++turn };
    },
    getThreadRunState: async () => ({ running: false }),
    resumeConversation: async input => ({ threadId: "native-" + input.conversationId })
  } });
  const { app, store } = ctx;
  const host = { authorization: "Bearer test-token" };
  const post = (url: string, payload: object, headers = host) => app.inject({ method: "POST", url, payload, headers });
  const base = "/api/bots/messaging";
  try {
    const root = ctx.env.NEXUS_HOME;
    const url = await app.listen({ host: "127.0.0.1", port: 0 });
    const cli = async (home: string, ...args: string[]) => {
      const { stdout, stderr } = await promisify(execFile)(resolve("bin/nexus"), ["bot", ...args], {
        cwd: root, timeout: 10_000,
        env: { HOME: root, NEXUS_HOME: root, PATH: process.env.PATH, NEXUS_CONVERSATION_ID: home,
          GATEWAY_PORT: new URL(url).port, GATEWAY_AUTH_TOKEN: "test-token" }
      });
      if (args[0] === "send" || args[0] === "reply") expect(JSON.parse(stderr).requestId).toBeTruthy();
      return JSON.parse(stdout);
    };
    const pair = await post("/api/devices/pairing", { origin: "https://messaging.test" });
    const paired = (await app.inject({ method: "POST", url: "/api/devices/pair", payload: {
      serverId: pair.json().serverId, code: pair.json().code, deviceName: "Fixture", platform: "android"
    } })).json();
    const device = { authorization: "Bearer " + paired.token };
    const list = (headers = host) => app.inject({ url: base + "/routes", headers });
    expect((await list()).statusCode).toBe(403);
    vi.stubEnv("NEXUS_BOT_MESSAGING_OPERATOR_DEVICE_IDS", "");
    expect((await list(device)).statusCode).toBe(403);
    vi.stubEnv("NEXUS_BOT_MESSAGING_OPERATOR_DEVICE_IDS", paired.deviceId);
    expect((await list(device)).json()).toMatchObject({ revision: 0, routes: [] });
    const leader = (await app.inject({ url: "/api/bots", headers: host })).json().bots[0];
    const create = async (slug: string) => (await post("/api/bots/agent/create", {
      conversationId: leader.homeConversationId, requestId: slug, slug, name: slug
    })).json().bot.homeConversationId as string;
    const a = await create("alpha"), b = await create("beta"), c = await create("gamma");
    const envelope = { conversationId: a, to: "beta", text: "hello", requestId: "r" };
    const send = "/api/bots/agent/send";
    expect((await post(send, envelope, device)).statusCode).toBe(403);
    expect((await post(send, envelope)).statusCode).toBe(403);
    for (const key of ["hop", "fromBotId", "correlationId", "updatedBy", "authorized"]) {
      expect((await post(send, { ...envelope, [key]: "forged" })).statusCode).toBe(400);
    }
    const start = await post("/api/conversations/" + a + "/messages", { text: "propose a route", clientRequestId: "start" }, device);
    expect(start.statusCode, start.body).toBe(202);
    expect((await post(send, envelope)).json().error).toBe("bot_message_not_allowed");
    const draft = await cli(a, "routes", "allow", "--from", "alpha", "--to", "beta", "--allow-reply",
      "--kinds", "info,question", "--expected-revision", "0");
    const approve = base + "/proposals/" + draft.proposalId + "/approve";
    const confirmation = { requestId: "approve", expectedRevision: 0 };
    expect((await post(approve, confirmation)).statusCode).toBe(403);
    expect((await post(approve, confirmation, device)).json().revision).toBe(1);
    const listed = await cli(a, "routes", "list");
    expect(listed.updatedBy).toEqual({ type: "bot", botId: listed.routes[0].from });
    expect(JSON.stringify(listed)).not.toContain(paired.deviceId);
    const stale = await app.inject({ method: "PUT", url: base + "/routes", headers: device,
      payload: { action: "replace", expectedRevision: 0, requestId: "stale", routes: [] } });
    expect(stale.statusCode).toBe(409);
    const result = await cli(a, "send", "--to", "beta", "--kind", "question", "--subject", "Check", "--message", "hello", "--request-id", "r");
    expect(result.state).toBe("queued");
    expect((await post(send, envelope)).statusCode).toBe(409);
    await vi.waitFor(() => expect(messages.at(-1)).toContain('"trust":"peer_bot"'), { timeout: 7000 });
    expect((await post("/api/bots/agent/message-status", { conversationId: c, messageId: result.messageId })).statusCode).toBe(404);
    expect((await cli(b, "message-status", "--id", result.messageId)).state).toBe("delivered");
    const reply = await cli(b, "reply", "--to-message", result.messageId, "--message", "done");
    expect(reply.correlationId).toBe(result.messageId);
    store.conversations.markTurn({ workspaceId: "default", backendKind: "codex", backendSessionId: "native-" + a,
      turnId: start.json().turnId, status: "completed" });
    await vi.waitFor(() => expect(messages.at(-1)).toContain(reply.messageId), { timeout: 7000 });
    expect((await cli(a, "message-status", "--id", result.messageId)).state).toBe("replied");
    const history = (await app.inject({ url: base + "/changes", headers: device })).json();
    expect(history.changes).toHaveLength(1);
    expect(JSON.stringify(history)).not.toContain("hello");
    const undo = await post(base + "/changes/" + history.changes[0].changeId + "/revert",
      { requestId: "undo", expectedRevision: 1 }, device);
    expect(undo.json()).toMatchObject({ revision: 2, routes: [] });
  } finally {
    vi.unstubAllEnvs();
    await ctx.close();
  }
}, 40_000);
