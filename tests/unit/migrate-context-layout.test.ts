import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { main } from "../../scripts/migrate-context-layout.js";

const cleanup: string[] = [];
const originalContextHome = process.env.NEXUS_CONTEXT_HOME;

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanup.push(dir);
  return dir;
}

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function writeLegacySkill(root: string, relativeDir: string, name: string, extra?: { relativePath: string; content: string }): void {
  writeFile(
    path.join(root, "skills", relativeDir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${name} legacy Skill\n---\n\nInstructions\n`,
  );
  if (extra) {
    writeFile(path.join(root, "skills", relativeDir, extra.relativePath), extra.content);
  }
}

afterEach(() => {
  if (originalContextHome === undefined) {
    delete process.env.NEXUS_CONTEXT_HOME;
  } else {
    process.env.NEXUS_CONTEXT_HOME = originalContextHome;
  }
  for (const root of cleanup.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("migrate-context-layout", () => {
  it("stops when a legacy Skill or Prompt differs from common source", () => {
    const runtimeRoot = makeTempDir("nexus-migrate-runtime-");
    process.env.NEXUS_CONTEXT_HOME = runtimeRoot;
    writeFile(path.join(runtimeRoot, "AGENTS.md"), "legacy combined agents\n");
    writeLegacySkill(runtimeRoot, "claw/browser", "browser", { relativePath: "legacy-private.json", content: "private\n" });
    writeFile(path.join(runtimeRoot, "prompts", "outline.md"), "legacy changed prompt\n");
    writeFile(path.join(runtimeRoot, "user", "prompts", "outline.md"), "user-owned prompt\n");

    expect(main()).toBe(1);
    const conflictPath = path.join(runtimeRoot, "user", "migration-conflicts.json");
    expect(fs.existsSync(conflictPath)).toBe(true);
    const report = JSON.parse(fs.readFileSync(conflictPath, "utf8"));
    expect(report.conflicts.map((item: { kind: string }) => item.kind)).toEqual(expect.arrayContaining(["skill", "prompt"]));
    expect(fs.existsSync(report.archiveRoot)).toBe(true);
    expect(fs.existsSync(path.join(report.archiveRoot, "skills", "claw", "browser", "SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(runtimeRoot, "user", ".context-layout-v1"))).toBe(false);
  });

  it("migrates runtime-only Skills and Prompts when common copies are identical", () => {
    const runtimeRoot = makeTempDir("nexus-migrate-runtime-");
    process.env.NEXUS_CONTEXT_HOME = runtimeRoot;
    writeFile(path.join(runtimeRoot, "AGENTS.md"), "legacy combined agents\n");
    writeLegacySkill(runtimeRoot, "private-only", "private-only");
    writeFile(path.join(runtimeRoot, "prompts", "private-only.md"), "private prompt\n");

    expect(main(["--dry-run"])).toBe(0);
    expect(fs.existsSync(path.join(runtimeRoot, "user", ".context-layout-v1"))).toBe(false);
    expect(main()).toBe(0);
    expect(fs.existsSync(path.join(runtimeRoot, "user", "skills", "private-only", "SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(runtimeRoot, "user", "prompts", "private-only.md"))).toBe(true);
    expect(fs.existsSync(path.join(runtimeRoot, "user", ".context-layout-v1"))).toBe(true);
    expect(fs.existsSync(path.join(runtimeRoot, "user", "promotion-candidates.md"))).toBe(false);
  });

  it("preserves an existing USER.md and is idempotent after writing the migration marker", () => {
    const runtimeRoot = makeTempDir("nexus-migrate-runtime-");
    process.env.NEXUS_CONTEXT_HOME = runtimeRoot;
    writeFile(path.join(runtimeRoot, "AGENTS.md"), "legacy combined agents\n");
    writeFile(path.join(runtimeRoot, "user", "USER.md"), "# User Instructions\n\nkeep me\n");
    writeFile(path.join(runtimeRoot, "user", "promotion-candidates.md"), "Historical notes\n");

    expect(main()).toBe(0);
    expect(main()).toBe(0);
    expect(fs.readFileSync(path.join(runtimeRoot, "user", "USER.md"), "utf8")).toContain("keep me");
    expect(fs.readFileSync(path.join(runtimeRoot, "user", "promotion-candidates.md"), "utf8")).toBe("Historical notes\n");
    expect(fs.readdirSync(path.join(runtimeRoot, "archive")).length).toBe(1);
  });
});
