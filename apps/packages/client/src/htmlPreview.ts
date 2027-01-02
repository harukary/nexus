export const HTML_PREVIEW_LANGUAGE = "nexus-html";

export const HTML_PREVIEW_CSP =
  "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none';";

export const MAX_HTML_PREVIEW_BYTES = 200_000;
export const DEFAULT_HTML_PREVIEW_HEIGHT = 380;
export const MIN_HTML_PREVIEW_HEIGHT = 120;
export const MAX_HTML_PREVIEW_HEIGHT = 900;
export const MAX_HTML_PREVIEW_TITLE_LENGTH = 80;
/** Inline previews grow to their content so they never trap scrolling; this only bounds runaway layouts. */
export const MAX_INLINE_PREVIEW_HEIGHT = 4000;

export type HtmlPreviewTheme = "light" | "dark";

export interface HtmlPreviewSpec {
  title: string;
  height: number;
  html: string;
  byteLength: number;
  isSvgOnly: boolean;
}

export type HtmlPreviewParseResult =
  | { ok: true; value: HtmlPreviewSpec }
  | { ok: false; error: "empty" | "too_large"; byteLength: number };

const META_HEADER_PATTERN = /^\s*<!--\s*nexus-preview:\s*([\s\S]*?)-->\s*/i;
const TITLE_ATTR_PATTERN = /\btitle\s*=\s*(?:"([^"]*)"|'([^']*)')/i;
const HEIGHT_ATTR_PATTERN = /\bheight\s*=\s*(\d{2,4})\b/i;

const utf8Encoder = new TextEncoder();

export function isHtmlPreviewLanguage(language: string): boolean {
  return language.trim().toLowerCase() === HTML_PREVIEW_LANGUAGE;
}

/** Allows only the opaque `about:blank` document URL used to mount `srcdoc`/HTML previews. */
export function isAllowedStaticPreviewUrl(url: string): boolean {
  return url === "" || url === "about:blank";
}

export function clampPreviewHeight(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_HTML_PREVIEW_HEIGHT;
  return Math.min(MAX_HTML_PREVIEW_HEIGHT, Math.max(MIN_HTML_PREVIEW_HEIGHT, Math.round(value)));
}

function cleanTitle(raw: string | undefined): string {
  const normalized = (raw ?? "").replace(/[\r\n\t]+/g, " ").trim();
  if (!normalized) return "Visual preview";
  return normalized.length > MAX_HTML_PREVIEW_TITLE_LENGTH
    ? normalized.slice(0, MAX_HTML_PREVIEW_TITLE_LENGTH).trimEnd() + "…"
    : normalized;
}

/** Parses an optional leading `<!-- nexus-preview: title="..." height=420 -->` comment
 * and validates byte bounds before handing the markup to a sandboxed viewer. */
export function parseHtmlPreview(raw: string): HtmlPreviewParseResult {
  const byteLength = utf8Encoder.encode(raw).byteLength;
  if (!raw.trim()) return { ok: false, error: "empty", byteLength };
  if (byteLength > MAX_HTML_PREVIEW_BYTES) return { ok: false, error: "too_large", byteLength };

  let title = "Visual preview";
  let height = DEFAULT_HTML_PREVIEW_HEIGHT;
  let body = raw;

  const headerMatch = META_HEADER_PATTERN.exec(raw);
  if (headerMatch) {
    const attrs = headerMatch[1] ?? "";
    const titleMatch = TITLE_ATTR_PATTERN.exec(attrs);
    if (titleMatch) title = cleanTitle(titleMatch[1] ?? titleMatch[2]);
    const heightMatch = HEIGHT_ATTR_PATTERN.exec(attrs);
    if (heightMatch) height = clampPreviewHeight(Number(heightMatch[1]));
    body = raw.slice(headerMatch[0].length);
  }

  const trimmed = body.trim();
  if (!trimmed) return { ok: false, error: "empty", byteLength };

  const isSvgOnly = /^<svg[\s>]/i.test(trimmed) && /<\/svg>\s*$/i.test(trimmed);
  return {
    ok: true,
    value: { title, height, html: trimmed, byteLength, isSvgOnly },
  };
}

/** Defense-in-depth cleanup on top of `iframe sandbox=""` and strict CSP.
 * Keeps visual HTML/CSS/SVG elements intact so UI mockups render faithfully. */
