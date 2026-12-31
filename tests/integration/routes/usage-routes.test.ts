import { afterEach, describe, expect, it, vi } from "vitest";
import { readAntigravityUsage, readClaudeUsage, readOpencodeUsage } from "../../../src/backends/usage-readers.js";
import { createTestApp, type TestAppContext } from "../../helpers/createTestApp.js";

vi.mock("../../../src/backends/usage-readers.js", () => ({
  readAntigravityUsage: vi.fn(),
  readClaudeUsage: vi.fn(),
  readOpencodeUsage: vi.fn()
}));

describe("backend usage routes", () => {
  const contexts: TestAppContext[] = [];
  const backend = {
    listConfiguredBackends: () => ["codex", "claude", "opencode", "antigravity"] as const
  };

  afterEach(async () => {
    vi.resetAllMocks();
    while (contexts.length > 0) await contexts.pop()?.close();
  });

  function testApp() {
    const ctx = createTestApp({
      env: {
        CLAUDE_COMMAND: "/opt/claude",
        CLAUDE_HOME: "/tmp/test-claude-home",
        ANTIGRAVITY_COMMAND: "/opt/agy",
        OPENCODE_COMMAND: "/opt/opencode",
        OPENCODE_HOME: "/tmp/test-opencode-home"
      },
      backend: { listConfiguredBackends: () => [...backend.listConfiguredBackends()] }
    });
    contexts.push(ctx);
    return ctx;
  }

  const auth = { authorization: "Bearer test-token" };

  it("serves Claude quota and OpenCode statistics only through authenticated routes", async () => {
    const ctx = testApp();
    vi.mocked(readClaudeUsage).mockResolvedValue({
      session: { usedPercent: 23, resets: "Nov 4 at 11:20pm (Asia/Tokyo)" },
      week: { usedPercent: 21, resets: "Nov 7 at 3pm (Asia/Tokyo)" }
    });
    vi.mocked(readOpencodeUsage).mockResolvedValue({
      days: 7, sessions: 13, prompts: 118, tokens: 104_123_292, models: []
    });

    expect((await ctx.app.inject({ method: "GET", url: "/api/claude/usage" })).statusCode).toBe(401);
    expect((await ctx.app.inject({ method: "GET", url: "/api/opencode/usage" })).statusCode).toBe(401);
    expect(readClaudeUsage).not.toHaveBeenCalled();
    expect(readOpencodeUsage).not.toHaveBeenCalled();

    const claude = await ctx.app.inject({ method: "GET", url: "/api/claude/usage", headers: auth });
    const opencode = await ctx.app.inject({ method: "GET", url: "/api/opencode/usage", headers: auth });
    expect(claude.statusCode).toBe(200);
    expect(claude.json()).toMatchObject({ backend: "claude", usage: { session: { usedPercent: 23 } } });
    expect(opencode.statusCode).toBe(200);
    expect(opencode.json()).toMatchObject({ backend: "opencode", usage: { tokens: 104_123_292 } });
    expect(readClaudeUsage).toHaveBeenCalledWith({ command: "/opt/claude", home: "/tmp/test-claude-home" });
    expect(readOpencodeUsage).toHaveBeenCalledWith({ command: "/opt/opencode", home: "/tmp/test-opencode-home" });
  });

  it("serves Claude usage without inventing a reset time", async () => {
    const ctx = testApp();
    vi.mocked(readClaudeUsage).mockResolvedValue({ session: { usedPercent: 0, resets: null }, week: null });
    const claude = await ctx.app.inject({ method: "GET", url: "/api/claude/usage", headers: auth });
    expect(claude.statusCode).toBe(200);
    expect(claude.json().usage.session).toEqual({ usedPercent: 0, resets: null });
    const unified = await ctx.app.inject({ method: "GET", url: "/api/usage", headers: auth });
    expect(unified.statusCode).toBe(200);
    expect(unified.json().backends.find((item: { backend: string }) => item.backend === "claude")).toMatchObject({
      available: true, windows: [{ label: "session", usedPercent: 0, resetsAt: null }]
    });
  });

  it("isolates provider reads and coalesces concurrent requests", async () => {
    const ctx = testApp();
    vi.mocked(readClaudeUsage).mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve,25));
      return {session:{usedPercent:42,resets:null},week:null};
    });
    const requests = await Promise.all([1,2,3].map(()=>ctx.app.inject({method:"GET",url:"/api/usage?backend=claude",headers:auth})));
    for(const response of requests){
      expect(response.statusCode).toBe(200);
      expect(response.json().backends).toEqual([expect.objectContaining({backend:"claude",available:true})]);
    }
    expect(readClaudeUsage).toHaveBeenCalledTimes(1);
    expect(readAntigravityUsage).not.toHaveBeenCalled();
    expect(readOpencodeUsage).not.toHaveBeenCalled();
    expect((await ctx.app.inject({method:"GET",url:"/api/usage?backend=invalid",headers:auth})).statusCode).toBe(400);
  });

  it("serves Antigravity quotas only when authenticated and configured", async () => {
    const ctx = testApp();
    const url = "/api/antigravity/usage";
    const usage = { groups: [{ name: "Gemini Models", buckets: [{ id: "gemini-5h", window: "5h", remainingFraction: 0.5, disabled: false, resetsAt: null }] }] };
    vi.mocked(readAntigravityUsage).mockResolvedValue(usage);
    expect((await ctx.app.inject({ method: "GET", url })).statusCode).toBe(401);
    const disabled = createTestApp({ backend: { listConfiguredBackends: () => ["codex"] } });
    contexts.push(disabled);
    expect((await disabled.app.inject({ method: "GET", url, headers: auth })).statusCode).toBe(409);
    expect(readAntigravityUsage).not.toHaveBeenCalled();
    const result = await ctx.app.inject({ method: "GET", url, headers: auth });
    expect(result.statusCode).toBe(200);
    expect(result.json()).toEqual({ backend: "antigravity", usage });
    expect(readAntigravityUsage).toHaveBeenCalledWith({ command: "/opt/agy", nexusHome: expect.any(String) });
    vi.mocked(readAntigravityUsage).mockRejectedValueOnce(new Error("sensitive"));
    const failed = await ctx.app.inject({ method: "GET", url, headers: auth });
    expect(failed.statusCode).toBe(503);
    expect(failed.json()).toEqual({ error: "antigravity_usage_unavailable" });
  });

  it("does not run disabled backends and does not leak usage reader errors", async () => {
    const disabled = createTestApp({ backend: { listConfiguredBackends: () => ["codex"] } });
    contexts.push(disabled);
    const missing = await disabled.app.inject({ method: "GET", url: "/api/claude/usage", headers: auth });
    expect(missing.statusCode).toBe(409);
    expect(readClaudeUsage).not.toHaveBeenCalled();

    const ctx = testApp();
    vi.mocked(readClaudeUsage).mockRejectedValue(new Error("sensitive command output"));
    const unavailable = await ctx.app.inject({ method: "GET", url: "/api/claude/usage", headers: auth });
    expect(unavailable.statusCode).toBe(503);
    expect(unavailable.body).toBe('{"error":"claude_usage_unavailable"}');
  });
});
