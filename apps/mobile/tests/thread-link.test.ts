import { describe, expect, it } from "vitest";
import { parseThreadLink } from "@nexus/client/threadLink";
import { isSafeExternalUrl, parseInlineMarkdown } from "../src/utils/markdownParse";

describe("Thread links", () => {
  it("parses a Thread and an optional message", () => {
    expect(parseThreadLink("nexus://thread/conv_1a2b-3c")).toEqual({ conversationId: "conv_1a2b-3c" });
    expect(parseThreadLink("nexus://thread/conv_1a2b?message=42")).toEqual({ conversationId: "conv_1a2b", messageId: 42 });
  });

  it("rejects everything else", () => {
    for (const url of [undefined, "", "nexus://thread/", "nexus://thread/other", "nexus://thread/conv_a/extra",
      "nexus://thread/conv_a?message=0", "nexus://thread/conv_a?message=-1", "nexus://thread/conv_a?message=1.5",
      "nexus://thread/conv_a?message=99999999999999999", "nexus://thread/conv_a?message=1&x=2", "nexus://thread/conv_a#1",
      "nexus://thread/conv_..%2F", "nexus://app/index.html", "nexus://pair?code=1", "NEXUS://thread/conv_a",
      " nexus://thread/conv_a", "https://example.com/nexus://thread/conv_a", "javascript:alert(1)"]) {
      expect(parseThreadLink(url), String(url)).toBeNull();
    }
  });

  it("is a Markdown link the app routes itself, never an external URL", () => {
    const [token] = parseInlineMarkdown("[result](nexus://thread/conv_a?message=7)");
    expect(token).toEqual({ type: "link", label: "result", url: "nexus://thread/conv_a?message=7" });
    expect(isSafeExternalUrl("nexus://thread/conv_a")).toBe(false);
  });
});
