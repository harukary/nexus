import { describe, expect, it } from "vitest";
import { advanceTurnMetadata as applyFact, type TurnMetadata } from "../../src/conversations/turn-metadata.js";
import { decodeTurnMetadata } from "../../src/backends/turn-metadata.js";
import type { BackendKind } from "../../src/backends/contract.js";

function advanceTurnMetadata(previous: TurnMetadata, backend: BackendKind, method: string, payload: unknown): TurnMetadata {
  const fact = decodeTurnMetadata(backend, method, payload);
  return fact ? applyFact(previous, backend, fact) : previous;
}

describe("Backend turn metadata", () => {
  it("uses Codex last usage rather than lifetime cumulative tokens", () => {
    const initial = { backend: "codex" as const, model: "gpt-6.1-sol", effort: "High" };
    const meta = advanceTurnMetadata(initial, "codex", "thread/tokenUsage/updated", {
      tokenUsage: {
        last: { totalTokens: 25_376, inputTokens: 25_370, cachedInputTokens: 20_000 },
        total: { totalTokens: 50_711 },
        modelContextWindow: 258_400
      }
    });
    expect(meta.contextUsedTokens).toBe(25_376);
    expect(meta.contextWindowTokens).toBe(258_400);
  });

  it("uses Claude's most recent assistant input context and its exact model window", () => {
    let meta = advanceTurnMetadata({}, "claude", "backend.claude.turn_started",
      { model: "opus", effort: "medium" });
    meta = advanceTurnMetadata(meta, "claude", "backend.claude.assistant_usage", {
      model: "claude-opus-5-5",
      usage: { input_tokens: 2, cache_creation_input_tokens: 10_688, cache_read_input_tokens: 4_680 }
    });
    meta = advanceTurnMetadata(meta, "claude", "backend.claude.assistant_usage", {
      model: "claude-sonnet-5-5",
      usage: { input_tokens: 2, cache_creation_input_tokens: 71_274, cache_read_input_tokens: 6_316 }
    });
    meta = advanceTurnMetadata(meta, "claude", "backend.claude.model_windows", {
      modelWindows: { "claude-opus-5-5": 200_000, "claude-sonnet-5-5": 1_000_000 }
    });
    expect(meta.model).toBe("claude-sonnet-5-5");
    expect(meta.contextUsedTokens).toBe(77_592);
    expect(meta.contextWindowTokens).toBe(1_000_000);
  });

  it("uses Antigravity's latest native context snapshot, including after compaction", () => {
    let meta = advanceTurnMetadata({}, "antigravity", "turn/started", {
      model: "gemini-4-neon", reasoningEffort: "high"
    });
    expect(meta.contextUsedTokens).toBeUndefined();
    expect(meta.contextWindowTokens).toBeUndefined();
    meta = advanceTurnMetadata(meta, "antigravity", "backend.antigravity.usage_update", {
      used: 42000, size: 1048576
    });
    meta = advanceTurnMetadata(meta, "antigravity", "backend.antigravity.usage_update", {
      used: 18002, size: 1048576
    });
    expect(meta.contextUsedTokens).toBe(18002);
    expect(meta.contextWindowTokens).toBe(1048576);
    for (const invalid of [{ used: -1, size: 100 }, { used: 101, size: 100 }, { used: 0, size: 0 }, { size: 100 }, { used: 1.5, size: 100 }]) {
      expect(advanceTurnMetadata(meta, "antigravity", "backend.antigravity.usage_update", invalid)).toBe(meta);
    }
    const zero = advanceTurnMetadata(meta, "antigravity", "backend.antigravity.usage_update", { used: 0, size: 1048576 });
    expect(zero.contextUsedTokens).toBe(0);
  });

  it("selects OpenCode's matching step and ignores cumulative SSE totals", () => {
    const first = advanceTurnMetadata({}, "opencode", "backend.opencode.step_started", {
      assistantMessageID: "msg-1",
      model: { providerID: "opencode", id: "crouton-alpha-free", variant: "high" }
    });
    const unrelated = advanceTurnMetadata(first, "opencode", "backend.opencode.step_ended", {
      assistantMessageID: "other",
      tokens: { input: 400_000, output: 5, reasoning: 0, cache: { read: 0, write: 0 } }
    });
    expect(unrelated).toBe(first);
    const actual = advanceTurnMetadata(first, "opencode", "backend.opencode.step_ended", {
      assistantMessageID: "msg-1",
      tokens: { input: 14_910, output: 2, reasoning: 0, cache: { read: 0, write: 0 } }
    });
    expect(actual.contextUsedTokens).toBe(14_912);
    expect(actual.effort).toBe("high");
  });

  it("discards the previous model's snapshot on a model switch", () => {
    const before = {
      backend: "opencode" as const, model: "provider/old", effort: "High",
      contextModel: "provider/old", contextUsedTokens: 50_000, contextWindowTokens: 200_000
    };
    const after = advanceTurnMetadata(before, "opencode", "backend.opencode.step_started", {
      assistantMessageID: "step-2", model: { providerID: "provider", id: "new", variant: "low" }
    });
    expect(after.contextUsedTokens).toBeUndefined();
    expect(after.contextWindowTokens).toBeUndefined();
  });

  it("matches the native OpenCode v2 context meter including non-overlapping cache and reasoning tokens", () => {
    let meta = advanceTurnMetadata({}, "opencode", "backend.opencode.step_started", {
      assistantMessageID: "step-3", model: { providerID: "opencode", id: "deepseek-v4.1-flash-free" }
    });
    meta = advanceTurnMetadata(meta, "opencode", "backend.opencode.step_ended", {
      assistantMessageID: "step-3",
      tokens: { input: 13_890, output: 10, reasoning: 0, cache: { read: 1_152, write: 0 } }
    });
    meta = advanceTurnMetadata(meta, "opencode", "backend.opencode.model_window", {
      model: "opencode/deepseek-v4.1-flash-free", window: 200_000
    });
    expect(meta.contextUsedTokens).toBe(15_052);
    expect(meta.contextWindowTokens).toBe(200_000);
    expect(meta.usage).toMatchObject({scope:"latest_sample",inputTokens:13890,cachedInputTokens:1152});
    expect(meta.effort).toBe("Default");

    const next = advanceTurnMetadata(meta, "opencode", "backend.opencode.step_started", {
      assistantMessageID: "step-4", model: { providerID: "opencode", id: "deepseek-v4.1-flash-free" }
    });
    expect(next.contextUsedTokens).toBeUndefined();
    expect(advanceTurnMetadata(next, "opencode", "backend.opencode.step_ended", {
      assistantMessageID: "step-4",
      tokens: { input: 2_000, output: 40, reasoning: 60, cache: { read: 500, write: 100 } }
    }).contextUsedTokens).toBe(2_700);
    for (const tokens of [
      { input: 2_000, output: 2, reasoning: 0, cache: { read: 500 } },
      { input: 2_000, output: 2, reasoning: -1, cache: { read: 500, write: 0 } },
      { input: 2_000, output: 2, reasoning: 0, cache: { read: Number.MAX_SAFE_INTEGER, write: 0 } }
    ]) {
      expect(advanceTurnMetadata(next, "opencode", "backend.opencode.step_ended", {
        assistantMessageID: "step-4", tokens
      })).toBe(next);
    }
  });

});
