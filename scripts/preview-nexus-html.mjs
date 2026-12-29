#!/usr/bin/env node
/**
 * Local pre-publish preview & static hazard check for `nexus-html` snippets.
 * Zero new npm dependencies: uses `tsx` (root dep) to import the real
 * `buildSandboxedHtmlDocument` wrapper and optionally uses Playwright/Chromium
 * when already installed in the workspace.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { tsImport } from "tsx/esm/api";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");
const VIEWPORT_WIDTHS = {
  mobile: 390,
  desktop: 960,
};

async function loadHtmlPreviewModule() {
  const target = new URL("../apps/packages/client/src/htmlPreview.ts", import.meta.url).href;
  return tsImport(target, import.meta.url);
}

function stripCommentsAndCollectStyles(html) {
  const withoutComments = html.replace(/<!--[\s\S]*?-->/g, "");
  const styles = [];
  const markup = withoutComments.replace(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi, (_, css) => {
    styles.push(css);
    return "";
  });
  return { markup, styles };
}

function auditCssText(css, sourceLabel, findings) {
  const cleaned = css.replace(/\/\*[\s\S]*?\*\//g, "");

  if (/@import\b/i.test(cleaned)) {
    findings.push({
      severity: "error",
      code: "css_import",
      message: `${sourceLabel}: @import is blocked by CSP; inline styles instead.`,
    });
  }

  for (const match of cleaned.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi)) {
    const value = (match[2] ?? "").trim();
    if (/^(?:https?:|\/\/|file:)/i.test(value)) {
      findings.push({
        severity: "error",
        code: "external_url",
        message: `${sourceLabel}: external CSS url(${value}) is blocked by CSP.`,
      });
    } else if (/^(?:javascript:|vbscript:)/i.test(value)) {
      findings.push({
        severity: "error",
        code: "unsafe_url",
        message: `${sourceLabel}: unsafe CSS url(${value}).`,
      });
    }
  }

  if (/(?<![a-zA-Z0-9-])\d*\.?\d+(?:d|s|l)?vh\b/i.test(cleaned)) {
    findings.push({
      severity: "warn",
      code: "viewport_height_unit",
      message: `${sourceLabel}: viewport-height unit (vh/dvh/svh/lvh) can interfere with inline auto-sizing.`,
    });
  }

  if (/overflow(?:-[xy])?\s*:\s*(?:auto|scroll)\b/i.test(cleaned)) {
    findings.push({
      severity: "warn",
      code: "inner_scroll",
      message: `${sourceLabel}: overflow auto/scroll can trap scrolling inside chat timelines.`,
    });
  }

  if (/position\s*:\s*fixed\b/i.test(cleaned)) {
    findings.push({
      severity: "warn",
      code: "fixed_position",
      message: `${sourceLabel}: position: fixed behaves poorly in auto-sized inline previews.`,
    });
  }
}

/**
 * Static audit for untrusted/candidate `nexus-html` content.
 * Returns `{ severity: "error" | "warn", code: string, message: string }[]`.
 */
