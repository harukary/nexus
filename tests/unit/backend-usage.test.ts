import { describe, it, expect } from "vitest";
import { normalizeBackendUsage } from "../../src/backends/usage.js";

describe("backend usage accounting", () => {
  it("keeps Codex cumulative scope and does not add cached/reasoning subsets", () => {
    expect(normalizeBackendUsage("codex", "thread/tokenUsage/updated", { tokenUsage: {
      total: { inputTokens: 100, outputTokens: 30, cachedInputTokens: 80, reasoningOutputTokens: 20 },
      last: { inputTokens: 1, outputTokens: 1 }
    } })).toMatchObject({ scope: "thread_cumulative", total: 130, cacheRead: 80, reasoning: 20 });
  });
  it("includes Claude cache input components once", () => {
    expect(normalizeBackendUsage("claude", "backend.claude.usage", { usage: {
      input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 40
    } })).toMatchObject({ total: 100, scope: "turn", purpose: "unknown" });
  });
  it("leaves missing, invalid and unsupported metrics unknown", () => {
    expect(normalizeBackendUsage("claude", "backend.claude.usage", { usage: { input_tokens: -1, output_tokens: 5 } })).toMatchObject({ input: null, total: null });
    expect(normalizeBackendUsage("claude", "other", {})).toBeNull();
  });
  it("classifies OpenCode session usage updates as cumulative rather than per-message", () => {
    const payload = { messageId: "m", tokens: { input: 10, output: 5, reasoning: 3, cache: { read: 2, write: 0 } } };
    expect(normalizeBackendUsage("opencode", "backend.opencode.usage", payload)).toMatchObject({ input: 10, total: null, scope: "thread_cumulative" });
    expect(normalizeBackendUsage("opencode", "backend.opencode.event", { type: "message.updated", properties: {} })).toBeNull();
  });
});
