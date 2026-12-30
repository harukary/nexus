import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  buildSandboxedHtmlDocument,
  HTML_PREVIEW_CSP,
} from "@nexus/client/htmlPreview";
import {
  formatMermaidFallbackReason,
  isMermaidLanguage,
  MAX_MERMAID_EDGES,
  MAX_MERMAID_NODES,
  MAX_MERMAID_PREVIEW_BYTES,
  MAX_MERMAID_SEQUENCE_EVENTS,
  MAX_MERMAID_SEQUENCE_PARTICIPANTS,
  renderMermaidPreview,
} from "@nexus/client/mermaidPreview";
import { Message } from "../src/renderer/Markdown";

function assertSafeStaticSvg(svg: string): void {
  expect(svg.startsWith("<svg ")).toBe(true);
  expect(svg.endsWith("</svg>")).toBe(true);
  expect(svg).not.toMatch(/<script\b/i);
  expect(svg).not.toMatch(/<foreignObject\b/i);
  expect(svg).not.toMatch(/<iframe\b/i);
  expect(svg).not.toMatch(/<a\b/i);
  const tags = svg.match(/<[^>]+>/g) ?? [];
  expect(tags.length).toBeGreaterThan(2);
  for (const tag of tags) {
    expect(tag).not.toMatch(/\b(?:xlink:)?href\s*=/i);
    expect(tag).not.toMatch(/\bon[a-z]+\s*=/i);
    expect(tag).not.toMatch(/url\s*\(\s*['"]?\s*(?:https?:|data:|javascript:)/i);
  }
  expect(svg).not.toContain("NaN");
  expect(svg).not.toContain("Infinity");
}

describe("mermaidPreview", () => {
  it("matches only the mermaid fence language", () => {
    expect(isMermaidLanguage("mermaid")).toBe(true);
    expect(isMermaidLanguage("  Mermaid  ")).toBe(true);
    expect(isMermaidLanguage("MERMAID")).toBe(true);
    expect(isMermaidLanguage("nexus-html")).toBe(false);
    expect(isMermaidLanguage("mmd")).toBe(false);
    expect(isMermaidLanguage("")).toBe(false);
  });

  it("renders flowchart/graph variants with shapes, edge labels, chains, cycles, and CJK text", () => {
    const diagram = [
      "%% Basic architecture flow",
      "flowchart LR",
      '  api-gateway([API Gateway]) --> auth-svc{Valid token?}',
      '  auth-svc -->|Yes| worker["Queue Worker<br/>処理開始"]',
      "  auth-svc -- No --> reject((401))",
      "  worker -. async .-> db[(SQLite)]",
      "  worker ==> done([Done]); done -.-> api-gateway",
      "  worker --> worker",
    ].join("\n");

    const result = renderMermaidPreview(diagram);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.value.type).toBe("flowchart");
    expect(result.value.title).toBe("Flowchart");
    expect(result.value.height).toBeGreaterThanOrEqual(120);
    assertSafeStaticSvg(result.value.svg);
    expect(result.value.svg).toContain("API Gateway");
    expect(result.value.svg).toContain("Valid token?");
    expect(result.value.svg).toContain("Queue Worker");
    expect(result.value.svg).toContain("処理開始");
    expect(result.value.svg).toContain("var(--surface)");
    expect(result.value.svg).toContain("var(--accent)");
    expect(result.value.svg).toContain("var(--fg)");
  });

  it("supports all flowchart directions, & multi-edges, and extra node shapes", () => {
    for (const dir of ["TD", "TB", "BT", "LR", "RL"]) {
      const src = [
        `graph ${dir}`,
        "A(Input) & B[[Subroutine]] --> C{{Router}} --> D[Output]",
      ].join("\n");
      const res = renderMermaidPreview(src);
      expect(res.ok).toBe(true);
      if (res.ok) {
        assertSafeStaticSvg(res.value.svg);
        expect(res.value.svg).toContain("Router");
      }
    }
  });

  it("renders sequence diagrams with participants, actors, autonumber, activations, notes, and self-messages", () => {
    const diagram = [
      "sequenceDiagram",
      "  title Host Sync Flow",
      "  autonumber",
      "  actor User as 開発者",
      "  participant Client as Mobile App",
      "  participant Host as Nexus Host",
      "  Note left of User: Starts sync",
      "  User->>+Client: Open thread",
      "  Client->>+Host: GET /snapshot",
      "  Host->>Host: Check ETag",
      "  Host-->>-Client: 200 OK",
      "  Note over Client,Host: Cached locally",
      "  Client--)-User: Render messages",
      "  Client-xHost: Cancel stale",
    ].join("\n");

    const result = renderMermaidPreview(diagram);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.value.type).toBe("sequence");
    expect(result.value.title).toBe("Host Sync Flow");
    assertSafeStaticSvg(result.value.svg);
    expect(result.value.svg).toContain("開発者");
    expect(result.value.svg).toContain("Mobile App");
    expect(result.value.svg).toContain("1. Open thread");
    expect(result.value.svg).toContain("Check ETag");
    expect(result.value.svg).toContain("Cached locally");
    // Ensure left note on the first participant does not clip to negative x.
    const xMatches = [...result.value.svg.matchAll(/\bx="(-?\d+)"/g)].map((m) => Number(m[1]));
    expect(xMatches.every((x) => x >= 0)).toBe(true);
  });

  it("strictly escapes XSS payloads inside labels and never emits active SVG/HTML", () => {
    const xssFlow = [
      "flowchart TD",
      '  A["<script>alert(1)</script>"] -->|"<img src=x onerror=alert(2)>"| B["<foreignObject><body onload=alert(3)></body></foreignObject>"]',
      '  B --> C["--> <a href=\\"javascript:alert(4)\\">x</a>"]',
    ].join("\n");

    const res = renderMermaidPreview(xssFlow);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    assertSafeStaticSvg(res.value.svg);
    expect(res.value.svg).toContain("&lt;script&gt;alert(1)&lt;/script");
    expect(res.value.svg).toContain("&lt;foreignObject&gt;");
    expect(res.value.svg).toContain("&lt;img src=x");
    expect(res.value.svg).toContain("href=&quot;javascript:alert(4");

    const wrapped = buildSandboxedHtmlDocument(res.value.svg, "dark");
    expect(wrapped).toContain(`data-theme="dark"`);
    expect(wrapped).toContain(`content="${HTML_PREVIEW_CSP}"`);
    expect(wrapped).toContain("script-src 'none'");
    expect(wrapped).toContain("connect-src 'none'");
  });

  it("blocks unsafe directives (click, init, link, css url) cleanly", () => {
    const unsafeSamples = [
      'flowchart TD\n  A --> B\n  click A "javascript:alert(1)"',
      'flowchart TD\n  A --> B\n  click A "https://evil.example"',
      '%%{init: {"securityLevel": "loose"}}%%\nflowchart TD\n  A --> B',
      "%%{init: unclosed\nflowchart TD\n  A --> B",
      "flowchart TD\n  A --> B\n  style A fill:url(https://evil.example/bg.png)",
      "sequenceDiagram\n  Alice->>Bob: Hi\n  link Alice: Evil @ https://evil.example",
      'sequenceDiagram\n  Alice->>Bob: Hi\n  links Alice: {"Evil": "https://evil.example"}',
    ];

    for (const sample of unsafeSamples) {
      const res = renderMermaidPreview(sample);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error).toBe("unsafe_directive");
        expect(formatMermaidFallbackReason(res.error)).toBe("unsafe directive blocked");
      }
    }
  });

  it("rejects unsupported diagram types, unsupported syntax, and malformed inputs cleanly", () => {
    for (const header of ["gantt", "erDiagram", "classDiagram", "stateDiagram-v2", "pie", "gitGraph", "xychart-beta"]) {
      const res = renderMermaidPreview(`${header}\n  item`);
      expect(res).toMatchObject({ ok: false, error: "unsupported_type" });
    }

    expect(renderMermaidPreview("flowchart TD\n  subgraph G\n    A --> B\n  end")).toMatchObject({
      ok: false,
      error: "unsupported_syntax",
    });
    expect(renderMermaidPreview("flowchart TD\n  A:::foo --> B")).toMatchObject({
      ok: false,
      error: "unsupported_syntax",
    });
    expect(renderMermaidPreview("sequenceDiagram\n  loop Every min\n    A->>B: Ping\n  end")).toMatchObject({
      ok: false,
      error: "unsupported_syntax",
    });
    expect(renderMermaidPreview("---\ntitle: test\n---\nflowchart TD\n  A --> B")).toMatchObject({
      ok: false,
      error: "unsupported_syntax",
    });

    expect(renderMermaidPreview("   \n%% only comment\n")).toMatchObject({ ok: false, error: "empty" });
    expect(renderMermaidPreview("flowchart TD\n  A[unclosed")).toMatchObject({ ok: false, error: "syntax_error" });
    expect(renderMermaidPreview("flowchart TD\n  A -->")).toMatchObject({ ok: false, error: "syntax_error" });
    expect(renderMermaidPreview("sequenceDiagram\n  not a valid line")).toMatchObject({
      ok: false,
      error: "syntax_error",
    });
  });

  it("enforces byte, node, edge, participant, and sequence event caps", () => {
    const oversized = "flowchart TD\n  A[" + "x".repeat(MAX_MERMAID_PREVIEW_BYTES) + "]";
    expect(renderMermaidPreview(oversized)).toMatchObject({ ok: false, error: "too_large" });

    const tooManyNodes =
      "flowchart TD\n" +
      Array.from({ length: MAX_MERMAID_NODES + 1 }, (_, i) => `  N${i}[Node ${i}]`).join("\n");
    expect(renderMermaidPreview(tooManyNodes)).toMatchObject({ ok: false, error: "too_complex" });

    const tooManyEdges =
      "flowchart TD\n" +
      Array.from({ length: MAX_MERMAID_EDGES + 1 }, (_, i) => `  N${i % 10} --> N${(i + 1) % 10}`).join("\n");
    expect(renderMermaidPreview(tooManyEdges)).toMatchObject({ ok: false, error: "too_complex" });

    const tooManyParticipants =
      "sequenceDiagram\n" +
      Array.from({ length: MAX_MERMAID_SEQUENCE_PARTICIPANTS + 1 }, (_, i) => `  participant P${i}`).join("\n");
    expect(renderMermaidPreview(tooManyParticipants)).toMatchObject({ ok: false, error: "too_complex" });

    const tooManyEvents =
      "sequenceDiagram\n" +
      Array.from({ length: MAX_MERMAID_SEQUENCE_EVENTS + 1 }, (_, i) => `  A->>B: Msg ${i}`).join("\n");
    expect(renderMermaidPreview(tooManyEvents)).toMatchObject({ ok: false, error: "too_complex" });
  });
});