export function auditHtmlPreviewStatic(html) {
  const findings = [];
  const { markup, styles } = stripCommentsAndCollectStyles(html);

  for (let i = 0; i < styles.length; i++) {
    auditCssText(styles[i], `<style>[${i + 1}]`, findings);
  }

  const tagPattern = /<([a-z][a-z0-9:-]*)\b((?:"[^"]*"|'[^']*'|[^'">])*)>/gi;
  for (const tagMatch of markup.matchAll(tagPattern)) {
    const tag = (tagMatch[1] ?? "").toLowerCase();
    const attrs = tagMatch[2] ?? "";

    if (tag === "script") {
      findings.push({
        severity: "error",
        code: "script_tag",
        message: "<script> is stripped and blocked by CSP (script-src 'none').",
      });
      continue;
    }

    if (["iframe", "object", "embed", "applet", "base", "link", "noframes", "noscript"].includes(tag)) {
      findings.push({
        severity: "error",
        code: "disallowed_tag",
        message: `<${tag}> is stripped inside nexus-html previews.`,
      });
      continue;
    }

    if (tag === "meta" && /\bhttp-equiv\s*=/i.test(attrs)) {
      findings.push({
        severity: "error",
        code: "meta_http_equiv",
        message: "<meta http-equiv=...> is stripped to protect the preview CSP.",
      });
      continue;
    }

    const attrPattern = /\s([a-z][a-z0-9:-]*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gi;
    for (const attrMatch of attrs.matchAll(attrPattern)) {
      const name = (attrMatch[1] ?? "").toLowerCase();
      const value = (attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? "").trim();

      if (/^on[a-z]+$/.test(name)) {
        findings.push({
          severity: "error",
          code: "inline_event_handler",
          message: `<${tag} ${name}=...>: inline event handlers cannot execute under script-src 'none'.`,
        });
        continue;
      }

      if (name === "style" && value) {
        auditCssText(value, `<${tag} style="...">`, findings);
        continue;
      }

      if (["src", "poster", "data", "xlink:href", "background"].includes(name)) {
        if (/^(?:https?:|\/\/|file:)/i.test(value)) {
          findings.push({
            severity: "error",
            code: "external_url",
            message: `<${tag} ${name}="${value}">: external resource fetches are blocked by CSP.`,
          });
        } else if (/^(?:javascript:|vbscript:)/i.test(value)) {
          findings.push({
            severity: "error",
            code: "unsafe_url",
            message: `<${tag} ${name}="${value}">: unsafe URL scheme.`,
          });
        }
        continue;
      }

      if (name === "srcset") {
        for (const candidate of value.split(",")) {
          const urlPart = candidate.trim().split(/\s+/)[0] ?? "";
          if (/^(?:https?:|\/\/|file:)/i.test(urlPart)) {
            findings.push({
              severity: "error",
              code: "external_url",
              message: `<${tag} srcset="${urlPart}">: external resource fetches are blocked by CSP.`,
            });
          }
        }
        continue;
      }

      if (name === "href") {
        if (/^(?:javascript:|vbscript:|data:text\/html)/i.test(value)) {
          findings.push({
            severity: "error",
            code: "unsafe_url",
            message: `<${tag} href="${value}">: unsafe URL scheme.`,
          });
        } else if (["image", "use", "feimage"].includes(tag) && /^(?:https?:|\/\/|file:)/i.test(value)) {
          findings.push({
            severity: "error",
            code: "external_url",
            message: `<${tag} href="${value}">: external SVG resource fetches are blocked by CSP.`,
          });
        } else if (["a", "area"].includes(tag) && /^(?:https?:|\/\/|file:)/i.test(value)) {
          findings.push({
            severity: "warn",
            code: "external_link",
            message: `<${tag} href="${value}">: external links do not navigate inside the isolated sandbox.`,
          });
        }
        continue;
      }

      if ((name === "action" || name === "formaction") && value) {
        findings.push({
          severity: "warn",
          code: "form_action",
          message: `<${tag} ${name}="${value}">: form submission is blocked by CSP (form-action 'none').`,
        });
      }
    }
  }

  return findings;
}

export function parseArgs(argv) {
  const opts = {
    input: null,
    outDir: null,
    themes: ["light", "dark"],
    viewports: ["mobile", "desktop"],
    browser: true,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--no-browser") {
      opts.browser = false;
    } else if (arg === "--out") {
      const next = argv[++i];
      if (!next) throw new Error("--out requires a directory path");
      opts.outDir = path.resolve(next);
    } else if (arg === "--theme") {
      const next = argv[++i];
      if (next === "light" || next === "dark") opts.themes = [next];
      else if (next === "both") opts.themes = ["light", "dark"];
      else throw new Error(`Invalid --theme value: ${next} (expected light|dark|both)`);
    } else if (arg === "--viewport") {
      const next = argv[++i];
      if (next === "mobile" || next === "desktop") opts.viewports = [next];
      else if (next === "both") opts.viewports = ["mobile", "desktop"];
      else throw new Error(`Invalid --viewport value: ${next} (expected mobile|desktop|both)`);
    } else if (arg === "-") {
      opts.input = "-";
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else if (opts.input === null) {
      opts.input = arg;
    } else {
      throw new Error(`Unexpected extra argument: ${arg}`);
    }
  }

  return opts;
}

