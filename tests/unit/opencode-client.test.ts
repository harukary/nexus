import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { ApprovalRequestEvent, QuestionRequestEvent } from "../../src/backends/appserver/client.js";
import { OpencodeClient } from "../../src/backends/opencode/client.js";

type RecordedRequest = {
  method: string;
  path: string;
  body: string;
};

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      data += chunk;
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

function json(res: ServerResponse, payload: unknown, statusCode = 200): void {
  res.statusCode = statusCode;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(payload));
}

describe("OpencodeClient", () => {
  const servers: Array<ReturnType<typeof createServer>> = [];

  it("does not emit late SSE or HTTP completion events after close", async () => {
    const streamEvents: Array<{ method: string; payloadJson: string }> = [];
    const lifecycleEvents: string[] = [];
    const client = new OpencodeClient({
      command: "unused",
      args: [],
      cwd: "/tmp",
      env: {},
      resolveSessionBinding: () => null,
      resolveSessionDirectory: () => null,
      rememberSessionBinding: () => {},
      forgetSessionBinding: () => {},
      onStreamEvent: (event) => streamEvents.push(event),
      onLifecycleEvent: (event) => lifecycleEvents.push(event.eventType)
    });
    (client as any).sessionState.set("late-session", {
      workspaceId: "default",
      conversationId: "late-conversation",
      activeTurnId: "late-turn"
    });
    let resolveMessages!: (messages: unknown) => void;
    (client as any).request = () => new Promise((resolve) => { resolveMessages = resolve; });
    (client as any).handleSessionIdle({ sessionID: "late-session" });

    await client.close();
    (client as any).handleSseFrame(
      'data: {"id":"late-event","type":"session.execution.failed","data":{"sessionID":"late-session","error":{"message":"Free usage exceeded"}}}\n\n'
    );
    resolveMessages({ data: [{
      id: "late-message",
      type: "assistant",
      time: { completed: 1 },
      content: [{ type: "text", text: "late response" }]
    }], cursor: { previous: null, next: null } });
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(streamEvents).toEqual([]);
    expect(lifecycleEvents).toEqual([]);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await Promise.all(
      servers.map(
        (server) =>
          new Promise<void>((resolve, reject) => {
            server.close((error) => (error ? reject(error) : resolve()));
          })
      )
    );
    servers.length = 0;
  });

  it("uses the V2 interrupt endpoint without dropping the session binding", async () => {
    const requests: string[] = [];
    let running = true;
    const server = createServer(async (req, res) => {
      requests.push(`${req.method} ${req.url}`);
      if (req.url === "/api/session/session-1/interrupt?resume=false") { running = false; return json(res, { interrupted: true }); }
      if (req.url === "/api/session/active") return json(res, running ? { "session-1": { type: "running" } } : {});
      if (req.url === "/api/session/session-1/message?limit=20&order=desc") return json(res, { data: [], cursor: { previous: null, next: null } });
      json(res, {}, 404);
    });
    servers.push(server);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as { port: number };
    const forgetSessionBinding = vi.fn();
    const client = new OpencodeClient({ command: "unused", args: [], cwd: "/tmp", env: {}, resolveSessionBinding: () => null,
      resolveSessionDirectory: () => null, rememberSessionBinding: () => {}, forgetSessionBinding });
    (client as any).baseUrl = `http://127.0.0.1:${address.port}`;
    (client as any).ensureStarted = async () => {};
    (client as any).sessionState.set("session-1", { activeTurnId: "turn-1" });
    try {
      await client.interruptTurn({ threadId: "session-1", turnId: "turn-1" });
      expect(requests).toContain("POST /api/session/session-1/interrupt?resume=false");
      expect(forgetSessionBinding).not.toHaveBeenCalled();
    } finally { await client.close(); }
  });

  it("keeps startup alive and retries opencode in the background after a startup timeout", async () => {
    vi.useFakeTimers();

    const lifecycleEvents: Array<{ eventType: string; payloadJson: string }> = [];
    const client = new OpencodeClient({
      command: "opencode",
      args: ["serve"],
      cwd: "/tmp/project",
      env: process.env,
      resolveSessionBinding: () => null,
      resolveSessionDirectory: () => null,
      rememberSessionBinding: () => {},
      forgetSessionBinding: () => {},
      onLifecycleEvent: (event) => lifecycleEvents.push(event)
    });
    let attempts = 0;
    (client as any).ensureStarted = vi.fn().mockImplementation(async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error("timed out waiting for opencode server to start");
      }
      (client as any).child = { killed: false, kill() {} };
      (client as any).baseUrl = "http://127.0.0.1:43123";
    });

    await client.start();

    expect(client.getHealth().processStarted).toBe(false);
    expect(lifecycleEvents.some((event) => event.eventType === "backend.opencode.start_failed")).toBe(true);
    expect(attempts).toBe(1);

    await vi.advanceTimersByTimeAsync(5_000);

    expect(client.getHealth().processStarted).toBe(true);
    expect(attempts).toBe(2);

    await client.close();
  });

  it("waits for native catalog initialization before exposing models", async () => {
    vi.useFakeTimers();
    const client = new OpencodeClient({
      command: "unused", args: [], cwd: "/tmp", env: {},
      resolveSessionBinding: () => null, resolveSessionDirectory: () => null,
      rememberSessionBinding: () => {}, forgetSessionBinding: () => {}
    });
    const empty = { providers: [], authMethods: {} };
    const catalog = { providers: [{ id: "test", name: "Test", connected: true, models: [
      { id: "native", name: "Native", model: "test/native", isDefault: true }
    ] }], authMethods: {} };
    const list = vi.spyOn(client, "listProviderCatalog").mockResolvedValueOnce(empty).mockResolvedValueOnce(empty).mockResolvedValue(catalog);
    const pending = client.listModels();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await pending).toMatchObject({data:[{model:"test/native",isDefault:true}]});
    expect(list).toHaveBeenCalledTimes(3);
    await client.close();
  });

  it("reports a persistently empty catalog without selecting a fabricated model or retrying native errors", async () => {
    vi.useFakeTimers();
    const client = new OpencodeClient({
      command: "unused", args: [], cwd: "/tmp", env: {},
      resolveSessionBinding: () => null, resolveSessionDirectory: () => null,
      rememberSessionBinding: () => {}, forgetSessionBinding: () => {}
    });
    const list = vi.spyOn(client, "listProviderCatalog").mockResolvedValue({providers:[],authMethods:{}});
    const pending = expect(client.listModels()).rejects.toThrow("backend_models_unavailable");
    await vi.advanceTimersByTimeAsync(6000);
    await pending;
    expect(list).toHaveBeenCalledTimes(13);
    list.mockClear().mockRejectedValue(new Error("native catalog unavailable"));
    await expect(client.listModels()).rejects.toThrow("native catalog unavailable");
    expect(list).toHaveBeenCalledTimes(1);
    await client.close();
  });

  it("normalizes provider models and question requests from opencode HTTP APIs", async () => {
    const requests: RecordedRequest[] = [];
    const server = createServer(async (req, res) => {
      const body = await readBody(req);
      requests.push({
        method: req.method ?? "GET",
        path: req.url ?? "/",
        body
      });
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/model") {
        return json(res, {
          data: [
            {
              id: "gpt-5.1",
              modelID: "gpt-5.1",
              providerID: "openai",
              name: "GPT 5.1"
            }
          ]
        });
      }
      if (url.pathname === "/api/provider") {
        return json(res, {
          data: [
            {
              id: "openai",
              name: "OpenAI"
            }
          ]
        });
      }
      if (url.pathname === "/api/integration") {
        return json(res, { data: [] });
      }
      if (url.pathname === "/api/model/default") {
        return json(res, {
          data: {
            providerID: "openai",
            id: "gpt-5.1"
          }
        });
      }
      if (url.pathname === "/api/form") {
        return json(res, {
          data: [
            {
              id: "question-1",
              sessionID: "session-1",
              title: "Follow-up needed",
              fields: [
                {
                  key: "Mode",
                  type: "string",
                  title: "Select one",
                  options: [{ value: "fast", label: "fast", description: "Quick" }]
                }
              ]
            }
          ]
        });
      }
      return json(res, { error: "not_found" }, 404);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("server address is unavailable");
    }

    const client = new OpencodeClient({
      command: "opencode",
      args: ["serve"],
      cwd: "/tmp/project",
      env: process.env,
      resolveSessionBinding: () => null,
      resolveSessionDirectory: () => null,
      listSessionDirectories: () => [],
      rememberSessionBinding: () => {},
      forgetSessionBinding: () => {}
    });
    (client as any).baseUrl = `http://127.0.0.1:${address.port}`;
    (client as any).processReady = Promise.resolve();

    const models = await client.listModels();
    const questions = await client.listPendingQuestions();

    expect(models.data[0]?.model).toBe("openai/gpt-5.1");
    expect(models.data[0]?.isDefault).toBe(true);
    expect(questions[0]?.id).toBe("question-1");
    expect(questions[0]?.prompts[0]?.header).toBe("Mode");
    expect(requests.map((entry) => entry.path)).toEqual([
      "/api/model?location%5Bdirectory%5D=%2Ftmp%2Fproject",
      "/api/provider?location%5Bdirectory%5D=%2Ftmp%2Fproject",
      "/api/integration?location%5Bdirectory%5D=%2Ftmp%2Fproject",
      "/api/model/default?location%5Bdirectory%5D=%2Ftmp%2Fproject",
      "/api/form?location%5Bdirectory%5D=%2Ftmp%2Fproject"
    ]);
  });

  it("creates a new session and sends a prompt for user messages", async () => {
    const requests: RecordedRequest[] = [];
    const remembered: Array<{ workspaceId: string; conversationId: string; threadId: string; directory?: string | null }> = [];
    const server = createServer(async (req, res) => {
      const body = await readBody(req);
      requests.push({
        method: req.method ?? "GET",
        path: req.url ?? "/",
        body
      });
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/session" && req.method === "POST") {
        return json(res, {
          data: {
            id: "session-1",
            location: { directory: "/tmp/project" }
          }
        });
      }
      if (url.pathname === "/api/session/session-1/model" && req.method === "POST") {
        return json(res, { data: {} });
      }
      if (url.pathname === "/api/session/session-1/prompt" && req.method === "POST") {
        res.statusCode = 204;
        res.end("");
        return;
      }
      return json(res, { error: "not_found" }, 404);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("server address is unavailable");
    }

    const client = new OpencodeClient({
      command: "opencode",
      args: ["serve"],
      cwd: "/tmp/project",
      env: process.env,
      resolveSessionBinding: () => null,
      resolveSessionDirectory: () => null,
      rememberSessionBinding: (input) => remembered.push(input),
      forgetSessionBinding: () => {}
    });
    (client as any).baseUrl = `http://127.0.0.1:${address.port}`;
    (client as any).processReady = Promise.resolve();

    const result = await client.sendUserMessage({
      workspaceId: "default",
      conversationId: "conv-1",
      message: "hello from test",
      overrides: {
        model: "openai/gpt-5.1",
        reasoningEffort: "high"
      }
    });

    expect(result.threadId).toBe("session-1");
    expect(remembered).toEqual([
      { workspaceId: "default", conversationId: "conv-1", threadId: "session-1", directory: "/tmp/project" }
    ]);
    expect(requests[0]?.path).toBe("/api/session");
    expect(JSON.parse(requests[0]?.body ?? "{}")).toEqual({
      location: { directory: "/tmp/project" },
      agent: "build"
    });
    const modelRequest = requests.find((entry) => entry.path === "/api/session/session-1/model");
    expect(JSON.parse(modelRequest?.body ?? "{}")).toEqual({
      model: {
        providerID: "openai",
        id: "gpt-5.1",
        variant: "high"
      }
    });
    const promptRequest = requests.find((entry) => entry.path === "/api/session/session-1/prompt");
    expect(promptRequest).toBeDefined();
    expect(JSON.parse(promptRequest?.body ?? "{}")).toEqual({
      id: `msg_${result.turnId.replace(/-/g, "")}`,
      text: "hello from test"
    });
    await client.close();
  });

  it("allows overriding the opencode prompt agent from env", async () => {
    const requests: RecordedRequest[] = [];
    const server = createServer(async (req, res) => {
      const body = await readBody(req);
      requests.push({
        method: req.method ?? "GET",
        path: req.url ?? "/",
        body
      });
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/session" && req.method === "POST") {
        return json(res, { data: { id: "session-1", location: { directory: "/tmp/project" } } });
      }
      if (url.pathname === "/api/session/session-1/prompt" && req.method === "POST") {
        res.statusCode = 204;
        res.end();
        return;
      }
      return json(res, { error: "unexpected_request" }, 500);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("server address is unavailable");
    }

    const client = new OpencodeClient({
      command: "opencode",
      args: ["serve"],
      cwd: "/tmp/project",
      env: {
        ...process.env,
        NEXUS_OPENCODE_AGENT: "build"
      },
      resolveSessionBinding: () => null,
      resolveSessionDirectory: () => null,
      rememberSessionBinding: () => {},
      forgetSessionBinding: () => {}
    });
    (client as any).baseUrl = `http://127.0.0.1:${address.port}`;
    (client as any).processReady = Promise.resolve();

    await client.sendUserMessage({
      workspaceId: "default",
      conversationId: "conv-1",
      message: "hello"
    });

    const createRequest = requests.find((entry) => entry.method === "POST" && entry.path === "/api/session");
    expect(JSON.parse(createRequest?.body ?? "{}")).toMatchObject({ agent: "build" });
    const promptRequest = requests.find((entry) => entry.path === "/api/session/session-1/prompt");
    expect(promptRequest).toBeDefined();
    await client.close();
  });

  it("recovers a turn that receives no opencode events after prompt_async", async () => {
    vi.useFakeTimers();

    const lifecycleEvents: Array<{ eventType: string; payloadJson: string }> = [];
    const streamEvents: Array<{ method: string; payloadJson: string }> = [];
    const forgotten: Array<{ workspaceId: string; conversationId: string }> = [];
    const client = new OpencodeClient({
      command: "opencode",
      args: ["serve"],
      cwd: "/tmp/project",
      env: {
        ...process.env,
        NEXUS_OPENCODE_TURN_NO_EVENT_GRACE_MS: "10",
        NEXUS_OPENCODE_TURN_STALE_NO_EVENT_MS: "30"
      },
      resolveSessionBinding: () => ({ threadId: "session-1", directory: "/tmp/project" }),
      resolveSessionDirectory: () => "/tmp/project",
      rememberSessionBinding: () => {},
      forgetSessionBinding: (input) => forgotten.push(input),
      onLifecycleEvent: (event) => lifecycleEvents.push(event),
      onStreamEvent: (event) => streamEvents.push(event)
    });
    (client as any).baseUrl = "http://127.0.0.1:43123";
    (client as any).processReady = Promise.resolve();
    (client as any).sessionState.set("session-1", {
      workspaceId: "default",
      conversationId: "conv-1",
      activeTurnId: "turn-1",
      directory: "/tmp/project"
    });
    (client as any).restartEventLoop = vi.fn();
    (client as any).dispatchMissedCompletedMessages = vi.fn().mockResolvedValue(undefined);

    await (client as any).checkTurnNoEventWatchdog({
      workspaceId: "default",
      conversationId: "conv-1",
      sessionId: "session-1",
      turnId: "turn-1",
      directory: "/tmp/project",
      startedAt: Date.now() - 10,
      recovered: false
    });

    expect(lifecycleEvents.map((event) => event.eventType)).toContain("backend.opencode.turn_no_events");
    expect((client as any).restartEventLoop).toHaveBeenCalledWith("turn_no_events");
    expect(streamEvents).toHaveLength(0);

    await (client as any).checkTurnNoEventWatchdog({
      workspaceId: "default",
      conversationId: "conv-1",
      sessionId: "session-1",
      turnId: "turn-1",
      directory: "/tmp/project",
      startedAt: Date.now() - 35,
      recovered: true
    });

    expect(lifecycleEvents.map((event) => event.eventType)).toContain("backend.opencode.turn_stale_no_events");
    expect(lifecycleEvents.map((event) => event.eventType)).toContain("backend.opencode.process_recovering");
    expect(forgotten).toEqual([]);
    expect(JSON.parse(streamEvents[0]?.payloadJson ?? "{}")).toMatchObject({
      workspace_id: "default",
      thread_id: "session-1",
      item: {
        mediaUrls: []
      }
    });
    expect(JSON.parse(streamEvents[0]?.payloadJson ?? "{}").item.text).toContain(
      "opencode error: opencode turn produced no events"
    );

    await client.close();
  });

  it("recovers opencode transport failures while retaining the session", async () => {
    const requests: RecordedRequest[] = [];
    const remembered: Array<{ workspaceId: string; conversationId: string; threadId: string; directory?: string | null }> = [];
    const forgotten: Array<{ workspaceId: string; conversationId: string }> = [];
    const lifecycleEvents: Array<{ eventType: string; payloadJson: string }> = [];
    let binding: { threadId: string; directory: string } | null = {
      threadId: "stale-session",
      directory: "/tmp/project"
    };
    const server = createServer(async (req, res) => {
      const body = await readBody(req);
      requests.push({
        method: req.method ?? "GET",
        path: req.url ?? "/",
        body
      });
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/session" && req.method === "POST") {
        return json(res, {
          data: {
            id: "stale-session",
            location: { directory: "/tmp/project" }
          }
        });
      }
      if (url.pathname === "/api/session/stale-session/prompt" && req.method === "POST") {
        res.statusCode = 204;
        res.end("");
        return;
      }
      if (url.pathname === "/api/session/stale-session" && req.method === "GET") {
        return json(res, { data: { id: "stale-session", location: { directory: "/tmp/project" } } });
      }
      if (url.pathname === "/api/session/active" && req.method === "GET") {
        return json(res, { data: {} });
      }
      if (url.pathname === "/api/session/stale-session/message" && req.method === "GET") {
        return json(res, { data: [] });
      }
      return json(res, { error: "not_found" }, 404);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("server address is unavailable");
    }

    const client = new OpencodeClient({
      command: "opencode",
      args: ["serve"],
      cwd: "/tmp/project",
      env: process.env,
      resolveSessionBinding: () => binding,
      resolveSessionDirectory: () => "/tmp/project",
      rememberSessionBinding: (input) => remembered.push(input),
      forgetSessionBinding: (input) => {
        forgotten.push(input);
        binding = null;
      },
      onLifecycleEvent: (event) => lifecycleEvents.push(event)
    });
    let ensureCalls = 0;
    (client as any).baseUrl = "http://127.0.0.1:1";
    (client as any).processReady = Promise.resolve();
    (client as any).ensureStarted = vi.fn().mockImplementation(async () => {
      ensureCalls += 1;
      if (ensureCalls > 2) {
        (client as any).baseUrl = `http://127.0.0.1:${address.port}`;
        (client as any).processReady = Promise.resolve();
      }
    });

    const result = await client.sendUserMessage({
      workspaceId: "default",
      conversationId: "conv-transport",
      message: "retry me"
    });

    expect(result.threadId).toBe("stale-session");
    expect(forgotten).toEqual([]);
    expect(remembered).toEqual([]);
    expect(lifecycleEvents.map((event) => event.eventType)).toContain("backend.opencode.transport_retrying");
    expect(requests.some((entry) => entry.method === "POST" && entry.path === "/api/session")).toBe(false);
    expect(requests.some((entry) => entry.path.startsWith("/api/session/stale-session/prompt"))).toBe(true);
    await client.close();
  });

  it("rejects a busy native session without accepting or submitting the input", async () => {
    const requests: RecordedRequest[] = [];
    let statusCalls = 0;
    const server = createServer(async (req, res) => {
      const body = await readBody(req);
      requests.push({
        method: req.method ?? "GET",
        path: req.url ?? "/",
        body
      });
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/session/session-1" && req.method === "GET") {
        return json(res, {
          data: {
            id: "session-1",
            location: { directory: "/tmp/project" }
          }
        });
      }
      if (url.pathname === "/api/session/active" && req.method === "GET") {
        statusCalls += 1;
        return json(res, {
          data: {
            "session-1": { type: "running" }
          }
        });
      }
      if (url.pathname === "/api/session/session-1/message" && req.method === "GET") {
        return json(res, { data: [] });
      }
      if (url.pathname === "/api/session/session-1/prompt" && req.method === "POST") {
        res.statusCode = 204;
        res.end("");
        return;
      }
      return json(res, { error: "not_found" }, 404);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("server address is unavailable");
    }

    const client = new OpencodeClient({
      command: "opencode",
      args: ["serve"],
      cwd: "/tmp/project",
      env: process.env,
      resolveSessionBinding: () => ({
        threadId: "session-1",
        directory: "/tmp/project"
      }),
      resolveSessionDirectory: () => "/tmp/project",
      rememberSessionBinding: () => {},
      forgetSessionBinding: () => {}
    });
    (client as any).baseUrl = `http://127.0.0.1:${address.port}`;
    (client as any).processReady = Promise.resolve();

    try {
      await expect(client.sendUserMessage({
        workspaceId: "default",
        conversationId: "conv-1",
        message: "follow-up while busy"
      })).rejects.toMatchObject({name:"BackendTurnConflictError",reason:"busy"});
      expect(statusCalls).toBe(1);
      expect(requests.map((entry) => entry.path)).toEqual([
        "/api/session/session-1",
        "/api/session/active"
      ]);
    } finally { await client.close(); }
  });

  it("does not replay old completed assistant messages before sending to an idle existing session", async () => {
    const streamEvents: Array<{ method: string; payloadJson: string }> = [];
    const requests: RecordedRequest[] = [];
    const server = createServer(async (req, res) => {
      const body = await readBody(req);
      requests.push({
        method: req.method ?? "GET",
        path: req.url ?? "/",
        body
      });
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/session/session-1" && req.method === "GET") {
        return json(res, {
          data: {
            id: "session-1",
            location: { directory: "/tmp/project" }
          }
        });
      }
      if (url.pathname === "/api/session/active" && req.method === "GET") {
        return json(res, { data: {} });
      }
      if (url.pathname === "/api/session/session-1/message" && req.method === "GET") {
        return json(res, {
          data: [
            {
              id: "old-message-1",
              type: "assistant",
              time: { created: 1, completed: 1 },
              content: [{ type: "text", text: "old completed output" }]
            }
          ]
        });
      }
      if (url.pathname === "/api/session/session-1/prompt" && req.method === "POST") {
        res.statusCode = 204;
        res.end("");
        return;
      }
      return json(res, { error: "not_found" }, 404);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("server address is unavailable");
    }

    const client = new OpencodeClient({
      command: "opencode",
      args: ["serve"],
      cwd: "/tmp/project",
      env: process.env,
      resolveSessionBinding: () => ({
        threadId: "session-1",
        directory: "/tmp/project"
      }),
      resolveSessionDirectory: () => "/tmp/project",
      rememberSessionBinding: () => {},
      forgetSessionBinding: () => {},
      onStreamEvent: (event) => streamEvents.push(event)
    });
    (client as any).baseUrl = `http://127.0.0.1:${address.port}`;
    (client as any).processReady = Promise.resolve();

    const result = await client.sendUserMessage({
      workspaceId: "default",
      conversationId: "conv-1",
      message: "new request"
    });

    expect(result.threadId).toBe("session-1");
    expect(streamEvents).toEqual([]);
    await client.close();
    expect(requests.map((entry) => entry.path)).not.toContain("/api/session/session-1/message?limit=20");
  });

  it("emits a user-visible failure message when opencode reports session.execution.failed", async () => {
    const streamEvents: Array<{ method: string; payloadJson: string }> = [];
    const client = new OpencodeClient({
      command: "opencode",
      args: ["serve"],
      cwd: "/tmp/project",
      env: process.env,
      resolveSessionBinding: () => null,
      resolveSessionDirectory: () => null,
      rememberSessionBinding: () => {},
      forgetSessionBinding: () => {},
      onStreamEvent: (event) => streamEvents.push(event)
    });
    (client as any).processReady = Promise.resolve();
    (client as any).sessionState.set("session-1", {
      workspaceId: "default",
      conversationId: "conv-1",
      activeTurnId: "turn-1"
    });
    (client as any).handleSseFrame(
      'data: {"id":"evt_1","type":"session.execution.failed","data":{"sessionID":"session-1","error":{"type":"UnknownError","message":"Model not found: zai/glm-5."}}}\n\n'
    );

    await vi.waitFor(() => expect(streamEvents).toHaveLength(1));
    expect(streamEvents[0]?.method).toBe("item/completed");
    expect(JSON.parse(streamEvents[0]?.payloadJson ?? "{}")).toEqual({
      workspace_id: "default",
      thread_id: "session-1",
      turnId: "turn-1",
      item: {
        type: "agentMessage",
        id: "failure",
        text: "opencode error: Model not found: zai/glm-5.",
        mediaUrls: []
      }
    });
  });

  it("emits a lifecycle turn completion event when opencode reports session.execution.succeeded", async () => {
    const lifecycleEvents: Array<{ eventType: string; payloadJson: string }> = [];
    const client = new OpencodeClient({
      command: "opencode",
      args: ["serve"],
      cwd: "/tmp/project",
      env: process.env,
      resolveSessionBinding: () => null,
      resolveSessionDirectory: () => null,
      rememberSessionBinding: () => {},
      forgetSessionBinding: () => {},
      onLifecycleEvent: (event) => lifecycleEvents.push(event)
    });
    (client as any).sessionState.set("session-1", {
      workspaceId: "default",
      conversationId: "conv-1",
      activeTurnId: "turn-1"
    });

    (client as any).processReady = Promise.resolve();

    (client as any).handleSseFrame('data: {"id":"evt_1","type":"session.execution.succeeded","data":{"sessionID":"session-1"}}\n\n');

    await vi.waitFor(() => expect(lifecycleEvents.some((candidate) => candidate.eventType === "backend.opencode.turn_completed")).toBe(true));
    const event = lifecycleEvents.find((candidate) => candidate.eventType === "backend.opencode.turn_completed");
    expect(JSON.parse(event?.payloadJson ?? "{}")).toEqual({
      workspaceId: "default",
      conversationId: "conv-1",
      threadId: "session-1",
      turnId: "turn-1"
    });
  });

  it("treats opencode free-tier execution failure as a user-visible fatal turn error", async () => {
    const streamEvents: Array<{ method: string; payloadJson: string }> = [];
    const client = new OpencodeClient({
      command: "opencode",
      args: ["serve"],
      cwd: "/tmp/project",
      env: process.env,
      resolveSessionBinding: () => null,
      resolveSessionDirectory: () => null,
      rememberSessionBinding: () => {},
      forgetSessionBinding: () => {},
      onStreamEvent: (event) => streamEvents.push(event)
    });
    (client as any).sessionState.set("session-1", {
      workspaceId: "default",
      conversationId: "conv-1",
      activeTurnId: "turn-1"
    });

    (client as any).processReady = Promise.resolve();

    (client as any).handleSseFrame(
      'data: {"id":"evt_1","type":"session.execution.failed","data":{"sessionID":"session-1","error":{"type":"ProviderAuthError","message":"Free usage exceeded, subscribe to Go"}}}\n\n'
    );

    expect(streamEvents).toHaveLength(1);
    expect(JSON.parse(streamEvents[0]?.payloadJson ?? "{}")).toEqual({
      workspace_id: "default",
      thread_id: "session-1",
      turnId: "turn-1",
      item: {
        type: "agentMessage",
        id: "failure",
        text: "opencode error: Free usage exceeded, subscribe to Go",
        mediaUrls: []
      }
    });
    expect((client as any).sessionState.get("session-1").activeTurnId).toBeNull();
  });

  it("parses CRLF-delimited opencode SSE frames", async () => {
    const streamEvents: Array<{ method: string; payloadJson: string }> = [];
    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/event") {
        res.statusCode = 200;
        res.setHeader("content-type", "text/event-stream");
        res.end(
          [
            'data: {"id":"evt_1","type":"session.text.ended","data":{"sessionID":"session-1","assistantMessageID":"message-1","ordinal":1,"text":"Done."}}',
            "",
            'data: {"id":"evt_2","type":"session.execution.succeeded","data":{"sessionID":"session-1"}}',
            "",
            ""
          ].join("\r\n")
        );
        return;
      }
      return json(res, { error: "not_found" }, 404);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("server address is unavailable");
    }
    const client = new OpencodeClient({
      command: "opencode",
      args: ["serve"],
      cwd: "/tmp/project",
      env: process.env,
      resolveSessionBinding: () => null,
      resolveSessionDirectory: () => null,
      rememberSessionBinding: () => {},
      forgetSessionBinding: () => {},
      onStreamEvent: (event) => streamEvents.push(event)
    });
    (client as any).baseUrl = `http://127.0.0.1:${address.port}`;
    (client as any).processReady = Promise.resolve();
    (client as any).sessionState.set("session-1", {
      workspaceId: "default",
      conversationId: "conv-1",
      activeTurnId: "turn-1"
    });

    await expect((client as any).runEventLoop(new AbortController().signal)).rejects.toThrow("event stream ended unexpectedly");

    expect(streamEvents.some((event) => event.method === "item/completed")).toBe(true);
    expect(JSON.parse(streamEvents.at(-1)?.payloadJson ?? "{}")).toMatchObject({
      thread_id: "session-1",
      item: { text: "Done." }
    });
  });

  it("emits completed reasoning-only assistant messages as completed reasoning blocks", async () => {
    const streamEvents: Array<{ method: string; payloadJson: string }> = [];
    const client = new OpencodeClient({
      command: "opencode",
      args: ["serve"],
      cwd: "/tmp/project",
      env: process.env,
      resolveSessionBinding: () => null,
      resolveSessionDirectory: () => null,
      rememberSessionBinding: () => {},
      forgetSessionBinding: () => {},
      onStreamEvent: (event) => streamEvents.push(event)
    });
    (client as any).processReady = Promise.resolve();
    (client as any).sessionState.set("session-1", {
      workspaceId: "default",
      conversationId: "conv-1",
      activeTurnId: "turn-1"
    });

    (client as any).handleSseFrame(
      'data: {"id":"evt_1","type":"session.reasoning.ended","data":{"sessionID":"session-1","assistantMessageID":"message-1","ordinal":1,"text":"Now let me run TypeScript check."}}\n\n'
    );
    (client as any).handleSseFrame(
      'data: {"id":"evt_2","type":"session.execution.succeeded","data":{"sessionID":"session-1"}}\n\n'
    );

    expect(streamEvents).toHaveLength(1);
    expect(streamEvents[0]?.method).toBe("item/completed");
    expect(JSON.parse(streamEvents[0]?.payloadJson ?? "{}")).toEqual({
      workspaceId: "default",
      threadId: "session-1",
      item: {
        type: "reasoning",
        text: "Now let me run TypeScript check."
      }
    });
  });

  it("keeps completed text assistant messages on item/completed", async () => {
    const streamEvents: Array<{ method: string; payloadJson: string }> = [];
    const client = new OpencodeClient({
      command: "opencode",
      args: ["serve"],
      cwd: "/tmp/project",
      env: process.env,
      resolveSessionBinding: () => null,
      resolveSessionDirectory: () => null,
      rememberSessionBinding: () => {},
      forgetSessionBinding: () => {},
      onStreamEvent: (event) => streamEvents.push(event)
    });
    (client as any).processReady = Promise.resolve();
    (client as any).sessionState.set("session-1", {
      workspaceId: "default",
      conversationId: "conv-1",
      activeTurnId: "turn-1"
    });

    (client as any).handleSseFrame(
      'data: {"id":"evt_1","type":"session.text.ended","data":{"sessionID":"session-1","assistantMessageID":"message-2","ordinal":1,"text":"Build complete."}}\n\n'
    );
    (client as any).handleSseFrame(
      'data: {"id":"evt_2","type":"session.execution.succeeded","data":{"sessionID":"session-1"}}\n\n'
    );

    expect(streamEvents).toHaveLength(1);
    expect(streamEvents[0]?.method).toBe("item/completed");
    expect(JSON.parse(streamEvents[0]?.payloadJson ?? "{}")).toEqual({
      workspace_id: "default",
      thread_id: "session-1",
      turnId: "turn-1",
      item: {
        id: "message-2",
        type: "agentMessage",
        text: "Build complete.",
        mediaUrls: []
      }
    });
  });

  it("emits both reasoning and final text for completed assistant messages that contain both", async () => {
    const streamEvents: Array<{ method: string; payloadJson: string }> = [];
    const client = new OpencodeClient({
      command: "opencode",
      args: ["serve"],
      cwd: "/tmp/project",
      env: process.env,
      resolveSessionBinding: () => null,
      resolveSessionDirectory: () => null,
      rememberSessionBinding: () => {},
      forgetSessionBinding: () => {},
      onStreamEvent: (event) => streamEvents.push(event)
    });
    (client as any).processReady = Promise.resolve();
    (client as any).sessionState.set("session-1", {
      workspaceId: "default",
      conversationId: "conv-1",
      activeTurnId: "turn-1"
    });

    (client as any).handleSseFrame(
      'data: {"id":"evt_1","type":"session.reasoning.ended","data":{"sessionID":"session-1","assistantMessageID":"message-3","ordinal":1,"text":"Thinking through the tradeoffs."}}\n\n'
    );
    (client as any).handleSseFrame(
      'data: {"id":"evt_2","type":"session.text.ended","data":{"sessionID":"session-1","assistantMessageID":"message-3","ordinal":1,"text":"Ship the simpler version first."}}\n\n'
    );
    (client as any).handleSseFrame(
      'data: {"id":"evt_3","type":"session.execution.succeeded","data":{"sessionID":"session-1"}}\n\n'
    );

    expect(streamEvents).toHaveLength(1);
    expect(streamEvents[0]?.method).toBe("item/completed");
    expect(JSON.parse(streamEvents[0]?.payloadJson ?? "{}")).toEqual({
      workspace_id: "default",
      thread_id: "session-1",
      turnId: "turn-1",
      item: {
        id: "message-3",
        type: "agentMessage",
        text: "Ship the simpler version first.",
        mediaUrls: [],
        parts: [
          {
            kind: "reasoning",
            text: "Thinking through the tradeoffs."
          },
          {
            kind: "assistant",
            text: "Ship the simpler version first."
          }
        ]
      }
    });
  });

  it("returns external_directory requests under broad allowed areas to approval instead of auto-approving", async () => {
    const requests: RecordedRequest[] = [];
    const approvalEvents: ApprovalRequestEvent[] = [];
    const server = createServer(async (req, res) => {
      const body = await readBody(req);
      requests.push({
        method: req.method ?? "GET",
        path: req.url ?? "/",
        body
      });
      return json(res, { error: "unexpected_request" }, 500);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("server address is unavailable");
    }

    const client = new OpencodeClient({
      command: "opencode",
      args: ["serve"],
      cwd: "/Users/example/workspace/chat-store",
      env: process.env,
      resolveSessionBinding: () => null,
      resolveSessionDirectory: () => null,
      rememberSessionBinding: () => {},
      forgetSessionBinding: () => {},
      onApprovalRequest: (event) => approvalEvents.push(event)
    });
    (client as any).baseUrl = `http://127.0.0.1:${address.port}`;
    (client as any).processReady = Promise.resolve();
    (client as any).sessionState.set("session-1", {
      workspaceId: "default",
      conversationId: "conv-1",
      activeTurnId: "turn-1",
      directory: "/Users/example/workspace/chat-store"
    });

    (client as any).handleSseFrame(
      'data: {"id":"evt_1","type":"permission.asked","data":{"id":"per-1","sessionID":"session-1","action":"external_directory","resources":["/Users/example/.nexus/attachments/*"],"metadata":{"filepath":"/Users/example/.nexus/attachments/image.png","parentDir":"/Users/example/.nexus/attachments","cwd":"/Users/example/workspace/chat-store"}}}\n\n'
    );
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(requests).toHaveLength(0);
    expect(approvalEvents).toHaveLength(1);
    expect(approvalEvents[0]?.requestKey).toBe("opencode:permission:per-1");
    expect(approvalEvents[0]?.method).toBe("permission");
  });

  it("keeps prompting for external_directory requests", async () => {
    const approvalEvents: ApprovalRequestEvent[] = [];
    const client = new OpencodeClient({
      command: "opencode",
      args: ["serve"],
      cwd: "/Users/example/workspace/chat-store",
      env: process.env,
      resolveSessionBinding: () => null,
      resolveSessionDirectory: () => null,
      rememberSessionBinding: () => {},
      forgetSessionBinding: () => {},
      onApprovalRequest: (event) => approvalEvents.push(event)
    });
    (client as any).sessionState.set("session-1", {
      workspaceId: "default",
      conversationId: "conv-1",
      activeTurnId: "turn-1",
      directory: "/Users/example/workspace/chat-store"
    });

    (client as any).handleSseFrame(
      'data: {"id":"evt_1","type":"permission.asked","data":{"id":"per-2","sessionID":"session-1","action":"external_directory","resources":["/tmp/*"],"metadata":{"filepath":"/tmp/image.png","parentDir":"/tmp","cwd":"/Users/example/workspace/chat-store"}}}\n\n'
    );

    expect(approvalEvents).toHaveLength(1);
    expect(approvalEvents[0]?.requestKey).toBe("opencode:permission:per-2");
    expect(approvalEvents[0]?.method).toBe("permission");
  });

  it("routes child-session approvals back to the parent thread from session.created info", async () => {
    const approvalEvents: ApprovalRequestEvent[] = [];
    const client = new OpencodeClient({
      command: "opencode",
      args: ["serve"],
      cwd: "/Users/example/workspace/chat-store",
      env: process.env,
      resolveSessionBinding: () => null,
      resolveSessionDirectory: () => null,
      rememberSessionBinding: () => {},
      forgetSessionBinding: () => {},
      onApprovalRequest: (event) => approvalEvents.push(event)
    });
    (client as any).sessionState.set("session-parent", {
      workspaceId: "default",
      conversationId: "conv-1",
      activeTurnId: "turn-parent",
      directory: "/Users/example/workspace/chat-store"
    });
    (client as any).sessionDispatchRoots.set("session-parent", "session-parent");

    (client as any).handleSseFrame(
      'data: {"id":"evt_1","type":"session.created","data":{"sessionID":"session-child","parentID":"session-parent","location":{"directory":"/Users/example/workspace"}}}\n\n'
    );
    (client as any).handleSseFrame(
      'data: {"id":"evt_2","type":"permission.asked","data":{"id":"per-child","sessionID":"session-child","action":"external_directory","resources":["/Users/example/.nexus/*"],"metadata":{"filepath":"/Users/example/.nexus/config.jsonc","parentDir":"/Users/example/.nexus","cwd":"/Users/example/workspace"}}}\n\n'
    );

    expect(approvalEvents).toHaveLength(1);
    expect(approvalEvents[0]).toMatchObject({
      requestKey: "opencode:permission:per-child",
      workspaceId: "default",
      threadId: "session-parent",
      turnId: "turn-parent",
      method: "permission"
    });
  });

  it("repairs child-session routing from a re-emitted session.created carrying parent info", async () => {
    const approvalEvents: ApprovalRequestEvent[] = [];
    const client = new OpencodeClient({
      command: "opencode",
      args: ["serve"],
      cwd: "/Users/example/workspace/chat-store",
      env: process.env,
      resolveSessionBinding: () => null,
      resolveSessionDirectory: () => null,
      rememberSessionBinding: () => {},
      forgetSessionBinding: () => {},
      onApprovalRequest: (event) => approvalEvents.push(event)
    });
    (client as any).sessionState.set("session-parent", {
      workspaceId: "default",
      conversationId: "conv-1",
      activeTurnId: "turn-parent",
      directory: "/Users/example/workspace/chat-store"
    });
    (client as any).sessionDispatchRoots.set("session-parent", "session-parent");

    (client as any).handleSseFrame(
      'data: {"id":"evt_1","type":"session.created","data":{"sessionID":"session-child","parentID":"session-parent","location":{"directory":"/Users/example/workspace"}}}\n\n'
    );
    (client as any).handleSseFrame(
      'data: {"id":"evt_2","type":"permission.asked","data":{"id":"per-child","sessionID":"session-child","action":"external_directory","resources":["/Users/example/.nexus/*"],"metadata":{"filepath":"/Users/example/.nexus/config.jsonc","parentDir":"/Users/example/.nexus","cwd":"/Users/example/workspace"}}}\n\n'
    );

    expect(approvalEvents).toHaveLength(1);
    expect(approvalEvents[0]).toMatchObject({
      requestKey: "opencode:permission:per-child",
      workspaceId: "default",
      threadId: "session-parent",
      turnId: "turn-parent",
      method: "permission"
    });
  });

  it("does not auto-approve non-external permissions just because always choices are present", async () => {
    const requests: RecordedRequest[] = [];
    const approvalEvents: ApprovalRequestEvent[] = [];
    const server = createServer(async (req, res) => {
      const body = await readBody(req);
      requests.push({
        method: req.method ?? "GET",
        path: req.url ?? "/",
        body
      });
      return json(res, { error: "unexpected_request" }, 500);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("server address is unavailable");
    }

    const client = new OpencodeClient({
      command: "opencode",
      args: ["serve"],
      cwd: "/Users/example/workspace/chat-store",
      env: process.env,
      resolveSessionBinding: () => null,
      resolveSessionDirectory: () => null,
      rememberSessionBinding: () => {},
      forgetSessionBinding: () => {},
      onApprovalRequest: (event) => approvalEvents.push(event)
    });
    (client as any).baseUrl = `http://127.0.0.1:${address.port}`;
    (client as any).processReady = Promise.resolve();
    (client as any).sessionState.set("session-1", {
      workspaceId: "default",
      conversationId: "conv-1",
      activeTurnId: "turn-1",
      directory: "/Users/example/workspace/chat-store"
    });

    (client as any).handleSseFrame(
      'data: {"id":"evt_1","type":"permission.asked","data":{"id":"per-3","sessionID":"session-1","action":"bash","metadata":{"command":"echo hello","cwd":"/Users/example/workspace/chat-store"}}}\n\n'
    );
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(requests).toHaveLength(0);
    expect(approvalEvents).toHaveLength(1);
    expect(approvalEvents[0]?.requestKey).toBe("opencode:permission:per-3");
    expect(approvalEvents[0]?.method).toBe("command");
  });

  it("does not auto-approve external_directory just because always choices are present", async () => {
    const requests: RecordedRequest[] = [];
    const approvalEvents: ApprovalRequestEvent[] = [];
    const server = createServer(async (req, res) => {
      const body = await readBody(req);
      requests.push({
        method: req.method ?? "GET",
        path: req.url ?? "/",
        body
      });
      return json(res, { error: "unexpected_request" }, 500);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("server address is unavailable");
    }

    const client = new OpencodeClient({
      command: "opencode",
      args: ["serve"],
      cwd: "/Users/example/workspace/chat-store",
      env: process.env,
      resolveSessionBinding: () => null,
      resolveSessionDirectory: () => null,
      rememberSessionBinding: () => {},
      forgetSessionBinding: () => {},
      onApprovalRequest: (event) => approvalEvents.push(event)
    });
    (client as any).baseUrl = `http://127.0.0.1:${address.port}`;
    (client as any).processReady = Promise.resolve();
    (client as any).sessionState.set("session-1", {
      workspaceId: "default",
      conversationId: "conv-1",
      activeTurnId: "turn-1",
      directory: "/Users/example/workspace/chat-store"
    });

    (client as any).handleSseFrame(
      'data: {"id":"evt_1","type":"permission.asked","data":{"id":"per-4","sessionID":"session-1","action":"external_directory","resources":["/tmp/*"],"metadata":{"filepath":"/tmp/image.png","parentDir":"/tmp","cwd":"/Users/example/workspace/chat-store"}}}\n\n'
    );
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(requests).toHaveLength(0);
    expect(approvalEvents).toHaveLength(1);
    expect(approvalEvents[0]?.requestKey).toBe("opencode:permission:per-4");
    expect(approvalEvents[0]?.method).toBe("permission");
  });

  it("uses session directory for event stream and run-state of non-default cwd sessions", async () => {
    const requests: RecordedRequest[] = [];
    const server = createServer(async (req, res) => {
      const body = await readBody(req);
      requests.push({
        method: req.method ?? "GET",
        path: req.url ?? "/",
        body
      });
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/session/chat-store-session" && req.method === "GET") {
        return json(res, {
          data: {
            id: "chat-store-session",
            location: { directory: "/Users/example/workspace/chat-store" }
          }
        });
      }
      if (url.pathname === "/api/session/active" && req.method === "GET") {
        return json(res, {
          data: {
            "chat-store-session": { type: "running" }
          }
        });
      }
      return json(res, { error: "not_found" }, 404);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("server address is unavailable");
    }

    const client = new OpencodeClient({
      command: "opencode",
      args: ["serve"],
      cwd: "/tmp/project",
      env: process.env,
      resolveSessionBinding: () => ({
        threadId: "chat-store-session",
        directory: "/Users/example/workspace/chat-store"
      }),
      resolveSessionDirectory: () => "/Users/example/workspace/chat-store",
      rememberSessionBinding: () => {},
      forgetSessionBinding: () => {}
    });
    (client as any).baseUrl = `http://127.0.0.1:${address.port}`;
    (client as any).processReady = Promise.resolve();

    const resumed = await client.resumeConversation({
      workspaceId: "default",
      conversationId: "conv-chat-store"
    });
    const state = await client.getThreadRunState({ threadId: resumed.threadId });

    expect(state.running).toBe(true);
    await client.close();
    expect(requests.map((entry) => ({ method: entry.method, path: entry.path }))).toEqual([
      {
        method: "GET",
        path: "/api/session/chat-store-session"
      },
      {
        method: "GET",
        path: "/api/event"
      },
      {
        method: "GET",
        path: "/api/session/active"
      }
    ]);
  });

  it("replies to permission requests routed from the permission event context", async () => {
    const requests: RecordedRequest[] = [];
    const server = createServer(async (req, res) => {
      const body = await readBody(req);
      requests.push({
        method: req.method ?? "GET",
        path: req.url ?? "/",
        body
      });
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/session/chat-store-session/permission/per-9/reply" && req.method === "POST") {
        res.statusCode = 204;
        res.end("");
        return;
      }
      return json(res, { error: "not_found" }, 404);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("server address is unavailable");
    }

    const client = new OpencodeClient({
      command: "opencode",
      args: ["serve"],
      cwd: "/tmp/project",
      env: process.env,
      resolveSessionBinding: () => null,
      resolveSessionDirectory: () => "/Users/example/workspace/chat-store",
      rememberSessionBinding: () => {},
      forgetSessionBinding: () => {}
    });
    (client as any).baseUrl = `http://127.0.0.1:${address.port}`;
    (client as any).processReady = Promise.resolve();
    (client as any).handleSseFrame(
      'data: {"id":"evt_1","type":"permission.asked","data":{"id":"per-9","sessionID":"chat-store-session","action":"external_directory","resources":["/Users/example/.nexus/attachments/*"],"metadata":{"filepath":"/Users/example/.nexus/attachments/image.png","parentDir":"/Users/example/.nexus/attachments"}}}\n\n'
    );

    await client.submitApproval({ requestKey: "opencode:permission:per-9", decision: "accept" });

    expect(requests).toEqual([
      {
        method: "POST",
        path: "/api/session/chat-store-session/permission/per-9/reply",
        body: JSON.stringify({ decision: "once" })
      }
    ]);
  });

  it("replies to questions using the form session context", async () => {
    const requests: RecordedRequest[] = [];
    const server = createServer(async (req, res) => {
      const body = await readBody(req);
      requests.push({
        method: req.method ?? "GET",
        path: req.url ?? "/",
        body
      });
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/form" && req.method === "GET") {
        return json(res, {
          data: [
            {
              id: "question-9",
              sessionID: "chat-store-session",
              title: "Follow-up needed",
              fields: [
                {
                  key: "Mode",
                  type: "string",
                  title: "Select one",
                  options: [{ value: "fast", label: "fast", description: "Quick" }]
                }
              ]
            }
          ]
        });
      }
      if (url.pathname === "/api/session/chat-store-session/form/question-9" && req.method === "GET") {
        return json(res, {
          data: {
            id: "question-9",
            sessionID: "chat-store-session",
            title: "Follow-up needed",
            fields: [
              {
                key: "Mode",
                type: "string",
                title: "Select one",
                options: [{ value: "fast", label: "fast", description: "Quick" }]
              }
            ]
          }
        });
      }
      if (url.pathname === "/api/session/chat-store-session/form/question-9/reply" && req.method === "POST") {
        res.statusCode = 204;
        res.end("");
        return;
      }
      return json(res, { error: "not_found" }, 404);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("server address is unavailable");
    }

    const client = new OpencodeClient({
      command: "opencode",
      args: ["serve"],
      cwd: "/tmp/project",
      env: process.env,
      resolveSessionBinding: () => null,
      resolveSessionDirectory: () => "/Users/example/workspace/chat-store",
      rememberSessionBinding: () => {},
      forgetSessionBinding: () => {}
    });
    (client as any).baseUrl = `http://127.0.0.1:${address.port}`;
    (client as any).processReady = Promise.resolve();

    await client.listPendingQuestions();
    await client.replyQuestion({ requestId: "question-9", answers: [["fast"]] });

    expect(requests.map((entry) => entry.path)).toEqual([
      "/api/form?location%5Bdirectory%5D=%2Ftmp%2Fproject",
      "/api/session/chat-store-session/form/question-9",
      "/api/session/chat-store-session/form/question-9/reply"
    ]);
  });

  it("lists pending questions across known directories and replies via the form context", async () => {
    const requests: RecordedRequest[] = [];
    const server = createServer(async (req, res) => {
      const body = await readBody(req);
      requests.push({
        method: req.method ?? "GET",
        path: req.url ?? "/",
        body
      });
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const directory = url.searchParams.get("location[directory]");
      if (url.pathname === "/api/form" && req.method === "GET") {
        if (directory === "/tmp/project") {
          return json(res, { data: [] });
        }
        if (directory === "/Users/example/workspace/chat-store") {
          return json(res, {
            data: [
              {
                id: "question-11",
                sessionID: "session-11",
                title: "Follow-up needed",
                fields: [
                  {
                    key: "Mode",
                    type: "string",
                    title: "Select one",
                    options: [{ value: "fast", label: "fast", description: "Quick" }]
                  }
                ]
              }
            ]
          });
        }
      }
      if (url.pathname === "/api/session/session-11/form/question-11" && req.method === "GET") {
        return json(res, {
          data: {
            id: "question-11",
            sessionID: "session-11",
            title: "Follow-up needed",
            fields: [
              {
                key: "Mode",
                type: "string",
                title: "Select one",
                options: [{ value: "fast", label: "fast", description: "Quick" }]
              }
            ]
          }
        });
      }
      if (url.pathname === "/api/session/session-11/form/question-11/reply" && req.method === "POST") {
        res.statusCode = 204;
        res.end("");
        return;
      }
      return json(res, { error: "not_found" }, 404);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("server address is unavailable");
    }

    const client = new OpencodeClient({
      command: "opencode",
      args: ["serve"],
      cwd: "/tmp/project",
      env: process.env,
      resolveSessionBinding: () => null,
      resolveSessionDirectory: (input) => (input.threadId === "session-11" ? "/Users/example/workspace/chat-store" : null),
      listSessionDirectories: () => ["/Users/example/workspace/chat-store"],
      rememberSessionBinding: () => {},
      forgetSessionBinding: () => {}
    });
    (client as any).baseUrl = `http://127.0.0.1:${address.port}`;
    (client as any).processReady = Promise.resolve();
    (client as any).sessionDispatchRoots.set("session-11", "session-root");

    const questions = await client.listPendingQuestions();
    await client.replyQuestion({ requestId: "question-11", answers: [["fast"]] });

    expect(questions).toHaveLength(1);
    expect(questions[0]?.id).toBe("question-11");
    expect(questions[0]?.threadId).toBe("session-root");
    expect(requests.map((entry) => entry.path)).toEqual([
      "/api/form?location%5Bdirectory%5D=%2Ftmp%2Fproject",
      "/api/form?location%5Bdirectory%5D=%2FUsers%2Fexample%2Fworkspace%2Fchat-store",
      "/api/session/session-11/form/question-11",
      "/api/session/session-11/form/question-11/reply"
    ]);
  });

  it("reports compaction in run-state from compaction events and emits lifecycle edges", async () => {
    const lifecycleEvents: Array<{ eventType: string; payloadJson: string }> = [];
    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/session/active" && req.method === "GET") {
        return json(res, {
          data: {
            "session-compact-1": { type: "running" }
          }
        });
      }
      return json(res, { error: "not_found" }, 404);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("server address is unavailable");
    }

    const client = new OpencodeClient({
      command: "opencode",
      args: ["serve"],
      cwd: "/tmp/project",
      env: process.env,
      resolveSessionBinding: () => null,
      resolveSessionDirectory: () => "/tmp/project",
      rememberSessionBinding: () => {},
      forgetSessionBinding: () => {},
      onLifecycleEvent: (event) => lifecycleEvents.push(event)
    });
    (client as any).processReady = Promise.resolve();
    (client as any).baseUrl = `http://127.0.0.1:${address.port}`;
    (client as any).sessionState.set("session-compact-1", {
      workspaceId: "default",
      conversationId: "conv-compact-1",
      activeTurnId: null,
      directory: "/tmp/project"
    });

    (client as any).handleSseFrame(
      `data: ${JSON.stringify({ id: "evt_1", type: "session.compaction.started", data: { sessionID: "session-compact-1" } })}\n\n`
    );

    await expect(client.getThreadRunState({ threadId: "session-compact-1" })).resolves.toEqual({
      running: true,
      compacting: true
    });

    (client as any).handleSseFrame(
      `data: ${JSON.stringify({ id: "evt_2", type: "session.compaction.ended", data: { sessionID: "session-compact-1" } })}\n\n`
    );

    expect(lifecycleEvents.map((event) => event.eventType)).toContain("backend.opencode.compaction_started");
    expect(lifecycleEvents.map((event) => event.eventType)).toContain("backend.opencode.compaction_completed");
    (client as any).handleSseFrame(
      `data: ${JSON.stringify({ id: "evt_3", type: "session.compaction.started", data: { sessionID: "session-compact-1" } })}\n\n`
    );
    (client as any).handleSseFrame(
      `data: ${JSON.stringify({ id: "evt_4", type: "session.compaction.failed", data: { sessionID: "session-compact-1" } })}\n\n`
    );
    await expect(client.getThreadRunState({ threadId: "session-compact-1" })).resolves.toEqual({
      running: true
    });
    expect(lifecycleEvents.filter((event) => event.eventType === "backend.opencode.compaction_failed")).toHaveLength(1);
    expect(lifecycleEvents.filter((event) => event.eventType === "backend.opencode.compaction_completed")).toHaveLength(1);
  });
});

