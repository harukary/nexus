import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AntigravityClient } from "../../src/backends/antigravity/client.js";
import type { BackendMessageInput } from "../../src/backends/contract.js";
import { ConversationService } from "../../src/conversations/service.js";
import { ConversationEventProjector } from "../../src/conversations/events.js";
import { CompositeBackendClient } from "../../src/backends/composite.js";
import { InputQueue } from "../../src/conversations/input-queue.js";
import { createBrowserOwnerPolicy } from "../../src/runtime/browser-maintenance.js";
import { createTestStore } from "../helpers/createTestStore.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
  vi.unstubAllGlobals();
});

function setup(scenario = "normal", approvalPolicy = "on-request", terminalSandbox: boolean | null = false,
  sharedMcpServers?: ConstructorParameters<typeof AntigravityClient>[0]["sharedMcpServers"]) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-acp-test-"));
  const trace = path.join(cwd, "trace.jsonl");
  const command = path.join(cwd, "mock-acp");
  const mock = new URL("../fixtures/mock-antigravity-acp-agent.mjs", import.meta.url);
  fs.writeFileSync(command, "#!" + process.execPath + "\nimport(" + JSON.stringify(mock.href) +
    ").then(({ start }) => start(" + JSON.stringify({ trace, scenario }) + "));\n", { mode: 0o700 });
  const sessions = createTestStore();
  const onApprovalRequest = vi.fn<ConstructorParameters<typeof AntigravityClient>[0]["onApprovalRequest"]>(async () => {});
  const onEvent = vi.fn<ConstructorParameters<typeof AntigravityClient>[0]["onEvent"]>();
  const nexusHome = path.join(cwd, "nexus");
  const acpArgs = ["acp", "--gemini-dir", path.join(nexusHome, ".gemini")];
  const options = { cwd, command, sessions, nexusHome, env: { HOME: cwd }, settings: () => ({ approvalPolicy, terminalSandbox: terminalSandbox ?? undefined }), onEvent,
    onApprovalRequest, ...(sharedMcpServers ? { sharedMcpServers } : {}) };
  const newClient = () => {
    const client = new AntigravityClient(options);
    clients.push(client);
    return client;
  };
  const clients: AntigravityClient[] = [];
  const client = newClient();
  cleanups.push(async () => {
    for (const instance of clients) await instance.close();
    sessions.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  const records = (): Array<{ method?: string; id?: string; params?: unknown; result?: unknown; launchArgs?: string[] }> =>
    fs.existsSync(trace) ? fs.readFileSync(trace, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
  return { client, sessions, newClient, records, onApprovalRequest, onEvent, cwd, acpArgs };
}

function direct(overrides?: BackendMessageInput["overrides"]): BackendMessageInput {
  const raw = { workspaceId: "default", conversationId: "direct", message: "  日本語\nそのまま  " };
  return { ...raw, origin: "human", ...(overrides ? { overrides } : {}) };
}

const pngData = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=";
function directImage(cwd: string, message = "画像を見て", bytes = Buffer.from(pngData, "base64")): BackendMessageInput {
  const file = path.join(cwd, "image.png");
  fs.writeFileSync(file, bytes);
  return { ...direct(), message: message || "[画像添付]", localAttachments: [{ id: "image", name: "image.png", mimeType: "image/png", path: file, sizeBytes: bytes.length }] };
}

describe("Antigravity ACP client with fake native agent", () => {
  it.each(["normal", "no-http-mcp"])("supplies shared HTTP servers to conversation sessions when supported (%s)", async scenario => {
    const servers = [{
      type: "http" as const,
      name: "stripe",
      url: "http://127.0.0.1:18889/mcp/up/mcp_fixture",
      headers: [{ name: "Authorization", value: "Bearer gateway-fixture" }],
    }];
    const { client, records } = setup(scenario, "on-request", false, () => servers);
    expect(await client.getAuthStatus()).toBe("authenticated");
    const accepted = await client.sendUserMessage(direct());
    await client.waitUntilThreadIdle(accepted);
    const requests = records().filter(({ method }) => method === "session/new");
    expect(requests[0]?.params).toMatchObject({ mcpServers: [] });
    expect(requests.at(-1)?.params).toMatchObject({ mcpServers: scenario === "normal" ? servers : [] });
  });

  it("filters shared HTTP MCP servers per session via scope callback and overrides.mcp.allowedServers", async () => {
    const stripe = {
      type: "http" as const,
      name: "stripe",
      url: "http://127.0.0.1:18889/mcp/up/mcp_stripe",
      headers: [{ name: "Authorization", value: "Bearer gateway-fixture" }],
    };
    const github = {
      type: "http" as const,
      name: "github",
      url: "http://127.0.0.1:18889/mcp/up/mcp_github",
      headers: [{ name: "Authorization", value: "Bearer gateway-fixture" }],
    };
    const scopes: Array<{ workspaceId: string; conversationId: string }> = [];
    const { client, records } = setup("normal", "on-request", false, (scope) => {
      scopes.push(scope);
      return scope.conversationId === "bot-scope-filtered" ? [github] : [stripe, github];
    });

    const filteredByOverride = await client.sendUserMessage({
      workspaceId: "default", conversationId: "bot-allow-one", message: "one", origin: "system",
      overrides: { mcp: { allowedServers: ["stripe"] } }
    });
    await client.waitUntilThreadIdle(filteredByOverride);

    const disabledByOverride = await client.sendUserMessage({
      workspaceId: "default", conversationId: "bot-allow-none", message: "none", origin: "system",
      overrides: { mcp: { allowedServers: [] } }
    });
    await client.waitUntilThreadIdle(disabledByOverride);

    const filteredByScope = await client.sendUserMessage({
      workspaceId: "default", conversationId: "bot-scope-filtered", message: "scoped", origin: "system"
    });
    await client.waitUntilThreadIdle(filteredByScope);

    const sessionNewParams = records()
      .filter(({ method }) => method === "session/new")
      .map(({ params }) => (params as { mcpServers?: unknown[] }).mcpServers);
    expect(sessionNewParams).toEqual([[stripe], [], [github]]);
    expect(scopes).toEqual([
      { workspaceId: "default", conversationId: "bot-allow-one" },
      { workspaceId: "default", conversationId: "bot-allow-none" },
      { workspaceId: "default", conversationId: "bot-scope-filtered" }
    ]);
  });

  it("reports only each turn's own transcript token counts before the turn completes", async () => {
    const { client, onEvent } = setup("transcript");
    const usage = () => onEvent.mock.calls.map(([event]) => event)
      .filter(({ method }) => method === "backend.antigravity.token_usage")
      .map(({ payloadJson }) => JSON.parse(payloadJson));
    for (let turn = 0; turn < 2; turn++) {
      const accepted = await client.sendUserMessage(direct());
      await client.waitUntilThreadIdle(accepted);
      await vi.waitFor(() => expect(usage()).toHaveLength(turn + 1));
    }
    expect(usage().at(-1)).toMatchObject({
      inputTokens: 100, cacheReadTokens: 40, outputTokens: 7, llmCalls: 1, model: "gemini-4-neon"
    });
    const methods = onEvent.mock.calls.map(([event]) => event.method);
    expect(methods.indexOf("backend.antigravity.token_usage")).toBeLessThan(methods.indexOf("turn/completed"));
    expect(JSON.stringify(usage())).not.toContain("mock-secret");
  });

  it("sends validated native upload image bytes", async () => {
    const { client, records, cwd } = setup();
    const input = directImage(cwd);
    const accepted = await client.sendUserMessage(input);
    await client.waitUntilThreadIdle(accepted);
    expect(records().find(({ method }) => method === "session/prompt")?.params).toEqual({
      sessionId: accepted.threadId,
      prompt: [expect.objectContaining({ type: "text", text: expect.stringContaining("NEXUS_CONVERSATION_ID=") }), { type: "text", text: input.message }, { type: "image", mimeType: "image/png", data: pngData }]
    });
  });

  it("rejects image inputs when the agent lacks image capability", async () => {
    const { client, records, cwd } = setup("no-image");
    await expect(client.sendUserMessage(directImage(cwd))).rejects.toMatchObject({ reason: "image_unsupported" });
    expect(records().some(({ method }) => method === "session/prompt")).toBe(false);
  });

  it("rejects invalid image bytes and replaced upload files", async () => {
    const { client, records, cwd } = setup();
    await expect(client.sendUserMessage(directImage(cwd, "画像", Buffer.from("not an image")))).rejects.toMatchObject({ reason: "attachment_type" });
    const replaced = directImage(cwd);
    fs.writeFileSync(replaced.localAttachments![0]!.path, "replaced");
    await expect(client.sendUserMessage(replaced)).rejects.toMatchObject({ reason: "attachment_download" });
    expect(records().some(({ method }) => method === "session/prompt")).toBe(false);
  });

  it("rejects an image exceeding the byte limit", async () => {
    const { client, records, cwd } = setup();
    await expect(client.sendUserMessage(directImage(cwd, "画像", Buffer.alloc(5 * 1024 * 1024 + 1)))).rejects.toMatchObject({ reason: "attachment_size" });
    expect(records().some(({ method }) => method === "session/prompt")).toBe(false);
  });

  it.each([["normal", "authenticated"], ["session-auth", "required"], ["initialize-auth", "required"]] as const)("probes saved authentication without prompting (%s)", async (scenario, expected) => {
    const { client, records } = setup(scenario);
    expect(await Promise.all([client.getAuthStatus(), client.getAuthStatus()])).toEqual([expected, expected]);
    expect(await client.getAuthStatus()).toBe(expected);
    expect(records().filter(({ method }) => method === "initialize")).toHaveLength(1);
    expect(records().some(({ method }) => method === "authenticate" || method === "session/prompt")).toBe(false);
  });

  it("uses native browser authentication, verifies a fresh session without prompting, and preserves conversation bindings", async () => {
    const { acpArgs, client, records, onEvent, sessions } = setup();
    const raw = direct();
    const first = await client.sendUserMessage(raw);
    await client.waitUntilThreadIdle(first);
    const before = records().length;
    const login = client.startLogin();
    expect(login.status).toBe("started");
    if (login.status !== "started") throw new Error("login did not start");
    await expect(login.completion).resolves.toBe("completed");
    const during = records().slice(before);
    expect(during.filter((entry) => entry.method).map(({ method }) => method)).toEqual([
      "initialize", "authenticate", "initialize", "session/new", "session/close"
    ]);
    expect(during.find(({ method }) => method === "authenticate")?.params).toEqual({ methodId: "oauth-personal" });
    expect(during.filter(({ launchArgs }) => launchArgs).map(({ launchArgs }) => launchArgs)).toEqual([acpArgs, acpArgs]);
    expect(sessions.getBackendSession({ ...raw, backendKind: "antigravity" })?.backendSessionId).toBe(first.threadId);
    const second = await client.sendUserMessage(raw);
    expect(second.threadId).toBe(first.threadId);
    await client.waitUntilThreadIdle(second);
    expect(records().filter(({ method }) => method === "session/prompt")).toHaveLength(2);
    await vi.waitFor(() => expect(onEvent.mock.calls.filter(([event]) => event.method === "turn/completed")).toHaveLength(2));
  });

  it.each([
    ["login-unsupported", "unsupported", 0],
    ["login-failed", "failed", 1],
    ["login-verification-failed", "failed", 1]
  ] as const)("reports %s without falsely reporting authentication success", async (scenario, result, authenticateCount) => {
    const { client, records, onEvent } = setup(scenario);
    const login = client.startLogin();
    if (login.status !== "started") throw new Error("login did not start");
    await expect(login.completion).resolves.toBe(result);
    expect(records().filter(({ method }) => method === "authenticate")).toHaveLength(authenticateCount);
    expect(records().filter(({ method }) => method === "session/prompt")).toHaveLength(0);
    expect(onEvent).not.toHaveBeenCalled();
  });

  it("serializes login against ordinary sends and catalog requests, and cancels native authentication", async () => {
    const { client, records } = setup("login-wait");
    const login = client.startLogin();
    if (login.status !== "started") throw new Error("login did not start");
    expect(client.startLogin()).toEqual({ status: "in_progress" });
    await expect(client.sendUserMessage(direct())).rejects.toMatchObject({ reason: "login_in_progress" });
    await expect(client.listModels({})).rejects.toMatchObject({ reason: "login_in_progress" });
    await vi.waitFor(() => expect(records().some(({ method }) => method === "authenticate")).toBe(true));
    expect(client.cancelLogin()).toBe(true);
    await expect(login.completion).resolves.toBe("cancelled");
    expect(client.cancelLogin()).toBe(false);
    expect(records().filter(({ method }) => method === "session/prompt")).toHaveLength(0);
    expect(records().filter(({ method }) => method === "session/new")).toHaveLength(0);
    await expect(client.listModels({})).resolves.toMatchObject({ data: expect.any(Array) });
  });

  it("cancels during native initialization and does not start a browser flow afterwards", async () => {
    const { client, records } = setup("login-init-wait");
    const login = client.startLogin();
    if (login.status !== "started") throw new Error("login did not start");
    expect(client.cancelLogin()).toBe(true);
    await expect(login.completion).resolves.toBe("cancelled");
    expect(records().filter(({ method }) => method === "authenticate")).toHaveLength(0);
  });

  it("does not interrupt a running turn or model discovery to start authentication", async () => {
    const { client, records } = setup("cancel");
    const catalog = client.listModels({});
    expect(client.startLogin()).toEqual({ status: "busy" });
    await catalog;
    const turn = await client.sendUserMessage(direct());
    expect(client.startLogin()).toEqual({ status: "busy" });
    await client.interruptTurn(turn);
    await client.waitUntilThreadIdle(turn);
    expect(records().filter(({ method }) => method === "authenticate")).toHaveLength(0);
  });

  it("discovers and caches the Gemini catalog, closes the temporary session, and applies independent native selections", async () => {
    const { acpArgs, client, records, onEvent, sessions, cwd } = setup();
    const catalog = await client.listModels({});
    expect(catalog.data.map(({ model }) => model)).toEqual(["gemini-4-neon", "gemini-4-carbon", "gemini-3.8-flash", "claude-4-sonnet", "gpt-5", "gemini-4-orchestrator"]);
    expect(catalog.data[0]).toMatchObject({ isDefault: true, defaultReasoningEffort: "high" });
    expect(catalog.data[1]?.supportedReasoningEfforts?.map((effort) => effort.reasoningEffort)).toEqual(["low", "medium", "high"]);
    await client.listModels({});
    expect(records().map((entry) => entry.method).filter(Boolean)).toEqual(["initialize", "session/new", "session/close"]);
    expect(records()[0]?.launchArgs).toEqual([...acpArgs, "--process-per-session"]);
    expect(records().find(({ method }) => method === "initialize")?.params).toMatchObject({
      protocolVersion: 1, clientInfo: { name: "nexus" },
      clientCapabilities: { terminal: false, fs: { readTextFile: false, writeTextFile: false } }
    });
    const raw = direct({ model: "gemini-4-carbon", reasoningEffort: "low", cwd });
    const accepted = await client.sendUserMessage(raw);
    await vi.waitFor(() => expect(onEvent.mock.calls.some(([event]) => event.method === "turn/completed")).toBe(true));
    expect(sessions.getBackendSession({ ...raw, backendKind: "antigravity" })).toMatchObject({
      backendSessionId: accepted.threadId, backendSessionDirectory: cwd
    });
    expect(records().filter((entry) => entry.method === "session/set_config_option").map(({ params }) => params)).toEqual([
      { sessionId: accepted.threadId, configId: "model", value: "gemini-4-carbon" },
      { sessionId: accepted.threadId, configId: "thought_level", value: "low" }
    ]);
    expect(records().find((entry) => entry.method === "session/prompt")?.params).toEqual({
      sessionId: accepted.threadId, prompt: [expect.objectContaining({ type: "text", text: expect.stringContaining("NEXUS_CONVERSATION_ID=") }), { type: "text", text: raw.message }]
    });
    expect(records().filter((entry) => entry.method === "session/new").every(
      ({ params }) => JSON.stringify(params) === JSON.stringify({ cwd, mcpServers: [] })
    )).toBe(true);
    const events = onEvent.mock.calls.map(([event]) => event);
    expect(events.map(({ method }) => method)).toEqual(expect.arrayContaining([
      "turn/started", "item/updated", "item/completed", "backend.antigravity.tool_call",
      "backend.antigravity.tool_call_update", "backend.antigravity.plan", "backend.antigravity.config_option_update"
    ]));
    expect(JSON.parse(events.find(event => event.method === "backend.antigravity.tool_call_update")!.payloadJson).item).toMatchObject({
      id:"native-tool",kind:"execute",status:"completed",
      preview:{name:"run_command",title:"Run command",target:"printf worklog-probe",result:"Exit code: 0\nworklog-probe"}
    });
    expect(JSON.stringify(events)).toContain("thought");
    expect(JSON.stringify(events)).toContain("end_turn");
    expect(JSON.stringify(events)).not.toContain("mock-secret");
  });

  it.each([["normal", "session/resume"], ["load-only", "session/load"]])("binds and resumes a durable session with %s without replaying history", async (scenario, resumeMethod) => {
    const { client, newClient, records, onEvent } = setup(scenario);
    const raw = direct();
    const first = await client.sendUserMessage(raw);
    await client.waitUntilThreadIdle(first);
    await client.close();
    const second = await newClient().sendUserMessage(raw);
    expect(second.threadId).toBe(first.threadId);
    await vi.waitFor(() => expect(onEvent.mock.calls.filter(([event]) => event.method === "turn/completed")).toHaveLength(2));
    expect(records().find(({ method }) => method === resumeMethod)?.params).toMatchObject({ sessionId: first.threadId, mcpServers: [] });
    expect(records().filter(({ method }) => method === "session/prompt")).toHaveLength(2);
    expect(JSON.stringify(onEvent.mock.calls)).not.toContain("replayed history");
    expect(onEvent.mock.calls.some(([event]) => event.method === "backend.antigravity.usage_update")).toBe(false);
  });

  it("isolates every session in its own worker and releases only the least recently used idle ones", async () => {
    const { client, records } = setup();
    const send = async (conversationId: string) => {
      const turn = await client.sendUserMessage({ ...direct(), conversationId });
      await client.waitUntilThreadIdle(turn);
      return turn.threadId;
    };
    const threads: string[] = [];
    for (const name of ["a", "b", "c", "d"]) threads.push(await send(name));
    const closed = () => records().filter(({ method }) => method === "session/close")
      .map(({ params }) => (params as { sessionId: string }).sessionId);
    expect(records()[0]?.launchArgs).toContain("--process-per-session");
    await vi.waitFor(() => expect(closed()).toEqual([threads[0]]));
    await send("b");
    expect(records().filter(({ method }) => method === "session/resume")).toEqual([]);
    expect(await send("a")).toBe(threads[0]);
    expect(records().filter(({ method }) => method === "session/resume").map(({ params }) => params))
      .toEqual([expect.objectContaining({ sessionId: threads[0] })]);
    await vi.waitFor(() => expect(closed()).toEqual([threads[0], threads[2]]));
  });

  it("emits only valid active-turn usage snapshots after turn acceptance and before completion", async () => {
    const { client, onEvent } = setup("usage");
    const accepted = await client.sendUserMessage(direct());
    await vi.waitFor(() => expect(onEvent.mock.calls.some(([event]) => event.method === "turn/completed")).toBe(true));
    const events = onEvent.mock.calls.map(([event]) => event);
    const usage = events.filter(({ method }) => method === "backend.antigravity.usage_update");
    expect(usage.map(({ payloadJson }) => JSON.parse(payloadJson))).toEqual([
      { workspaceId: "default", conversationId: "direct", ...accepted, used: 42000, size: 1048576 },
      { workspaceId: "default", conversationId: "direct", ...accepted, used: 18002, size: 1048576 }
    ]);
    expect(events.findIndex(({ method }) => method === "turn/started")).toBeLessThan(events.indexOf(usage[0]!));
    expect(events.indexOf(usage[1]!)).toBeLessThan(events.findIndex(({ method }) => method === "turn/completed"));
  });

  it.each(["initialize-auth", "session-auth", "turn-auth", "usage-before-error"])("surfaces cached-auth failure from %s without recording a completed turn", async (scenario) => {
    const { client, onEvent, records } = setup(scenario);
    await expect(client.sendUserMessage(direct())).rejects.toMatchObject({ reason: "auth", message: expect.stringContaining("Providers screen") });
    expect(onEvent).not.toHaveBeenCalled();
    expect(records().filter(({ method }) => method === "session/prompt")).toHaveLength(["turn-auth", "usage-before-error"].includes(scenario) ? 1 : 0);
  });

  it.each([true, false])("takes delegation from the live ACP launch for sandbox=%s", async sandbox => {
    const { client } = setup("cancel", "never", sandbox);
    const turn = await client.sendUserMessage(direct());
    const owner = { ...turn, workspaceId: "default", backend: "antigravity" as const };
    expect(client.getTaskDelegationMode(owner)).toBe(sandbox ? "native_controlled" : "direct");
    expect(client.getTaskDelegationMode({ ...owner, workspaceId: "foreign" })).toBe("unverified");
    expect(client.getTaskDelegationMode({ ...owner, turnId: "obsolete" })).toBe("unverified");
    await client.interruptTurn(turn);
    expect(client.getTaskDelegationMode(owner)).toBe("unverified");
  });

  it.each([["on-request", "accept", "allow-native"], ["never", "decline", "reject-native"]] as const)(
    "bridges permission requests under %s using native one-time options", async (policy, decision, choice) => {
      const { acpArgs, client, records, onApprovalRequest, onEvent } = setup("permission", policy);
      const turn = await client.sendUserMessage(direct());
      const owner = { ...turn, workspaceId: "default", backend: "antigravity" as const };
      if (policy !== "never") expect(client.getTaskDelegationMode(owner)).not.toBe("direct");
      await vi.waitFor(() => expect(onApprovalRequest).toHaveBeenCalledOnce());
      const [approval] = onApprovalRequest.mock.calls[0]!;
      expect(client.getTaskDelegationMode(owner)).toBe("native_controlled");
      expect(approval).toMatchObject({ backendKind: "antigravity", method: "permission" });
      expect(approval.payloadJson).toContain("mock-secret-from-tool");
      expect(JSON.parse(approval.payloadJson)).toMatchObject({
        reason: "Antigravity execute · One-time permission requested."
      });
      await client.submitApproval({ requestKey: approval.requestKey, decision });
      await vi.waitFor(() => expect(onEvent.mock.calls.some(([event]) => event.method === "turn/completed")).toBe(true));
      expect(client.getTaskDelegationMode(owner)).toBe("unverified");
      expect(records()[0]?.launchArgs).toEqual(policy === "never" ? [...acpArgs, "--process-per-session", "--dangerously-skip-permissions"] : [...acpArgs, "--process-per-session"]);
      expect(records().find(({ id }) => id === "permission")?.result).toEqual({ outcome: { outcome: "selected", optionId: choice } });
    });

  it.each(["confirmed", "lost-after", "lost-before"] as const)(
    "awaits the actual ACP permission response write (%s), with no replay", async outcome => {
      const {client, records, onApprovalRequest} = setup("permission");
      const turn = await client.sendUserMessage(direct());
      await vi.waitFor(() => expect(onApprovalRequest).toHaveBeenCalledOnce());
      const [approval] = onApprovalRequest.mock.calls[0]!;
      const stdin = (client as any).connected.rpc.child.stdin;
      const originalWrite = stdin.write.bind(stdin);
      let release: (() => void) | undefined;
      let writes = 0;
      const spy = vi.spyOn(stdin,"write").mockImplementation((...args: any[]) => {
        const message = JSON.parse(String(args[0]));
        if (message.id !== "permission" || message.method) return originalWrite(...args);
        writes++;
        const callback = args[1] as (error?: Error | null) => void;
        if (outcome === "lost-before") {
          release = () => callback(new Error("test: disconnected before writing response"));
          return true;
        }
        // Use the real fixture pipe. Hold only the caller's write completion,
        // so the native process can consume the response while Nexus is forwarding.
        return originalWrite(args[0], (error?: Error | null) => {
          release = () => callback(error ?? (outcome === "lost-after" ? new Error("test: lost write completion") : null));
        });
      });
      try {
        let settled = false;
        const pending = client.submitApproval({requestKey:approval.requestKey, decision:"decline"})
          .finally(() => { settled = true; });
        const result = outcome === "confirmed"
          ? expect(pending).resolves.toBeUndefined()
          : expect(pending).rejects.toThrow("test:");
        await vi.waitFor(() => expect(release).toBeDefined());
        expect(settled).toBe(false);
        await expect(client.submitApproval({requestKey:approval.requestKey,decision:"decline"}))
          .rejects.toMatchObject({name:"ApprovalContextMissingError"});
        if(outcome !== "lost-before") {
          await vi.waitFor(() => expect(records().filter(({id}) => id === "permission")).toEqual([
            expect.objectContaining({result:{outcome:{outcome:"selected",optionId:"reject-native"}}})
          ]));
        }
        release!();
        await result;
        await client.waitUntilThreadIdle(turn);
        expect(writes).toBe(1);
        expect(records().filter(({id}) => id === "permission")).toHaveLength(outcome === "lost-before" ? 0 : 1);
      } finally { spy.mockRestore(); }
    });

  it("rejects a busy session and sends exactly one cancellation notification", async () => {
    const { client, records, onEvent } = setup("cancel");
    const input = direct();
    const turn = await client.sendUserMessage(input);
    await expect(client.sendUserMessage(input)).rejects.toMatchObject({ reason: "busy" });
    await client.interruptTurn(turn);
    await vi.waitFor(() => expect(onEvent.mock.calls.some(([event]) => event.payloadJson.includes('"status":"interrupted"'))).toBe(true));
    expect(records().filter(({ method }) => method === "session/prompt")).toHaveLength(1);
    const cancellations = records().filter(({ method }) => method === "session/cancel");
    expect(cancellations).toHaveLength(1);
    expect(cancellations[0]).not.toHaveProperty("id");
  });

  it("steers repeatedly without cancelling native work or completing the Nexus turn early", async () => {
    const { client, records, onEvent, cwd } = setup("steer");
    expect(client.getCapabilities().turnSteer).toBe(true);
    const first = await client.sendUserMessage(direct());
    const image = directImage(cwd);
    expect(await client.steerTurn({ ...first, ...image })).toEqual({ turnId: first.turnId });
    await vi.waitFor(() => expect(onEvent.mock.calls.some(([event]) => event.payloadJson.includes("after:画像を見て"))).toBe(true));
    expect(await client.getActiveTurn(first)).toEqual({ turnId: first.turnId });
    expect(onEvent.mock.calls.filter(([event]) => event.method === "turn/completed")).toHaveLength(0);
    const raw = { workspaceId: "default", conversationId: "direct", message: "finish" };
    expect(await client.steerTurn({ ...first, ...raw, origin: "human" })).toEqual({ turnId: first.turnId });
    await client.waitUntilThreadIdle(first);
    await vi.waitFor(() => expect(onEvent.mock.calls.filter(([event]) => event.method === "turn/completed")).toHaveLength(1));
    const events = onEvent.mock.calls.map(([event]) => event);
    expect(events.filter(({ method }) => method === "turn/started")).toHaveLength(1);
    expect(events.every(({ payloadJson }) => JSON.parse(payloadJson).turnId === first.turnId)).toBe(true);
    expect(events.filter(({ method }) => method === "item/completed").map(({ payloadJson }) => JSON.parse(payloadJson).item))
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ text: "before" }),
        expect.objectContaining({ text: "after:finish", phase: "final_answer" })
      ]));
    expect(records().filter(({ method }) => method === "session/prompt").map(({ params }) => params)).toEqual([
      { sessionId: first.threadId, prompt: [expect.objectContaining({ type: "text", text: expect.stringContaining("NEXUS_CONVERSATION_ID=") }), { type: "text", text: direct().message }] },
      { sessionId: first.threadId, prompt: [expect.objectContaining({ type: "text", text: expect.stringContaining("NEXUS_CONVERSATION_ID=") }), { type: "text", text: image.message }, { type: "image", mimeType: "image/png", data: pngData }] },
      { sessionId: first.threadId, prompt: [expect.objectContaining({ type: "text", text: expect.stringContaining("NEXUS_CONVERSATION_ID=") }), { type: "text", text: "finish" }] }
    ]);
    expect(records().filter(({ method }) => method === "session/cancel")).toHaveLength(0);
  });

  it("rejects permission overrides while steering", async () => {
    const { client, records } = setup("steer");
    const first = await client.sendUserMessage(direct());
    await expect(client.steerTurn({ ...first, ...direct({ approvalPolicy: "never" }) })).rejects.toMatchObject({ reason: "permissions" });
    expect(records().filter(({ method }) => method === "session/prompt")).toHaveLength(1);
    expect(await client.getActiveTurn(first)).toEqual({ turnId: first.turnId });
    await client.interruptTurn(first);
  });

  it("does not end the original turn when the overlapping prompt is rejected", async () => {
    const { client, onEvent } = setup("steer-rejected");
    const first = await client.sendUserMessage(direct());
    await expect(client.steerTurn({ ...first, ...direct() })).rejects.toMatchObject({ code: "antigravity_prompt_uncertain" });
    expect(await client.getActiveTurn(first)).toEqual({ turnId: first.turnId });
    expect(onEvent.mock.calls.filter(([event]) => event.method === "turn/completed")).toHaveLength(0);
    await client.interruptTurn(first);
    await client.waitUntilThreadIdle(first);
    await vi.waitFor(() => expect(onEvent.mock.calls.filter(([event]) => event.method === "turn/completed")).toHaveLength(1));
  });

  it("settles out-of-order prompt replies exactly once", async () => {
    const { client, onEvent } = setup("steer-out-of-order");
    const first = await client.sendUserMessage(direct());
    await expect(client.steerTurn({ ...first, ...direct() })).resolves.toEqual({ turnId: first.turnId });
    await client.waitUntilThreadIdle(first);
    await vi.waitFor(() => expect(onEvent.mock.calls.filter(([event]) => event.method === "turn/completed")).toHaveLength(1));
    expect(onEvent.mock.calls.filter(([event]) => event.method === "turn/started")).toHaveLength(1);
  });

  it("settles an interrupted handoff without acknowledging a cancelled steer", async () => {
    const { client, records, onEvent } = setup("steer-cancel-handoff");
    const first = await client.sendUserMessage(direct());
    const steer = client.steerTurn({ ...first, ...direct() });
    const rejected = expect(steer).rejects.toMatchObject({ code: "antigravity_prompt_uncertain" });
    await vi.waitFor(() => expect(records().filter(({ method }) => method === "session/prompt")).toHaveLength(2));
    await client.interruptTurn(first);
    await rejected;
    await client.waitUntilThreadIdle(first);
    await vi.waitFor(() => expect(onEvent.mock.calls.filter(([event]) => event.method === "turn/completed")).toHaveLength(1));
    expect(onEvent.mock.calls.find(([event]) => event.method === "turn/completed")?.[0].payloadJson).toContain('"status":"interrupted"');
    expect(records().filter(({ method }) => method === "session/cancel")).toHaveLength(1);
  });

  it("reports a disconnected handoff as uncertain without replaying either prompt", async () => {
    const { client, records, onEvent } = setup("steer-disconnect");
    const first = await client.sendUserMessage(direct());
    await expect(client.steerTurn({ ...first, ...direct() })).rejects.toMatchObject({ code: "antigravity_prompt_uncertain" });
    await client.waitUntilThreadIdle(first);
    await vi.waitFor(() => expect(onEvent.mock.calls.filter(([event]) => event.method === "turn/failed")).toHaveLength(1));
    expect(records().filter(({ method }) => method === "session/prompt")).toHaveLength(2);
  });

  it("projects a live assistant snapshot and native activity into the durable conversation feed", async () => {
    const { client, sessions, onEvent, cwd } = setup("cancel");
    const projector = new ConversationEventProjector(sessions, "default", cwd);
    onEvent.mockImplementation((event) => projector.onBackendEvent({ backend: "antigravity", ...event }));
    const service = new ConversationService({
      store: sessions, workspaceId: "default",
      forward: async (input) => ({
        ...await client.sendUserMessage({ workspaceId: "default", ...input }), mode: "start", backend: "antigravity"
      }),
      onAccepted: (result) => projector.onAccepted(result)
    });
    const raw = direct();
    const result = await service.send({
      conversationId: raw.conversationId, message: raw.message,
      origin: "human", actorId: "native:author", clientRequestId: "message-id", inputKey: "native:message-id"
    });
    if (result.status !== "accepted") throw new Error("expected an accepted send");
    await vi.waitFor(() => {
      const messages = sessions.conversations.listMessages("default", raw.conversationId, 10);
      expect(messages).toContainEqual(expect.objectContaining({ text: "before", phase: "streaming", committedSeq:null }));
      expect(sessions.conversations.listEvents("default", raw.conversationId, 0, 30))
        .not.toContainEqual(expect.objectContaining({ type: "antigravity.activity" }));
    });
    await client.interruptTurn(result);
    await vi.waitFor(() => expect(sessions.conversations.listTurns("default", raw.conversationId, 10)[0])
      .toMatchObject({ status: "interrupted" }));
    expect(sessions.conversations.listMessages("default",raw.conversationId,10))
      .toContainEqual(expect.objectContaining({text:"before",phase:"partial",committedSeq:expect.any(Number)}));
  });

  it("dispatches queued inputs and throttles owned Browser tabs after actual ACP completion without native question support", async () => {
    const { client, sessions, onEvent, cwd, records } = setup();
    const agent = new CompositeBackendClient({defaultBackend:"antigravity",backendSessionStore:sessions,backends:{antigravity:client}});
    const projector = new ConversationEventProjector(sessions,"default",cwd);
    onEvent.mockImplementation(event=>projector.onBackendEvent({backend:"antigravity",...event}));
    const service = new ConversationService({store:sessions,workspaceId:"default",
      forward:async input=>({...await agent.sendUserMessage({...input,workspaceId:"default"}),mode:"start",backend:"antigravity"}),
      onAccepted:result=>projector.onAccepted(result)});
    const model=(await client.listModels({})).data.find(item=>item.isDefault)!;
    const queue=new InputQueue({store:sessions,service,workspaceId:"default",agent,
      effectiveSettings:()=>({backend:"antigravity",model:model.model,reasoningEffort:null}),canDispatch:()=>true,notifyChanged:()=>{}});
    cleanups.push(()=>queue.stop());
    const id="direct";
    const first=await service.send({conversationId:id,message:"first",backend:"antigravity",origin:"human",
      actorId:"authenticated_operator",clientRequestId:"first",inputKey:"first"});
    if(first.status!=="accepted")throw Error("expected accepted input");
    await client.waitUntilThreadIdle(first);
    await vi.waitFor(()=>expect(sessions.conversations.listTurns("default",id,10)[0]).toMatchObject({status:"completed"}));
    // Public question APIs must continue to reject unsupported capabilities.
    await expect(agent.listPendingQuestions({backend:"antigravity"})).rejects.toThrow("does not support question list");
    const policy=createBrowserOwnerPolicy({store:sessions,workspaceId:"default",service,agent});
    const apply=vi.fn(async()=>{});
    await policy({kind:"thread",workspaceId:"default",conversationId:id},false,apply);
    expect(apply).toHaveBeenCalledExactlyOnceWith("throttle");
    const queued=await queue.enqueue(id,"authenticated_operator",{clientRequestId:"second",input:{text:"second",fileRefs:[],artifactIds:[]}});
    queue.start();
    await vi.waitFor(()=>expect(queue.receipt(id,queued.item.id)).toMatchObject({status:"accepted"}),{timeout:8000});
    await client.waitUntilThreadIdle(first);
    await vi.waitFor(()=>expect(sessions.conversations.listTurns("default",id,10)).toHaveLength(2));
    expect(records().filter(({method})=>method==="session/prompt")).toHaveLength(2);
    expect(queue.view(id).paused).toBe(false);
    await queue.stop();
  });

  it("surfaces an uncertain send and never replays the prompt after disconnect", async () => {
    const { client, records, onEvent } = setup("disconnect");
    await expect(client.sendUserMessage(direct())).rejects.toMatchObject({ code: "antigravity_prompt_uncertain" });
    await client.listModels({});
    expect(records().filter(({ method }) => method === "session/prompt")).toHaveLength(1);
    expect(onEvent).not.toHaveBeenCalled();
  });

  it("rejects bad model effort pairs and unconfirmed config replies before prompting", async () => {
    const { client, records } = setup("config-mismatch");
    await expect(client.sendUserMessage(direct({ model: "gemini-4-carbon", reasoningEffort: "xhigh" }))).rejects.toMatchObject({ reason: "model" });
    await expect(client.sendUserMessage(direct({ model: "gemini-4-carbon", reasoningEffort: "high" }))).rejects.toMatchObject({ reason: "model" });
    expect(records().filter(({ method }) => method === "session/prompt")).toHaveLength(0);
  });

  it("accepts automation text on the same native prompt path as human input", async () => {
    const { client, records } = setup();
    const result = await client.sendUserMessage({ workspaceId: "default", conversationId: "shared", message: "shared text", origin: "cron" });
    expect(result.threadId).toBeTruthy();
    expect(records().filter(({ method }) => method === "session/prompt")).toHaveLength(1);
  });

  it.each(["on-request", "never"])("passes the independent terminal sandbox flag with %s", async (policy) => {
    const { acpArgs,client,records,onEvent} = setup("normal",policy,true);
    await client.sendUserMessage(direct());
    await vi.waitFor(() => expect(onEvent.mock.calls.some(([event])=>event.method==="turn/completed")).toBe(true));
    expect(records()[0]?.launchArgs).toEqual([...acpArgs,"--process-per-session","--sandbox",...(policy==="never"?["--dangerously-skip-permissions"]:[])]);
  });

  it("rejects per-turn permissions before starting ACP", async () => {
    const { client, records } = setup();
    await expect(client.sendUserMessage(direct({ approvalPolicy: "never" }))).rejects.toMatchObject({ reason: "permissions" });
    await expect(client.sendUserMessage(direct({ sandboxMode: "danger-full-access" }))).rejects.toMatchObject({ reason: "permissions" });
    expect(records()).toEqual([]);
  });

  it.each([["untrusted", false, "approval_policy"], ["on-failure", true, "approval_policy"],
    ["never", null, "sandbox"], ["on-request", null, "sandbox"]] as const)(
    "rejects unsupported settings %s / %s before starting ACP", async (approval, sandbox, reason) => {
    const { client, records } = setup("normal", approval, sandbox);
    await expect(client.sendUserMessage(direct())).rejects.toMatchObject({ reason });
    expect(records()).toEqual([]);
  });
});
