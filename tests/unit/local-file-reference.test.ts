import { describe, expect, it } from "vitest";
import { isLocalSourceReference, markdownLines } from "../../src/stream/local-file-reference.js";

describe("Local file references", () => {
  it("keeps fenced examples literal", () => {
    expect([...markdownLines("text\n```md\nexample\n```\nend")].map(line => line.code)).toEqual([false, true, true, true, false]);
  });

  it("distinguishes source citations from standalone deliverable links", () => {
    const match = "[notes.md](/tmp/notes.md)";
    expect(isLocalSourceReference("/tmp/notes.md", match, match + " is the source")).toBe(true);
    expect(isLocalSourceReference("/tmp/notes.md", match, "- " + match)).toBe(false);
    expect(isLocalSourceReference("/tmp/notes.md#L10", "[notes.md](/tmp/notes.md#L10)", "- [notes.md](/tmp/notes.md#L10)")).toBe(true);
    expect(isLocalSourceReference("/tmp/preview.png", "[preview](/tmp/preview.png)", "Preview: [preview](/tmp/preview.png)")).toBe(false);
  });
});
