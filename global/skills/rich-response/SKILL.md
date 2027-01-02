---
name: rich-response
description: Use to present UI mocks, dashboards, comparisons, or diagrams as static nexus-html, or to show real images, audio, video, or PDF files in a response through Nexus artifacts. Not for short answers, simple lists, or code diffs.
---

# rich-response

When a response includes visual or audio data, **keep static previews (`nexus-html`) and real media attachments (`nexus-artifact:<id>`) clearly separate**. So that CLI and unsupported clients can follow, **always write a short plain-text summary apart from the preview or attachment**.

## Which to use

| Purpose | Means | Constraints |
|---|---|---|
| Web/Mobile UI mocks, wireframes, KPI dashboards, comparison tables, processes and timelines, inline SVG diagrams or charts | ```` ```nexus-html ```` | no JS, no external requests, no audio or video, up to 200 KB |
| Real media generated or referenced (images, audio, video, PDF, and so on) | `nexus thread upload` → `![alt](nexus-artifact:<id>)` in the body | up to 25 MiB; no Base64 embedding, `file://`, or automatic fetching of external URLs |

- **Do not use** for one or two sentence answers, content readable enough as ordinary lists or Markdown tables, or a mere explanation of a source code change.
- Keep `nexus-html` to one or two blocks per response in general.

## Embedding real media (recommended: `nexus thread upload` → `nexus-artifact:<id>`)

To embed naturally **within the single final response message**, like `nexus-html`, first upload the file to get an ID, then put the returned `inlineMarkdown` as is at the relevant place (on its own line) in the final response.

```bash
nexus thread upload current ./chart.png
# => {"artifactId":"art_...","inlineMarkdown":"![chart.png](nexus-artifact:art_...)"}
```

Place it directly in the final response:

```markdown
Here are the generated chart and audio preview.

![Rendered chart](nexus-artifact:art_01b0b3f8-04b2-4c2f-a0b9-2c261809f32a)

![Voice preview](nexus-artifact:art_0f25e7e0-bc50-453a-9ec0-dfa254f3e2b6)
```

- **Required environment variables**: run with the conversation-scoped runtime variables (`NEXUS_CONVERSATION_ID` / `NEXUS_WORKSPACE_ID` / `NEXUS_BACKEND_KIND`).
- **Input restrictions**: only regular files inside the thread's permitted work roots (URLs, symlinks, hard links, secret, hidden, or protected paths, files over 25 MiB, and disallowed extensions are rejected).
- **Safe to discard**: `upload` alone creates no message. Drafts not placed in the body (for example a `v1` you redid) do not clutter the timeline and are collected after 24h.
- **Only when a standalone send is needed**: to send an attachment message immediately, independent of your response (from a script or background notification), use `nexus thread attach current <filePath> --caption "..." [--request-id <id>]` (`--artifact-id <id>` for an existing artifact).
- **Client display**: Desktop shows images inline with zoom, `<audio controls>`, `<video controls>`, and saving; Mobile shows images inline with zoom, an inline audio playback card, and the OS viewer or share sheet for PDF, video, and so on.

## Static preview output format (`nexus-html`)

Nexus Desktop and Mobile render a fenced code block `` ```nexus-html `` as a static preview in an **isolated sandbox with no JS and no external requests** (on Mobile, tapping the card in the chat opens a full-screen modal). An optional metadata comment can be the first line (`title` up to 80 characters, `height` `120` to `900` px, default `380`). The inline frame resizes to fit its content; `height` is only the initial size before measurement.

````markdown
Write the conclusion or key point here, briefly, in plain text.

```nexus-html
<!-- nexus-preview: title="Sample Dashboard" height=380 -->
<style>
  .grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
  .card { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 12px; }
  .label { color: var(--muted); font-size: 12px; }
  .value { font-size: 22px; font-weight: 700; margin-top: 4px; }
