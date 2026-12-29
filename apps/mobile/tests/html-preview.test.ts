import { describe, expect, it } from "vitest";
import {
  buildSandboxedHtmlDocument,
  HTML_PREVIEW_CSP,
  HTML_PREVIEW_THEME_TOKENS,
  isAllowedStaticPreviewUrl,
  isHtmlPreviewLanguage,
  parseHtmlPreview,
} from "@nexus/client/htmlPreview";
import { parseMarkdownBlocks } from "../src/utils/markdownParse";

describe("mobile htmlPreview integration", () => {
  it("extracts nexus-html fences with language preserved", () => {
    const markdown = [
      "要点です。",
      "",
      "```nexus-html",
      `<!-- nexus-preview: title="Checkout Flow" height=420 -->`,
      `<div class="frame">Mock</div>`,
      "```",
    ].join("\n");
    const blocks = parseMarkdownBlocks(markdown);
    const code = blocks.find((block) => block.type === "code");
    expect(code).toBeDefined();
    expect(isHtmlPreviewLanguage(code!.language ?? "")).toBe(true);
    const parsed = parseHtmlPreview(code!.content);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.title).toBe("Checkout Flow");
      expect(parsed.value.height).toBe(420);
      const doc = buildSandboxedHtmlDocument(parsed.value.html, "dark");
      expect(doc).toContain(`data-theme="dark"`);
      expect(doc).toContain(`content="${HTML_PREVIEW_CSP}"`);
      expect(doc).toContain(`<div class="frame">Mock</div>`);
    }
  });

  it("allows only opaque about:blank navigation inside the WebView", () => {
    expect(isAllowedStaticPreviewUrl("about:blank")).toBe(true);
    expect(isAllowedStaticPreviewUrl("")).toBe(true);
    expect(isAllowedStaticPreviewUrl("https://example.com")).toBe(false);
    expect(isAllowedStaticPreviewUrl("http://127.0.0.1:4317/api/threads")).toBe(false);
    expect(isAllowedStaticPreviewUrl("file:///etc/passwd")).toBe(false);
    expect(isAllowedStaticPreviewUrl("javascript:alert(1)")).toBe(false);
    expect(isAllowedStaticPreviewUrl("data:text/html,<script>alert(1)</script>")).toBe(false);
  });

  it("emits expanded semantic tokens for light and dark with strict CSP intact", () => {
    for (const theme of ["light", "dark"] as const) {
      const tokens = HTML_PREVIEW_THEME_TOKENS[theme];
      const doc = buildSandboxedHtmlDocument(
        `<div style="background:var(--accent-soft);color:var(--accent)">Badge</div>`,
        theme,
      );
      expect(doc).toContain(`data-theme="${theme}"`);
      expect(doc).toContain(`content="${HTML_PREVIEW_CSP}"`);
      expect(HTML_PREVIEW_CSP).toContain("script-src 'none'");
      expect(HTML_PREVIEW_CSP).toContain("connect-src 'none'");
      expect(HTML_PREVIEW_CSP).toContain("img-src data:");
      expect(doc).toContain(`--bg:${tokens.bg}`);
      expect(doc).toContain(`--accent:${tokens.accent}`);
      expect(doc).toContain(`--accent-foreground:${tokens.accentForeground}`);
      expect(doc).toContain(`--accent-soft:${tokens.accentSoft}`);
      expect(doc).toContain(`--success:${tokens.success}`);
      expect(doc).toContain(`--warning:${tokens.warning}`);
      expect(doc).toContain(`--destructive:${tokens.destructive}`);
      expect(doc).toContain(`--chart-1:${tokens.chart1}`);
      expect(doc).toContain(`--chart-6:${tokens.chart6}`);
    }
  });
});
