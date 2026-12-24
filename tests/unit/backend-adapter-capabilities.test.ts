import { describe, expect, it, vi } from "vitest";

import { createCodexBackendAdapter } from "../../src/backends/adapters/codex.js";
import { createClaudeBackendAdapter } from "../../src/backends/adapters/claude.js";
import { createOpencodeBackendAdapter } from "../../src/backends/adapters/opencode.js";
import type { AgentConversationClient } from "../../src/backends/contract.js";
import type { AgentBackendPort } from "../../src/backends/port.js";

function baseConversationClient(overrides: Partial<AgentConversationClient> = {}): AgentConversationClient {
  return {
    async sendUserMessage() {
      return { threadId: "thread-1", turnId: "turn-1" };
    },
    async resumeConversation() {
      return { threadId: "thread-1" };
    },
    async waitUntilThreadIdle() {},
    async submitApproval() {},
    async listModels() {
      return { data: [], hasMore: false, nextCursor: null };
    },
    async close() {},
    ...overrides
  };
}

describe("backend adapter forwarded method binding", () => {
  it("codex adapter forwards prototype methods with the client as receiver", async () => {
    class PrototypeConversationClient {
      probe = "bound";

      async start(): Promise<void> {
        this.probe = "started";
      }
      async restart() {
        return { processStarted: this.probe === "started" };
      }
    }

    const client = Object.assign(
      new PrototypeConversationClient(),
      baseConversationClient()
    ) as unknown as AgentConversationClient;
    const adapter = createCodexBackendAdapter(client);
    await adapter.start?.();
    await expect(adapter.restart?.()).resolves.toEqual({ processStarted: true });
  });
});

describe("backend adapter capabilities", () => {
  it("codex adapter advertises Codex-specific capabilities", () => {
    const adapter = createCodexBackendAdapter(Object.assign(baseConversationClient({ forkThread: async () => ({ threadId: "fork" }), steerTurn: async () => ({ turnId: "turn" }) }), {
      listPendingQuestions: async () => [], replyQuestion: async () => true, rejectQuestion: async () => true
    }));
    expect(adapter.kind).toBe("codex");
    expect(adapter.listConfiguredBackends?.()).toEqual(["codex"]);
    expect(adapter.getCapabilities?.()).toMatchObject({
      sessionFork: true,
      sessionRollback: true,
      turnSteer: true,
      reviewStart: true,
      accountAuth: true,
      mcpStatus: true,
      remoteSkills: true,
      configReadWrite: true,
      dynamicTools: true,
      requestUserInput: true
    });
  });

  it("codex adapter forwards steering and binding removal to the native client", async () => {
    const steerTurn = vi.fn(async () => ({ turnId: "turn-2" }));
    const clearConversationBinding = vi.fn();
    const adapter = createCodexBackendAdapter(
      baseConversationClient({
        steerTurn,
        clearConversationBinding
      })
    );

    await expect(adapter.steerTurn?.({ threadId: "thread-1", turnId: "turn-1", message: "steer" })).resolves.toEqual({ turnId: "turn-2" });
    adapter.clearConversationBinding?.({ workspaceId: "default", conversationId: "dm:1" });

    expect(steerTurn).toHaveBeenCalledExactlyOnceWith({ threadId: "thread-1", turnId: "turn-1", message: "steer" });
    expect(clearConversationBinding).toHaveBeenCalledWith({ workspaceId: "default", conversationId: "dm:1" });
  });

  it("codex adapter does not expose optional operations missing from the raw client", () => {
    const adapter = createCodexBackendAdapter(baseConversationClient());
    expect(adapter.forkThread).toBeUndefined();
    expect(adapter.steerTurn).toBeUndefined();
    expect(adapter.clearConversationBinding).toBeUndefined();
  });

  it("opencode adapter advertises OpenCode-specific capabilities", () => {
    const adapter = createOpencodeBackendAdapter(baseConversationClient({ forkThread: async () => ({ threadId: "fork" }) }) as AgentConversationClient & AgentBackendPort);
    expect(adapter.kind).toBe("opencode");
    expect(adapter.listConfiguredBackends?.()).toEqual(["opencode"]);
    expect(adapter.getCapabilities?.()).toMatchObject({
      sessionFork: true,
      sessionRollback: false,
      turnSteer: false,
      reviewStart: false,
      accountAuth: false,
      mcpStatus: false,
      remoteSkills: false,
      configReadWrite: false,
      dynamicTools: false,
      requestUserInput: true
    });
    expect(adapter.forkThread).toBeTypeOf("function");
  });

  it("opencode adapter forwards canonical native question operations", async () => {
    const listPendingQuestions = vi.fn(async () => [{ id: "q1", threadId: "t1", prompts: [] }]);
    const replyQuestion = vi.fn(async () => true);
    const rejectQuestion = vi.fn(async () => true);
    const adapter = createOpencodeBackendAdapter({
      ...baseConversationClient(),
      listPendingQuestions,
      replyQuestion,
      rejectQuestion
    } as AgentConversationClient & AgentBackendPort);

    await adapter.listPendingQuestions?.({ backend: "opencode" });
    await adapter.replyQuestion?.({ backend: "opencode", requestId: "q1", answers: [["yes"]] });
    await adapter.rejectQuestion?.({ backend: "opencode", requestId: "q1" });

    expect(listPendingQuestions).toHaveBeenCalledWith();
    expect(replyQuestion).toHaveBeenCalledWith({ requestId: "q1", answers: [["yes"]] });
    expect(rejectQuestion).toHaveBeenCalledWith({ requestId: "q1" });
  });

  it("claude adapter advertises conservative Claude CLI capabilities", () => {
    const adapter = createClaudeBackendAdapter(baseConversationClient({ forkThread: async () => ({ threadId: "fork" }), steerTurn: async () => ({ turnId: "turn" }) }));
    expect(adapter.kind).toBe("claude");
    expect(adapter.listConfiguredBackends?.()).toEqual(["claude"]);
    expect(adapter.getCapabilities?.()).toMatchObject({
      approvalKinds: ["command", "file_change", "permission"],
      sessionFork: true,
      sessionRollback: false,
      turnSteer: true,
      reviewStart: false,
      accountAuth: false,
      mcpStatus: false,
      remoteSkills: false,
      configReadWrite: false,
      dynamicTools: false,
      requestUserInput: false
    });
  });
});
