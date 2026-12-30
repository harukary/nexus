import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { createClaudeBackendAdapter } from "../../src/backends/adapters/claude.js";
import { ClaudeCliClient, type ClaudeSupportedModel } from "../../src/backends/claude/client.js";

// Shape observed from Claude Code 2.1.310 `supportedModels()`.
const SUPPORTED_MODELS: ClaudeSupportedModel[] = [
  { value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default (recommended)", description: "Recommended", supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
  { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus 5.5", description: "Opus", supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
  { value: "sonnet", resolvedModel: "claude-sonnet-5-5", displayName: "Sonnet 5.5", description: "Sonnet", supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
  { value: "haiku", resolvedModel: "claude-haiku-5-5", displayName: "Haiku 5.5", description: "Haiku", supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
  { value: "claude-haiku-4-5-20251001", resolvedModel: "claude-haiku-4-5-20251001", displayName: "Haiku 4.5", description: "Previous Haiku" }
];

describe("ClaudeCliClient", () => {
  it.each([
    { events: [{ permissionMode: "plan" }], expected: "native_controlled" },
    { events: [{ permissionMode: "bypassPermissions" }], expected: "direct" },
    { events: [{ permissionMode: "bypassPermissions", parent_tool_use_id: "child" }], expected: "unverified" },
    { events: [{ permissionMode: "bypassPermissions" }], sandbox: { enabled: true }, expected: "native_controlled" },
    { events: [{ permissionMode: "bypassPermissions" }], sandbox: "unreadable", expected: "unverified" },
    { events: [{ permissionMode: "custom" }, { permissionMode: "plan", parent_tool_use_id: "child" },
      { permissionMode: "plan", session_id: "foreign" }], expected: "unverified" },
    { events: [{ permissionMode: "bypassPermissions" }, { subtype: "status", permissionMode: "dontAsk" },
      { subtype: "status", permissionMode: "bypassPermissions" }], expected: "native_controlled" }
  ])("uses only same-session native permission evidence: $events, sandbox $sandbox", async ({ events, sandbox, expected }) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-claude-home-"));
    fs.writeFileSync(path.join(home, "settings.json"), sandbox === "unreadable" ? "{" : JSON.stringify({ sandbox }));
    const client = new ClaudeCliClient({ command: process.execPath, cwd: process.cwd(), skipPermissions: true,
      env: { ...process.env, CLAUDE_HOME: home } });
    const buildArgs = (client as any).buildArgs.bind(client);
    (client as any).buildArgs = (input: unknown) => [path.resolve("tests/fixtures/mock-claude-cli.mjs"), ...buildArgs(input)];
    const adapter = createClaudeBackendAdapter(client);
    try {
      const sent = await client.sendUserMessage({ workspaceId: "default", conversationId: "permission-turn",
        message: "HARNESS_PERMISSIONS:" + JSON.stringify(events) });
      const owner = { ...sent, workspaceId: "default", backend: "claude" as const };
      expect(adapter.getTaskDelegationMode?.(owner)).toBe(expected);
      expect(adapter.getTaskDelegationMode?.({ ...owner, turnId: "previous" })).toBe("unverified");
      expect(adapter.getTaskDelegationMode?.({ ...owner, workspaceId: "another" })).toBe("unverified");
      await client.close();
      expect(adapter.getTaskDelegationMode?.(owner)).toBe("unverified");
    } finally { await client.close(); fs.rmSync(home, { recursive: true, force: true }); }
  });

  it("revalidates sender state before spawning a native turn", async () => {
    const client = new ClaudeCliClient({ command: "/nonexistent/claude", cwd: process.cwd() });
    const spawn = vi.spyOn(client as any, "spawnTurn");
    try {
      await expect(client.sendUserMessage({ workspaceId: "default", conversationId: "paused", message: "work",
        beforeDispatch: () => { throw new Error("goal paused"); } })).rejects.toThrow("goal paused");
      expect(spawn).not.toHaveBeenCalled();
    } finally { await client.close(); }
  });
  it("resumes in the persisted project directory", async () => {
    const rememberSessionBinding = vi.fn();
    const client = new ClaudeCliClient({ command: process.execPath, cwd: "/nonexistent-harness-workspace",
      resolveSessionBinding: () => "known-session", resolveSessionDirectory: () => process.cwd(), rememberSessionBinding });
    const originalBuildArgs = (client as any).buildArgs.bind(client);
    (client as any).buildArgs = (input: unknown) => [path.resolve("tests/fixtures/mock-claude-cli.mjs"), ...originalBuildArgs(input)];
    try {
      const sent = await client.sendUserMessage({ workspaceId: "default", conversationId: "project", message: "hello" });
      await client.waitUntilThreadIdle({ threadId: sent.threadId });
      expect(rememberSessionBinding).toHaveBeenCalledWith(expect.objectContaining({ directory: process.cwd() }));
    } finally { await client.close(); }
  });

  it("injects the owning conversation into tool environments and removes foreign session identities", async () => {
    const events: string[] = [];
    const client = new ClaudeCliClient({ command: process.execPath, cwd: process.cwd(),
      env: { ...process.env, CODEX_THREAD_ID: "foreign", OPENCODE_SESSION_ID: "foreign" },
      onStreamEvent: (event) => events.push(event.payloadJson) });
    const originalBuildArgs = (client as any).buildArgs.bind(client);
    (client as any).buildArgs = (input: unknown) => [path.resolve("tests/fixtures/mock-claude-cli.mjs"), ...originalBuildArgs(input)];
    try {
      const sent = await client.sendUserMessage({ workspaceId: "owner-workspace", conversationId: "owner-conversation", message: "HARNESS_ENV" });
      await client.waitUntilThreadIdle({ threadId: sent.threadId });
      const completed = events.map((event) => JSON.parse(event)).find((event) => event.item?.type === "agentMessage");
      const prefix = "mock claude response: ";
      expect(JSON.parse(completed.item.text.slice(prefix.length))).toEqual({ NEXUS_CONVERSATION_ID: "owner-conversation",
        NEXUS_WORKSPACE_ID: "owner-workspace", NEXUS_BACKEND_KIND: "claude", NEXUS_THREAD_ID: sent.threadId,
        CODEX_THREAD_ID: null, OPENCODE_SESSION_ID: null });
    } finally { await client.close(); }
  });

  it("rejects unsupported permission overrides before spawning a process", async () => {
    const client = new ClaudeCliClient({ command: "/nonexistent/claude", cwd: process.cwd() });
    await expect(client.sendUserMessage({ workspaceId: "default", conversationId: "permissions", message: "test",
      overrides: { sandboxMode: "read-only" } })).rejects.toThrow("does not support per-turn overrides");
    await client.close();
  });

  it.each([{ sandboxMode: "read-only" as const }, { approvalPolicy: "never" as const }])("rejects permission overrides while busy without interrupting the current turn: %j", async (overrides) => {
    let sessionId: string | null = null;
    const client = new ClaudeCliClient({ command: process.execPath, cwd: process.cwd(),
      resolveSessionBinding: () => sessionId, rememberSessionBinding: (binding) => { sessionId = binding.threadId; } });
    const originalBuildArgs = (client as any).buildArgs.bind(client);
    (client as any).buildArgs = (input: unknown) => [path.resolve("tests/fixtures/mock-claude-interrupt.mjs"), ...originalBuildArgs(input)];
    const steer = vi.spyOn(client, "steerTurn");
    try {
      const sent = await client.sendUserMessage({ workspaceId: "default", conversationId: "busy", message: "wait" });
      await expect(client.sendUserMessage({ workspaceId: "default", conversationId: "busy", message: "restricted", overrides }))
        .rejects.toThrow("does not support per-turn overrides");
      expect(steer).not.toHaveBeenCalled();
      expect(await client.getActiveTurn({ threadId: sent.threadId })).toEqual({ turnId: sent.turnId });
      await client.interruptTurn({ threadId: sent.threadId, turnId: sent.turnId });
    } finally { await client.close(); }
  });

  it("does not stop a Claude turn when an explicit idle wait times out", async () => {
    const client = new ClaudeCliClient({ command: process.execPath, cwd: process.cwd() });
    const originalBuildArgs = (client as any).buildArgs.bind(client);
    (client as any).buildArgs = (input: unknown) => [path.resolve("tests/fixtures/mock-claude-interrupt.mjs"), ...originalBuildArgs(input)];
    try {
      const sent = await client.sendUserMessage({ workspaceId: "default", conversationId: "idle", message: "wait" });
      await expect(client.waitUntilThreadIdle({ threadId: sent.threadId, timeoutMs: 30 })).rejects.toThrow("timed out waiting for claude thread idle");
      expect(await client.getActiveTurn({ threadId: sent.threadId })).toEqual({ turnId: sent.turnId });
      await client.interruptTurn(sent);
    } finally { await client.close(); }
  });

  it("rejects start-only input while busy without steering the running turn", async () => {
    let sessionId: string | null = null;
    const client = new ClaudeCliClient({ command: process.execPath, cwd: process.cwd(),
      resolveSessionBinding: () => sessionId, rememberSessionBinding: (binding) => { sessionId = binding.threadId; } });
    const originalBuildArgs = (client as any).buildArgs.bind(client);
    (client as any).buildArgs = (input: unknown) => [path.resolve("tests/fixtures/mock-claude-interrupt.mjs"), ...originalBuildArgs(input)];
    try {
      const sent = await client.sendUserMessage({ workspaceId: "default", conversationId: "busy", message: "wait" });
      await expect(client.sendUserMessage({ workspaceId: "default", conversationId: "busy", message: "continue", requireStart: true }))
        .rejects.toThrow("already has active turn");
      expect(await client.getActiveTurn({ threadId: sent.threadId })).toEqual({ turnId: sent.turnId });
      await client.interruptTurn({ threadId: sent.threadId, turnId: sent.turnId });
    } finally { await client.close(); }
  });

  it("runs claude -p with Haiku for smoke and emits assistant output", async () => {
    const streamEvents: Array<{ method: string; payloadJson: string }> = [];
    const lifecycleEvents: Array<{ eventType: string; payloadJson: string }> = [];
    const remembered: Array<{ workspaceId: string; conversationId: string; threadId: string }> = [];
    const client = new ClaudeCliClient({
      command: process.execPath,
      cwd: process.cwd(),
      env: process.env,
      defaultModel: "haiku",
      allowedTools: ["Read"],
      additionalDirectories: [process.cwd()],
      resolveSessionBinding: () => null,
      rememberSessionBinding: (input) => remembered.push(input),
      onStreamEvent: (event) => streamEvents.push(event),
      onLifecycleEvent: (event) => lifecycleEvents.push(event)
    });
    (client as any).options.command = process.execPath;
    const fixturePath = path.resolve("tests/fixtures/mock-claude-cli.mjs");
    const originalBuildArgs = (client as any).buildArgs.bind(client);
    const capturedArgs: string[][] = [];
    (client as any).buildArgs = (input: unknown) => {
      const args = [fixturePath, ...originalBuildArgs(input)];
      capturedArgs.push(args);
      return args;
    };

    const sent = await client.sendUserMessage({
      workspaceId: "default",
      conversationId: "dm:claude",
      message: "hello",
      overrides: { model: "haiku" }
    });
    await client.waitUntilThreadIdle({ threadId: sent.threadId, timeoutMs: 10_000 });

    expect(capturedArgs[0]).toContain("-p");
    expect(capturedArgs[0]).toContain("--model");
    expect(capturedArgs[0]).toContain("haiku");
    expect(remembered[0]).toMatchObject({ workspaceId: "default", conversationId: "dm:claude", threadId: sent.threadId });
    expect(lifecycleEvents.map((event) => event.eventType)).toContain("backend.claude.turn_started");
    expect(lifecycleEvents.map((event) => event.eventType)).toContain("backend.claude.turn_completed");
    expect(streamEvents.some((event) => event.method === "item/completed" && event.payloadJson.includes("mock claude response: hello"))).toBe(true);
    await client.close();
  });

  it("emits a completion signal only for a real compact_boundary system message", async () => {
    const lifecycleEvents: Array<{ eventType: string; payloadJson: string }> = [];
    const client = new ClaudeCliClient({
      command: process.execPath, cwd: process.cwd(),
      onLifecycleEvent: (event) => lifecycleEvents.push(event)
    });
    const fixturePath = path.resolve("tests/fixtures/mock-claude-cli.mjs");
    const originalBuildArgs = (client as any).buildArgs.bind(client);
    (client as any).buildArgs = (input: unknown) => [fixturePath, ...originalBuildArgs(input)];
    try {
      const sent = await client.sendUserMessage({
        workspaceId: "default", conversationId: "dm:claude", message: "COMPACT_BOUNDARY_TEST"
      });
      await client.waitUntilThreadIdle({ threadId: sent.threadId, timeoutMs: 10_000 });
      const boundaries = lifecycleEvents.filter((event) => event.eventType === "backend.claude.compaction_completed");
      expect(boundaries).toHaveLength(1);
      const reports = lifecycleEvents.filter(e => e.eventType === "backend.claude.usage").map(e => JSON.parse(e.payloadJson));
      expect(reports[0]).toMatchObject({ resultIndex: 1, resultId: "first", segmentId: expect.any(String) });
      expect(reports[1]).toMatchObject({ resultIndex: 2, resultId: "second", segmentId: reports[0].segmentId });
      expect(JSON.parse(boundaries[0]!.payloadJson)).toMatchObject({
        workspaceId: "default", conversationId: "dm:claude", threadId: sent.threadId
      });
    } finally {
      await client.close();
    }
  });

  it("lists the CLI's supported models by concrete ID with the CLAUDE_HOME env and caches success", async () => {
    const calls: Array<{ command: string; env: NodeJS.ProcessEnv }> = [];
    const client = new ClaudeCliClient({
      command: "/opt/claude",
      cwd: process.cwd(),
      env: { CLAUDE_HOME: "/tmp/nexus-claude-home" },
      defaultModel: "claude-haiku-4-5-20251001",
      readSupportedModels: async (input) => {
        calls.push({ command: input.command, env: input.env });
        return SUPPORTED_MODELS;
      }
    });

    const models = await client.listModels();
    await client.listModels();

    expect(models.data.map((item) => item.model)).toEqual([
      "claude-opus-5-5",
      "claude-sonnet-5-5",
      "claude-haiku-5-5",
      "claude-haiku-4-5-20251001"
    ]);
    expect(models.data[0]).toMatchObject({ displayName: "Claude Opus 5.5", defaultReasoningEffort: "medium" });
    expect(models.data[0]?.supportedReasoningEfforts?.map((item) => item.reasoningEffort)).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(models.data[3]).toMatchObject({ supportedReasoningEfforts: [] });
    expect(models.data[3]).not.toHaveProperty("defaultReasoningEffort");
    expect(models.data.filter((item) => item.isDefault).map((item) => item.model)).toEqual(["claude-haiku-4-5-20251001"]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ command: "/opt/claude", env: { CLAUDE_CONFIG_DIR: "/tmp/nexus-claude-home" } });
    await client.close();
  });

  it("answers from the cached list and refreshes it in the background once stale", async () => {
    let now = 0;
    let reads = 0;
    let releaseRefresh!: () => void;
    const client = new ClaudeCliClient({
      command: "claude",
      cwd: process.cwd(),
      now: () => now,
      readSupportedModels: async () => {
        reads += 1;
        if (reads === 1) return SUPPORTED_MODELS;
        await new Promise<void>((resolve) => { releaseRefresh = resolve; });
        return [{ value: "claude-opus-6", displayName: "Opus 6", description: "new" }];
      }
    });

    await client.listModels();
    now = 31 * 60_000;
    // Stale: still answered immediately from memory while the probe runs.
    const stale = await client.listModels();
    expect(stale.data[0]?.model).toBe("claude-opus-5-5");
    expect(reads).toBe(2);
    releaseRefresh();
    await vi.waitFor(async () => expect((await client.listModels()).data.map((item) => item.model)).toEqual(["claude-opus-6"]));
    await client.close();
  });

  it("keeps the last list and reports a lifecycle event when a background refresh fails", async () => {
    let reads = 0;
    const events: Array<{ eventType: string; payloadJson: string }> = [];
    const client = new ClaudeCliClient({
      command: "claude",
      cwd: process.cwd(),
      onLifecycleEvent: (event) => events.push(event),
      readSupportedModels: async () => {
        reads += 1;
        if (reads === 1) return SUPPORTED_MODELS;
        throw new Error("probe failed");
      }
    });
    await client.listModels();
    client.warmModels();
    await vi.waitFor(() => expect(events.map((event) => event.eventType)).toContain("backend.claude.models_refresh_failed"));
    expect(JSON.parse(events[0]!.payloadJson)).toEqual({ message: "probe failed", servingCachedList: true });
    expect((await client.listModels()).data[0]?.model).toBe("claude-opus-5-5");
    await client.close();
  });

  it("does not let a probe started before invalidateModels overwrite the new list", async () => {
    const releases: Array<(rows: ClaudeSupportedModel[]) => void> = [];
    const client = new ClaudeCliClient({
      command: "claude",
      cwd: process.cwd(),
      readSupportedModels: () => new Promise((resolve) => releases.push(resolve))
    });
    client.warmModels();
    client.invalidateModels();
    expect(releases).toHaveLength(2);
    releases[1]!([{ value: "claude-sonnet-5-5", displayName: "Sonnet 5.5", description: "after login" }]);
    releases[0]!(SUPPORTED_MODELS);
    await vi.waitFor(async () => expect((await client.listModels()).data.map((item) => item.model)).toEqual(["claude-sonnet-5-5"]));
    await client.close();
  });

  it("leaves the model to Claude Code when none is configured", async () => {
    const lifecycleEvents: Array<{ eventType: string; payloadJson: string }> = [];
    const client = new ClaudeCliClient({
      command: process.execPath,
      cwd: process.cwd(),
      defaultModel: "",
      readSupportedModels: async () => SUPPORTED_MODELS,
      onLifecycleEvent: (event) => lifecycleEvents.push(event)
    });
    const models = await client.listModels();
    expect(models.data.filter((item) => item.isDefault).map((item) => item.model)).toEqual(["claude-opus-5-5"]);

    const fixturePath = path.resolve("tests/fixtures/mock-claude-cli.mjs");
    const originalBuildArgs = (client as any).buildArgs.bind(client);
    const capturedArgs: string[][] = [];
    (client as any).buildArgs = (input: unknown) => {
      const args = [fixturePath, ...originalBuildArgs(input)];
      capturedArgs.push(args);
      return args;
    };
    const sent = await client.sendUserMessage({ workspaceId: "default", conversationId: "dm:claude-default", message: "hello" });
    await client.waitUntilThreadIdle({ threadId: sent.threadId, timeoutMs: 10_000 });

    expect(capturedArgs[0]).not.toContain("--model");
    const started = lifecycleEvents.find((event) => event.eventType === "backend.claude.turn_started");
    expect(JSON.parse(started!.payloadJson)).toMatchObject({ model: "claude-opus-5-5", modelSource: "claude_code_default" });
    await client.close();
  });

  it("marks an alias default model on its concrete row", async () => {
    const client = new ClaudeCliClient({
      command: "claude",
      cwd: process.cwd(),
      defaultModel: "sonnet",
      readSupportedModels: async () => SUPPORTED_MODELS
    });
    const models = await client.listModels();
    expect(models.data.filter((item) => item.isDefault).map((item) => item.model)).toEqual(["claude-sonnet-5-5"]);
    await client.close();
  });

  it("surfaces a model list failure instead of serving a stale catalog, then retries", async () => {
    let attempts = 0;
    const client = new ClaudeCliClient({
      command: "claude",
      cwd: process.cwd(),
      readSupportedModels: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("not logged in");
        return SUPPORTED_MODELS;
      }
    });
    await expect(client.listModels()).rejects.toThrow("not logged in");
    await expect(client.listModels()).resolves.toMatchObject({ data: expect.arrayContaining([expect.objectContaining({ model: "claude-opus-5-5" })]) });
    expect(attempts).toBe(2);
    await client.close();
  });

  it("passes supported non-Haiku full model overrides through to Claude CLI", async () => {
    const client = new ClaudeCliClient({
      command: process.execPath,
      cwd: process.cwd(),
      defaultModel: "haiku"
    });
    const fixturePath = path.resolve("tests/fixtures/mock-claude-cli.mjs");
    const originalBuildArgs = (client as any).buildArgs.bind(client);
    const capturedArgs: string[][] = [];
    (client as any).buildArgs = (input: unknown) => {
      const args = [fixturePath, ...originalBuildArgs(input)];
      capturedArgs.push(args);
      return args;
    };

    const sent = await client.sendUserMessage({
        workspaceId: "default",
        conversationId: "dm:claude-sonnet",
        message: "hello",
        overrides: { model: "claude-sonnet-5-5" }
      });
    await client.waitUntilThreadIdle({ threadId: sent.threadId, timeoutMs: 10_000 });

    expect(capturedArgs[0]).toContain("--model");
    expect(capturedArgs[0]).toContain("claude-sonnet-5-5");
    await client.close();
  });

  it("rejects unsupported model overrides before spawning Claude CLI", async () => {
    const client = new ClaudeCliClient({
      command: process.execPath,
      cwd: process.cwd(),
      defaultModel: "haiku"
    });

    await expect(
      client.sendUserMessage({
        workspaceId: "default",
        conversationId: "dm:claude",
        message: "hello",
        overrides: { model: "not-a-claude-model" }
      })
    ).rejects.toThrow("unsupported claude model");
    await client.close();
  });

  it("surfaces stale Claude session stderr when the CLI reports a missing conversation", async () => {
    const client = new ClaudeCliClient({
      command: process.execPath,
      cwd: process.cwd(),
      defaultModel: "haiku"
    });
    const fixturePath = path.resolve("tests/fixtures/mock-claude-cli-error.mjs");
    const originalBuildArgs = (client as any).buildArgs.bind(client);
    (client as any).buildArgs = (input: unknown) => [fixturePath, ...originalBuildArgs(input)];

    const sent = await client.sendUserMessage({
      workspaceId: "default",
      conversationId: "dm:claude-error",
      message: "hello"
    });

    await expect(client.waitUntilThreadIdle({ threadId: sent.threadId, timeoutMs: 10_000 })).rejects.toThrow(
      /No conversation found with session ID/
    );
    await client.close();
  });
});

it("interrupts the active process, resumes the same session and emits each completed message once", async () => {
  let binding: string | null = null;
  const events: Array<{ eventType: string; payloadJson: string }> = [];
  const outputs: Array<{ method: string; payloadJson: string }> = [];
  const client = new ClaudeCliClient({
    command: process.execPath, cwd: process.cwd(), resolveSessionBinding: () => binding,
    rememberSessionBinding: ({ threadId }) => { binding = threadId; },
    onLifecycleEvent: (e) => events.push(e), onStreamEvent: (e) => outputs.push(e)
  });
  const args: string[][] = [];
  const build = (client as any).buildArgs.bind(client);
  (client as any).buildArgs = (input: unknown) => { const result = [path.resolve("tests/fixtures/mock-claude-interrupt.mjs"), ...build(input)]; args.push(result); return result; };
  try {
    const first = await client.sendUserMessage({ workspaceId: "default", conversationId: "dm:test", message: "wait", overrides: { reasoningEffort: "high" } });
    const next = await client.sendUserMessage({ workspaceId: "default", conversationId: "dm:test", message: "replacement" });
    expect(next.threadId).toBe(first.threadId);
    expect(next.turnId).not.toBe(first.turnId);
    await client.waitUntilThreadIdle({ threadId: next.threadId });
    expect(args[1]).toEqual(expect.arrayContaining(["--resume", first.threadId, "--effort", "high"]));
    expect(events.filter((e) => e.eventType === "backend.claude.turn_interrupted")).toHaveLength(1);
    expect(events.filter((e) => e.eventType === "backend.claude.turn_failed")).toHaveLength(0);
    expect(outputs.filter((e) => e.method === "item/completed").map((e) => JSON.parse(e.payloadJson).item.text)).toEqual(["working", "replacement"]);
  } finally { await client.close(); }
});

it("stops the active Claude process without starting a replacement turn", async () => {
  const events: string[] = [];
  const client = new ClaudeCliClient({ command: process.execPath, cwd: process.cwd(), onLifecycleEvent: e => events.push(e.eventType) });
  const build = (client as any).buildArgs.bind(client);
  (client as any).buildArgs = (input: unknown) => [path.resolve("tests/fixtures/mock-claude-interrupt.mjs"), ...build(input)];
  try {
    const sent = await client.sendUserMessage({ workspaceId: "default", conversationId: "dm:stop", message: "wait" });
    await client.interruptTurn(sent);
    expect(await client.getActiveTurn(sent)).toBeNull();
    expect(events.filter(e => e === "backend.claude.turn_started")).toHaveLength(1);
    expect(events.filter(e => e === "backend.claude.turn_interrupted")).toHaveLength(1);
  } finally { await client.close(); }
});

it("passes opt-in MCP restriction flags on new and steered turns while keeping defaults unchanged", async () => {
  let binding: string | null = null;
  const client = new ClaudeCliClient({
    command: process.execPath, cwd: process.cwd(), resolveSessionBinding: () => binding,
    rememberSessionBinding: ({ threadId }) => { binding = threadId; }
  });
  const captured: string[][] = [];
  const build = (client as any).buildArgs.bind(client);
  (client as any).buildArgs = (input: unknown) => {
    const args = [path.resolve("tests/fixtures/mock-claude-cli.mjs"), ...build(input)];
    captured.push(args);
    return args;
  };
  try {
    const plain = await client.sendUserMessage({ workspaceId: "default", conversationId: "dm:default-mcp", message: "hello" });
    await client.waitUntilThreadIdle({ threadId: plain.threadId });
    expect(captured[0]).not.toContain("--strict-mcp-config");
    expect(captured[0]).not.toContain("--mcp-config");
    expect(captured[0]).not.toContain("--disallowedTools");

    binding = null;
    const restricted = await client.sendUserMessage({
      workspaceId: "default", conversationId: "dm:restricted-mcp", message: "hello",
      overrides: {
        mcp: {
          strictConfig: true,
          configPaths: ["/tmp/bot-mcp.json"],
          disallowedTools: ["mcp__claude_ai_*", "mcp__extra__*"]
        }
      }
    });
    await client.waitUntilThreadIdle({ threadId: restricted.threadId });
    expect(captured[1]).toContain("--strict-mcp-config");
    expect(captured[1]).toEqual(expect.arrayContaining([
      "--mcp-config", "/tmp/bot-mcp.json",
      "--disallowedTools", "mcp__claude_ai_*",
      "--disallowedTools", "mcp__extra__*"
    ]));
  } finally { await client.close(); }
});

it("preserves opt-in MCP overrides across steering and rejects malformed entries before spawning", async () => {
  let binding: string | null = null;
  const client = new ClaudeCliClient({
    command: process.execPath, cwd: process.cwd(), resolveSessionBinding: () => binding,
    rememberSessionBinding: ({ threadId }) => { binding = threadId; }
  });
  const captured: string[][] = [];
  const build = (client as any).buildArgs.bind(client);
  (client as any).buildArgs = (input: unknown) => {
    const args = [path.resolve("tests/fixtures/mock-claude-interrupt.mjs"), ...build(input)];
    captured.push(args);
    return args;
  };
  try {
    await expect(client.sendUserMessage({
      workspaceId: "default", conversationId: "dm:bad-mcp", message: "hello",
      overrides: { mcp: { disallowedTools: ["--model"] } }
    })).rejects.toThrow("invalid claude MCP override disallowedTools");
    await expect(client.sendUserMessage({
      workspaceId: "default", conversationId: "dm:bad-mcp", message: "hello",
      overrides: { mcp: { configPaths: ["   "] } }
    })).rejects.toThrow("invalid claude MCP override configPaths");
    expect(captured).toHaveLength(0);

    const first = await client.sendUserMessage({
      workspaceId: "default", conversationId: "dm:steer-mcp", message: "wait",
      overrides: { mcp: { strictConfig: true, disallowedTools: ["mcp__claude_ai_*"] } }
    });
    const next = await client.sendUserMessage({ workspaceId: "default", conversationId: "dm:steer-mcp", message: "replacement" });
    await client.waitUntilThreadIdle({ threadId: next.threadId });
    expect(next.threadId).toBe(first.threadId);
    expect(captured[1]).toEqual(expect.arrayContaining(["--resume", first.threadId, "--strict-mcp-config", "--disallowedTools", "mcp__claude_ai_*"]));
  } finally { await client.close(); }
});
