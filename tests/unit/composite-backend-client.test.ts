import { describe, expect, it, vi } from "vitest";

import { CompositeBackendClient } from "../../src/backends/composite.js";
import type { AgentBackendPort, BackendKind } from "../../src/backends/port.js";
import type { BackendSessionStorePort } from "../../src/backends/session-store-port.js";

function createBackend(kind: BackendKind, overrides: Partial<AgentBackendPort> = {}): AgentBackendPort {
  return {
    kind,
    async sendUserMessage() {
      return { turnId: `${kind}-turn`, threadId: `${kind}-thread` };
    },
    async resumeConversation() {
      return { threadId: `${kind}-thread` };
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

function createStore(input: {
  preferred?: { backendKind: BackendKind; backendSessionId: string } | null;
  bySessionId?: Partial<Record<BackendKind, string[]>>;
} = {}): BackendSessionStorePort {
  return {
    getPreferredBackendSession: vi.fn(() =>
      input.preferred === undefined
        ? null
        : input.preferred
          ? {
              backendKind: input.preferred.backendKind,
              backendSessionId: input.preferred.backendSessionId,
              updatedAt: "2026-01-01 00:00:00"
            }
          : null
    ),
    getBackendSession: vi.fn(() => null),
    upsertBackendSession: vi.fn(),
    deleteBackendSession: vi.fn(),
    listBackendSessions: vi.fn(() => []),
    listBackendSessionsBySessionId: vi.fn((query: { backendKind: BackendKind; backendSessionId: string }) => {
      const matches = input.bySessionId?.[query.backendKind] ?? [];
      return matches.includes(query.backendSessionId)
        ? [
            {
              conversationId: `conv-${query.backendKind}`,
              workspaceId: "default",
              backendSessionId: query.backendSessionId,
              updatedAt: "2026-01-01 00:00:00"
            }
          ]
        : [];
    }),
    deleteBackendSessionsBySessionId: vi.fn(() => 0)
  };
}

describe("CompositeBackendClient", () => {
  it("isolates maintenance by backend and rejects new work only on the held backend", async()=>{
    const client=new CompositeBackendClient({defaultBackend:"codex",backendSessionStore:createStore(),backends:{
      codex:createBackend("codex"),claude:createBackend("claude"),opencode:createBackend("opencode")
    }});
    const releaseCodex=client.acquireMaintenance("codex")!;
    const releaseClaude=client.acquireMaintenance("claude")!;
    expect(releaseCodex).toBeTypeOf("function");
    expect(releaseClaude).toBeTypeOf("function");
    expect(client.acquireMaintenance("codex")).toBeNull();
    const input={workspaceId:"default",conversationId:"conv_1",message:"test"};
    await expect(client.sendUserMessage({...input,backend:"codex"})).rejects.toThrow("provider_maintenance_in_progress");
    await expect(client.resumeConversation({...input,backend:"claude"})).rejects.toThrow("provider_maintenance_in_progress");
    await expect(client.sendUserMessage({...input,backend:"opencode"})).resolves.toMatchObject({turnId:"opencode-turn"});
    releaseCodex();
    expect(client.maintenanceActive).toBe(true);
    await expect(client.sendUserMessage({...input,backend:"codex"})).resolves.toMatchObject({turnId:"codex-turn"});
    releaseClaude();
    expect(client.maintenanceActive).toBe(false);
  });
  it("resumes the explicit conversation on its selected backend instead of the default", async () => {
    const resumeConversation = vi.fn(async () => ({ threadId: "codex-thread" }));
    const foreignResume = vi.fn(async () => ({ threadId: "foreign" }));
    const client = new CompositeBackendClient({ defaultBackend: "claude", backendSessionStore: createStore(), backends: {
      codex: createBackend("codex", { resumeConversation }), claude: createBackend("claude", { resumeConversation: foreignResume })
    } });
    const reference = { conversationId: "conv-codex", workspaceId: "default", backend: "codex" as const };
    await expect(client.resumeConversation(reference)).resolves.toEqual({ threadId: "codex-thread" });
    expect(resumeConversation).toHaveBeenCalledWith(reference);
    expect(foreignResume).not.toHaveBeenCalled();
  });

  it("delegates Codex app-server restart to the Codex backend", async () => {
    const restart = vi.fn(async () => ({ processStarted: true }));
    const client = new CompositeBackendClient({
      defaultBackend: "codex",
      backendSessionStore: createStore(),
      backends: {
        codex: createBackend("codex", { restart })
      }
    });

    await expect(client.restart()).resolves.toEqual({ processStarted: true });
    expect(restart).toHaveBeenCalledOnce();
  });

  it("uses requested backend over preferred/default when sending a message", async () => {
    const codexSend = vi.fn(async () => ({ turnId: "codex-turn", threadId: "codex-thread" }));
    const opencodeSend = vi.fn(async () => ({ turnId: "opencode-turn", threadId: "opencode-thread" }));
    const client = new CompositeBackendClient({
      defaultBackend: "codex",
      backendSessionStore: createStore({ preferred: { backendKind: "codex", backendSessionId: "codex-thread" } }),
      backends: {
        codex: createBackend("codex", { sendUserMessage: codexSend }),
        opencode: createBackend("opencode", { sendUserMessage: opencodeSend })
      }
    });

    const result = await client.sendUserMessage({
      workspaceId: "default",
      conversationId: "dm:1",
      message: "hello",
      backend: "opencode"
    });

    expect(result).toEqual({ turnId: "opencode-turn", threadId: "opencode-thread" });
    expect(opencodeSend).toHaveBeenCalledOnce();
    expect(codexSend).not.toHaveBeenCalled();
  });

  it("uses resolveConversationBackend before stored preferred backend", async () => {
    const codexSend = vi.fn(async () => ({ turnId: "codex-turn", threadId: "codex-thread" }));
    const opencodeSend = vi.fn(async () => ({ turnId: "opencode-turn", threadId: "opencode-thread" }));
    const client = new CompositeBackendClient({
      defaultBackend: "codex",
      backendSessionStore: createStore({ preferred: { backendKind: "codex", backendSessionId: "codex-thread" } }),
      resolveConversationBackend: () => "opencode",
      backends: {
        codex: createBackend("codex", { sendUserMessage: codexSend }),
        opencode: createBackend("opencode", { sendUserMessage: opencodeSend })
      }
    });

    await client.sendUserMessage({ workspaceId: "default", conversationId: "dm:1", message: "hello" });

    expect(opencodeSend).toHaveBeenCalledOnce();
    expect(codexSend).not.toHaveBeenCalled();
  });

  it("falls back to stored preferred backend when no request or resolver override exists", async () => {
    const codexSend = vi.fn(async () => ({ turnId: "codex-turn", threadId: "codex-thread" }));
    const opencodeSend = vi.fn(async () => ({ turnId: "opencode-turn", threadId: "opencode-thread" }));
    const client = new CompositeBackendClient({
      defaultBackend: "codex",
      backendSessionStore: createStore({ preferred: { backendKind: "opencode", backendSessionId: "opencode-thread" } }),
      backends: {
        codex: createBackend("codex", { sendUserMessage: codexSend }),
        opencode: createBackend("opencode", { sendUserMessage: opencodeSend })
      }
    });

    await client.sendUserMessage({ workspaceId: "default", conversationId: "dm:1", message: "hello" });

    expect(opencodeSend).toHaveBeenCalledOnce();
    expect(codexSend).not.toHaveBeenCalled();
  });

  it("uses default backend when no routing information exists", async () => {
    const codexSend = vi.fn(async () => ({ turnId: "codex-turn", threadId: "codex-thread" }));
    const client = new CompositeBackendClient({
      defaultBackend: "codex",
      backendSessionStore: createStore(),
      backends: {
        codex: createBackend("codex", { sendUserMessage: codexSend }),
        opencode: undefined
      }
    });

    await client.sendUserMessage({ workspaceId: "default", conversationId: "dm:1", message: "hello" });

    expect(codexSend).toHaveBeenCalledOnce();
  });

  it("rejects ambiguous sessions and routes explicit backend references", async () => {
    const codexWait = vi.fn(async () => {});
    const opencodeWait = vi.fn(async () => {});
    const client = new CompositeBackendClient({
      defaultBackend: "codex",
      backendSessionStore: createStore({ bySessionId: { codex: ["shared-thread"], opencode: ["shared-thread"] } }),
      backends: {
        codex: createBackend("codex", { waitUntilThreadIdle: codexWait }),
        opencode: createBackend("opencode", { waitUntilThreadIdle: opencodeWait })
      }
    });

    await expect(client.waitUntilThreadIdle({ threadId: "shared-thread" })).rejects.toThrow("ambiguous");
    await client.waitUntilThreadIdle({ threadId: "shared-thread", workspaceId: "default", backend: "opencode" });

    expect(opencodeWait).toHaveBeenCalledOnce();
    expect(codexWait).not.toHaveBeenCalled();
  });

  it("submitApproval uses resolveApprovalBackend and rejects unresolved approvals", async () => {
    const codexSubmit = vi.fn(async () => {});
    const opencodeSubmit = vi.fn(async () => {});
    const client = new CompositeBackendClient({
      defaultBackend: "codex",
      backendSessionStore: createStore(),
      resolveApprovalBackend: ({ requestKey }) => (requestKey === "opencode-key" ? "opencode" : null),
      backends: {
        codex: createBackend("codex", { submitApproval: codexSubmit }),
        opencode: createBackend("opencode", { submitApproval: opencodeSubmit })
      }
    });

    await client.submitApproval({ requestKey: "opencode-key", decision: "accept" });
    await expect(client.submitApproval({ requestKey: "unknown-key", decision: "decline" })).rejects.toThrow("could not be resolved");

    expect(opencodeSubmit).toHaveBeenCalledWith({ requestKey: "opencode-key", decision: "accept" });
    expect(codexSubmit).not.toHaveBeenCalled();
  });

  it("throws for unconfigured backend clients", async () => {
    const client = new CompositeBackendClient({
      defaultBackend: "opencode",
      backendSessionStore: createStore(),
      backends: {
        codex: createBackend("codex"),
        opencode: undefined
      }
    });

    await expect(client.sendUserMessage({ workspaceId: "default", conversationId: "dm:1", message: "hello" })).rejects.toThrow(
      "backend client is not configured: opencode"
    );
  });

  it("close closes every configured backend exactly once", async () => {
    const codexClose = vi.fn(async () => {});
    const opencodeClose = vi.fn(async () => {});
    const client = new CompositeBackendClient({
      defaultBackend: "codex",
      backendSessionStore: createStore(),
      backends: {
        codex: createBackend("codex", { close: codexClose }),
        opencode: createBackend("opencode", { close: opencodeClose })
      }
    });

    await client.close();

    expect(codexClose).toHaveBeenCalledOnce();
    expect(opencodeClose).toHaveBeenCalledOnce();
  });
});
