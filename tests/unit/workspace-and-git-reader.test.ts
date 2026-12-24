import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildRegisteredProjectRoots,
  listDirectory,
  readDownload,
  readRootFileBytes,
  readTextRange,
  searchFiles,
  WorkspaceReadError
} from "../../src/projects/workspace-reader.js";
import { getGitDiff, getGitStatus, listRecentCommits } from "../../src/projects/git-reader.js";

function git(cwd: string, args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

function initRepo(repoDir: string): void {
  git(repoDir, ["init", "-q"]);
  git(repoDir, ["config", "user.email", "test@example.com"]);
  git(repoDir, ["config", "user.name", "Test User"]);
  git(repoDir, ["config", "commit.gpgsign", "false"]);
}

function makeBase(): string {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ws-")));
  tempDirs.push(base);
  return base;
}

const tempDirs: string[] = [];

function createTempRepo(): { repoDir: string; outsideFile: string } {
  const base = makeBase();
  const repoDir = path.join(base, "repo");
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "src", "app.ts"), "export const a = 1;\nexport const b = 2;\nexport const c = 3;\n");
  fs.writeFileSync(path.join(repoDir, ".env"), "SECRET_KEY=super-secret-value\n");
  fs.writeFileSync(path.join(repoDir, "env.sample"), "SECRET_KEY=\n");
  fs.writeFileSync(path.join(repoDir, "private.pem"), "mock-pem-key-content\n");

  const outsideFile = path.join(base, "outside.txt");
  fs.writeFileSync(outsideFile, "OUTSIDE_SECRET");
  fs.symlinkSync(outsideFile, path.join(repoDir, "escape-link.txt"));

  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
  execFileSync("git", ["add", "src/app.ts", "env.sample"], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

  // Modify tracked file and create untracked file
  fs.writeFileSync(path.join(repoDir, "src", "app.ts"), "export const a = 1;\nexport const b = 20;\nexport const c = 3;\nexport const d = 4;\n");
  fs.writeFileSync(path.join(repoDir, "src", "new-file.ts"), "export const hello = 'world';\n");

  return { repoDir, outsideFile };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("WorkspaceReader & GitReader security boundaries", () => {
  it("lists ordinary and sensitive entries while requiring explicit sensitive reads", () => {
    const { repoDir } = createTempRepo();
    const roots = buildRegisteredProjectRoots({ primaryRoot: repoDir, secondaryRoots: [] });

    const listing = listDirectory({ roots, rootId: "primary" });
    const names = listing.entries.map((e) => e.name);
    expect(names).toContain("src");
    expect(names).toContain("env.sample");
    expect(listing.entries).toContainEqual(expect.objectContaining({ name: ".env", sensitivity: "sensitive" }));
    expect(names).not.toContain(".git");
    expect(listing.entries).toContainEqual(expect.objectContaining({ name: "private.pem", sensitivity: "sensitive" }));
    expect(names).not.toContain("escape-link.txt");

    const range = readTextRange({ roots, rootId: "primary", relPath: "src/app.ts", startLine: 2, endLine: 3 });
    expect(range.lines).toEqual(["export const b = 20;", "export const c = 3;"]);
    expect(range.hasMore).toBe(true);
    expect(range.revision.length).toBe(16);

    fs.appendFileSync(path.join(repoDir, "src", "app.ts"), "export const changed = true;\n");
    expect(() =>
      readTextRange({
        roots,
        rootId: "primary",
        relPath: "src/app.ts",
        startLine: 4,
        endLine: 5,
        expectedRevision: range.revision
      })
    ).toThrowError(/file changed while loading/);

    const foundName = searchFiles({ roots, rootId: "primary", query: "app.ts", mode: "name" });
    expect(foundName.matches.map((m) => m.path)).toEqual(["src/app.ts"]);

    const foundContent = searchFiles({ roots, rootId: "primary", query: "hello", mode: "content" });
    expect(foundContent.matches[0]).toMatchObject({ path: "src/new-file.ts", lineNumber: 1 });

    // Security rejections
    expect(() => readTextRange({ roots, rootId: "primary", relPath: "../outside.txt" })).toThrow(WorkspaceReadError);
    expect(() => readTextRange({ roots, rootId: "primary", relPath: "/etc/passwd" })).toThrow(WorkspaceReadError);
    expect(() => readTextRange({ roots, rootId: "primary", relPath: "escape-link.txt" })).toThrow(WorkspaceReadError);
    expect(() => readTextRange({ roots, rootId: "primary", relPath: ".env" })).toThrow(WorkspaceReadError);
    expect(() => readTextRange({ roots, rootId: "primary", relPath: ".git/HEAD" })).toThrow(WorkspaceReadError);
    expect(() => readTextRange({ roots, rootId: "primary", relPath: "private.pem" })).toThrow(WorkspaceReadError);
    expect(() => readTextRange({ roots, relPath: ".env", sensitiveAccess: "prompt" }))
      .toThrow(expect.objectContaining({ code: "sensitive_reveal_required" }));
    expect(readTextRange({ roots, relPath: ".env", sensitiveAccess: "reveal" }).lines[0]).toBe("SECRET_KEY=super-secret-value");
    expect(() => readRootFileBytes(repoDir, ".env", 512)).toThrow(WorkspaceReadError);
    expect(() => readDownload({ roots, relPath: ".env" })).toThrow(WorkspaceReadError);
    expect(readDownload({ roots, relPath: ".env", sensitiveAccess: "reveal" })).toMatchObject({ sensitive: true });
    const tooLarge = path.join(repoDir, ".env.oversize");
    fs.closeSync(fs.openSync(tooLarge, "w"));
    fs.truncateSync(tooLarge, 5 * 1024 * 1024 + 1);
    expect(() => readTextRange({ roots, relPath: ".env.oversize", sensitiveAccess: "reveal" }))
      .toThrow(expect.objectContaining({ code: "file_too_large" }));

    const dl = readDownload({ roots, rootId: "primary", relPath: "env.sample" });
    expect(dl.buffer.toString("utf8")).toContain("SECRET_KEY=");
  });

  it("expands hidden entries without adding them, Git-ignored or sensitive files to either search mode", () => {
    const { repoDir } = createTempRepo();
    fs.writeFileSync(path.join(repoDir, ".gitignore"), "generated/*.tmp\n");
    const ordinary = ["generated/output.tmp", "generated/summary.txt", "generated/build", "notes.txt", ".env.example", ".env.local.example"];
    const hiddenDirs = ["node_modules", "dist", "build", ".next", ".expo", ".cache", ".git"];
    for (const rel of [...ordinary, ...hiddenDirs.map((dir) => `${dir}/fixture.txt`), "credentials/fixture.txt", ".env.example.pem"]) {
      const fullPath = path.join(repoDir, rel);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, "fixture-marker");
    }
    const roots = buildRegisteredProjectRoots({ primaryRoot: repoDir, secondaryRoots: [] });
    const names = listDirectory({ roots }).entries.map((e) => e.name);
    for (const dir of hiddenDirs) {
      expect(names).not.toContain(dir);
      expect(() => listDirectory({ roots, relPath: dir })).toThrow(WorkspaceReadError);
      expect(listDirectory({ roots, relPath: dir, includeHidden: true }).entries.map((e) => e.name)).toContain("fixture.txt");
    }
    expect(listDirectory({ roots, includeHidden: true }).entries.map((e) => e.name)).toEqual(expect.arrayContaining(hiddenDirs));
    expect(listDirectory({ roots, relPath: "generated" }).entries.map((e) => e.name)).toEqual(["build", "output.tmp", "summary.txt"]);
    expect(readTextRange({ roots, relPath: "generated/output.tmp" }).lines).toEqual(["fixture-marker"]);
    expect(listDirectory({ roots }).entries).toContainEqual(expect.objectContaining({ name: ".env.example", sensitivity: "ordinary" }));
    expect(searchFiles({ roots, mode: "name", query: "fixture.txt" }).matches).toEqual([]);
    expect(searchFiles({ roots, mode: "name", query: "output.tmp" }).matches).toEqual([]);
    expect(searchFiles({ roots, mode: "content", query: "fixture-marker" }).matches.map((m) => m.path).sort())
      .toEqual([".env.example", ".env.local.example", "generated/build", "generated/summary.txt", "notes.txt"]);
  });

  it("keeps explicit reveal inside registered roots and rejects links and special files", () => {
    const { repoDir, outsideFile } = createTempRepo();
    fs.symlinkSync(path.dirname(outsideFile), path.join(repoDir, "escape-dir"));
    fs.symlinkSync(path.join(repoDir, ".env"), path.join(repoDir, "inside-link"));
    execFileSync("mkfifo", [path.join(repoDir, ".env.pipe")]);
    const roots = buildRegisteredProjectRoots({ primaryRoot: repoDir, secondaryRoots: [] });
    for (const relPath of ["../outside.txt", outsideFile, "escape-link.txt", "escape-dir/outside.txt", "inside-link", ".env.pipe"]) {
      expect(() => readTextRange({ roots, relPath, sensitiveAccess: "reveal" })).toThrow(WorkspaceReadError);
      expect(() => readDownload({ roots, relPath, sensitiveAccess: "reveal" })).toThrow(WorkspaceReadError);
    }
    fs.renameSync(repoDir, `${repoDir}-moved`);
    fs.symlinkSync(path.dirname(outsideFile), repoDir);
    expect(buildRegisteredProjectRoots({ primaryRoot: repoDir, secondaryRoots: [] })).toEqual([]);
    expect(() => readTextRange({ roots, relPath: "outside.txt", sensitiveAccess: "reveal" })).toThrow(WorkspaceReadError);
  });

  it("reads git status and parsed unified diff hunks while filtering sensitive files", async () => {
    const { repoDir } = createTempRepo();
    const status = await getGitStatus(repoDir);
    expect(status.isGitRepo).toBe(true);
    expect(status.headSha).toMatch(/^[0-9a-f]{7}$/);
    const paths = status.files.map((f) => f.path);
    expect(paths).toContain("src/app.ts");
    expect(paths).toContain("src/new-file.ts");
    expect(paths).not.toContain(".env");
    expect(paths).not.toContain("private.pem");

    const diff = await getGitDiff(repoDir, { comparison: "working", path: "src/app.ts" });
    expect(diff.files).toHaveLength(1);
    const file = diff.files[0]!;
    expect(file.additions).toBe(2);
    expect(file.deletions).toBe(1);
    expect(file.hunks.length).toBeGreaterThan(0);
    expect(file.hunks[0]!.lines.some((l) => l.type === "del" && l.content.includes("b = 2;"))).toBe(true);
    expect(file.hunks[0]!.lines.some((l) => l.type === "add" && l.content.includes("b = 20;"))).toBe(true);

    // Sensitive path blocked in diff too
    await expect(getGitDiff(repoDir, { comparison: "working", path: ".env" })).rejects.toThrow(WorkspaceReadError);

    // Untracked file preview through the safe reader
    const untracked = await getGitDiff(repoDir, { comparison: "working", path: "src/new-file.ts" });
    expect(untracked.files).toHaveLength(1);
    expect(untracked.files[0]).toMatchObject({ path: "src/new-file.ts", status: "A", additions: 1 });

    // Whole working diff never includes sensitive or symlinked untracked files
    const whole = await getGitDiff(repoDir, { comparison: "working" });
    const wholePaths = whole.files.map((f) => f.path);
    expect(wholePaths).toContain("src/app.ts");
    expect(wholePaths).toContain("src/new-file.ts");
    expect(wholePaths).not.toContain(".env");
    expect(wholePaths).not.toContain("private.pem");
    expect(wholePaths).not.toContain("escape-link.txt");
    expect(JSON.stringify(whole)).not.toContain("super-secret-value");
  });

  it("scopes git status and diff to a subdirectory root", async () => {
    const base = makeBase();
    const repoDir = path.join(base, "mono");
    fs.mkdirSync(path.join(repoDir, "pkg", "src"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "top.ts"), "export const top = 1;\n");
    fs.writeFileSync(path.join(repoDir, "pkg", "src", "a.ts"), "export const a = 1;\n");
    initRepo(repoDir);
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-q", "-m", "init"]);
    git(repoDir, ["commit", "-q", "--allow-empty", "-m", "root only"]);

    fs.writeFileSync(path.join(repoDir, "top.ts"), "export const top = 2;\n");
    fs.writeFileSync(path.join(repoDir, "outside-new.ts"), "export const outside = true;\n");
    fs.writeFileSync(path.join(repoDir, "pkg", "src", "a.ts"), "export const a = 2;\n");
    fs.writeFileSync(path.join(repoDir, "pkg", "src", "b.ts"), "export const b = 1;\n");

    const pkgRoot = path.join(repoDir, "pkg");
    const status = await getGitStatus(pkgRoot);
    expect(status.isGitRepo).toBe(true);
    expect(status.files.map((f) => f.path).sort()).toEqual(["src/a.ts", "src/b.ts"]);
    const aEntry = status.files.find((f) => f.path === "src/a.ts")!;
    expect(aEntry).toMatchObject({ additions: 1, deletions: 1 });

    const alias = path.join(base, "alias");
    fs.symlinkSync(pkgRoot, alias);
    const diff = await getGitDiff(alias, { comparison: "working" });
    const diffPaths = diff.files.map((f) => f.path).sort();
    expect(diffPaths).toEqual(["src/a.ts", "src/b.ts"]);
    expect(JSON.stringify(diff)).not.toContain("top = 2");
    expect(JSON.stringify(diff)).not.toContain("outside");

    const commits = await listRecentCommits(pkgRoot, 10);
    // The empty root-level commit does not touch pkg/ and is excluded by `-- .`.
    expect(commits.map((c) => c.subject)).toEqual(["init"]);
  });

  it("hides renames whose source or destination is sensitive", async () => {
    const base = makeBase();
    const repoDir = path.join(base, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    fs.writeFileSync(path.join(repoDir, ".env"), "SECRET_KEY=rename-secret-value\nOTHER=1\nMORE=2\n");
    fs.writeFileSync(path.join(repoDir, "readme.md"), "# hi\n");
    initRepo(repoDir);
    git(repoDir, ["add", "-f", ".env", "readme.md"]);
    git(repoDir, ["commit", "-q", "-m", "init"]);
    git(repoDir, ["mv", ".env", "config.txt"]);

    const status = await getGitStatus(repoDir);
    const paths = status.files.map((f) => f.path);
    expect(paths).not.toContain("config.txt");
    expect(paths).not.toContain(".env");
    expect(status.files.some((f) => f.oldPath === ".env")).toBe(false);

    for (const comparison of ["working", "staged"] as const) {
      const diff = await getGitDiff(repoDir, { comparison });
      expect(diff.files.map((f) => f.path)).not.toContain("config.txt");
      expect(JSON.stringify(diff)).not.toContain("rename-secret-value");
    }
    const explicit = await getGitDiff(repoDir, { comparison: "staged", path: "config.txt" });
    expect(explicit.files).toEqual([]);
  });

  it("working diff compares against HEAD so staged and unstaged edits are both visible", async () => {
    const base = makeBase();
    const repoDir = path.join(base, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    fs.writeFileSync(path.join(repoDir, "staged.ts"), "export const s = 1;\n");
    fs.writeFileSync(path.join(repoDir, "unstaged.ts"), "export const u = 1;\n");
    initRepo(repoDir);
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-q", "-m", "first commit"]);
    fs.writeFileSync(path.join(repoDir, "staged.ts"), "export const s = 2;\n");
    git(repoDir, ["add", "staged.ts"]);
    fs.writeFileSync(path.join(repoDir, "unstaged.ts"), "export const u = 2;\n");

    const working = await getGitDiff(repoDir, { comparison: "working" });
    expect(working.files.map((f) => f.path).sort()).toEqual(["staged.ts", "unstaged.ts"]);
    const staged = await getGitDiff(repoDir, { comparison: "staged" });
    expect(staged.files.map((f) => f.path)).toEqual(["staged.ts"]);

    const commits = await listRecentCommits(repoDir);
    expect(commits).toHaveLength(1);
    expect(commits[0]).toMatchObject({ subject: "first commit" });
    expect(commits[0]!.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(commits[0]!.sha.startsWith(commits[0]!.shortSha)).toBe(true);
    expect(Number.isNaN(Date.parse(commits[0]!.authoredAt))).toBe(false);
  });

  it("pages large diffs by line and rejects pages from a different revision", async () => {
    const base = makeBase();
    const repoDir = path.join(base, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    fs.writeFileSync(path.join(repoDir, "large.ts"), Array.from({ length: 800 }, (_, i) => `export const v${i} = ${i};`).join("\n") + "\n");
    initRepo(repoDir);
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-q", "-m", "large base"]);
    fs.writeFileSync(path.join(repoDir, "large.ts"), Array.from({ length: 800 }, (_, i) => `export const v${i} = ${i + 1};`).join("\n") + "\n");

    const first = await getGitDiff(repoDir, { comparison: "working", path: "large.ts", lineOffset: 0, lineLimit: 250 });
    expect(first).toMatchObject({ lineOffset: 0, lineCount: 250, hasMore: true });
    expect(first.totalLines).toBeGreaterThan(1_000);
    const second = await getGitDiff(repoDir, {
      comparison: "working",
      path: "large.ts",
      lineOffset: first.lineCount,
      lineLimit: 250,
      expectedRevision: first.revision
    });
    expect(second).toMatchObject({ lineOffset: 250, lineCount: 250, revision: first.revision });

    fs.appendFileSync(path.join(repoDir, "large.ts"), "export const later = true;\n");
    await expect(getGitDiff(repoDir, {
      comparison: "working",
      path: "large.ts",
      lineOffset: 500,
      lineLimit: 250,
      expectedRevision: first.revision
    })).rejects.toThrowError(/diff changed while loading/);
  });

  it("falls back to index-vs-worktree diff and empty commit list before the first commit", async () => {
    const base = makeBase();
    const repoDir = path.join(base, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    fs.writeFileSync(path.join(repoDir, "a.ts"), "export const a = 1;\n");
    initRepo(repoDir);
    git(repoDir, ["add", "a.ts"]);
    fs.writeFileSync(path.join(repoDir, "a.ts"), "export const a = 2;\n");

    const working = await getGitDiff(repoDir, { comparison: "working" });
    expect(working.baseSha).toBeNull();
    expect(working.files.map((f) => f.path)).toEqual(["a.ts"]);
    expect(await listRecentCommits(repoDir)).toEqual([]);
  });

  it("excludes .gitignore-matched paths from search", () => {
    const base = makeBase();
    const root = path.join(base, "proj");
    fs.mkdirSync(path.join(root, "generated", "deep"), { recursive: true });
    fs.mkdirSync(path.join(root, "src", "out"), { recursive: true });
    fs.writeFileSync(path.join(root, ".gitignore"), "# comment\n/generated/\n*.log\nsrc/out\n!keep.log\n");
    fs.writeFileSync(path.join(root, "generated", "deep", "needle.txt"), "needle here\n");
    fs.writeFileSync(path.join(root, "debug.log"), "needle in log\n");
    fs.writeFileSync(path.join(root, "keep.log"), "needle kept?\n");
    fs.writeFileSync(path.join(root, "src", "out", "needle.js"), "needle built\n");
    fs.writeFileSync(path.join(root, "src", "needle.ts"), "export const needle = 1;\n");

    const roots = buildRegisteredProjectRoots({ primaryRoot: root, secondaryRoots: [] });
    const byContent = searchFiles({ roots, rootId: "primary", query: "needle", mode: "content" });
    expect(byContent.matches.map((m) => m.path)).toEqual(["src/needle.ts"]);
    const byName = searchFiles({ roots, rootId: "primary", query: "needle", mode: "name" });
    expect(byName.matches.map((m) => m.path)).toEqual(["src/needle.ts"]);
    expect(byName.truncated).toBe(false);
  });

  it("respects nested .gitignore files in subdirectories during search", () => {
    const base = makeBase();
    const root = path.join(base, "proj");
    fs.mkdirSync(path.join(root, "packages", "web", "cache"), { recursive: true });
    fs.writeFileSync(path.join(root, "packages", "web", ".gitignore"), "cache/\n*.tmp\n");
    fs.writeFileSync(path.join(root, "packages", "web", "cache", "needle.txt"), "needle in cache\n");
    fs.writeFileSync(path.join(root, "packages", "web", "scratch.tmp"), "needle in tmp\n");
    fs.writeFileSync(path.join(root, "packages", "web", "index.ts"), "export const needle = true;\n");
    fs.writeFileSync(path.join(root, "root.tmp"), "needle at root is not ignored by nested gitignore\n");

    const roots = buildRegisteredProjectRoots({ primaryRoot: root, secondaryRoots: [] });
    const result = searchFiles({ roots, rootId: "primary", query: "needle", mode: "content" });
    expect(result.matches.map((m) => m.path).sort()).toEqual(["packages/web/index.ts", "root.tmp"]);
  });
});
