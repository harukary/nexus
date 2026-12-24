import { describe, expect, it, vi } from "vitest";

import { createClaudeBackendAdapter } from "../../src/backends/adapters/claude.js";
import { createCodexBackendAdapter } from "../../src/backends/adapters/codex.js";
import { createOpencodeBackendAdapter } from "../../src/backends/adapters/opencode.js";
import { CompositeBackendClient } from "../../src/backends/composite.js";
import type { AgentBackendPort } from "../../src/backends/port.js";
import type { BackendSessionStorePort } from "../../src/backends/session-store-port.js";

const adapters = { codex: createCodexBackendAdapter, opencode: createOpencodeBackendAdapter, claude: createClaudeBackendAdapter };

function rawClient(): AgentBackendPort {
  return {
    sendUserMessage: vi.fn(async () => ({ threadId: "session", turnId: "turn" })),
    resumeConversation: vi.fn(async () => ({ threadId: "session" })),
    waitUntilThreadIdle: vi.fn(async () => {}),
    interruptTurn: vi.fn(async () => {}),
    getThreadRunState: vi.fn(async () => ({ running: true, turnId: "turn" })),
    getActiveTurn: vi.fn(async () => ({ turnId: "turn" })),
    forkThread: vi.fn(async () => ({ threadId: "fork" })),
    submitApproval: vi.fn(async () => {}),
    listModels: vi.fn(async () => ({ data: [], nextCursor: null })),
    close: vi.fn(async () => {})
  };
}

const store = { listBackendSessionsBySessionId: () => [], getPreferredBackendSession: () => null } as unknown as BackendSessionStorePort;

describe.each(Object.keys(adapters) as Array<keyof typeof adapters>)("%s harness contract", (backend) => {
  it("routes explicit session identity, forwards interruption and preserves start-only input", async () => {
    const raw = rawClient();
    const adapter = adapters[backend](raw);
    const composite = new CompositeBackendClient({ defaultBackend: backend, backendSessionStore: store, backends: { [backend]: adapter } });
    const reference = { workspaceId: "other-workspace", backend, threadId: "session" };
    await expect(composite.getThreadRunState(reference)).resolves.toEqual({ running: true, turnId: "turn" });
    await expect(composite.getActiveTurn(reference)).resolves.toEqual({ turnId: "turn" });
    await composite.interruptTurn({ ...reference, turnId: "turn" });
    expect(raw.interruptTurn).toHaveBeenCalledWith({ ...reference, turnId: "turn" });
    expect(adapter.getCapabilities?.()).toMatchObject({ turnInterrupt: true, sessionStateRead: true });
    await composite.sendUserMessage({ workspaceId: reference.workspaceId, conversationId: "conversation", message: "continue", requireStart: true });
    expect(raw.sendUserMessage).toHaveBeenCalledWith(expect.objectContaining({ requireStart: true }));
    await composite.listModels({});
    expect(raw.listModels).toHaveBeenCalledOnce();
    await expect(composite.forkThread({ ...reference, sourceThreadId: "session" })).resolves.toEqual({ threadId: "fork" });
    expect(raw.forkThread).toHaveBeenCalledOnce();
    await composite.close();
  });

  it("does not treat missing observation as idle", async () => {
    const raw = rawClient();
    delete raw.getThreadRunState;
    delete raw.getActiveTurn;
    const adapter = adapters[backend](raw);
    const composite = new CompositeBackendClient({ defaultBackend: backend, backendSessionStore: store, backends: { [backend]: adapter } });
    const reference = { workspaceId: "other-workspace", backend, threadId: "session" };
    await expect(composite.getThreadRunState(reference)).rejects.toThrow("does not support");
    await expect(composite.getActiveTurn(reference)).rejects.toThrow("does not support");
    expect(adapter.getCapabilities?.()).toMatchObject({ sessionStateRead: false });
  });
});
