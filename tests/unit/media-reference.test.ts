import { describe, expect, it } from "vitest";
import { normalizeMediaInput } from "../../src/stream/media-reference.js";

describe("assistant media references", () => {
  it.each(["https://example.org/photo.png", "file:///tmp/photo.png", "./photo.png", "nested/photo.png", "photo.png"])("preserves a media reference: %s", (reference) => {
    expect(normalizeMediaInput(reference)).toBe(reference);
  });
  it("strips surrounding markdown punctuation without treating plain text as media", () => {
    expect(normalizeMediaInput("`./photo.png`")).toBe("./photo.png");
    expect(normalizeMediaInput("plain text")).toBeNull();
    expect(normalizeMediaInput("")).toBeNull();
  });
});
