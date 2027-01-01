import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentBackendPort, BackendKind } from "../../src/backends/port.js";
import { readAntigravityUsage, readClaudeUsage, readOpencodeUsage } from "../../src/backends/usage-readers.js";
import { createBackendUsageService } from "../../src/backends/usage-service.js";
import { BotAgentService } from "../../src/bots/agent-service.js";
import type { Env } from "../../src/config/env.js";
import { registerBotRoutes } from "../../src/server/http/routes/bot-routes.js";
import { antigravityOverfullUsage } from "../fixtures/antigravity-usage.js";
import { createBotHarness, ws } from "../helpers/botHarness.js";

vi.mock("../../src/backends/usage-readers.js", () => ({
  readAntigravityUsage: vi.fn(),
  readClaudeUsage: vi.fn(),
  readOpencodeUsage: vi.fn()
}));

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.useRealTimers();
  vi.resetAllMocks();
});

const claudeUsage = (usedPercent: number) => ({ session: { usedPercent, resets: null }, week: null });

function usageService(
  backends: BackendKind[],
  options: { backend?: Partial<AgentBackendPort>; scope?: (backend: BackendKind) => Promise<string | null>; timeoutMs?: number } = {}
) {
  return createBackendUsageService({
    env: { AGENT_BACKEND: "codex" } as Env,
    appServerClient: { listConfiguredBackends: () => backends, ...options.backend } as AgentBackendPort,
    ...(options.scope ? { usageAccountScope: options.scope } : {})
  }, options.timeoutMs);
}

describe("backend limits", () => {
  it("summarizes configured backends and marks what cannot be read", async () => {
    vi.mocked(readClaudeUsage).mockRejectedValue(new Error("secret detail"));
    const readAccountRateLimits = vi.fn(async () => ({
      rateLimits: { limitId: "codex", primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: 2_000_000_000 }, secondary: null }
    }));
    const usage = usageService(["codex", "claude", "opencode"], { backend: { readAccountRateLimits } as never });
    expect(await usage.limits()).toEqual([
      { backend: "codex", status: "ok", fetchedAt: expect.any(String),
        windows: [{ label: "5h", usedPercent: 40, resetsAt: new Date(2_000_000_000_000).toISOString() }] },
      { backend: "claude", status: "unavailable", windows: [], fetchedAt: null },
      { backend: "opencode", status: "unknown", windows: [], fetchedAt: null }
    ]);
    expect(readOpencodeUsage).not.toHaveBeenCalled();
    expect(readAntigravityUsage).not.toHaveBeenCalled();
    expect(await usageService(["codex"]).limits()).toEqual([{ backend: "codex", status: "unknown", windows: [], fetchedAt: null }]);
  });

  it("does not wait for a slow reader and answers from its result next time", async () => {
    let finish!: (value: ReturnType<typeof claudeUsage>) => void;
    vi.mocked(readClaudeUsage).mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const usage = usageService(["claude"], { scope: async () => "account", timeoutMs: 20 });
    expect(await usage.limits()).toEqual([{ backend: "claude", status: "unknown", windows: [], fetchedAt: null }]);
    finish(claudeUsage(12));
    await usage.read("claude");
    expect(await usage.limits()).toMatchObject([{ status: "ok", windows: [{ usedPercent: 12 }] }]);
    expect(readClaudeUsage).toHaveBeenCalledTimes(1);
  });

  it("serves an expired reading at once, refreshes it, and drops it after 15 minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.mocked(readClaudeUsage).mockResolvedValueOnce(claudeUsage(10)).mockReturnValue(new Promise(() => undefined));
    const usage = usageService(["claude"], { scope: async () => "account", timeoutMs: 20 });
    await usage.limits();
    vi.advanceTimersByTime(60_000);
    expect(await usage.limits()).toMatchObject([{ status: "ok", windows: [{ usedPercent: 10 }] }]);
    expect(readClaudeUsage).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(15 * 60_000);
    expect(await usage.limits()).toMatchObject([{ status: "unknown", windows: [] }]);
  });

  it("never reports another or an unidentified account's quota", async () => {
    let account: string | null = "first";
    vi.mocked(readClaudeUsage).mockResolvedValueOnce(claudeUsage(10)).mockReturnValue(new Promise(() => undefined));
    const usage = usageService(["claude"], { scope: async () => account, timeoutMs: 20 });
    await usage.limits();
    for (account of ["second", null]) expect(await usage.limits()).toMatchObject([{ status: "unknown", windows: [] }]);
  });

  it("remembers a reading for a backend without an account identity", async () => {
    vi.mocked(readAntigravityUsage).mockResolvedValueOnce({ groups: [{ name: "Gemini", buckets: [
      { id: "gemini-5h", window: "5h", remainingFraction: 0.25, disabled: false, resetsAt: null }
    ] }] }).mockReturnValue(new Promise(() => undefined));
    const usage = usageService(["antigravity"], { scope: async () => null, timeoutMs: 20 });
    await usage.limits();
    expect(await usage.limits()).toMatchObject([{ status: "ok", windows: [{ label: "Gemini 5h", usedPercent: 75 }] }]);
  });

  it("never reports negative usage when Antigravity reports more than a full quota", async () => {
    const { parseAntigravityUsage } = await vi.importActual<typeof import("../../src/backends/usage-readers.js")>(
      "../../src/backends/usage-readers.js");
    vi.mocked(readAntigravityUsage).mockResolvedValue(parseAntigravityUsage(antigravityOverfullUsage));
    const usage = await usageService(["antigravity"]).read("antigravity");
    expect(usage.windows.map(window => window.usedPercent)).toEqual([0, 1.7, 0, 0]);
  });

  it("is part of the Bot overview and never fails it", async () => {
    const harness = createBotHarness();
    const app = Fastify();
    cleanups.push(async () => { await app.close(); harness.close(); });
    const backendLimits = vi.fn()
      .mockResolvedValueOnce([{ backend: "codex", status: "ok", windows: [], fetchedAt: null }])
      .mockRejectedValue(new Error("boom"));
    const agent = new BotAgentService({ store: harness.store, workspaceId: ws, bots: harness.bots,
      conversations: harness.conversations, contextHome: harness.contextHome, backendLimits });
    registerBotRoutes(app, { service: harness.bots, agent, notifyChanged: () => undefined, kickWakes: () => undefined });
    const leader = harness.bots.ensureLeaderBot();
    const overview = () => app.inject({ method: "POST", url: "/api/bots/agent/overview",
      payload: { conversationId: leader.homeConversationId } });
    expect((await overview()).json().backendLimits).toMatchObject([{ backend: "codex", status: "ok" }]);
    const failed = await overview();
    expect(failed.statusCode).toBe(200);
    expect(failed.json()).toMatchObject({ bot: { id: leader.id }, backendLimits: [] });
  });
});
