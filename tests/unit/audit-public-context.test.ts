import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { auditPublicContext, auditPublicTrackedSource } from "../../scripts/audit-public-context.js";

const cleanup: string[] = [];

function tempRepo(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-public-context-"));
  cleanup.push(root);
  fs.mkdirSync(path.join(root, "global", "skills"), { recursive: true });
  fs.mkdirSync(path.join(root, "global", "prompts"), { recursive: true });
  fs.writeFileSync(path.join(root, "global", "AGENTS.md"), "common\n", "utf8");
  return root;
}

afterEach(() => {
  for (const root of cleanup.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("audit-public-context", () => {

  it("rejects private state directories and hard-coded user home paths", () => {
    const root = tempRepo();
    fs.mkdirSync(path.join(root, "global", "wiki"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "global", "skills", "bad.md"),
      "run /Users/example/.nexus/tool\n",
      "utf8",
    );
    const failures = auditPublicContext(root);
    expect(failures.some((failure) => failure.includes("private Context path"))).toBe(true);
    expect(failures.some((failure) => failure.includes("absolute user home path"))).toBe(true);
  });

  it("rejects credential files and external assets tracked by Git without disclosing values", () => {
    const root = tempRepo();
    fs.writeFileSync(path.join(root, "LICENSE"), "Test license\n");
    fs.writeFileSync(path.join(root, "src.ts"), "const token = '" + "sk-proj-" + "abcdefghijklmnop123456" + "';\n");
    fs.writeFileSync(path.join(root, ".env.secret"), "local configuration\n");
    const asset = path.join(root, "global", "skills", "sample", "cover.png");
    fs.mkdirSync(path.dirname(asset), { recursive: true });
    fs.writeFileSync(asset, "binary asset");
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["add", "-f", "--", "src.ts", ".env.secret", "global/skills/sample/cover.png"], { cwd: root });
    const failures = auditPublicTrackedSource(root);
    expect(failures).toEqual(expect.arrayContaining([
      expect.stringContaining("credential-like token: src.ts"),
      expect.stringContaining("local configuration or credential tracked: .env.secret"),
      expect.stringContaining("external binary asset tracked: global/skills/sample/cover.png"),
    ]));
    expect(failures.join(" ")).not.toContain("abcdefghijklmnop");
  });

  it("rejects base64 font files hidden inside tracked CSS or HTML", () => {
    const root = tempRepo();
    fs.writeFileSync(path.join(root, "LICENSE"), "Test license\n");
    const embedded = "data:font/woff2;base64," + "A".repeat(256);
    fs.writeFileSync(path.join(root, "fonts.css"), `@font-face { src: url(${embedded}); }`);
    fs.writeFileSync(path.join(root, "sample.html"), `<style>@font-face { src: url(${embedded}); }</style>`);
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["add", "--", "fonts.css", "sample.html"], { cwd: root });
    expect(auditPublicTrackedSource(root)).toEqual(expect.arrayContaining([
      "embedded font binary in source: fonts.css",
      "embedded font binary in source: sample.html",
    ]));
  });

  it("rejects host-specific Tailscale domains in a tracked fixture", () => {
    const root = tempRepo();
    fs.writeFileSync(path.join(root, "LICENSE"), "Test license\n");
    fs.writeFileSync(path.join(root, "host.ts"), 'const host = "my-mac' + '.tailABC123' + '.ts.net";\n');
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["add", "--", "host.ts"], { cwd: root });
    expect(auditPublicTrackedSource(root)).toContain(
      "host-specific Tailscale DNS name: host.ts"
    );
  });

  it("rejects tracked symlinks that could expose private external files", () => {
    const root = tempRepo();
    fs.writeFileSync(path.join(root, "LICENSE"), "Test license\n");
    fs.writeFileSync(path.join(root, "public.txt"), "fixture\n");
    fs.symlinkSync("public.txt", path.join(root, "external-link"));
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["add", "--", "external-link"], { cwd: root });
    expect(auditPublicTrackedSource(root)).toContain(
      "symlink tracked in public repository: external-link"
    );
  });

  it("rejects obsolete mirror commands, private host topology arrows, and .env files in global", () => {
    const root = tempRepo();
    fs.writeFileSync(
      path.join(root, "global", "prompts", "bad.md"),
      "run sync-global against Mini -> Air\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(root, "global", "skills", "leak.env"),
      "KEY=value\n",
      "utf8",
    );
    const failures = auditPublicContext(root);
    expect(failures.some((failure) => failure.includes("obsolete bidirectional context command"))).toBe(true);
    expect(failures.some((failure) => failure.includes("private multi-host topology"))).toBe(true);
    expect(failures.some((failure) => failure.includes("local env file exists in common source"))).toBe(true);
  });

  it("allows clean vector SVGs while rejecting embedded raster data inside SVG", () => {
    const root = tempRepo();
    fs.writeFileSync(path.join(root, "LICENSE"), "Test license\n");
    const cleanSvg = path.join(root, "global", "skills", "frames", "assets", "frame.svg");
    const rasterSvg = path.join(root, "global", "skills", "frames", "assets", "bad.svg");
    fs.mkdirSync(path.dirname(cleanSvg), { recursive: true });
    fs.writeFileSync(cleanSvg, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>\n');
    fs.writeFileSync(rasterSvg, `<svg><image href="data:image/png;base64,${"A".repeat(256)}"/></svg>\n`);
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["add", "--", "global/skills/frames/assets/frame.svg", "global/skills/frames/assets/bad.svg"], { cwd: root });
    const failures = auditPublicTrackedSource(root);
    expect(failures).toContain("embedded raster binary in SVG: global/skills/frames/assets/bad.svg");
    expect(failures.some((failure) => failure.includes("frame.svg"))).toBe(false);
  });
});
