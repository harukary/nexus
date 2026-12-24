import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import type { ApprovalRequestEvent } from "../../src/backends/appserver/client.js";
import { StdioAppServerClient } from "../../src/backends/appserver/client.js";
import { createCodexBackendAdapter } from "../../src/backends/adapters/codex.js";
import { createClaudeBackendAdapter } from "../../src/backends/adapters/claude.js";
import { createOpencodeBackendAdapter } from "../../src/backends/adapters/opencode.js";
import { ClaudeCliClient } from "../../src/backends/claude/client.js";
import { OpencodeClient } from "../../src/backends/opencode/client.js";
import type { AgentBackendPort, BackendKind } from "../../src/backends/port.js";
import { ConversationEventProjector } from "../../src/conversations/events.js";
import { ConversationService } from "../../src/conversations/service.js";
import { SqliteStore } from "../../src/storage/sqlite.js";
import { applyTestMigrations } from "../helpers/migrations.js";
import { ApprovalManager } from "../../src/approval/manager.js";
import { extractAssistantStreamOutputFromRawEvent } from "../../src/stream/assistant-output.js";

function createStore(): SqliteStore {
  const store = new SqliteStore(":memory:");
  applyTestMigrations(store);
  return store;
}

function createService(store: SqliteStore, projector: ConversationEventProjector, adapter: AgentBackendPort, backend: BackendKind) {
  return new ConversationService({
    store, workspaceId: "default",
    forward: async input => ({ ...await adapter.sendUserMessage({workspaceId:"default",...input}), backend, mode:"start" }),
    onAccepted: result => projector.onAccepted(result)
  });
}

function output(store: SqliteStore, conversationId: string): string[] {
  return store.conversations.listMessages("default", conversationId, 100).filter(m => m.kind === "assistant").map(m => m.text);
}