</style>
<div class="grid">
  <div class="card"><div class="label">Conversion</div><div class="value">4.8%</div></div>
  <div class="card"><div class="label">Latency p95</div><div class="value">182ms</div></div>
  <div class="card"><div class="label">Error rate</div><div class="value">0.12%</div></div>
</div>
```
````

## Linking a saved HTML page

For an HTML report or mockup that is kept as a file in the Project, link it instead of pasting it:

```markdown
[Weekly report](nexus://page/reports/weekly/index.html)
```

The path is relative to the Project root and must end in `index.html`. The link opens only when the user has added a parent folder to Pages, so also say where the file is. Scripts do not run and nothing external loads; local CSS and images in the added folder do. If the thread has no Project, add `?project=<projectId>`; never guess the ID.

## Required constraints

- **No JS**: do not write `<script>` or inline events such as `onclick` (they are removed and not run).
- **No external resources**: external images, CDNs, web fonts, `@import`, and external link loading are blocked by CSP. Use **CSS and inline SVG** for shapes, icons, and charts, and system fonts.
- **No embedding tags**: do not use `<iframe>`, `<object>`, `<embed>`, `<base>`, `<link>`, or `<meta http-equiv=...>`.
- **Size limit**: up to 200 KB per block (larger blocks fall back to a code block).
- **Light and dark**: the host injects `data-theme="light" | "dark"` and the semantic CSS variables below, so avoid fixed white or black backgrounds (except intentional dark UI mocks and the like).
  - Surface & text: `--bg`, `--fg`, `--muted`, `--surface`, `--border`
  - Accent: `--accent`, `--accent-foreground`, `--accent-soft`
  - Status: `--success`, `--success-soft`, `--warning`, `--warning-soft`, `--destructive`, `--destructive-soft`
  - Charts (series 1–6): `--chart-1`, `--chart-2`, `--chart-3`, `--chart-4`, `--chart-5`, `--chart-6`
  - All semantic and chart tokens are tuned for readable contrast in both light and dark modes; use `html[data-theme="dark"]` only when you need custom overrides.
- **Responsive sizing (mobile ~390px and desktop ~960px)**: build layouts with fluid `grid` (`repeat(auto-fit, minmax(140px, 1fr))`) or wrapping `flex`, avoid fixed widths wider than `320px` (or wrap them with `max-width: 100%`), and keep tables compact or collapsible so narrow mobile viewports never overflow horizontally. Center a rounded frame of `max-width: 340px` (`width: 100%`) for Mobile UI mocks. Do not add inner scroll areas or size the layout with `vh`: they trap the conversation's scroll.
- **SVG tips**: add `<svg viewBox="0 0 W H" role="img" aria-label="...">`, use `fill="var(--fg)"` / `fill="var(--muted)"` for text, `stroke="var(--border)"` for borders, and `var(--chart-1)`–`var(--chart-6)` for data series. For a lone `<svg>`, you may write just the `<svg>` after `<!-- nexus-preview: title="..." height=... -->`.

## Pre-publish verification helper

When iterating on a complex `nexus-html` snippet inside this repository, you can validate it through the real `buildSandboxedHtmlDocument` wrapper before posting:

```bash
node scripts/preview-nexus-html.mjs path/to/snippet.html
# or from stdin, specifying theme/viewport/output directory:
node scripts/preview-nexus-html.mjs --theme both --viewport both --out ./preview-out -
```

It checks for static/CSP hazards (disallowed tags, `<script>`, inline `on*` handlers, external resource URLs, scroll-trapping `vh` / `overflow: auto` / `position: fixed`), writes wrapped light/dark HTML files, and—when Playwright/Chromium is available—captures mobile (`390px`) and desktop (`960px`) screenshots while checking `scrollWidth > clientWidth`. Without Playwright/Chromium, it still emits the wrapped HTML files and static audit report (pass `--no-browser` to skip rendering explicitly).
