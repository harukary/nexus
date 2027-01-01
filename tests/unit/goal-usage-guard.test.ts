import { describe, expect, it } from "vitest";
import { checkAntigravityGoalUsage, checkGoalUsage } from "../../src/goals/usage-guard.js";
import type { AccountRateLimitsResponse } from "../../src/backends/contract.js";
import { parseAntigravityUsage } from "../../src/backends/usage-readers.js";
import { antigravityOverfullUsage } from "../fixtures/antigravity-usage.js";

const usage = (usedPercent: number, resetsAt: number | null = 200): AccountRateLimitsResponse => ({
  rateLimits: { limitId: "codex", primary: { usedPercent, resetsAt, windowDurationMins: 300 }, secondary: null },
  rateLimitsByLimitId: null
});

describe("Antigravity goal quota guard", () => {
  const quota = {
    groups: [
      { name: "Gemini Models", buckets: [
        { id: "gemini-weekly", window: "weekly", remainingFraction: 0.05, disabled: false, resetsAt: new Date(200000).toISOString() },
        { id: "gemini-5h", window: "5h", remainingFraction: 0, disabled: true, resetsAt: null }
      ] },
      { name: "Claude and GPT models", buckets: [
        { id: "3p-weekly", window: "weekly", remainingFraction: 0.8, disabled: false, resetsAt: new Date(400000).toISOString() },
        { id: "3p-5h", window: "5h", remainingFraction: 1, disabled: false, resetsAt: null }
      ] }
    ]
  };
  it("checks only the selected model group and ignores disabled windows", () => {
    const base = { usage: quota, minimumRemainingPercent: 10, nowSeconds: 100 };
    expect(checkAntigravityGoalUsage({ ...base, model: "gemini-4-neon" }).allowed).toBe(false);
    expect(checkAntigravityGoalUsage({ ...base, model: "claude-opus-5-5" })).toEqual({ allowed: true, boundary: { resetAt: 400, limitId: "antigravity:3p" } });
    expect(checkAntigravityGoalUsage({ ...base, model: "unknown" }).allowed).toBe(false);
    expect(checkAntigravityGoalUsage({ ...base, model: "claude-opus-5-5", boundary: { resetAt: 100, limitId: "antigravity:3p" } }).allowed).toBe(false);
    expect(checkAntigravityGoalUsage({ ...base, model: "claude-opus-5-5", boundary: { resetAt: 200, limitId: "antigravity:gemini" } }).allowed).toBe(false);
  });
  it("admits a Goal when the native CLI reports more than a full quota", () => {
    expect(checkAntigravityGoalUsage({
      usage: parseAntigravityUsage(antigravityOverfullUsage), model: "gemini-4-neon",
      minimumRemainingPercent: 10, nowSeconds: Date.parse("2027-01-02T00:00:00Z") / 1000
    })).toEqual({ allowed: true, boundary: {
      resetAt: Date.parse("2027-01-02T03:20:35Z") / 1000, limitId: "antigravity:gemini"
    } });
  });
});

describe("goal quota guard", () => {
  it.each([90, 100])("stops at or below 10%% remaining (%s used)", used => {
    expect(checkGoalUsage({ usage: usage(used), minimumRemainingPercent: 10, nowSeconds: 100 }).allowed).toBe(false);
  });
  it("captures the first reset deadline", () => {
    expect(checkGoalUsage({ usage: usage(89), minimumRemainingPercent: 10, nowSeconds: 100 })).toEqual({
      allowed: true, boundary: { resetAt: 200, limitId: "codex" }
    });
  });
  it("does not spend a refreshed window after the saved deadline", () => {
    expect(checkGoalUsage({ usage: usage(0, 500), minimumRemainingPercent: 10, nowSeconds: 200,
      boundary: { resetAt: 200, limitId: "codex" } })).toMatchObject({ allowed: false, reason: expect.stringContaining("deadline") });
  });
  it("keeps the original deadline when provider estimates change", () => {
    expect(checkGoalUsage({ usage: usage(40, 500), minimumRemainingPercent: 10, nowSeconds: 150,
      boundary: { resetAt: 200, limitId: "codex" } })).toMatchObject({ allowed: true, boundary: { resetAt: 200 } });
  });
  it("fails closed without an initial deadline", () => {
    expect(checkGoalUsage({ usage: usage(10, null), minimumRemainingPercent: 10, nowSeconds: 100 }).allowed).toBe(false);
  });
  it("checks both quota windows", () => {
    const snapshot = usage(10);
    snapshot.rateLimits.secondary = { usedPercent: 95, resetsAt: 500, windowDurationMins: 10080 };
    expect(checkGoalUsage({ usage: snapshot, minimumRemainingPercent: 10, nowSeconds: 100 }).allowed).toBe(false);
  });
});
