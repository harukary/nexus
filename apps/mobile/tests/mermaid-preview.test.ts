import { describe, expect, it } from "vitest";
import {
  buildSandboxedHtmlDocument,
  HTML_PREVIEW_CSP,
  HTML_PREVIEW_THEME_TOKENS,
  isAllowedStaticPreviewUrl,
} from "@nexus/client/htmlPreview";
import {
  formatMermaidFallbackReason,
  isMermaidLanguage,
  renderMermaidPreview,
} from "@nexus/client/mermaidPreview";
import { parseMarkdownBlocks } from "../src/utils/markdownParse";

describe("mobile mermaidPreview integration", () => {
  it("extracts mermaid fences and wraps rendered static SVG with strict CSP and theme tokens", () => {
    const markdown = [
      "構成図です。",
      "",
      "```mermaid",
      "flowchart LR",
      "  Client[Mobile] -->|HTTPS| Host[Nexus Host]",
      "  Host --> DB[(SQLite)]",
      "```",
    ].join("\n");

    const blocks = parseMarkdownBlocks(markdown);
    const code = blocks.find((block) => block.type === "code");
    expect(code).toBeDefined();
    expect(isMermaidLanguage(code!.language ?? "")).toBe(true);

    const rendered = renderMermaidPreview(code!.content);
    expect(rendered.ok).toBe(true);
    if (!rendered.ok) return;

    expect(rendered.value.type).toBe("flowchart");
    for (const theme of ["light", "dark"] as const) {
      const tokens = HTML_PREVIEW_THEME_TOKENS[theme];
      const doc = buildSandboxedHtmlDocument(rendered.value.svg, theme);
      expect(doc).toContain(`data-theme="${theme}"`);
      expect(doc).toContain(`content="${HTML_PREVIEW_CSP}"`);
      expect(doc).toContain("script-src 'none'");
      expect(doc).toContain("connect-src 'none'");
      expect(doc).toContain(`--surface:${tokens.surface}`);
      expect(doc).toContain(`--accent:${tokens.accent}`);
      expect(doc).toContain("<svg ");
      expect(doc).not.toMatch(/<script\b/i);
      expect(doc).not.toMatch(/<foreignObject\b/i);
    }
  });

  it("extracts sequenceDiagram fences and preserves WebView navigation lockdown", () => {
    const markdown = [
      "```mermaid",
      "sequenceDiagram",
      "  Mobile->>Host: Request",
      "  Host-->>Mobile: Response",
      "```",
    ].join("\n");

    const blocks = parseMarkdownBlocks(markdown);
    const code = blocks.find((block) => block.type === "code");
    expect(code).toBeDefined();
    const rendered = renderMermaidPreview(code!.content);
    expect(rendered.ok).toBe(true);
    if (rendered.ok) {
      expect(rendered.value.type).toBe("sequence");
      expect(rendered.value.svg).toContain("Request");
      expect(rendered.value.svg).toContain("Response");
    }

    expect(isAllowedStaticPreviewUrl("about:blank")).toBe(true);
    expect(isAllowedStaticPreviewUrl("https://evil.example")).toBe(false);
    expect(isAllowedStaticPreviewUrl("javascript:alert(1)")).toBe(false);
  });

  it("provides clean fallback reasons for unsafe directives and unsupported diagrams", () => {
    const unsafe = renderMermaidPreview('flowchart TD\n  A --> B\n  click A "javascript:alert(1)"');
    expect(unsafe.ok).toBe(false);
    if (!unsafe.ok) {
      expect(formatMermaidFallbackReason(unsafe.error)).toBe("unsafe directive blocked");
    }

    const unsupported = renderMermaidPreview("gantt\n  title Plan\n  Task :a1, 2026-01-01, 2d");
    expect(unsupported.ok).toBe(false);
    if (!unsupported.ok) {
      expect(formatMermaidFallbackReason(unsupported.error)).toBe("unsupported diagram type");
    }
  });
});