function readInput(input) {
  if (!input || input === "-") {
    return fs.readFileSync(0, "utf8");
  }
  return fs.readFileSync(path.resolve(input), "utf8");
}

function tryLoadPlaywright() {
  const req = createRequire(import.meta.url);
  for (const pkg of ["@playwright/test", "playwright"]) {
    try {
      return req(req.resolve(pkg, { paths: [path.join(REPO_ROOT, "apps/desktop"), REPO_ROOT] }));
    } catch {
      // Try next candidate
    }
  }
  return null;
}

async function launchChromium(pw) {
  const defaultExec = pw.chromium.executablePath();
  if (defaultExec && fs.existsSync(defaultExec)) {
    return { browser: await pw.chromium.launch({ headless: true }), source: "playwright-chromium" };
  }
  // Use system Chrome if Playwright's downloaded Chromium is not cached locally.
  try {
    return { browser: await pw.chromium.launch({ channel: "chrome", headless: true }), source: "system-chrome" };
  } catch {
    return { browser: null, source: null };
  }
}

async function runBrowserChecks({ outDir, wrappedByTheme, themes, viewports, initialHeight }) {
  const pw = tryLoadPlaywright();
  if (!pw?.chromium) {
    return {
      status: "skipped",
      reason: "Playwright is not installed. Emitted wrapped HTML files for manual inspection.",
      captures: [],
    };
  }

  const { browser, source } = await launchChromium(pw);
  if (!browser) {
    return {
      status: "skipped",
      reason: "No Chromium/Chrome binary found. Run `pnpm --dir apps/desktop exec playwright install chromium` to enable screenshots and overflow checks.",
      captures: [],
    };
  }

  const captures = [];
  try {
    for (const theme of themes) {
      for (const viewport of viewports) {
        const width = VIEWPORT_WIDTHS[viewport];
        const height = Math.max(initialHeight, 400);
        const context = await browser.newContext({
          viewport: { width, height },
          colorScheme: theme,
          javaScriptEnabled: false,
        });
        const page = await context.newPage();
        const blockedRequests = [];

        await page.route("**/*", (route) => {
          const url = route.request().url();
          if (url === "about:blank" || url.startsWith("data:")) {
            return route.continue();
          }
          blockedRequests.push(url);
          return route.abort("blockedbyclient");
        });

        await page.setContent(wrappedByTheme[theme], { waitUntil: "load" });
        const metrics = await page.evaluate(() => ({
          scrollWidth: Math.ceil(document.documentElement.scrollWidth),
          clientWidth: Math.ceil(document.documentElement.clientWidth),
          scrollHeight: Math.ceil(Math.max(document.documentElement.getBoundingClientRect().height, document.body.scrollHeight)),
        }));
        const overflowX = metrics.scrollWidth > metrics.clientWidth;
        const screenshotPath = path.join(outDir, `preview-${theme}-${viewport}.png`);
        await page.screenshot({ path: screenshotPath, fullPage: true });
        await context.close();

        captures.push({
          theme,
          viewport,
          width,
          ...metrics,
          overflowX,
          blockedRequests,
          screenshotPath,
        });
      }
    }
  } finally {
    await browser.close();
  }

  return { status: "ok", source, captures };
}

function printHelp() {
  console.log(`Usage: node scripts/preview-nexus-html.mjs [options] [file]

Reads candidate nexus-html from [file] or stdin, wraps it with the real
buildSandboxedHtmlDocument helper, audits static/CSP hazards, writes wrapped
HTML previews, and captures mobile (390px) / desktop (960px) screenshots plus
overflow checks when Playwright/Chromium is available.

Options:
  --theme <light|dark|both>        Theme(s) to preview (default: both)
  --viewport <mobile|desktop|both> Viewport(s) to capture (default: both)
  --out <dir>                      Output directory (default: temp dir)
  --no-browser                     Skip Playwright rendering and emit HTML only
  --json                           Print JSON report
  -h, --help                       Show this help message`);
}

