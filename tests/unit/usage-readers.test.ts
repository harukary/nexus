import { describe, expect, it } from "vitest";
import { parseAntigravityUsage, parseClaudeUsage, parseOpencodeUsage } from "../../src/backends/usage-readers.js";
import { antigravityOverfullUsage } from "../fixtures/antigravity-usage.js";

describe("backend usage readers", () => {
  it("normalizes Antigravity model groups and disabled quota windows without inventing resets", () => {
    const response = { status: "SUCCESS", num_turns: 0, command: { name: "usage", data: { groups: [
      { name: "Gemini Models", buckets: [
        { id: "gemini-weekly", window: "weekly", remaining_fraction: 0, reset_time: "2026-12-03T07:02:06Z" },
        { id: "gemini-5h", window: "5h", disabled: true, remaining_fraction: 0.781 }
      ] },
      { name: "Claude and GPT models", buckets: [
        { id: "3p-weekly", window: "weekly", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" }
      ] }
    ] } } };
    expect(parseAntigravityUsage(JSON.stringify(response))).toEqual({ groups: [
      { name: "Gemini Models", buckets: [
        { id: "gemini-weekly", window: "weekly", remainingFraction: 0, disabled: false, resetsAt: "2026-12-03T07:02:06.000Z" },
        { id: "gemini-5h", window: "5h", remainingFraction: 0.781, disabled: true, resetsAt: null }
      ] },
      { name: "Claude and GPT models", buckets: [
        { id: "3p-weekly", window: "weekly", remainingFraction: 1, disabled: false, resetsAt: null }
      ] }
    ] });
    expect(() => parseAntigravityUsage(JSON.stringify({ ...response, num_turns: 1 }))).toThrow();
    expect(() => parseAntigravityUsage('{"status":"SUCCESS","response":"100%"}')).toThrow();
  });

  it("rounds an Antigravity quota reported above full down to full", () => {
    const parsed = parseAntigravityUsage(antigravityOverfullUsage);
    expect(parsed.groups.flatMap(group => group.buckets.map(bucket => [bucket.id, bucket.remainingFraction]))).toEqual([
      ["gemini-weekly", 1], ["gemini-5h", 0.9832073], ["3p-weekly", 1], ["3p-5h", 1]
    ]);
    expect(() => parseAntigravityUsage(antigravityOverfullUsage.replace("1.0058185", "-0.0058185"))).toThrow();
  });

  it("extracts Claude subscription windows without mistaking explanatory text for a quota", () => {
    expect(parseClaudeUsage([
      "You are currently using your subscription to power your Claude Code usage",
      "Current session: 23% used · resets Nov 4 at 11:20pm (Asia/Tokyo)",
      "Current week (all models): 21% used · resets Nov 7 at 3pm (Asia/Tokyo)",
      "What's contributing to your limits usage?"
    ].join("\n"))).toEqual({
      session: { usedPercent: 23, resets: "Nov 4 at 11:20pm (Asia/Tokyo)" },
      week: { usedPercent: 21, resets: "Nov 7 at 3pm (Asia/Tokyo)" }
    });
  });

  it("skips the elapsed-time segment Claude reports before the reset time", () => {
    expect(parseClaudeUsage([
      "Current session: 2% used · 16m of 5h · resets Dec 22 at 5:30pm (Asia/Tokyo)",
      "Current week (all models): 0% used · day 3 of 7 · resets Dec 26 at 3pm (Asia/Tokyo)"
    ].join("\n"))).toEqual({
      session: { usedPercent: 2, resets: "Dec 22 at 5:30pm (Asia/Tokyo)" },
      week: { usedPercent: 0, resets: "Dec 26 at 3pm (Asia/Tokyo)" }
    });
    expect(parseClaudeUsage("Current session: 2% used · 16m of 5h")).toEqual({
      session: { usedPercent: 2, resets: null }, week: null
    });
  });

  it("preserves Claude quota windows without a reported reset time", () => {
    expect(parseClaudeUsage("Current session: 0% used\nCurrent week (all models): 80% used · resets Dec 5 at 2:59pm (Asia/Tokyo)")).toEqual({
      session: { usedPercent: 0, resets: null },
      week: { usedPercent: 80, resets: "Dec 5 at 2:59pm (Asia/Tokyo)" }
    });
    expect(parseClaudeUsage("Current session: 0% used")).toEqual({
      session: { usedPercent: 0, resets: null }, week: null
    });
  });

  it("rejects missing or malformed Claude usage percentages", () => {
    expect(() => parseClaudeUsage("Current session: 130% used · resets Nov 4 at 11:20pm (Asia/Tokyo)"))
      .toThrow("claude_usage_unrecognized");
    expect(() => parseClaudeUsage("Please login")).toThrow("claude_usage_unrecognized");
  });

  it("counts cached OpenCode tokens while preserving provider-level model identity", () => {
    const tokens = (input: number, cacheRead: number) => ({
      input, output: 10, reasoning: 5, cache: { read: cacheRead, write: 0 }
    });
    expect(parseOpencodeUsage(JSON.stringify({
      sessions: 2,
      prompts: 3,
      tokens: tokens(100, 200),
      models: [
        { model: { providerID: "opencode", id: "free-model" }, tokens: tokens(60, 50) },
        { model: { providerID: "other", id: "paid-model" }, tokens: tokens(40, 150) }
      ]
    }))).toEqual({
      days: 7,
      sessions: 2,
      prompts: 3,
      tokens: 315,
      models: [
        { name: "other/paid-model", tokens: 205 },
        { name: "opencode/free-model", tokens: 125 }
      ]
    });
  });

  it("does not infer OpenCode quota or accept incomplete stats", () => {
    expect(() => parseOpencodeUsage('{"sessions":1,"prompts":1}')).toThrow();
  });
});