describe("backend protocol and durable conversation integration", () => {
  it("projects Codex adapter output into the durable native thread", async () => {
    const store = createStore();
    const conversationId = "conv_codex-contract";
    const events: Array<{method: string; payloadJson: string}> = [];
    const projectDir = process.cwd();
    const projector = new ConversationEventProjector(store, "default", projectDir);
    const expected = {
      model: "openai-codex/gpt-5-codex",
      approvalPolicy: "never",
      effort: "high",
      cwd: "/tmp/codex-contract",
      sandboxType: "dangerFullAccess",
      threadId: "thread-codex-contract-1"
    };
    const rawClient = new StdioAppServerClient({
      command: process.execPath,
      args: [path.resolve("tests/fixtures/codex-jsonrpc-contract-server.mjs")],
      env: {
        ...process.env,
        EXPECTED_TURN_START_MESSAGE: "codex e2e contract input",
        EXPECTED_TURN_START_OVERRIDES: JSON.stringify(expected)
      },
      onStreamEvent: (event) => { events.push(event); projector.onBackendEvent({backend:"codex",...event}); }
    });
    const adapter = createCodexBackendAdapter(rawClient);

    const service = createService(store, projector, adapter, "codex");
    try {
      const result = await service.send({
        conversationId, origin:"human", actorId:"test", clientRequestId:"request", inputKey:"test:request",
        message: "codex e2e contract input",
        overrides: {
          model: expected.model,
          approvalPolicy: "never",
          reasoningEffort: "high",
          cwd: expected.cwd,
          sandboxMode: "danger-full-access"
        }
      });
      expect(result).toMatchObject({status: "accepted", threadId: expected.threadId, turnId: "turn-codex-contract-1"});
      await vi.waitFor(() => {
        expect(output(store, conversationId)).toEqual(["Codex adapter output complete."]);
        expect(store.conversations.listTurns("default", conversationId, 10)[0]?.status).toBe("completed");
        const decoded = events.map(event => extractAssistantStreamOutputFromRawEvent({backend: "codex", ...event})).filter(Boolean);
        expect(decoded).toMatchObject([
          {kind:"reasoning", stage:"completed", itemId:"reasoning-1", text:"Codex checked the contract fixture."},
          {kind:"assistant", stage:"snapshot", itemId:"message-1", text:"Codex adapter "},
          {kind:"assistant", stage:"completed", itemId:"message-1", text:"Codex adapter output complete."}
        ]);
      });
    } finally {
      await adapter.close();
      store.close();
    }
  });

  it("persists a terminal Codex usage-limit error exactly once", async () => {
    const store = createStore();
    const conversationId = "conv_codex-usage-limit";
    const projectDir = process.cwd();
    const projector = new ConversationEventProjector(store, "default", projectDir);
    const message =
      "You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again later.";
    const expected = {
      model: "openai-codex/gpt-5-codex",
      approvalPolicy: "never",
      effort: "high",
      cwd: "/tmp/codex-usage-limit",
      sandboxType: "dangerFullAccess",
      threadId: "thread-codex-contract-1"
    };
    const rawClient = new StdioAppServerClient({
      command: process.execPath,
      args: [path.resolve("tests/fixtures/codex-jsonrpc-contract-server.mjs")],
      env: {
        ...process.env,
        EXPECTED_TURN_START_MESSAGE: "codex usage limit contract input",
        EXPECTED_TURN_START_OVERRIDES: JSON.stringify(expected),
        CODEX_CONTRACT_USAGE_LIMIT: "1",
        CODEX_USAGE_LIMIT_MESSAGE: message
      },
      onStreamEvent: (event) => projector.onBackendEvent({backend:"codex",...event})
    });
    const adapter = createCodexBackendAdapter(rawClient);

    const service = createService(store, projector, adapter, "codex");
    try {
      const result = await service.send({
        conversationId, origin:"human", actorId:"test", clientRequestId:"request", inputKey:"test:request",
        message: "codex usage limit contract input",
        overrides: {
          model: expected.model,
          approvalPolicy: "never",
          reasoningEffort: "high",
          cwd: expected.cwd,
          sandboxMode: "danger-full-access"
        }
      });
      expect(result.status).toBe("accepted");
      await vi.waitFor(() => {
        expect(output(store, conversationId)).toEqual([`codex error: ${message}`]);
        expect(store.conversations.listTurns("default", conversationId, 10)[0]?.status).toBe("failed");
      });
    } finally {
      await adapter.close();
      store.close();
    }
  });

  it("projects OpenCode final output without reasoning into the native thread", async () => {
    const store = createStore();
    const conversationId = "conv_opencode-contract";
    const events: Array<{method: string; payloadJson: string}> = [];
    const projectDir = process.cwd();
    const projector = new ConversationEventProjector(store, "default", projectDir);
    const rawClient = new OpencodeClient({
      command: "node",
      args: [path.resolve("tests/fixtures/opencode-http-server.mjs")],
      cwd: projectDir,
      env: {
        ...process.env,
        EXPECTED_OPENCODE_DIRECTORY: projectDir,
        EXPECTED_OPENCODE_MESSAGE: "opencode e2e contract input",
        EXPECTED_OPENCODE_CONVERSATION_ID: conversationId,
        EXPECTED_OPENCODE_PROVIDER_ID: "opencode-go",
        EXPECTED_OPENCODE_MODEL_ID: "deepseek-v4-flash",
        EXPECTED_OPENCODE_VARIANT: "high"
      },
      resolveSessionBinding: input => {
        const binding = store.getBackendSession({...input, backendKind:"opencode"});
        return binding ? {threadId:binding.backendSessionId, directory:binding.backendSessionDirectory ?? null} : null;
      },
      resolveSessionDirectory: () => store.getBackendSession({workspaceId:"default", conversationId, backendKind:"opencode"})?.backendSessionDirectory ?? null,
      rememberSessionBinding: input => store.upsertBackendSession({workspaceId:input.workspaceId, conversationId:input.conversationId, backendKind:"opencode", backendSessionId:input.threadId, backendSessionDirectory:input.directory ?? null}),
      forgetSessionBinding: input => store.deleteBackendSession({...input,backendKind:"opencode"}),
      onStreamEvent: (event) => { events.push(event); projector.onBackendEvent({backend:"opencode",...event}); },
      onLifecycleEvent: (event) => projector.onBackendEvent({backend:"opencode",method:event.eventType,payloadJson:event.payloadJson})
    });
    const adapter = createOpencodeBackendAdapter(rawClient);

    const service = createService(store, projector, adapter, "opencode");
    try {
      const result = await service.send({
        conversationId, origin:"human", actorId:"test", clientRequestId:"request", inputKey:"test:request",
        message: "opencode e2e contract input",
        overrides: {
          cwd: projectDir,
          model: "opencode-go/deepseek-v4-flash",
          reasoningEffort: "high"
        }
      });
      expect(result).toMatchObject({status:"accepted", threadId:"ses_adapter_1", turnId:expect.stringMatching(/^[0-9a-f-]{36}$/)});
      expect(store.getBackendSession({workspaceId:"default",conversationId,backendKind:"opencode"})).toMatchObject({backendSessionId:"ses_adapter_1",backendSessionDirectory:projectDir});
      const models = await adapter.listModels({backend:"opencode"});
      expect(models.data[0]).toMatchObject({model:"opencode-go/deepseek-v4-flash",displayName:"OpenCode Test Model",isDefault:true,defaultReasoningEffort:"high"});
      await vi.waitFor(() => {
        expect(output(store, conversationId)).toEqual(["OpenCode adapter output complete."]);
        expect(store.conversations.listTurns("default", conversationId, 10)[0]?.status).toBe("completed");
        const live = events.find(event => event.method === "item/updated");
        expect(live).toBeDefined();
        expect(JSON.parse(live!.payloadJson)).toMatchObject({item:{id:"msg_adapter_1",type:"agentMessage",text:"OpenCode adapter "}});
        const final = events.filter(event => event.method === "item/completed").map(event => extractAssistantStreamOutputFromRawEvent({backend:"opencode",...event}));
        expect(final).toMatchObject([{kind:"assistant",stage:"completed",itemId:"msg_adapter_1",text:"OpenCode adapter output complete.",parts:[{kind:"reasoning",text:"OpenCode checked the contract fixture."},{kind:"assistant",text:"OpenCode adapter output complete."}]}]);
      });
    } finally {
      await adapter.close();
      store.close();
    }
  });

  it("projects Claude adapter output into the durable native thread", async () => {
    const store = createStore();
    const conversationId = "conv_claude-contract";
    const projectDir = process.cwd();
    const projector = new ConversationEventProjector(store, "default", projectDir);
    const rawClient = new ClaudeCliClient({
      command: process.execPath,
      cwd: projectDir,
      defaultModel: "haiku",
      resolveSessionBinding: () => "thread-claude-contract-1",
      rememberSessionBinding: () => {},
      forgetSessionBinding: () => {},
      onStreamEvent: (event) => projector.onBackendEvent({backend:"claude",...event}),
      onLifecycleEvent: (event) => projector.onBackendEvent({backend:"claude",method:event.eventType,payloadJson:event.payloadJson})
    });
    const fixturePath = path.resolve("tests/fixtures/mock-claude-cli.mjs");
    const originalBuildArgs = (rawClient as any).buildArgs.bind(rawClient);
    (rawClient as any).buildArgs = (input: unknown) => [fixturePath, ...originalBuildArgs(input)];
    const adapter = createClaudeBackendAdapter(rawClient);

    const service = createService(store, projector, adapter, "claude");
    try {
      const result = await service.send({
        conversationId, origin:"human", actorId:"test", clientRequestId:"request", inputKey:"test:request",
        message: "claude e2e contract input",
        overrides: {
          cwd: projectDir,
          model: "haiku"
        }
      });
      expect(result.status).toBe("accepted");
      await vi.waitFor(() => {
        expect(output(store, conversationId)).toEqual(["mock claude response: claude e2e contract input"]);
        expect(store.conversations.listTurns("default", conversationId, 10)[0]?.status).toBe("completed");
        const messages = store.conversations.listMessages("default",conversationId,20);
        expect(messages.filter(message => message.kind === "tool" || message.kind === "subagent"))
          .toMatchObject([{kind:"tool",text:"Bash · Completed\nprintf worklog-probe\nResult:\nworklog-probe",phase:"final"},{kind:"subagent",text:"Agent · Failed",phase:"final"}]);
        expect(JSON.stringify(messages)).not.toContain("PRIVATE_");
      });
    } finally {
      await adapter.close();
      store.close();
    }
  });

  it("registers and forwards Codex approval requests from the real JSON-RPC callback", async () => {
    const store = createStore();
    const manager = new ApprovalManager(store);
    const approvals: ApprovalRequestEvent[] = [];
    const streamEvents: Array<{ method: string; payloadJson: string }> = [];
    const rawClient = new StdioAppServerClient({
      command: process.execPath,
      args: [path.resolve("tests/fixtures/mock-app-server.mjs")],
      onApprovalRequest: (event) => {
        approvals.push(event);
        manager.registerPending(event);
      },
      onStreamEvent: (event) => streamEvents.push(event)
    });
    const adapter = createCodexBackendAdapter(rawClient);

    try {
      await adapter.sendUserMessage({
        workspaceId: "default",
        conversationId: "approval-contract",
        message: "needs approval"
      });
      await vi.waitFor(() => {
        expect(approvals).toHaveLength(1);
      });
      const approval = approvals[0];
      if (!approval) {
        throw new Error("approval request was not captured");
      }
      expect(approval).toMatchObject({
        requestKey: expect.stringMatching(/^codex-approval:/),
        workspaceId: "default",
        threadId: "thread-1",
        turnId: "turn-1",
        backendKind: "codex",
        method: "file_change"
      });
      expect(manager.beginForwarding(approval.requestKey, "accept")).toBe(true);
      await adapter.submitApproval({ requestKey: approval.requestKey, decision: "accept" });
      await vi.waitFor(() => {
        expect(streamEvents).toContainEqual({
          method: "approval/ack",
          payloadJson: JSON.stringify({ accepted: true, requestId: "srv-approval-1", decision: "accept" })
        });
      });
      expect(manager.finishForwarding(approval.requestKey, "accept")).toBe(true);
      expect(store.getApprovalByRequestKey(approval.requestKey)?.status).toBe("accepted");
    } finally {
      await adapter.close();
      store.close();
    }
  });
});
