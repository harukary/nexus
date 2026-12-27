import { describe, expect, it } from "vitest";
import { normalizeClaudeReset } from "../../src/backends/claude-usage-reset.js";

describe("Claude reset calendar",()=>{
  it("uses the reported timezone and resolves the next calendar date",()=>{
    expect(normalizeClaudeReset("Dec 5 at 3pm (Asia/Tokyo)",Date.parse("2026-12-03T09:42:00Z"),"week")).toBe("2026-12-05T06:00:00.000Z");
    expect(normalizeClaudeReset("Jan 2 at 12:30am (Asia/Tokyo)",Date.parse("2026-12-31T18:00:00Z"),"week")).toBe("2027-01-01T15:30:00.000Z");
    expect(normalizeClaudeReset("Jan 2, 2027 at 3pm (Asia/Tokyo)",Date.parse("2026-12-27T03:25:00Z"),"week")).toBe("2027-01-02T06:00:00.000Z");
    expect(normalizeClaudeReset("12:30am (Asia/Tokyo)",Date.parse("2026-12-03T13:00:00Z"),"session")).toBe("2026-12-03T15:30:00.000Z");
  });
  it("does not invent dates from unclear, stale, or ambiguous reset wording",()=>{
    const now=Date.parse("2026-12-03T09:42:00Z");
    expect(normalizeClaudeReset("Dec 5 at 3pm",now,"week")).toBeNull();
    expect(normalizeClaudeReset("Nov 5 at 3pm (Asia/Tokyo)",now,"week")).toBeNull();
    expect(normalizeClaudeReset("Jan 2, 2025 at 3pm (Asia/Tokyo)",Date.parse("2026-12-27T03:25:00Z"),"week")).toBeNull();
    expect(normalizeClaudeReset("Jan 2, 2028 at 3pm (Asia/Tokyo)",Date.parse("2026-12-27T03:25:00Z"),"week")).toBeNull();
    expect(normalizeClaudeReset("3pm (Asia/Tokyo)",now,"week")).toBeNull();
    expect(normalizeClaudeReset(null,now,"week")).toBeNull();
    expect(normalizeClaudeReset("Nov 1 at 1:30am (America/New_York)",Date.parse("2026-11-01T00:00:00Z"),"week")).toBeNull();
  });
});
