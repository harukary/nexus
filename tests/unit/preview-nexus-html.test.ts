import { describe, expect, it } from "vitest";
import { buildSandboxedHtmlDocument, HTML_PREVIEW_CSP } from "../../apps/packages/client/src/htmlPreview.js";
// @ts-expect-error ESM script without declaration file
import { auditHtmlPreviewStatic, parseArgs } from "../../scripts/preview-nexus-html.mjs";

describe("preview-nexus-html static audit", () => {
  it("passes clean semantic HTML and SVG without findings", () => {
    const clean = [
      `<style>.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 12px; }`,
      `.card { background: var(--surface); border: 1px solid var(--border); color: var(--fg); }</style>`,
      `<div class="grid"><div class="card"><span style="color:var(--accent)">OK</span></div></div>`,
      `<svg viewBox="0 0 40 20" role="img" aria-label="bar"><rect width="20" height="10" fill="var(--chart-1)"/></svg>`,
    ].join("\n");
    expect(auditHtmlPreviewStatic(clean)).toEqual([]);
    const wrapped = buildSandboxedHtmlDocument(clean, "dark");
    expect(wrapped).toContain(`content="${HTML_PREVIEW_CSP}"`);
  });

  it("flags scripts, disallowed tags, inline event handlers, and external URLs", () => {
    const dirty = [
      `<script>alert(1)</script>`,
      `<iframe src="https://evil.example"></iframe>`,
      `<meta http-equiv="refresh" content="0;url=https://evil.example">`,
      `<style>@import url("https://cdn.example/a.css"); .x { background: url('https://cdn.example/bg.png'); }</style>`,
      `<button onclick="alert(1)">Click</button>`,
      `<img src="https://cdn.example/pic.png" alt="x">`,
      `<a href="https://example.com">Link</a>`,
      `<p>Text mentioning once = twice and https://example.com is plain text</p>`,
    ].join("\n");
    const findings = auditHtmlPreviewStatic(dirty);
    const codes = findings.map((f: { code: string }) => f.code);
    expect(codes).toContain("script_tag");
    expect(codes).toContain("disallowed_tag");
    expect(codes).toContain("meta_http_equiv");
    expect(codes).toContain("css_import");
    expect(codes).toContain("inline_event_handler");
    expect(codes).toContain("external_url");
    expect(codes).toContain("external_link");
    // Ensure plain text `once = twice` does not false-positive as an event handler.
    expect(findings.filter((f: { code: string }) => f.code === "inline_event_handler")).toHaveLength(1);
  });

  it("warns on scroll-trapping CSS without erroring", () => {
    const css = `<style>.box { height: 80vh; overflow-y: auto; position: fixed; }</style><div class="box">Hi</div>`;
    const findings = auditHtmlPreviewStatic(css);
    expect(findings.every((f: { severity: string }) => f.severity === "warn")).toBe(true);
    expect(findings.map((f: { code: string }) => f.code)).toEqual([
      "viewport_height_unit",
      "inner_scroll",
      "fixed_position",
    ]);
  });

  it("ignores decoy tags inside HTML comments", () => {
    const commented = `<!-- <script>alert(1)</script> <img src="https://evil.example/a.png"> --><div>Safe</div>`;
    expect(auditHtmlPreviewStatic(commented)).toEqual([]);
  });

  it("parses CLI flags cleanly", () => {
    expect(parseArgs(["--theme", "dark", "--viewport", "mobile", "--no-browser", "--json", "sample.html"])).toEqual({
      input: "sample.html",
      outDir: null,
      themes: ["dark"],
      viewports: ["mobile"],
      browser: false,
      json: true,
      help: false,
    });
    expect(() => parseArgs(["--theme", "invalid"])).toThrow(/Invalid --theme/);
  });
});