export function sanitizeStaticHtml(raw: string): string {
  return raw
    // Strip executable / embedded containers with closing tags.
    .replace(/<(script|iframe|object|embed|applet|noframes|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
    // Strip self-closing or unclosed active/external tags.
    .replace(/<(script|iframe|object|embed|applet|base|link)\b[^>]*\/?>/gi, "")
    .replace(/<\/(script|iframe|object|embed|applet|noframes|noscript)\s*>/gi, "")
    // Prevent author markup from attempting refresh or competing http-equiv directives.
    .replace(/<meta\b[^>]*\bhttp-equiv\s*=[^>]*\/?>/gi, "");
}

export interface HtmlPreviewThemeTokens {
  readonly bg: string;
  readonly fg: string;
  readonly muted: string;
  readonly surface: string;
  readonly border: string;
  readonly accent: string;
  readonly accentForeground: string;
  readonly accentSoft: string;
  readonly success: string;
  readonly successSoft: string;
  readonly warning: string;
  readonly warningSoft: string;
  readonly destructive: string;
  readonly destructiveSoft: string;
  readonly chart1: string;
  readonly chart2: string;
  readonly chart3: string;
  readonly chart4: string;
  readonly chart5: string;
  readonly chart6: string;
}

/** Semantic CSS variables injected into sandboxed previews, aligned with Desktop/Mobile palettes. */
export const HTML_PREVIEW_THEME_TOKENS: Record<HtmlPreviewTheme, HtmlPreviewThemeTokens> = {
  light: {
    bg: "#ffffff",
    fg: "#202329",
    muted: "#5d6470",
    surface: "#f5f6f7",
    border: "#e0e3e7",
    accent: "#2f63b8",
    accentForeground: "#ffffff",
    accentSoft: "#eaf1fb",
    success: "#116a3f",
    successSoft: "#eaf6ef",
    warning: "#8a4f04",
    warningSoft: "#fef6e7",
    destructive: "#b42318",
    destructiveSoft: "#fef2f2",
    chart1: "#2f63b8",
    chart2: "#0d7d74",
    chart3: "#ad4e2f",
    chart4: "#9a6006",
    chart5: "#6d48b3",
    chart6: "#5e6875",
  },
  dark: {
    bg: "#191b1e",
    fg: "#e8ebef",
    muted: "#a4abb5",
    surface: "#222428",
    border: "#383d44",
    accent: "#8bb4f8",
    accentForeground: "#141619",
    accentSoft: "#1b283d",
    success: "#76d1a0",
    successSoft: "#132a1e",
    warning: "#f0be6e",
    warningSoft: "#2d2312",
    destructive: "#f69b93",
    destructiveSoft: "#30191a",
    chart1: "#7aaaf7",
    chart2: "#4bc2b7",
    chart3: "#e89275",
    chart4: "#f0be6e",
    chart5: "#b69af2",
    chart6: "#9aa3b2",
  },
};

function baseStylesheet(theme: HtmlPreviewTheme): string {
  const t = HTML_PREVIEW_THEME_TOKENS[theme];
  const vars = [
    `--bg:${t.bg}`,
    `--fg:${t.fg}`,
    `--muted:${t.muted}`,
    `--surface:${t.surface}`,
    `--border:${t.border}`,
    `--accent:${t.accent}`,
    `--accent-foreground:${t.accentForeground}`,
    `--accent-soft:${t.accentSoft}`,
    `--success:${t.success}`,
    `--success-soft:${t.successSoft}`,
    `--warning:${t.warning}`,
    `--warning-soft:${t.warningSoft}`,
    `--destructive:${t.destructive}`,
    `--destructive-soft:${t.destructiveSoft}`,
    `--chart-1:${t.chart1}`,
    `--chart-2:${t.chart2}`,
    `--chart-3:${t.chart3}`,
    `--chart-4:${t.chart4}`,
    `--chart-5:${t.chart5}`,
    `--chart-6:${t.chart6}`,
  ].join(";");
  return [
    `:root{color-scheme:${theme};${vars};}`,
    `*,*::before,*::after{box-sizing:border-box;}`,
    `html,body{margin:0;padding:0;background:var(--bg);color:var(--fg);font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Hiragino Sans","Noto Sans JP",sans-serif;-webkit-font-smoothing:antialiased;}`,
    `body{padding:16px;}`,
    `svg{max-width:100%;height:auto;}`,
  ].join("");
}

function injectedHeadTags(theme: HtmlPreviewTheme): string {
  return [
    `<meta charset="utf-8">`,
    `<meta name="viewport" content="width=device-width,initial-scale=1">`,
    `<meta http-equiv="Content-Security-Policy" content="${HTML_PREVIEW_CSP}">`,
    `<style data-nexus-base>${baseStylesheet(theme)}</style>`,
  ].join("");
}

function skipComment(html: string, start: number): number {
  const end = html.indexOf("-->", start + 4);
  return end === -1 ? html.length : end + 3;
}

function skipStartTagEnd(html: string, start: number): number {
  let quote: string | null = null;
  for (let i = start; i < html.length; i++) {
    const ch = html[i]!;
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i + 1;
    }
  }
  return -1;
}

function skipLeadingCommentsAndWhitespace(html: string): number {
  let i = 0;
  while (i < html.length) {
    while (i < html.length && /\s/.test(html[i]!)) i++;
    if (html.startsWith("<!--", i)) {
      i = skipComment(html, i);
      continue;
    }
    break;
  }
  return i;
}

/** Finds the [start, end) span of the first real HTML start tag with the given name,
 * skipping HTML comments and raw-text elements (<style>, <title>, <textarea>). */
function findRealStartTag(html: string, tagName: string, from = 0): { start: number; end: number } | null {
  const target = tagName.toLowerCase();
  const rawTextTags = new Set(["style", "title", "textarea"]);
  let i = from;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt === -1) return null;
    if (html.startsWith("<!--", lt)) {
      i = skipComment(html, lt);
      continue;
    }
    if (html.startsWith("<!", lt) || html.startsWith("<?", lt)) {
      const end = skipStartTagEnd(html, lt + 2);
      if (end === -1) return null;
      i = end;
      continue;
    }
    const nameMatch = /^<([a-z][a-z0-9-]*)(?=[\s/>]|$)/i.exec(html.slice(lt));
    if (!nameMatch) {
      i = lt + 1;
      continue;
    }
    const found = nameMatch[1]!.toLowerCase();
    const end = skipStartTagEnd(html, lt + nameMatch[0].length);
    if (end === -1) return null;
    if (found === target) return { start: lt, end };
    if (rawTextTags.has(found)) {
      const closeRe = new RegExp(`</${found}\\s*>`, "gi");
      closeRe.lastIndex = end;
      const closeMatch = closeRe.exec(html);
      i = closeMatch ? closeMatch.index + closeMatch[0].length : html.length;
      continue;
    }
    i = end;
  }
  return null;
}