export async function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    console.error(`Error: ${err.message}`);
    return 2;
  }

  if (opts.help) {
    printHelp();
    return 0;
  }

  let raw;
  try {
    raw = readInput(opts.input);
  } catch (err) {
    console.error(`Error reading input: ${err.message}`);
    return 2;
  }

  const { parseHtmlPreview, buildSandboxedHtmlDocument, HTML_PREVIEW_CSP } = await loadHtmlPreviewModule();
  const parsed = parseHtmlPreview(raw);
  if (!parsed.ok) {
    const report = { ok: false, parseError: parsed.error, byteLength: parsed.byteLength };
    if (opts.json) console.log(JSON.stringify(report, null, 2));
    else console.error(`NG  parse failed: ${parsed.error} (${parsed.byteLength} bytes)`);
    return 1;
  }

  const findings = auditHtmlPreviewStatic(parsed.value.html);
  const outDir = opts.outDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "nexus-html-preview-"));
  fs.mkdirSync(outDir, { recursive: true });

  const wrappedByTheme = {};
  const htmlFiles = {};
  for (const theme of opts.themes) {
    const wrapped = buildSandboxedHtmlDocument(parsed.value.html, theme);
    wrappedByTheme[theme] = wrapped;
    const htmlPath = path.join(outDir, `preview-${theme}.html`);
    fs.writeFileSync(htmlPath, wrapped, "utf8");
    htmlFiles[theme] = htmlPath;
  }

  const browserResult = opts.browser
    ? await runBrowserChecks({
        outDir,
        wrappedByTheme,
        themes: opts.themes,
        viewports: opts.viewports,
        initialHeight: parsed.value.height,
      })
    : { status: "skipped", reason: "Disabled via --no-browser.", captures: [] };

  const hasStaticErrors = findings.some((f) => f.severity === "error");
  const hasOverflow = browserResult.captures.some((c) => c.overflowX);
  const hasBlockedRequests = browserResult.captures.some((c) => c.blockedRequests.length > 0);
  const ok = !hasStaticErrors && !hasOverflow && !hasBlockedRequests;

  const report = {
    ok,
    title: parsed.value.title,
    byteLength: parsed.value.byteLength,
    isSvgOnly: parsed.value.isSvgOnly,
    cspIntact: Object.values(wrappedByTheme).every((doc) => doc.includes(`content="${HTML_PREVIEW_CSP}"`)),
    outDir,
    htmlFiles,
    findings,
    browser: browserResult,
  };

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`${ok ? "OK" : "NG"}  ${parsed.value.title} (${parsed.value.byteLength} bytes, ${parsed.value.isSvgOnly ? "SVG" : "HTML"})`);
    console.log(`    CSP intact: ${report.cspIntact ? "yes" : "no"}`);
    console.log(`    Output dir: ${outDir}`);
    for (const [theme, filePath] of Object.entries(htmlFiles)) {
      console.log(`    HTML (${theme}): ${filePath}`);
    }
    if (findings.length === 0) {
      console.log("    Static audit: clean");
    } else {
      for (const f of findings) {
        console.log(`    [${f.severity.toUpperCase()}] ${f.code}: ${f.message}`);
      }
    }
    if (browserResult.status === "ok") {
      console.log(`    Browser (${browserResult.source}):`);
      for (const c of browserResult.captures) {
        const overflowTag = c.overflowX ? `OVERFLOW (${c.scrollWidth}px > ${c.clientWidth}px)` : "ok";
        const netTag = c.blockedRequests.length > 0 ? `, blocked=${c.blockedRequests.length}` : "";
        console.log(`      ${c.theme}/${c.viewport} (${c.width}px): scrollWidth=${c.scrollWidth}px, height=${c.scrollHeight}px, ${overflowTag}${netTag} -> ${c.screenshotPath}`);
      }
    } else {
      console.log(`    Browser: skipped (${browserResult.reason})`);
    }
  }

  return ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
