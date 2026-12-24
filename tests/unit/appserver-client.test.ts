import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { AppServerBusyError, CodexRpcError, StdioAppServerClient, type ApprovalRequestEvent } from "../../src/backends/appserver/client.js";
import { OPENROUTER_MODELS } from "../../src/backends/codex/openrouter-model.js";

describe("stdio appserver client", () => {
  it("binds observed native delegation policy to the accepted turn and invalidates it on resume or exit",async()=>{
    const client=new StdioAppServerClient({
      command:process.execPath,args:[path.resolve("tests/fixtures/mock-app-server.mjs")],
      env:{...process.env,FIXTURE_TASK_POLICY_DIRECT:"1"}
    });
    const input={workspaceId:"default",conversationId:"policy",message:"fixture"};
    try{
      const first=await client.sendUserMessage({...input,overrides:{cwd:"/tmp/repo"}});
      expect(client.getTaskDelegationMode(first)).toBe("direct");
      expect(client.getTaskDelegationMode({...first,turnId:"different"})).toBe("unverified");
      const restricted=await client.sendUserMessage({...input,overrides:{sandboxMode:"read-only"}});
      expect(client.getTaskDelegationMode(restricted)).toBe("native_controlled");
      await client.resumeConversation(input);
      expect(client.getTaskDelegationMode(restricted)).toBe("unverified");
      const next=await client.sendUserMessage(input);
      expect(client.getTaskDelegationMode(next)).toBe("unverified");
    }finally{await client.close();}
    expect(client.getTaskDelegationMode({threadId:"thread-1",turnId:"turn-1"})).toBe("unverified");
  });

  it("reports a missing native CLI without crashing the gateway or retaining a false active process", async () => {
    const onProcessExit = vi.fn();
    const client = new StdioAppServerClient({
      command: path.resolve("testdata/does-not-exist/codex"), args: ["app-server"], onProcessExit
    });
    try {
      await expect(client.start()).rejects.toThrow(/app-server (process could not start|stdin write failed)/);
      expect(client.getHealth()).toEqual({processStarted:false,busy:false});
      expect(onProcessExit).toHaveBeenCalledExactlyOnceWith({code:null,signal:null});
      await expect(client.start()).rejects.toThrow(/app-server (process could not start|stdin write failed)/);
      expect(client.getHealth()).toEqual({processStarted:false,busy:false});
    } finally { await client.close(); }
  });

  it("uses a fresh host default for both a new and an existing native thread without replacing explicit overrides",async()=>{
    const resolveDefaultModel=vi.fn().mockResolvedValueOnce("catalog-default").mockResolvedValueOnce("new-default");
    const client=new StdioAppServerClient({
      command:process.execPath,args:[path.resolve("tests/fixtures/mock-app-server.mjs")],resolveDefaultModel
    });
    const request=vi.spyOn(client as any,"request");
    const input={workspaceId:"default",conversationId:"auto-model",message:"hello"};
    try{
      await client.sendUserMessage(input);
      await client.sendUserMessage({...input,message:"second"});
      await client.sendUserMessage({...input,message:"explicit",overrides:{model:"explicit-model"}});
      expect(resolveDefaultModel).toHaveBeenCalledTimes(2);
      expect(request.mock.calls.filter(c=>c[0]==="thread/start").map(c=>c[1])).toEqual([
        expect.objectContaining({model:"catalog-default"})
      ]);
      expect(request.mock.calls.filter(c=>c[0]==="turn/start").map(c=>c[1])).toEqual([
        expect.objectContaining({model:"catalog-default"}),
        expect.objectContaining({model:"new-default"}),
        expect.objectContaining({model:"explicit-model"})
      ]);
    }finally{await client.close();}
  });

  it("rejects an unverifiable automatic model before opening a native thread or sending",async()=>{
    const client=new StdioAppServerClient({
      command:process.execPath,args:[path.resolve("tests/fixtures/mock-app-server.mjs")],
      resolveDefaultModel:async()=>{throw new Error("backend_default_model_unverified");}
    });
    const request=vi.spyOn(client as any,"request");
    try{
      await expect(client.sendUserMessage({workspaceId:"default",conversationId:"unknown-default",message:"hello"}))
        .rejects.toMatchObject({name:"BackendMessageNotSentError",message:"backend_default_model_unverified"});
      expect(request.mock.calls.some(c=>c[0]==="thread/start"||c[0]==="turn/start")).toBe(false);
    }finally{await client.close();}
  });

  it("offers DeepSeek through Codex and selects OpenRouter on a new thread", async () => {
    const client = new StdioAppServerClient({
      command: process.execPath,
      args: [path.resolve("tests/fixtures/mock-app-server-provider.mjs")],
      env: { ...process.env, OPENROUTER_API_KEY: "dummy-test-key" }
    });
    try {
      const models = await client.listModels({ limit: 100 });
      expect(models.data.some((model) => model.model === "deepseek/deepseek-v4-flash-0731")).toBe(true);
      const turn = await client.sendUserMessage({
        workspaceId: "default",
        conversationId: "new-deepseek-conversation",
        message: "hello",
        overrides: { model: "deepseek/deepseek-v4-flash-0731" }
      });
      expect(turn.threadId).toBe("thread-openrouter");
      await expect(client.sendUserMessage({
        workspaceId: "default",
        conversationId: "new-deepseek-conversation",
        message: "next",
        overrides: { model: "gpt-5.6-sol" }
      })).rejects.toThrow("start a new conversation");
    } finally {
      await client.close();
    }
  });

  it("offers every configured OpenRouter model and starts each with the OpenRouter provider", async () => {
    const client = new StdioAppServerClient({
      command: process.execPath,
      args: [path.resolve("tests/fixtures/mock-app-server-provider.mjs")],
      env: { ...process.env, OPENROUTER_API_KEY: "dummy-test-key" }
    });
    try {
      const models = await client.listModels({ limit: 100 });
      for (const entry of OPENROUTER_MODELS) {
        expect(models.data.find((model) => model.model === entry.model)?.displayName).toBe(entry.displayName);
        const turn = await client.sendUserMessage({
          workspaceId: "default",
          conversationId: `new-${entry.model}`,
          message: "hello",
          overrides: { model: entry.model }
        });
        expect(turn.threadId).toBe("thread-openrouter");
      }
    } finally {
      await client.close();
    }
  });

  it("rejects OpenRouter selection when its API key is missing", async () => {
    const client = new StdioAppServerClient({
      command: process.execPath,
      args: [path.resolve("tests/fixtures/mock-app-server-provider.mjs")],
      env: { ...process.env, OPENROUTER_API_KEY: "" }
    });
    try {
      const models = await client.listModels({ limit: 100 });
      expect(models.data.some((model) => model.model === "deepseek/deepseek-v4-flash-0731")).toBe(false);
      await expect(client.sendUserMessage({
        workspaceId: "default",
        conversationId: "new-deepseek-conversation",
        message: "hello",
        overrides: { model: "deepseek/deepseek-v4-flash-0731" }
      })).rejects.toThrow("OPENROUTER_API_KEY is required");
    } finally {
      await client.close();
    }
  });

  it("restores OpenRouter configuration when a saved DeepSeek thread resumes", async () => {
    const client = new StdioAppServerClient({
      command: process.execPath,
      args: [path.resolve("tests/fixtures/mock-app-server-provider.mjs")],
      env: { ...process.env, OPENROUTER_API_KEY: "dummy-test-key" },
      resolveThreadId: () => "thread-openrouter"
    });
    try {
      const turn = await client.sendUserMessage({
        workspaceId: "default",
        conversationId: "saved-deepseek-conversation",
        message: "continue",
        overrides: { model: "deepseek/deepseek-v4-flash-0731" }
      });
      expect(turn.threadId).toBe("thread-openrouter");
    } finally {
      await client.close();
    }
  });
  it("interrupts through the app-server protocol and waits for the thread to become idle", async () => {
    const client = new StdioAppServerClient({ command: process.execPath, args: [path.resolve("tests/fixtures/mock-app-server.mjs")] });
    try {
      const sent = await client.sendUserMessage({ workspaceId: "default", conversationId: "interrupt-test", message: "wait" });
      expect(await client.getActiveTurn(sent)).toEqual({ turnId: sent.turnId });
      await client.interruptTurn(sent);
      await client.waitUntilThreadIdle({ threadId: sent.threadId, timeoutMs: 2_000 });
      expect((await client.getThreadRunState(sent)).running).toBe(false);
    } finally { await client.close(); }
  });

  it("confirms native idle state after an interruption races with completion", async () => {
    const client = new StdioAppServerClient({ command: process.execPath, args: [path.resolve("tests/fixtures/mock-app-server.mjs")] });
    const originalRequest = (client as any).request.bind(client);
    vi.spyOn(client as any, "request").mockImplementation((...args: any[]) => {
      if (args[0] === "turn/interrupt") return Promise.reject(new Error("no active turn to interrupt"));
      return originalRequest(...args);
    });
    try {
      await expect(client.interruptTurn({ threadId: "thread-1", turnId: "completed-turn" })).resolves.toBeUndefined();
      await expect(client.interruptTurn({ threadId: "thread-active", turnId: "other-turn" })).rejects.toThrow("no active turn");
    } finally { await client.close(); }
  });

  it("refuses restart while app-server work is active", async () => {
    const client = new StdioAppServerClient({
      command: process.execPath,
      args: [path.resolve("tests/fixtures/mock-app-server.mjs")]
    });
    (client as any).activeTurnByThread.set("thread-1", "turn-1");

    expect(client.getHealth()).toMatchObject({ processStarted: false, busy: true });
    await expect(client.restart()).rejects.toBeInstanceOf(AppServerBusyError);
  });

  it("sends message and resolves approval response", async () => {
    const approvals: ApprovalRequestEvent[] = [];

    const client = new StdioAppServerClient({
      command: process.execPath,
      args: [path.resolve("tests/fixtures/mock-app-server.mjs")],
      onApprovalRequest: (event) => approvals.push(event)
    });

    const turn = await client.sendUserMessage({
      workspaceId: "default",
      conversationId: "conv-1",
      message: "hello"
    });

    expect(turn.turnId).toBe("turn-1");
    expect(turn.threadId).toBe("thread-1");
    await vi.waitFor(() => {
      expect(approvals).toHaveLength(1);
    });
    expect(approvals[0]?.requestKey).toMatch(/^codex-approval:/);
    expect(approvals[0]?.backendKind).toBe("codex");

    const skills = await client.listSkills({ cwd: "/tmp/repo", forceReload: true });
    expect(skills[0]?.cwd).toBe("/tmp/repo");
    expect(skills[0]?.skills[0]?.name).toBe("skill-creator");

    const mcp = await client.listMcpServerStatus({ limit: 10 });
    expect(mcp.data[0]?.name).toBe("shell-tool");
    expect(mcp.nextCursor).toBeNull();

    const models = await client.listModels({ limit: 10 });
    expect(models.data[0]?.model).toBe("openai-codex/gpt-5.3-codex-spark");
    expect(models.data[0]?.isDefault).toBe(true);
    expect(models.nextCursor).toBeNull();

    const rateLimits = await client.readAccountRateLimits();
    expect(rateLimits.rateLimits.primary?.usedPercent).toBe(35);
    expect(rateLimits.rateLimits.secondary?.windowDurationMins).toBe(10_080);

    const config = await client.readConfig({ cwd: "/tmp/repo", includeLayers: true });
    expect(config.config.web_search).toBe("live");
    expect(config.origins.web_search).toBeTruthy();

    const write = await client.writeConfigValue({ keyPath: "web_search", value: "cached" });
    expect(write.status).toBe("ok");

    const resumed = await client.resumeConversation({
      workspaceId: "default",
      conversationId: "conv-1"
    });
    expect(resumed.threadId).toBe("thread-1");

    await expect(client.waitUntilThreadIdle({ threadId: "thread-1", timeoutMs: 1_000, pollIntervalMs: 200 })).resolves.toBeUndefined();

    await expect(client.submitApproval({ requestKey: approvals[0]!.requestKey, decision: "accept" })).resolves.toBeUndefined();
    await client.close();
  });

  it("fails resume when conversation thread is not bound", async () => {
    const client = new StdioAppServerClient({
      command: process.execPath,
      args: [path.resolve("tests/fixtures/mock-app-server.mjs")]
    });

    await expect(
      client.resumeConversation({
        workspaceId: "default",
        conversationId: "missing-conversation"
      })
    ).rejects.toThrow("conversation thread not found");

    await client.close();
  });

  it("retries on same thread when turn/start returns thread not found", async () => {
    const forgetThreadBinding = vi.fn();
    const onConversationRebound = vi.fn();

    const client = new StdioAppServerClient({
      command: process.execPath,
      args: [path.resolve("tests/fixtures/mock-app-server-thread-retry.mjs")],
      forgetThreadBinding,
      onConversationRebound
    });

    const turn = await client.sendUserMessage({
      workspaceId: "default",
      conversationId: "conv-thread-retry",
      message: "hello"
    });

    expect(turn.turnId).toBe("turn-recovered");
    expect(turn.threadId).toBe("thread-1");
    expect(forgetThreadBinding).not.toHaveBeenCalled();
    expect(onConversationRebound).not.toHaveBeenCalled();

    await client.close();
  });

  it("recovers when turn/start reports missing rollout file", async () => {
    const client = new StdioAppServerClient({
      command: process.execPath,
      args: [path.resolve("tests/fixtures/mock-app-server-rollout-recover.mjs")]
    });

    const turn = await client.sendUserMessage({
      workspaceId: "default",
      conversationId: "conv-rollout-recover",
      message: "hello"
    });

    expect(turn.turnId).toBe("turn-recovered");
    expect(turn.threadId).toBe("thread-1");

    await client.close();
  });

  it.each(["request timed out: turn/start", "app-server process exited", "transport failed: thread not found", "thread not found", "JSON-RPC error -32600: thread not found"])(
    "does not resubmit a turn after ambiguous acceptance: %s", async (message) => {
      const client = new StdioAppServerClient({ command: "unused", args: [] });
      const internal = client as any;
      internal.ensureStarted = vi.fn(async () => {});
      internal.getOrCreateThread = vi.fn(async () => "thread");
      internal.resumeThreadById = vi.fn(async () => ({ threadId: "thread" }));
      internal.request = vi.fn(async () => { throw new Error(message); });
      try {
        await expect(client.sendUserMessage({ workspaceId: "default", conversationId: "c", message: "once" }))
          .rejects.toThrow(message);
        expect(internal.request).toHaveBeenCalledTimes(1);
        expect(internal.resumeThreadById).not.toHaveBeenCalled();
      } finally { await client.close(); }
    }
  );

  it.each([
    ["inProgress","running"],["completed","completed"],["failed","failed"],["interrupted","interrupted"],["unexpected","unknown"]
  ] as const)("observes the exact native Codex turn status %s",async(nativeStatus,expected)=>{
    const client=new StdioAppServerClient({command:"unused",args:[]});
    const internal=client as any;
    internal.ensureStarted=vi.fn(async()=>{});
    internal.request=vi.fn(async()=>({thread:{id:"session",turns:[{id:"previous",status:"completed"},{id:"target",status:nativeStatus}]}}));
    expect(await client.observeTurn({threadId:"session",turnId:"target"})).toBe(expected);
    expect(await client.observeTurn({threadId:"session",turnId:"missing"})).toBe("unknown");
    expect(await client.observeTurn({threadId:"wrong-session",turnId:"target"})).toBe("unknown");
    expect(internal.request).toHaveBeenCalledWith("thread/read",{threadId:"session",includeTurns:true});
  });

  it("preserves the session when a recovery submission has ambiguous acceptance", async () => {
    const forgetThreadBinding = vi.fn();
    const client = new StdioAppServerClient({ command: "unused", args: [], forgetThreadBinding });
    const internal = client as any;
    internal.ensureStarted = vi.fn(async () => {});
    internal.getOrCreateThread = vi.fn(async () => "thread");
    internal.resumeThreadById = vi.fn(async () => ({ threadId: "thread" }));
    internal.request = vi.fn().mockRejectedValueOnce(new CodexRpcError(-32600,"thread not found"))
      .mockRejectedValueOnce(new Error("request timed out: turn/start"));
    try {
      await expect(client.sendUserMessage({ workspaceId: "default", conversationId: "c", message: "once" }))
        .rejects.toThrow("request timed out: turn/start");
      expect(internal.request).toHaveBeenCalledTimes(2);
      expect(forgetThreadBinding).not.toHaveBeenCalled();
    } finally { await client.close(); }
  });

  it("preserves the binding when same-session recovery retries exhaust", async () => {
    const forgetThreadBinding = vi.fn();
    const client = new StdioAppServerClient({
      command: process.execPath,
      args: [path.resolve("tests/fixtures/mock-app-server-thread-retry.mjs")],
      forgetThreadBinding
    });

    (client as any).threadRecoveryMaxAttempts = 1;
    (client as any).request = vi.fn(async (method: string) => {
      if (method === "initialize") {
        return { capabilities: {} };
      }
      if (method === "thread/start") {
        return { threadId: "thread-1" };
      }
      if (method === "turn/start") {
        throw new CodexRpcError(-32600,"thread not found: thread-1");
      }
      if (method === "thread/resume") {
        return { threadId: "thread-1" };
      }
      throw new Error(`unexpected method: ${method}`);
    });

    await expect(
      client.sendUserMessage({
        workspaceId: "default",
        conversationId: "conv-thread-retry-fail",
        message: "hello"
      })
    ).rejects.toThrow("existing conversation thread is unavailable");

    expect(forgetThreadBinding).not.toHaveBeenCalled();

    await client.close();
  });

  it("passes developer instructions on thread/start and thread/resume", async () => {
    const developerInstructions = [
      "nexus developer message (source-controlled)",
      "- .codex/AGENTS.md is mutable."
    ].join("\n");

    const client = new StdioAppServerClient({
      command: process.execPath,
      args: [path.resolve("tests/fixtures/mock-app-server-developer-instructions.mjs")],
      env: {
        ...process.env,
        EXPECTED_DEV_INSTRUCTIONS: developerInstructions
      },
      threadStartDeveloperInstructions: developerInstructions
    });

    const turn = await client.sendUserMessage({
      workspaceId: "default",
      conversationId: "conv-developer-instructions",
      message: "hello"
    });

    expect(turn.turnId).toBe("turn-dev-1");
    expect(turn.threadId).toBe("thread-dev-1");

    const resumed = await client.resumeConversation({
      workspaceId: "default",
      conversationId: "conv-developer-instructions"
    });
    expect(resumed.threadId).toBe("thread-dev-1");

    await client.close();
  });

  it("accepts v1 execCommandApproval requests", async () => {
    const approvals: ApprovalRequestEvent[] = [];
    const client = new StdioAppServerClient({
      command: process.execPath,
      args: [path.resolve("tests/fixtures/mock-app-server-v1-approval.mjs")],
      onApprovalRequest: (event) => approvals.push(event)
    });

    const turn = await client.sendUserMessage({
      workspaceId: "default",
      conversationId: "conv-v1-approval-1",
      message: "hello"
    });
    expect(turn.turnId).toBe("turn-v1-1");
    expect(turn.threadId).toBe("thread-v1-1");

    await vi.waitFor(() => {
      expect(approvals).toHaveLength(1);
    });
    expect(approvals[0]?.requestKey).toMatch(/^codex-approval:/);
    expect(approvals[0]?.workspaceId).toBe("default");
    expect(approvals[0]?.threadId).toBe("thread-v1-1");
    expect(approvals[0]?.turnId).toBe("call-v1-1");
    expect(approvals[0]?.backendKind).toBe("codex");
    expect(approvals[0]?.method).toBe("command");

    await expect(client.submitApproval({ requestKey: approvals[0]!.requestKey, decision: "accept" })).resolves.toBeUndefined();
    await client.close();
  });

  it("maps request_permissions approvals into permission method", async () => {
    const approvals: ApprovalRequestEvent[] = [];
    const client = new StdioAppServerClient({
      command: process.execPath,
      args: [path.resolve("tests/fixtures/mock-app-server-request-permissions.mjs")],
      onApprovalRequest: (event) => approvals.push(event)
    });

    const turn = await client.sendUserMessage({
      workspaceId: "default",
      conversationId: "conv-request-permissions-1",
      message: "hello"
    });
    expect(turn.turnId).toBe("turn-permission-1");
    expect(turn.threadId).toBe("thread-permission-1");

    await vi.waitFor(() => {
      expect(approvals).toHaveLength(1);
    });
    expect(approvals[0]?.method).toBe("permission");
    expect(approvals[0]?.requestKey).toMatch(/^codex-approval:/);

    await expect(client.submitApproval({ requestKey: approvals[0]!.requestKey, decision: "accept" })).resolves.toBeUndefined();
    await client.close();
  });

  it("captures notification-style Codex approval requests and falls back to the active turn id", async () => {
    const approvals: ApprovalRequestEvent[] = [];
    const client = new StdioAppServerClient({
      command: process.execPath,
      args: [path.resolve("tests/fixtures/mock-app-server.mjs")],
      onApprovalRequest: (event) => approvals.push(event)
    });

    (client as any).activeTurnByThread.set("thread-1", "turn-1");
    (client as any).handlePotentialApprovalRequest({
      method: "item/fileChange/requestApproval",
      params: {
        requestId: "srv-approval-2",
        threadId: "thread-1",
        itemId: "item-2",
        reason: "requires approval via notification"
      }
    });

    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({
      requestKey: expect.stringMatching(/^codex-approval:/),
      threadId: "thread-1",
      turnId: "turn-1",
      backendKind: "codex",
      method: "file_change"
    });

    await client.close();
  });

  it("captures sparse notification-style Codex approval requests by inferring thread and turn from the active run state", async () => {
    const approvals: ApprovalRequestEvent[] = [];
    const client = new StdioAppServerClient({
      command: process.execPath,
      args: [path.resolve("tests/fixtures/mock-app-server.mjs")],
      onApprovalRequest: (event) => approvals.push(event)
    });

    (client as any).activeTurnByThread.set("thread-1", "turn-1");
    (client as any).handlePotentialApprovalRequest({
      method: "item/fileChange/requestApproval",
      params: {
        requestId: "srv-approval-3",
        itemId: "item-3",
        reason: "requires sparse approval"
      }
    });

    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({
      requestKey: expect.stringMatching(/^codex-approval:/),
      threadId: "thread-1",
      turnId: "turn-1",
      backendKind: "codex",
      method: "file_change"
    });

    await client.close();
  });

  it("maps session overrides into turn/start params", async () => {
    const expected = {
      model: "openai-codex/gpt-5-codex",
      approvalPolicy: "never",
      effort: "high",
      cwd: "/tmp/override",
      sandboxType: "dangerFullAccess",
      skill: { name: "verify", path: "/tmp/skills/verify/SKILL.md" }
    };

    const client = new StdioAppServerClient({
      command: process.execPath,
      args: [path.resolve("tests/fixtures/mock-app-server-overrides.mjs")],
      env: {
        ...process.env,
        EXPECTED_TURN_START_OVERRIDES: JSON.stringify(expected)
      }
    });

    const turn = await client.sendUserMessage({
      workspaceId: "default",
      conversationId: "conv-overrides-1",
      message: "hello",
      codexSkill: expected.skill,
      overrides: {
        model: "openai-codex/gpt-5-codex",
        approvalPolicy: "never",
        reasoningEffort: "high",
        cwd: "/tmp/override",
        sandboxMode: "danger-full-access"
      }
    });

    expect(turn.turnId).toBe("turn-overrides-1");
    expect(turn.threadId).toBe("thread-overrides-1");

    await client.close();
  });

  it("reads active turn and steers running turn", async () => {
    const client = new StdioAppServerClient({
      command: process.execPath,
      args: [path.resolve("tests/fixtures/mock-app-server.mjs")]
    });

    const active = await client.getActiveTurn({
      threadId: "thread-active"
    });
    expect(active?.turnId).toBe("turn-active-1");

    const steered = await client.steerTurn({
      threadId: "thread-active",
      turnId: "turn-active-1",
      message: "follow-up"
    });
    expect(steered.turnId).toBe("turn-active-1");

    await client.close();
  });

  it("refuses to silently steer a different active turn reported by Codex", async () => {
    const client = new StdioAppServerClient({
      command: process.execPath,
      args: [path.resolve("tests/fixtures/mock-app-server.mjs")]
    });
    const request = vi.fn(async (method: string, params: { expectedTurnId?: string }) => {
      if (method === "initialize") {
        return { capabilities: {} };
      }
      if (method !== "turn/steer") {
        throw new Error(`unexpected method: ${method}`);
      }
      if (params.expectedTurnId === "turn-stale") {
        throw new CodexRpcError(-32600,
          "expected active turn id `turn-stale` but found `turn-actual`"
        );
      }
      return { turnId: "turn-actual" };
    });
    (client as any).request = request;

    await expect(client.steerTurn({
      threadId: "thread-active",
      turnId: "turn-stale",
      message: "follow-up"
    })).rejects.toMatchObject({name:"BackendTurnConflictError",reason:"changed"});
    expect(request).toHaveBeenNthCalledWith(
      2,
      "turn/steer",
      expect.objectContaining({ expectedTurnId: "turn-stale" })
    );
    expect(request).toHaveBeenCalledTimes(2);
    expect((client as any).activeTurnByThread.get("thread-active")).toBe("turn-actual");

    await client.close();
  });

  it("clears in-memory and persisted conversation binding", () => {
    const forgetThreadBinding = vi.fn();
    const client = new StdioAppServerClient({
      command: process.execPath,
      args: [path.resolve("tests/fixtures/mock-app-server.mjs")],
      resolveThreadId: ({ workspaceId, conversationId }) =>
        workspaceId === "default" && conversationId === "conv-clear-1" ? "thread-clear-1" : null,
      forgetThreadBinding
    });

    client.clearConversationBinding({ workspaceId: "default", conversationId: "conv-clear-1" });

    expect(forgetThreadBinding).toHaveBeenCalledWith({
      workspaceId: "default",
      conversationId: "conv-clear-1"
    });
  });

  it("emits a user-visible message when the codex app-server exits during an active turn", async () => {
    const streamEvents: Array<{ method: string; payloadJson: string }> = [];
    const client = new StdioAppServerClient({
      command: process.execPath,
      args: [path.resolve("tests/fixtures/mock-app-server.mjs")],
      onStreamEvent: (event) => streamEvents.push(event)
    });

    (client as any).activeTurnByThread.set("thread-1", "turn-1");
    (client as any).emitBackendFailure({
      workspaceId: "default",
      threadId: "thread-1",
      message: "codex error: app-server process exited (code=1, signal=null)"
    });

    expect(streamEvents).toHaveLength(1);
    expect(streamEvents[0]?.method).toBe("item/completed");
    expect(JSON.parse(streamEvents[0]?.payloadJson ?? "{}")).toEqual({
      workspace_id: "default",
      thread_id: "thread-1",
      turnId: "turn-1",
      item: {
        type: "agentMessage", id: "failure",
        text: "codex error: app-server process exited (code=1, signal=null)",
        mediaUrls: []
      }
    });

    await client.close();
  });

  it("converts a terminal Codex usage-limit stream error into a user-visible completed item", async () => {
    const streamEvents: Array<{ method: string; payloadJson: string }> = [];
    const client = new StdioAppServerClient({
      command: process.execPath,
      args: [path.resolve("tests/fixtures/mock-app-server.mjs")],
      onStreamEvent: (event) => streamEvents.push(event)
    });
    const message =
      "You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again later.";

    (client as any).handleStreamEvent("error", {
      error: {
        message,
        codexErrorInfo: "usageLimitExceeded",
        additionalDetails: null
      },
      willRetry: false,
      threadId: "thread-limit-1",
      turnId: "turn-limit-1"
    });

    expect(streamEvents.map((event) => event.method)).toEqual(["error", "item/completed"]);
    expect(JSON.parse(streamEvents[1]?.payloadJson ?? "{}")).toEqual({
      workspace_id: "default",
      thread_id: "thread-limit-1",
      turnId: "turn-limit-1",
      item: {
        type: "agentMessage", id: "failure",
        text: `codex error: ${message}`,
        mediaUrls: []
      }
    });

    await client.close();
  });

  it("does not surface a Codex usage-limit stream error while Codex says it will retry", async () => {
    const streamEvents: Array<{ method: string; payloadJson: string }> = [];
    const client = new StdioAppServerClient({
      command: process.execPath,
      args: [path.resolve("tests/fixtures/mock-app-server.mjs")],
      onStreamEvent: (event) => streamEvents.push(event)
    });

    (client as any).handleStreamEvent("error", {
      error: {
        message: "temporary usage limit",
        codexErrorInfo: "usageLimitExceeded",
        additionalDetails: null
      },
      willRetry: true,
      threadId: "thread-limit-retry-1",
      turnId: "turn-limit-retry-1"
    });

    expect(streamEvents.map((event) => event.method)).toEqual(["error"]);

    await client.close();
  });

  it("tracks Codex compaction start and completion in run-state", async () => {
    const client = new StdioAppServerClient({
      command: process.execPath,
      args: [path.resolve("tests/fixtures/mock-app-server.mjs")]
    });

    (client as any).ensureStarted = vi.fn().mockResolvedValue(undefined);
    (client as any).readThreadSnapshot = vi.fn().mockResolvedValue({ running: false, turnId: null });
    (client as any).updateTurnStateFromStream("item/started", {
      threadId: "thread-compact-1",
      item: { type: "contextCompaction" }
    });

    await expect(client.getThreadRunState({ threadId: "thread-compact-1" })).resolves.toEqual({
      running: true,
      compacting: true
    });

    (client as any).updateTurnStateFromStream("item/completed", {
      threadId: "thread-compact-1",
      item: { type: "contextCompaction" }
    });

    await expect(client.getThreadRunState({ threadId: "thread-compact-1" })).resolves.toEqual({
      running: false
    });

    (client as any).updateTurnStateFromStream("item/started", {
      threadId: "thread-compact-1", item: { type: "contextCompaction" }
    });
    (client as any).updateTurnStateFromStream("item/failed", {
      threadId: "thread-compact-1", item: { type: "contextCompaction" }
    });
    await expect(client.getThreadRunState({ threadId: "thread-compact-1" })).resolves.toEqual({ running: false });

    (client as any).updateTurnStateFromStream("turn/started", {
      threadId: "thread-compact-1", turnId: "turn-1"
    });
    (client as any).updateTurnStateFromStream("item/started", {
      threadId: "thread-compact-1", item: { type: "contextCompaction" }
    });
    (client as any).updateTurnStateFromStream("codex/event/turn_aborted", {
      threadId: "thread-compact-1", turnId: "turn-1"
    });
    await expect(client.getThreadRunState({ threadId: "thread-compact-1" })).resolves.toEqual({ running: false });

    await client.close();
  });

  it("clears active turn state on thread/status/changed inactive events", async () => {
    const client = new StdioAppServerClient({
      command: process.execPath,
      args: [path.resolve("tests/fixtures/mock-app-server.mjs")]
    });

    (client as any).activeTurnByThread.set("thread-status-1", "turn-status-1");
    (client as any).compactingThreads.add("thread-status-1");
    (client as any).updateTurnStateFromStream("thread/status/changed", {
      threadId: "thread-status-1",
      status: { type: "inactive" }
    });

    expect((client as any).activeTurnByThread.has("thread-status-1")).toBe(false);
    expect((client as any).compactingThreads.has("thread-status-1")).toBe(false);

    await client.close();
  });
});