/** Wraps an untrusted static HTML/CSS/SVG snippet or full document in a CSP-locked,
 * theme-matched `srcdoc` payload. Always pair with a script-less `<iframe sandbox>` (no `allow-scripts`) and `referrerPolicy="no-referrer"`. */
export function buildSandboxedHtmlDocument(rawHtml: string, theme: HtmlPreviewTheme): string {
  const cleaned = sanitizeStaticHtml(rawHtml).trim();
  const headTags = injectedHeadTags(theme);

  const startOffset = skipLeadingCommentsAndWhitespace(cleaned);
  const doctypeMatch = /^<!doctype\s+html\b[^>]*>/i.exec(cleaned.slice(startOffset));
  const afterDoctype = doctypeMatch
    ? skipLeadingCommentsAndWhitespace(cleaned.slice(startOffset + doctypeMatch[0].length)) + startOffset + doctypeMatch[0].length
    : startOffset;
  const isFullDocument = /^<html\b/i.test(cleaned.slice(afterDoctype));
  if (!isFullDocument) {
    return `<!doctype html><html data-theme="${theme}"><head>${headTags}</head><body>${cleaned}</body></html>`;
  }

  let doc = cleaned;
  const htmlTag = findRealStartTag(doc, "html", afterDoctype);
  if (!htmlTag) {
    return `<!doctype html><html data-theme="${theme}"><head>${headTags}</head><body>${cleaned}</body></html>`;
  }

  // Ensure <html> reflects the effective theme when the author did not set data-theme.
  const htmlOpen = doc.slice(htmlTag.start, htmlTag.end);
  const updatedHtmlOpen = /\bdata-theme\s*=/i.test(htmlOpen)
    ? htmlOpen
    : `${htmlOpen.slice(0, -1)} data-theme="${theme}">`;
  doc = doc.slice(0, htmlTag.start) + updatedHtmlOpen + doc.slice(htmlTag.end);
  const afterHtml = htmlTag.start + updatedHtmlOpen.length;

  // Always inject our CSP and base stylesheet first inside the real <head>,
  // never inside an HTML comment or raw-text element.
  const headTag = findRealStartTag(doc, "head", afterHtml);
  if (headTag) {
    doc = doc.slice(0, headTag.end) + headTags + doc.slice(headTag.end);
  } else {
    doc = doc.slice(0, afterHtml) + `<head>${headTags}</head>` + doc.slice(afterHtml);
  }

  return doc;
}

/** Every link of a page that leaves it is rewritten to this, so that clients receive the author's own `href`.
 * A frame or WebView would otherwise resolve it against a base that has nothing to do with the page. */
