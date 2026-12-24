import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ProjectContextSync } from "../../src/context/project-context-sync.js";

const cleanupDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function writeFile(filePath: string, body: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, body, "utf8");
}

afterEach(() => {
  for (const dir of cleanupDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("ProjectContextSync", () => {
  it("returns null outside a git repo", () => {
    const tempDir = makeTempDir("project-context-sync-");
    const sync = new ProjectContextSync();

    expect(sync.syncForCwd(tempDir)).toBeNull();
  });

  it("syncs project commands to codex/opencode surfaces without generating project skills", () => {
    const repoDir = makeTempDir("project-context-sync-");
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
    writeFile(path.join(repoDir, ".agents", "commands", "demo.md"), "demo command\n");
    writeFile(path.join(repoDir, ".agents", "skills", "demo", "SKILL.md"), "demo skill\n");

    const sync = new ProjectContextSync();
    const result = sync.syncForCwd(repoDir);

    expect(result?.repoRoot).toBe(repoDir);
    expect(result?.codex.promptsFilesSynced).toBe(1);
    expect(result?.opencode.commandsFilesSynced).toBe(1);
    expect(fs.readFileSync(path.join(repoDir, ".codex", "prompts", "demo.md"), "utf8")).toBe("demo command\n");
    expect(fs.readFileSync(path.join(repoDir, ".opencode", "commands", "demo.md"), "utf8")).toBe("demo command\n");
    expect(fs.existsSync(path.join(repoDir, ".opencode", "skills", "demo", "SKILL.md"))).toBe(false);
    expect(fs.existsSync(path.join(repoDir, ".codex", "skills", "demo", "SKILL.md"))).toBe(false);
  });

  it("prunes stale generated command files", () => {
    const repoDir = makeTempDir("project-context-sync-");
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
    writeFile(path.join(repoDir, ".agents", "commands", "keep.md"), "keep\n");
    writeFile(path.join(repoDir, ".codex", "prompts", "stale.md"), "stale\n");
    writeFile(path.join(repoDir, ".opencode", "commands", "stale.md"), "stale\n");

    const sync = new ProjectContextSync();
    const result = sync.syncForCwd(repoDir);

    expect(result?.codex.promptsFilesDeleted).toBe(1);
    expect(result?.opencode.commandsFilesDeleted).toBe(1);
    expect(fs.existsSync(path.join(repoDir, ".codex", "prompts", "stale.md"))).toBe(false);
    expect(fs.existsSync(path.join(repoDir, ".opencode", "commands", "stale.md"))).toBe(false);
    expect(fs.readFileSync(path.join(repoDir, ".codex", "prompts", "keep.md"), "utf8")).toBe("keep\n");
    expect(fs.readFileSync(path.join(repoDir, ".opencode", "commands", "keep.md"), "utf8")).toBe("keep\n");
  });

  it.each(["../outside.md", "../../outside.md", "/outside.md", "..\\outside.md"])("rejects manifest traversal before publishing: %s", (entry) => {
    const repoDir = makeTempDir("project-context-sync-");
    fs.mkdirSync(path.join(repoDir, ".git"));
    writeFile(path.join(repoDir, ".agents", "commands", "new.md"), "new");
    writeFile(path.join(repoDir, ".codex", "outside.md"), "keep");
    writeFile(path.join(repoDir, ".codex", ".nexus-project-commands-manifest"), entry);

    expect(() => new ProjectContextSync().syncForCwd(repoDir)).toThrow(/manifest path/);
    expect(fs.readFileSync(path.join(repoDir, ".codex", "outside.md"), "utf8")).toBe("keep");
    expect(fs.existsSync(path.join(repoDir, ".codex", "prompts", "new.md"))).toBe(false);
  });

  it.each([".codex", ".codex/prompts", ".codex/prompts/nested", ".opencode", ".opencode/commands"])("rejects a target directory symlink: %s", (relative) => {
    const repoDir = makeTempDir("project-context-sync-");
    const outsideDir = makeTempDir("project-context-outside-");
    fs.mkdirSync(path.join(repoDir, ".git"));
    writeFile(path.join(repoDir, ".agents", "commands", "new.md"), "new");
    writeFile(path.join(outsideDir, "outside.md"), "keep");
    const linkedPath = path.join(repoDir, relative);
    fs.mkdirSync(path.dirname(linkedPath), { recursive: true });
    fs.symlinkSync(outsideDir, linkedPath);

    expect(() => new ProjectContextSync().syncForCwd(repoDir)).toThrow(/symlink/);
    expect(fs.readFileSync(path.join(outsideDir, "outside.md"), "utf8")).toBe("keep");
    expect(fs.existsSync(path.join(outsideDir, "new.md"))).toBe(false);
  });

  it.each([".agents", ".agents/commands", ".agents/commands/nested"])("rejects external source directory symlinks: %s", (relative) => {
    const repoDir = makeTempDir("project-context-sync-");
    const outsideDir = makeTempDir("project-context-outside-");
    fs.mkdirSync(path.join(repoDir, ".git"));
    writeFile(path.join(outsideDir, "private.md"), "private");
    const linkedPath = path.join(repoDir, relative);
    fs.mkdirSync(path.dirname(linkedPath), { recursive: true });
    fs.symlinkSync(outsideDir, linkedPath);

    expect(() => new ProjectContextSync().syncForCwd(repoDir)).toThrow(/symlink/);
    expect(fs.existsSync(path.join(repoDir, ".codex", "prompts"))).toBe(false);
  });

  it.each(["source", "target", "manifest"])("rejects file symlinks in the %s", (kind) => {
    const repoDir = makeTempDir("project-context-sync-");
    const outsideDir = makeTempDir("project-context-outside-");
    fs.mkdirSync(path.join(repoDir, ".git"));
    writeFile(path.join(outsideDir, "private.md"), "private");
    const relative = kind === "source" ? ".agents/commands/secret.md"
      : kind === "target" ? ".codex/prompts/secret.md" : ".codex/.nexus-project-commands-manifest";
    const linkedPath = path.join(repoDir, relative);
    fs.mkdirSync(path.dirname(linkedPath), { recursive: true });
    fs.symlinkSync(path.join(outsideDir, "private.md"), linkedPath);

    expect(() => new ProjectContextSync().syncForCwd(repoDir)).toThrow(/symlink/);
    expect(fs.readFileSync(path.join(outsideDir, "private.md"), "utf8")).toBe("private");
  });
});
