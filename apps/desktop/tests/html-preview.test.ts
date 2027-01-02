import { describe, expect, it } from "vitest";
import {
  buildPageDocument,
  buildSandboxedHtmlDocument,
  clampPreviewHeight,
  HTML_PREVIEW_CSP,
  HTML_PREVIEW_THEME_TOKENS,
  isAllowedPageViewerUrl,
  isHtmlPreviewLanguage,
  MAX_HTML_PREVIEW_BYTES,
  parseHtmlPreview,
  parsePageViewerLink,
  sanitizeStaticHtml,
} from "@nexus/client/htmlPreview";

function relativeLuminance(hex: string): number {
  const clean = hex.replace("#", "");
  const num = Number.parseInt(clean, 16);
  const [r, g, b] = [(num >> 16) & 255, (num >> 8) & 255, num & 255].map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrastRatio(hexA: string, hexB: string): number {
  const l1 = relativeLuminance(hexA);
  const l2 = relativeLuminance(hexB);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

describe("buildPageDocument", () => {
  const policy = `content="${HTML_PREVIEW_CSP}"`;
  it("puts the policy before any author markup, wherever the author put the head", () => {
    for (const html of [
      `<!-- note --><!doctype html><html lang="ja"><head><title>A</title></head><body>x</body></html>`,
      `<!doctype html><img src="https://example.com/a.png"><head></head>`,
      `<p>fragment</p>`
    ]) {
      const doc = buildPageDocument(html, "v");
      expect(doc.indexOf(policy)).toBeGreaterThan(-1);
      expect(doc.indexOf(policy)).toBeLessThan(Math.min(...["<html", "<img", "<p>"].map((tag) => doc.indexOf(tag)).filter((at) => at >= 0)));
    }
  });
  it("keeps the page's own look and removes active content", () => {
    const doc = buildPageDocument(`<!doctype html><html><head><meta http-equiv="refresh" content="0;url=https://example.com"><style>b{}</style></head><body><script>alert(1)</script><iframe src="x"></iframe></body></html>`, "v");
    expect(doc.startsWith("<!doctype html><meta")).toBe(true);
    expect(doc).toContain("<style>b{}</style>");
    expect(doc).not.toMatch(/<script|<iframe|refresh|data-nexus-base|data-theme/);
  });
  const linksOf = (doc: string) => [...doc.matchAll(/href="(nexus:\/\/page-link\/[^"]*)"/g)].map((match) => parsePageViewerLink(match[1]!)!);

  it("hands every link that leaves the page to the app with the author's href, and keeps anchors", () => {
    const doc = buildPageDocument(`<a class="x" href="../b/index.html?q=1&amp;r=2#s">b</a><a href="#c">c</a><a name="d">d</a><abbr title="e">e</abbr>`, "v");
    expect(doc).toContain(`<a target="_blank" class="x" href="nexus://page-link/v?href=`);
    expect(doc).toContain(`<a href="#c">c</a><a name="d">d</a><abbr title="e">e</abbr>`);
    expect(linksOf(doc)).toEqual([{ viewerId: "v", href: "../b/index.html?q=1&r=2#s" }]);
  });
  it("anchors against the frame's own URL when given one", () => {
    expect(buildPageDocument(`<a href="#c">c</a>`, "v", "about:srcdoc")).toContain(`<a href="about:srcdoc#c">c</a>`);
  });
  it("marks web links as external, however they are written", () => {
    const doc = buildPageDocument(`<a href="https://example.com/a?b=c&amp;d=%20">1</a><a title=it's href=HTTP://example.com>2</a><a data-x=">" href='//example.com/p'>3</a>` +
      `<area href=" https://example.com/area "><svg><a xlink:href="https://example.com/svg">4</a></svg><a href="&#104;ttps://example.com/e">5</a>`, "v");
    expect(linksOf(doc).map((link) => link.externalUrl)).toEqual(["https://example.com/a?b=c&d=%20", "HTTP://example.com", "https://example.com/p",
      "https://example.com/area", "https://example.com/svg", "https://example.com/e"]);
    for (const url of linksOf(buildPageDocument(`<a href="javascript:alert(1)">a</a><a href="file:///etc/hosts">b</a><a href="mailto:a@example.com">c</a>`, "v")))
      expect(url.externalUrl).toBeUndefined();
  });
  it("leaves text that only looks like a link, and drops refreshes", () => {
    const text = `<p></p><!-- <a href="/c"> --><style>/* <a href="/s"> */</style><textarea><a href="/t"></textarea><p data-href="/d">x</p>`;
    expect(buildPageDocument(text, "v")).toContain(text);
    expect(() => buildPageDocument(`<a href="&#xD800;">x</a>`, "v")).not.toThrow();
    expect(buildPageDocument(`<p></p><!--><a href="/x">x</a>`, "v")).toContain("nexus://page-link/v");
    expect(buildPageDocument(`<meta content="0;url=https://example.com/?a>b" http-equiv=refresh><p>x</p>`, "v")).not.toContain("url=https");
  });
  it("reads only its own link wrapper", () => {
    for (const url of ["https://example.com", "nexus://page/a/index.html", "nexus://page-link/v?href=%zz", "nexus://page-link/?href=a", "nexus://app/index.html"])
      expect(parsePageViewerLink(url), url).toBeNull();
  });
  it("allows only in-page navigation", () => {
    for (const url of ["about:blank", "about:blank#a", "about:srcdoc#a", "#a", ""]) expect(isAllowedPageViewerUrl(url)).toBe(true);
    for (const url of ["https://example.com/#a", "file:///etc/hosts", "javascript:alert(1)", "about:config"]) expect(isAllowedPageViewerUrl(url)).toBe(false);
  });
});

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

  it("injects backwards-compatible and expanded semantic CSS tokens for light and dark with WCAG AA contrast", () => {
    for (const theme of ["light", "dark"] as const) {
      const tokens = HTML_PREVIEW_THEME_TOKENS[theme];
      const doc = buildSandboxedHtmlDocument(`<div class="card">Hello</div>`, theme);
      expect(doc).toContain(`data-theme="${theme}"`);
      expect(doc).toContain(`content="${HTML_PREVIEW_CSP}"`);

      // Original 5 variables remain intact.
      expect(doc).toContain(`--bg:${theme === "dark" ? "#191b1e" : "#ffffff"}`);
      expect(doc).toContain(`--fg:${theme === "dark" ? "#e8ebef" : "#202329"}`);
      expect(doc).toContain(`--muted:${theme === "dark" ? "#a4abb5" : "#5d6470"}`);
      expect(doc).toContain(`--surface:${theme === "dark" ? "#222428" : "#f5f6f7"}`);
      expect(doc).toContain(`--border:${theme === "dark" ? "#383d44" : "#e0e3e7"}`);

      // Expanded accent, status, and chart variables.
      const expectedVars = [
        ["--accent", tokens.accent],
        ["--accent-foreground", tokens.accentForeground],
        ["--accent-soft", tokens.accentSoft],
        ["--success", tokens.success],
        ["--success-soft", tokens.successSoft],
        ["--warning", tokens.warning],
        ["--warning-soft", tokens.warningSoft],
        ["--destructive", tokens.destructive],
        ["--destructive-soft", tokens.destructiveSoft],
        ["--chart-1", tokens.chart1],
        ["--chart-2", tokens.chart2],
        ["--chart-3", tokens.chart3],
        ["--chart-4", tokens.chart4],
        ["--chart-5", tokens.chart5],
        ["--chart-6", tokens.chart6],
      ] as const;
      for (const [name, value] of expectedVars) {
        expect(doc).toContain(`${name}:${value}`);
      }

      // WCAG AA text contrast checks.
      expect(contrastRatio(tokens.fg, tokens.bg)).toBeGreaterThanOrEqual(7.0);
      expect(contrastRatio(tokens.muted, tokens.bg)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(tokens.muted, tokens.surface)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(tokens.accent, tokens.bg)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(tokens.accentForeground, tokens.accent)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(tokens.accent, tokens.accentSoft)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(tokens.success, tokens.bg)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(tokens.success, tokens.successSoft)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(tokens.warning, tokens.bg)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(tokens.warning, tokens.warningSoft)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(tokens.destructive, tokens.bg)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(tokens.destructive, tokens.destructiveSoft)).toBeGreaterThanOrEqual(4.5);
      for (const chartColor of [
        tokens.chart1,
        tokens.chart2,
        tokens.chart3,
        tokens.chart4,
        tokens.chart5,
        tokens.chart6,
      ]) {
        expect(contrastRatio(chartColor, tokens.bg)).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(chartColor, tokens.surface)).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("keeps strict CSP blocking scripts and external fetches", () => {
    expect(HTML_PREVIEW_CSP).toContain("default-src 'none'");
    expect(HTML_PREVIEW_CSP).toContain("script-src 'none'");
    expect(HTML_PREVIEW_CSP).toContain("connect-src 'none'");
    expect(HTML_PREVIEW_CSP).toContain("img-src data:");
    expect(HTML_PREVIEW_CSP).toContain("font-src data:");
    expect(HTML_PREVIEW_CSP).toContain("frame-src 'none'");
    expect(HTML_PREVIEW_CSP).toContain("object-src 'none'");
    expect(HTML_PREVIEW_CSP).toContain("base-uri 'none'");
    expect(HTML_PREVIEW_CSP).toContain("form-action 'none'");
  });
});
