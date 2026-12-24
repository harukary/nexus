import { describe, expect, it } from "vitest";
import { mergeProjectOrder, moveProject, sortBySavedOrder } from "@nexus/client/projectOrder";

describe("projectOrder thread sorting", () => {
  it("applies saved order and keeps older unsaved items in fallback order at the end", () => {
    const rows = [
      { conversationId: "c1" },
      { conversationId: "c2" },
      { conversationId: "c3" },
      { conversationId: "c4" }
    ];
    expect(sortBySavedOrder(rows, ["c3", "c1"], (r) => r.conversationId).map((r) => r.conversationId)).toEqual([
      "c3",
      "c1",
      "c2",
      "c4"
    ]);
  });

  it("ignores unknown and duplicate saved IDs", () => {
    const rows = [{ conversationId: "a" }, { conversationId: "b" }];
    expect(sortBySavedOrder(rows, ["ghost", "b", "a", "b"], (r) => r.conversationId).map((r) => r.conversationId)).toEqual([
      "b",
      "a"
    ]);
    expect(sortBySavedOrder(rows, undefined, (r) => r.conversationId)).toEqual(rows);
  });

  it("reorders siblings cleanly using mergeProjectOrder + moveProject", () => {
    const merged = mergeProjectOrder(["c3", "c1"], ["c1", "c2", "c3"]);
    expect(moveProject(merged, "c2", "c3")).toEqual(["c2", "c3", "c1"]);
  });
});
