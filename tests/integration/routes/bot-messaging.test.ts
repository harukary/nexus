import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { createTestApp } from "../../helpers/createTestApp.js";

it("delivers peer messages and single replies via local CLI without route setup and removes route endpoints", async () => {
  let turn = 0;
  const messages: string[] = [];
  const ctx = createTestApp({ backend: {
    sendUserMessage: async input => {
      // Real adapters (Codex/Claude/OpenCode/Antigravity) re-invoke beforeDispatch right before sending.
      input.beforeDispatch?.();
      messages.push(input.message);
      return { threadId: "native-" + input.conversationId, turnId: "turn-" + ++turn };
    },
    getThreadRunState: async () => ({ running: false }),
    resumeConversation: async input => ({ threadId: "native-" + input.conversationId })
  } });
  const { app, store } = ctx;
  const host = { authorization: "Bearer test-token" };
  const post = (url: string, payload: object, headers = host) => app.inject({ method: "POST", url, payload, headers });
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

    // Removed route endpoints return 404 (treated as unsupported by older paired clients).
    expect((await app.inject({ url: "/api/bots/messaging/routes", headers: host })).statusCode).toBe(404);
    expect((await app.inject({ url: "/api/bots/messaging/changes", headers: host })).statusCode).toBe(404);
    expect((await app.inject({ url: "/api/bots/messaging/routes", headers: device })).statusCode).toBe(404);
    expect((await post("/api/bots/agent/routes/list", { conversationId: "x" })).statusCode).toBe(404);
    expect((await post("/api/bots/agent/routes/update", { conversationId: "x" })).statusCode).toBe(404);

    const leader = (await app.inject({ url: "/api/bots", headers: host })).json().bots[0];
    const create = async (slug: string) => (await post("/api/bots/agent/create", {
      conversationId: leader.homeConversationId, requestId: slug, slug, name: slug
    })).json().bot.homeConversationId as string;
    const a = await create("alpha"), b = await create("beta"), c = await create("gamma");
    const envelope = { conversationId: a, to: "beta", text: "hello", requestId: "r" };
    const send = "/api/bots/agent/send";

    // Paired mobile devices cannot call Host-only agent messaging endpoints; forged fields are rejected.
    expect((await post(send, envelope, device)).statusCode).toBe(403);
    expect((await post(send, envelope)).statusCode).toBe(403); // No live accepted Home start turn yet.
    for (const key of ["hop", "fromBotId", "correlationId", "updatedBy", "authorized"]) {
      expect((await post(send, { ...envelope, [key]: "forged" })).statusCode).toBe(400);
    }

    // `nexus bot routes` subcommand is rejected by the CLI.
    await expect(cli(a, "routes", "list")).rejects.toThrow();

    // Start a live operator turn on alpha's Home; alpha can immediately send to beta without route registration.
    const start = await post("/api/conversations/" + a + "/messages", { text: "check with beta", clientRequestId: "start" }, device);
    expect(start.statusCode, start.body).toBe(202);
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
  } finally {
    vi.unstubAllEnvs();
    await ctx.close();
  }
}, 40_000);
