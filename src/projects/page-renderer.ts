import path from "node:path";
import { assertRootPath, readRootFileBytes, WorkspaceReadError, type RegisteredProjectRoot } from "./workspace-reader.js";

export const MAX_PAGE_HTML_BYTES = 1024 * 1024;
const MAX_STYLESHEET_BYTES = 1024 * 1024;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
/** Bounds the whole document, which travels through one API response into a WebView. */
const MAX_TOTAL_ASSET_BYTES = 8 * 1024 * 1024;
const MAX_IMPORT_DEPTH = 5;

const IMAGE_MIME_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon"
};

export interface RenderedPage {
  title: string;
  /** One self-contained document: stylesheets and images are inlined and scripts removed. */
  html: string;
  source: string;
  hasScripts: boolean;
  /** Local assets that were missing, unreadable, outside the folder or over the size limits. */
  missingAssets: number;
  /** References to other sites, which are never requested. */
  externalAssets: number;
}

const NAMED_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

function decodeEntities(value: string): string {
  return value.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]+));/gi, (whole, dec?: string, hex?: string, name?: string) => {
    if (name) return NAMED_ENTITIES[name.toLowerCase()] ?? whole;
    const code = dec ? Number(dec) : parseInt(hex!, 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

const escapeAttribute = (value: string): string => value.replace(/&/g, "&amp;").replace(/"/g, "&quot;");

export function extractPageTitle(source: string): string {
  const visible = source.replace(/<!--[\s\S]*?-->/g, "").replace(/<svg\b[\s\S]*?<\/svg\s*>/gi, "");
  const raw = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(visible)?.[1] ?? "";
  return decodeEntities(raw).replace(/\s+/g, " ").trim().slice(0, 200);
}

interface Attribute {
  name: string;
  value: string | null;
}

function parseAttributes(raw: string): Attribute[] {
  const attributes: Attribute[] = [];
  const pattern = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>`]+)))?/g;
  for (const match of raw.matchAll(pattern)) {
    const value = match[2] ?? match[3] ?? match[4];
    attributes.push({ name: match[1]!, value: value === undefined ? null : decodeEntities(value) });
  }
  return attributes;
}

const attributeOf = (attributes: Attribute[], name: string): string | undefined =>
  attributes.find((item) => item.name.toLowerCase() === name)?.value ?? undefined;

const serializeTag = (name: string, attributes: Attribute[], selfClosing: boolean): string =>
  `<${name}${attributes.map((item) => ` ${item.name}${item.value === null ? "" : `="${escapeAttribute(item.value)}"`}`).join("")}${selfClosing ? " /" : ""}>`;

/** First candidate of a `srcset`, which may itself be a data URI containing commas. */
const firstSrcsetCandidate = (value: string): string => value.trim().split(/\s+/, 1)[0]?.replace(/,+$/, "") ?? "";

class PageAssets {
  missing = 0;
  external = 0;
  private remaining = MAX_TOTAL_ASSET_BYTES;

  constructor(
    private readonly root: RegisteredProjectRoot,
    private readonly folder: string
  ) {}

  /** Resolves a reference like a site whose root `/` is the registered folder. Null is not a local file. */
  private resolve(reference: string, fromDir: string): { relPath: string; fragment: string } | null {
    const url = reference.trim();
    if (!url || url.startsWith("#") || /^(?:data|about|blob):/i.test(url)) return null;
    if (url.startsWith("//") || /^[a-z][a-z0-9+.-]*:/i.test(url)) {
      this.external += 1;
      return null;
    }
    const hash = url.indexOf("#");
    const fragment = hash >= 0 ? url.slice(hash) : "";
    let pathname = (hash >= 0 ? url.slice(0, hash) : url).split("?", 1)[0]!;
    try {
      pathname = decodeURIComponent(pathname);
    } catch {
      // A literal percent sign is a valid file name.
    }
    const inside = path.posix.normalize(pathname.startsWith("/") ? pathname.slice(1) : path.posix.join(fromDir, pathname));
    if (!pathname || inside === "." || inside === ".." || inside.startsWith("../") || inside.startsWith("/")) {
      this.missing += 1;
      return null;
    }
    return { relPath: inside, fragment };
  }

  private read(relPath: string, limit: number): Buffer | null {
    const target = this.folder ? `${this.folder}/${relPath}` : relPath;
    try {
      assertRootPath(this.root, target);
      const { buffer } = readRootFileBytes(this.root.canonicalPath, target, Math.min(limit, this.remaining));
      this.remaining -= buffer.length;
      return buffer;
    } catch (error) {
      if (!(error instanceof WorkspaceReadError)) throw error;
      this.missing += 1;
      return null;
    }
  }

  image(reference: string, fromDir: string): string | null {
    const target = this.resolve(reference, fromDir);
    if (!target) return null;
    const mimeType = IMAGE_MIME_TYPES[path.posix.extname(target.relPath).toLowerCase()];
    if (!mimeType) {
      // Web fonts and media are left out; the page falls back to its next font.
      return null;
    }
    const buffer = this.read(target.relPath, MAX_IMAGE_BYTES);
    return buffer ? `data:${mimeType};base64,${buffer.toString("base64")}${target.fragment}` : null;
  }

  stylesheet(reference: string, fromDir: string, ancestors: string[] = []): string | null {
    const target = this.resolve(reference, fromDir);
    if (!target) return null;
    if (ancestors.length >= MAX_IMPORT_DEPTH || ancestors.includes(target.relPath)) return null;
    const buffer = this.read(target.relPath, MAX_STYLESHEET_BYTES);
    if (!buffer) return null;
    return this.css(buffer.toString("utf8").replace(/^\uFEFF/, "").replace(/^@charset[^;]*;/i, ""), path.posix.dirname(target.relPath), [...ancestors, target.relPath]);
  }

  /** Inlines `@import` and image `url()` references, leaving comments and plain strings alone. */
  css(source: string, fromDir: string, ancestors: string[] = []): string {
    const pattern =
      /\/\*[\s\S]*?\*\/|@import\s+(?:url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]+))\s*\)|"([^"]*)"|'([^']*)')([^;]*);?|url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]+))\s*\)|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/gi;
    return source.replace(pattern, (whole: string, ...groups: Array<string | undefined>) => {
      const imported = groups.slice(0, 5).find((value) => value !== undefined);
      if (imported !== undefined) {
        const css = this.stylesheet(imported, fromDir, ancestors);
        if (css === null) return "";
        return wrapImport(css, groups[5]?.trim() ?? "");
      }
      const url = groups.slice(6, 9).find((value) => value !== undefined);
      if (url === undefined) return whole;
      const data = this.image(url, fromDir);
      return data ? `url("${data}")` : whole;
    });
  }
}

/** Keeps the layer, supports and media conditions of an inlined `@import`. */
function wrapImport(css: string, rawConditions: string): string {
  let conditions = rawConditions;
  let out = css;
  let layer: string | null = null;
  const layerMatch = /^layer(?:\(([^)]*)\))?(?=\s|$)/i.exec(conditions);
  if (layerMatch) {
    layer = layerMatch[1]?.trim() ?? "";
    conditions = conditions.slice(layerMatch[0].length).trim();
  }
  let supports: string | null = null;
  if (/^supports\(/i.test(conditions)) {
    let depth = 0;
    let end = "supports".length;
    for (; end < conditions.length; end += 1) {
      if (conditions[end] === "(") depth += 1;
      if (conditions[end] === ")" && --depth === 0) break;
    }
    supports = conditions.slice("supports".length, end + 1);
    conditions = conditions.slice(end + 1).trim();
  }
  if (conditions) out = `@media ${conditions}{${out}}`;
  if (supports) out = `@supports ${supports}{${out}}`;
  if (layer !== null) out = `@layer ${layer}{${out}}`;
  return out;
}

const styleText = (css: string): string => css.replace(/<\/(?=style)/gi, "<\\/");

/**
 * Turns a page into one static document. The viewer renders it with scripts and network access
 * disabled, so this only has to gather the files the page needs; it is not a sanitizer.
 */
export function renderPage(input: { root: RegisteredProjectRoot; folder: string; page: string }): RenderedPage {
  const target = input.folder ? `${input.folder}/${input.page}` : input.page;
  assertRootPath(input.root, target);
  const source = readRootFileBytes(input.root.canonicalPath, target, MAX_PAGE_HTML_BYTES).buffer.toString("utf8").replace(/^\uFEFF/, "");
  const assets = new PageAssets(input.root, input.folder);
  const dir = path.posix.dirname(input.page);
  let hasScripts = false;
  let insidePicture = false;

  const tagPattern = /<!--[\s\S]*?(?:-->|$)|<(script|style|textarea|title)\b((?:"[^"]*"|'[^']*'|[^"'>])*)>([\s\S]*?)(?:<\/\1\s*>|$)|<(\/?[a-z][a-z0-9:-]*)((?:"[^"]*"|'[^']*'|[^"'>])*)>/gi;
  const html = source.replace(
    tagPattern,
    (whole: string, rawName?: string, rawAttributes?: string, rawText?: string, tagName?: string, tagAttributes?: string) => {
      if (rawName) {
        const name = rawName.toLowerCase();
        if (name === "script") {
          const type = attributeOf(parseAttributes(rawAttributes ?? ""), "type")?.toLowerCase() ?? "";
          if (!type || type === "module" || type.includes("javascript")) hasScripts = true;
          return "";
        }
        return name === "style" ? `<${rawName}${rawAttributes}>${styleText(assets.css(rawText ?? "", dir))}</${rawName}>` : whole;
      }
      if (!tagName) return whole;
      const name = tagName.toLowerCase();
      if (name === "picture" || name === "/picture") insidePicture = name === "picture";
      if (name.startsWith("/")) return whole;

      const selfClosing = /\/\s*$/.test(tagAttributes ?? "");
      let attributes = parseAttributes(tagAttributes ?? "");
      let changed = false;
      const replaceImage = (attribute: string) => {
        const item = attributes.find((entry) => entry.name.toLowerCase() === attribute);
        const data = item?.value ? assets.image(item.value, dir) : null;
        if (item && data) {
          item.value = data;
          changed = true;
        }
      };

      if (name === "link") {
        const rel = (attributeOf(attributes, "rel") ?? "").toLowerCase().split(/\s+/);
        const href = attributeOf(attributes, "href");
        if (!rel.includes("stylesheet") || rel.includes("alternate") || !href) return "";
        const css = assets.stylesheet(href, dir);
        if (css === null) return "";
        const media = attributeOf(attributes, "media");
        return `<style${media ? ` media="${escapeAttribute(media)}"` : ""}>${styleText(css)}</style>`;
      }
      if (name === "img" || (name === "source" && insidePicture)) {
        const srcset = attributes.find((item) => item.name.toLowerCase() === "srcset");
        const src = attributes.find((item) => item.name.toLowerCase() === "src");
        if (srcset?.value && name === "img" && src?.value) {
          attributes = attributes.filter((item) => item !== srcset);
          changed = true;
        } else if (srcset?.value) {
          srcset.value = firstSrcsetCandidate(srcset.value);
          replaceImage("srcset");
        }
        replaceImage("src");
      }
      if (name === "input" && attributeOf(attributes, "type")?.toLowerCase() === "image") replaceImage("src");
      if (name === "video") replaceImage("poster");
      if (name === "image") {
        replaceImage("href");
        replaceImage("xlink:href");
      }
      const style = attributes.find((item) => item.name.toLowerCase() === "style");
      if (style?.value && /url\(/i.test(style.value)) {
        style.value = assets.css(style.value, dir);
        changed = true;
      }
      return changed ? serializeTag(tagName, attributes, selfClosing) : whole;
    }
  );

  return {
    title: extractPageTitle(source),
    html,
    source,
    hasScripts,
    missingAssets: assets.missing,
    externalAssets: assets.external
  };
}
