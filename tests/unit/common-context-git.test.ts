import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  DirtyCommonContextError,
  assertCommonContextGitClean,
  inspectCommonContextGitState,
} from "../../src/context/common-context-git.js";
import { SharedContextSync } from "../../src/context/shared-context-sync.js";

const cleanupDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function initContextRepo(): { repoRoot: string; commonRoot: string } {
  const repoRoot = makeTempDir("common-context-git-");
  const commonRoot = path.join(repoRoot, "global");
  writeFile(path.join(commonRoot, "AGENTS.md"), "common\n");
  writeFile(path.join(commonRoot, "skills", ".keep"), "\n");
  writeFile(path.join(commonRoot, "prompts", ".keep"), "\n");
  execFileSync("git", ["init"], { cwd: repoRoot });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repoRoot });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoRoot });
  execFileSync("git", ["add", "."], { cwd: repoRoot });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoRoot });
  return { repoRoot, commonRoot };
}

afterEach(() => {
  delete process.env.NEXUS_ALLOW_DIRTY_COMMON_CONTEXT;
  for (const dir of cleanupDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("common Context Git guard", () => {
  it("detects dirty common source and rejects production publication", () => {
    const { commonRoot } = initContextRepo();
    expect(inspectCommonContextGitState(commonRoot)).toMatchObject({ checked: true, dirtyEntries: [] });

    fs.appendFileSync(path.join(commonRoot, "AGENTS.md"), "dirty\n", "utf8");
    const state = inspectCommonContextGitState(commonRoot);
    expect(state.dirtyEntries).toEqual(expect.arrayContaining([expect.stringContaining("global/AGENTS.md")]));
    expect(() => assertCommonContextGitClean(commonRoot)).toThrow(DirtyCommonContextError);

    const nexusContextHome = makeTempDir("common-context-runtime-");
    const codexHome = makeTempDir("common-context-codex-");
    writeFile(path.join(nexusContextHome, "user", "USER.md"), "# User Instructions\n");
    const sync = new SharedContextSync({
      commonContextRoot: commonRoot,
      nexusContextHome,
      codexHome,
      enforceCleanCommon: true,
    });
    expect(() => sync.sync()).toThrow(/uncommitted changes/);
    expect(fs.existsSync(path.join(codexHome, "AGENTS.md"))).toBe(false);
  });

  it("allows an explicit test-only override", () => {
    const { commonRoot } = initContextRepo();
    fs.appendFileSync(path.join(commonRoot, "AGENTS.md"), "dirty\n", "utf8");
    process.env.NEXUS_ALLOW_DIRTY_COMMON_CONTEXT = "1";
    expect(() => assertCommonContextGitClean(commonRoot)).not.toThrow();
  });

  it("excludes gitignored files under common skills during publication", () => {
    const { repoRoot, commonRoot } = initContextRepo();
    writeFile(path.join(repoRoot, ".gitignore"), "/global/skills/demo/ignored.env\n");
    writeFile(
      path.join(commonRoot, "skills", "demo", "SKILL.md"),
      "---\nname: demo\ndescription: Demo skill.\n---\n\n# demo\n",
    );
    execFileSync("git", ["add", ".gitignore", "global/skills/demo/SKILL.md"], { cwd: repoRoot });
    execFileSync("git", ["commit", "-m", "add demo skill"], { cwd: repoRoot });

    // Create a gitignored file inside the common skill tree; git status stays clean,
    // and composer must not leak it into generated backend surfaces.
    writeFile(path.join(commonRoot, "skills", "demo", "ignored.env"), "LOCAL_ONLY=1\n");
    expect(inspectCommonContextGitState(commonRoot)).toMatchObject({ checked: true, dirtyEntries: [] });

    const nexusContextHome = makeTempDir("common-context-runtime-");
    const codexHome = makeTempDir("common-context-codex-");
    writeFile(path.join(nexusContextHome, "user", "USER.md"), "# User Instructions\n");
    const sync = new SharedContextSync({
      commonContextRoot: commonRoot,
      nexusContextHome,
      codexHome,
      enforceCleanCommon: true,
    });
    sync.sync();
    expect(fs.existsSync(path.join(codexHome, "skills", "demo", "SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(codexHome, "skills", "demo", "ignored.env"))).toBe(false);
  });
});
