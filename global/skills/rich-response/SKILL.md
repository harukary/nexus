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

## Required constraints

- **No JS**: do not write `<script>` or inline events such as `onclick` (they are removed and not run).
- **No external resources**: external images, CDNs, web fonts, `@import`, and external link loading are blocked by CSP. Use **CSS and inline SVG** for shapes, icons, and charts, and system fonts.
- **No embedding tags**: do not use `<iframe>`, `<object>`, `<embed>`, `<base>`, `<link>`, or `<meta http-equiv=...>`.
- **Size limit**: up to 200 KB per block (larger blocks fall back to a code block).
- **Light and dark**: the host injects `data-theme="light" | "dark"` and the CSS variables below, so avoid fixed white or black backgrounds (except intentional dark UI mocks and the like).
  - `--bg` / `--fg` / `--muted` / `--surface` / `--border`
  - Choose custom accent colors with contrast in both light and dark, or switch with `html[data-theme="dark"]`.
- **UI mock tips**: center a rounded frame of about `width: 320px` to `375px` for Mobile UI, build Web UI responsively with `grid` / `flex`. Do not add inner scroll areas or size the layout with `vh`: they trap the conversation's scroll.
- **SVG tips**: add `<svg viewBox="0 0 W H" role="img" aria-label="...">`, use `fill="var(--fg)"` / `fill="var(--muted)"` for text and `stroke="var(--border)"` for borders. For a lone `<svg>`, you may write just the `<svg>` after `<!-- nexus-preview: title="..." height=... -->`.