describe("Desktop Markdown mermaid integration", () => {
  it("renders valid mermaid fences inside the sandboxed preview frame when allowHtmlPreview is enabled", () => {
    const md = "Summary.\n\n```mermaid\nflowchart TD\n  A[Start] --> B[Finish]\n```";
    const html = renderToStaticMarkup(createElement(Message, { text: md, allowHtmlPreview: true }));
    expect(html).toContain('data-testid="mermaid-preview"');
    expect(html).toContain('sandbox="allow-same-origin"');
    expect(html).not.toContain("allow-scripts");
    expect(html).toContain('referrerPolicy="no-referrer"');
    expect(html).toContain("script-src &#x27;none&#x27;");
    expect(html).toContain("Mermaid");
  });

  it("shows streaming placeholder instead of parse errors while streaming", () => {
    const partial = "```mermaid\nflowchart TD\n  A[Unclosed";
    const html = renderToStaticMarkup(
      createElement(Message, { text: partial, allowHtmlPreview: true, streaming: true }),
    );
    expect(html).toContain('data-testid="mermaid-preview"');
    expect(html).toContain("Generating Mermaid diagram…");
    expect(html).not.toContain('data-testid="mermaid-fallback"');
  });

  it("falls back to raw mermaid code block on unsupported diagrams or unsafe directives", () => {
    const unsupported = "```mermaid\nerDiagram\n  USER ||--o{ ORDER : places\n```";
    const htmlUnsupported = renderToStaticMarkup(
      createElement(Message, { text: unsupported, allowHtmlPreview: true }),
    );
    expect(htmlUnsupported).toContain('data-testid="mermaid-fallback"');
    expect(htmlUnsupported).toContain("mermaid · unsupported diagram type");
    expect(htmlUnsupported).toContain("erDiagram");

    const unsafe = '```mermaid\nflowchart TD\n  A --> B\n  click A "javascript:alert(1)"\n```';
    const htmlUnsafe = renderToStaticMarkup(
      createElement(Message, { text: unsafe, allowHtmlPreview: true }),
    );
    expect(htmlUnsafe).toContain('data-testid="mermaid-fallback"');
    expect(htmlUnsafe).toContain("mermaid · unsafe directive blocked");
  });

  it("keeps mermaid fences as plain code blocks when allowHtmlPreview is false", () => {
    const md = "```mermaid\nflowchart TD\n  A --> B\n```";
    const html = renderToStaticMarkup(createElement(Message, { text: md, allowHtmlPreview: false }));
    expect(html).not.toContain('data-testid="mermaid-preview"');
    expect(html).toContain('class="code-block"');
  });
});