it.each(["present", "absent", "unknown", "conflict"])("checks exact prompt acceptance or native busy conflict: %s", async (mode) => {
  let posts = 0; let receiptCalls = 0; let receivedId = "";
  const server = createServer(async (req, res) => {
    const body = await readBody(req);
    const url = new URL(req.url!, "http://localhost");
    if (url.pathname === "/api/session/existing/prompt") {
      posts++; receivedId = JSON.parse(body).id;
      if (mode === "conflict") return json(res,{error:"busy"},409);
      if (posts === 1) { req.socket.destroy(); return; }
      res.statusCode = 204; res.end(); return;
    }
    if (url.pathname === "/api/session/existing/message/msg_turn123") {
      receiptCalls++;
      return json(res, mode === "present" ? { data: { id: receivedId, type: "user" } } : {}, mode === "present" ? 200 : mode === "absent" ? 404 : 503);
    }
    if (url.pathname === "/api/session/active") return json(res, { data: {} });
    if (url.pathname === "/api/session/existing/message") return json(res, { data: [] });
    json(res, {}, 404);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const client = new OpencodeClient({ command: "unused", args: [], cwd: "/tmp", env: {}, resolveSessionBinding: () => ({ threadId: "existing", directory: "/tmp" }), resolveSessionDirectory: () => "/tmp", rememberSessionBinding: () => {}, forgetSessionBinding: () => { throw new Error("must preserve conversation"); } });
  (client as any).baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  (client as any).ensureStarted = async () => {};
  try {
    const send = (client as any).submitPromptWithReceipt("existing", "hello", "turn-123");
    if (mode === "conflict") await expect(send).rejects.toMatchObject({name:"BackendTurnConflictError",reason:"busy"});
    else if (mode !== "present") await expect(send).rejects.toThrow("acceptance unknown"); else await send;
    expect(receiptCalls).toBe(mode==="conflict"?0:1);
    expect(posts).toBe(1);
    expect(receivedId).toBe("msg_turn123");
  } finally { await client.close(); await new Promise<void>((resolve) => server.close(() => resolve())); }
});

it("preserves the conversation and delivered message identity through process recovery", async () => {
  const forget = vi.fn();
  const client = new OpencodeClient({ command: "unused", args: [], cwd: "/tmp", env: {}, resolveSessionBinding: () => ({ threadId: "existing", directory: "/tmp" }), resolveSessionDirectory: () => "/tmp", rememberSessionBinding: () => {}, forgetSessionBinding: forget });
  (client as any).dispatchedMessageIds.add("delivered");
  try {
    (client as any).resetProcessForRecovery({ reason: "test" });
    expect(forget).not.toHaveBeenCalled();
    expect((client as any).dispatchedMessageIds.has("delivered")).toBe(true);
  } finally { await client.close(); }
});

  it("shares one global event stream across sessions in different directories", async () => {
    const requests:string[]=[];
    const questions:QuestionRequestEvent[]=[];
    const server=createServer((req,res)=>{
      requests.push(req.url??"");
      if(req.url==="/api/event") {
        res.writeHead(200,{"content-type":"text/event-stream"});
        res.write("data: "+JSON.stringify({id:"evt_1",type:"form.created",data:{form:{id:"que_1",sessionID:"ses_b",title:"Select",
          fields:[{key:"Mode",type:"select",title:"Select",options:[{value:"A",label:"A",description:"First"}]}]}}})+"\n\n");
        req.on("close",()=>res.end());
        return;
      }
      const id=req.url?.split("/").at(-1);
      return json(res,{data:{id,location:{directory:id==="ses_a"?"/tmp/a":"/tmp/b"}}});
    });
    await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
    const client=new OpencodeClient({command:"unused",args:[],cwd:"/tmp/default",env:{},
      resolveSessionBinding:({conversationId})=>({threadId:"ses_"+conversationId,directory:"/tmp/"+conversationId}),
      resolveSessionDirectory:()=>null,rememberSessionBinding:()=>{},forgetSessionBinding:()=>{},
      onQuestionRequest:event=>questions.push(event)});
    (client as any).baseUrl=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
    (client as any).processReady=Promise.resolve();
    try {
      await client.resumeConversation({workspaceId:"default",conversationId:"a"});
      await client.resumeConversation({workspaceId:"default",conversationId:"b"});
      await vi.waitFor(()=>expect(questions).toHaveLength(1));
      expect(requests.filter(url=>url.startsWith("/api/event"))).toEqual(["/api/event"]);
      expect((client as any).sessionDirectories.get("ses_a")).toBe("/tmp/a");
      expect((client as any).sessionDirectories.get("ses_b")).toBe("/tmp/b");
    } finally {await client.close();await new Promise<void>(resolve=>server.close(()=>resolve()));}
  });


  it("reconnects one owned event stream and cancels its retries on restart and close", async () => {
    vi.useFakeTimers();
    const client=new OpencodeClient({command:"unused",args:[],cwd:"/tmp",env:{},
      resolveSessionBinding:()=>null,resolveSessionDirectory:()=>null,rememberSessionBinding:()=>{},forgetSessionBinding:()=>{}});
    const internal=client as any;
    internal.baseUrl="http://127.0.0.1:1";
    const subscribe=vi.fn().mockRejectedValueOnce(new Error("disconnected"))
      .mockImplementation((signal:AbortSignal)=>new Promise<void>((_resolve,reject)=>{
        signal.addEventListener("abort",()=>reject(new Error("aborted")),{once:true});
      }));
    internal.runEventLoop=subscribe;
    try {
      internal.ensureEventLoop();
      await Promise.resolve();
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(10000);
      expect(subscribe).toHaveBeenCalledTimes(2);
      internal.resetProcessForRecovery({reason:"test"});
      internal.baseUrl="http://127.0.0.1:2";
      internal.ensureEventLoop();
      await Promise.resolve();
      expect(subscribe).toHaveBeenCalledTimes(3);
      expect(internal.eventLoopController.signal.aborted).toBe(false);
      await client.close();
      await vi.advanceTimersByTimeAsync(60000);
      expect(subscribe).toHaveBeenCalledTimes(3);
      expect(vi.getTimerCount()).toBe(0);
    } finally {await client.close();vi.useRealTimers();}
  });
