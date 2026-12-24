import { describe, expect, it } from "vitest";
import {
  buildSandboxedHtmlDocument,
  clampPreviewHeight,
  HTML_PREVIEW_CSP,
  isHtmlPreviewLanguage,
  MAX_HTML_PREVIEW_BYTES,
  parseHtmlPreview,
  sanitizeStaticHtml,
} from "@nexus/client/htmlPreview";

describe("htmlPreview", () => {
  it("matches only the nexus-html fence language", () => {
    expect(isHtmlPreviewLanguage("nexus-html")).toBe(true);
    expect(isHtmlPreviewLanguage("  Nexus-HTML ")).toBe(true);
    expect(isHtmlPreviewLanguage("html")).toBe(false);
    expect(isHtmlPreviewLanguage("svg")).toBe(false);
  });

  it("parses optional nexus-preview metadata and clamps height", () => {
    const parsed = parseHtmlPreview(
      `<!-- nexus-preview: title="Mobile Checkout Mock" height=1200 -->\n<div>Hello</div>`,
    );
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.title).toBe("Mobile Checkout Mock");
      expect(parsed.value.height).toBe(900);
      expect(parsed.value.html).toBe("<div>Hello</div>");
      expect(parsed.value.isSvgOnly).toBe(false);
    }
    expect(clampPreviewHeight(40)).toBe(120);
    expect(clampPreviewHeight(Number.NaN)).toBe(380);
  });

  it("detects standalone SVG snippets", () => {
    const parsed = parseHtmlPreview(
      `<!-- nexus-preview: title='Diagram' height=240 -->\n<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="40"/></svg>`,
    );
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.title).toBe("Diagram");
      expect(parsed.value.height).toBe(240);
      expect(parsed.value.isSvgOnly).toBe(true);
    }
  });

  it("rejects empty and oversized payloads cleanly", () => {
    expect(parseHtmlPreview("   \n  ")).toEqual({ ok: false, error: "empty", byteLength: 6 });
    expect(parseHtmlPreview(`<!-- nexus-preview: title="Only meta" -->`)).toMatchObject({
      ok: false,
      error: "empty",
    });
    const oversized = "<div>" + "a".repeat(MAX_HTML_PREVIEW_BYTES) + "</div>";
    expect(parseHtmlPreview(oversized)).toMatchObject({ ok: false, error: "too_large" });
  });

  it("strips active/external tags while preserving visual HTML/CSS/SVG", () => {
    const dirty = [
      `<script>alert("xss")</script>`,
      `<script src="https://evil.example/a.js"></script>`,
      `<iframe src="https://evil.example"></iframe>`,
      `<object data="x"></object>`,
      `<embed src="x">`,
      `<base href="https://evil.example/">`,
      `<link rel="stylesheet" href="https://evil.example/a.css">`,
      `<meta http-equiv="refresh" content="0;url=https://evil.example">`,
      `<style>.card { padding: 12px; }</style>`,
      `<div class="card"><button>Submit</button><svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg></div>`,
    ].join("\n");
    const cleaned = sanitizeStaticHtml(dirty);
    expect(cleaned).not.toMatch(/<(script|iframe|object|embed|base|link|meta)\b/i);
    expect(cleaned).toContain("<style>.card { padding: 12px; }</style>");
    expect(cleaned).toContain("<button>Submit</button>");
    expect(cleaned).toContain(`<svg viewBox="0 0 10 10">`);
  });

  it("injects strict CSP and theme into both fragments and full documents safely", () => {
    const fragmentDoc = buildSandboxedHtmlDocument(`<p>Price: $& $1</p>`, "dark");
    expect(fragmentDoc).toContain(`data-theme="dark"`);
    expect(fragmentDoc).toContain(`content="${HTML_PREVIEW_CSP}"`);
    expect(fragmentDoc).toContain(`<p>Price: $& $1</p>`);

    const fullDoc = buildSandboxedHtmlDocument(
      `<!doctype html><html><head><title>Mock</title></head><body><div>OK $&</div></body></html>`,
      "light",
    );
    expect(fullDoc).toContain(`data-theme="light"`);
    expect(fullDoc).toContain(`content="${HTML_PREVIEW_CSP}"`);
    expect(fullDoc).toContain(`<title>Mock</title>`);
    expect(fullDoc).toContain(`<div>OK $&</div>`);

    const commentedHeadDoc = buildSandboxedHtmlDocument(
      `<!doctype html><!-- <head> decoy --><html><!-- <head> inside comment --><head><title>Real</title></head><body>OK</body></html>`,
      "dark",
    );
    const commentEnd = commentedHeadDoc.indexOf("inside comment -->");
    const cspIndex = commentedHeadDoc.indexOf(`content="${HTML_PREVIEW_CSP}"`);
    const realHeadIndex = commentedHeadDoc.indexOf("<head>", commentEnd);
    expect(cspIndex).toBeGreaterThan(realHeadIndex);
    expect(commentedHeadDoc.indexOf("<title>Real</title>")).toBeGreaterThan(cspIndex);
  });
});