const PAGE_VIEWER_LINK_RE = /^nexus:\/\/page-link\/([A-Za-z0-9_-]{1,64})\?href=([^&#]*)$/;

export interface PageViewerLink {
  viewerId: string;
  href: string;
  /** Set for a link to a web site, which opens in the system browser. */
  externalUrl?: string;
}

export function parsePageViewerLink(url: string): PageViewerLink | null {
  const match = PAGE_VIEWER_LINK_RE.exec(url);
  if (!match) return null;
  let href: string;
  try {
    href = decodeURIComponent(match[2]!);
  } catch {
    return null;
  }
  const externalUrl = /^https?:\/\//i.test(href) ? href : href.startsWith("//") ? `https:${href}` : undefined;
  return { viewerId: match[1]!, href, ...(externalUrl ? { externalUrl } : {}) };
}

/** Quotes only delimit a value after `=`, as in the HTML tokenizer. */
const TAG_BODY = `(?:=\\s*"[^"]*"|=\\s*'[^']*'|=(?!\\s*["'])|[^>=])*`;
const PAGE_MARKUP_RE = new RegExp(
  `<!--(?:-?>|[\\s\\S]*?(?:--!?>|$))|<(style|textarea|title)(?=[\\s/>])${TAG_BODY}>[\\s\\S]*?(?:</\\1\\s*>|$)|<(a|area|meta)(?=[\\s/>])(${TAG_BODY})>`,
  "gi"
);
const ATTRIBUTE_RE = /([^\s/>][^\s/>=]*)(?:(\s*=\s*)("[^"]*"|'[^']*'|[^\s>]+))?/g;
const HREF_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** The address as the browser would read it from the attribute. */
function readHref(raw: string): string {
  return raw
    .replace(/^(["'])([\s\S]*)\1$/, "$2")
    .replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(amp|lt|gt|quot|apos));/gi, (whole, dec?: string, hex?: string, name?: string) => {
      if (name) return HREF_ENTITIES[name.toLowerCase()]!;
      const code = dec ? Number(dec) : parseInt(hex!, 16);
      // A lone surrogate cannot be encoded into the link.
      return code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : whole;
    })
    .replace(/[\t\n\r]/g, "")
    .trim();
}

function rewritePageMarkup(html: string, viewerId: string, anchorBase: string): string {
  return html.replace(PAGE_MARKUP_RE, (whole: string, _raw?: string, name?: string, body?: string) => {
    if (!name) return whole;
    const tag = name.toLowerCase();
    // A refresh would navigate without a click.
    if (tag === "meta") return [...body!.matchAll(ATTRIBUTE_RE)].some((item) => item[1]!.toLowerCase() === "http-equiv") ? "" : whole;
    let leaves = false;
    const attributes = body!.replace(ATTRIBUTE_RE, (attribute: string, key: string, equals?: string, value?: string) => {
      if (!/^(?:xlink:)?href$/i.test(key) || value === undefined) return attribute;
      const href = readHref(value);
      if (href.startsWith("#")) return anchorBase ? `${key}${equals}"${anchorBase}#${href.slice(1).replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"` : attribute;
      leaves = true;
      return `${key}${equals}"nexus://page-link/${viewerId}?href=${encodeURIComponent(href)}"`;
    });
    // A new window is how a sandboxed frame hands a click to the app.
    return `<${name}${leaves ? ' target="_blank"' : ""}${attributes}>`;
  });
}

/** Locks a host-rendered page behind the preview CSP without adding any styling of its own.
 * Pair with a script-less `<iframe sandbox="allow-popups">` whose windows the app denies and routes,
 * or a WebView with JavaScript disabled that loads none of the rewritten links itself.
 * `anchorBase` is the document's own URL where `#section` would otherwise resolve against another one,
 * as in a `srcdoc` frame, which resolves against its parent. */
export function buildPageDocument(html: string, viewerId: string, anchorBase = ""): string {
  const doc = rewritePageMarkup(sanitizeStaticHtml(html), viewerId, anchorBase);
  const headTags = `<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta http-equiv="Content-Security-Policy" content="${HTML_PREVIEW_CSP}">`;
  // The policy goes before any author markup, where nothing can push it out of the head. The
  // parser still merges a later <html> tag's attributes and keeps filling the same head.
  const start = skipLeadingCommentsAndWhitespace(doc);
  const doctype = /^<!doctype\b[^>]*>/i.exec(doc.slice(start))?.[0] ?? "";
  return doctype + headTags + doc.slice(start + doctype.length);
}

/** In-page anchors are the only navigation a page viewer performs itself. */
export function isAllowedPageViewerUrl(url: string): boolean {
  return /^(?:about:(?:blank|srcdoc))?(?:#.*)?$/i.test(url);
}
