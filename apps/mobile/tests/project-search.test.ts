import { describe, expect, it } from "vitest";
import { projectSearch } from "../src/utils/projectSearch";

const row = {
  conversationId: "thread-42", title: "Milestone", createdAt: "2026-01-01", archivedAt: null,
  project: { id: "tools", name: "Tools" }, lastMessagePreview: "見積もり"
};

describe("Projects search", () => {
  it("switches local matching immediately but waits for a settled server term", () => {
    const next = projectSearch("  tools ", "other");
    expect(next.pending).toBe(true);
    expect(next.term).toBe("tools");
    expect(next.matches("Other")).toBe(false);
    expect(next.matches("Tools")).toBe(true);
    expect(projectSearch("  tools ", "tools").pending).toBe(false);
  });

  it("clears the search immediately, even if the last timer has not fired", () => {
    const cleared = projectSearch("  ", "other");
    expect(cleared.pending).toBe(false);
    expect(cleared.term).toBe("");
    expect(cleared.matchesActivity("Home", row)).toBe(true);
  });

  it("filters the live Activity list by host, project, thread and previews", () => {
    for (const text of ["HOME", "Tools", "stone", "thread-42", "見積"]) {
      expect(projectSearch(text, "").matchesActivity("Home", row)).toBe(true);
    }
    expect(projectSearch("other", "other").matchesActivity("Home", row)).toBe(false);
    expect(projectSearch("home", "home").matchesActivity("Office", row)).toBe(false);
  });

  it("does not drop unnamed unassigned matches or include unrelated ones", () => {
    const loose = { ...row, title: null, project: null, firstUserMessagePreview: "下書き" };
    expect(projectSearch("下書き", "").matchesActivity("Home", loose)).toBe(true);
    expect(projectSearch("Tools", "").matchesActivity("Home", loose)).toBe(false);
  });
});
