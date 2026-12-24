import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import {
  bufferLooksBinary,
  isSensitiveRelativePath,
  isWithinRoot,
  normalizeSafeRelPath,
  readRootFileBytes,
  WorkspaceReadError
} from "./workspace-reader.js";

const execFileAsync = promisify(execFile);

export type GitFileStatusCode = "A" | "M" | "D" | "R" | "?" | "BIN";

export interface GitStatusFile {
  path: string;
  status: GitFileStatusCode;
  staged: boolean;
  unstaged: boolean;
  additions: number;
  deletions: number;
  oldPath?: string;
  isBinary: boolean;
}

export interface GitStatusResponse {
  isGitRepo: boolean;
  branch: string | null;
  headSha: string | null;
  fetchedAt: string;
  files: GitStatusFile[];
}

export interface GitDiffLine {
  type: "context" | "add" | "del";
  content: string;
  oldLine: number | null;
  newLine: number | null;
}

export interface GitDiffHunk {
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: GitDiffLine[];
}

export interface GitDiffFile {
  path: string;
  status: GitFileStatusCode;
  additions: number;
  deletions: number;
  isBinary: boolean;
  hunks: GitDiffHunk[];
}

export interface GitDiffResponse {
  comparison: "working" | "staged" | "commit";
  branch: string | null;
  baseSha: string | null;
  fetchedAt: string;
  path: string | null;
  isBinary: boolean;
  truncated: boolean;
  revision: string;
  lineOffset: number;
  lineCount: number;
  totalLines: number;
  hasMore: boolean;
  files: GitDiffFile[];
}

export interface GitCommitSummary {
  sha: string;
  shortSha: string;
  subject: string;
  authoredAt: string;
}

const SAFE_GIT_FLAGS = ["-c", "core.quotepath=false", "-c", "color.ui=false"];
const MAX_DIFF_BYTES = 512 * 1024;
const MAX_DIFF_PATHSPECS = 300;
const MAX_UNTRACKED_PREVIEW_FILES = 20;
const MAX_UNTRACKED_PREVIEW_BYTES = 256 * 1024;

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", [...SAFE_GIT_FLAGS, ...args], {
    cwd,
    timeout: 10_000,
    maxBuffer: 8 * 1024 * 1024,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0"
    }
  });
  return stdout;
}

/**
 * Git reports paths relative to the repository top-level. A registered root may be a
 * subdirectory, so every git path is converted to a root-relative path (or rejected).
 */
interface GitScope {
  subPrefix: string;
  canonicalRoot: string;
  excludedPaths: readonly string[];
}

async function resolveGitScope(rootPath: string, excludedPaths:readonly string[]=[]): Promise<GitScope | null> {
  let topLevelRaw: string;
  try {
    topLevelRaw = (await runGit(rootPath, ["rev-parse", "--show-toplevel"])).trim();
  } catch {
    return null;
  }
  if (!topLevelRaw) return null;
  const topLevelReal = fs.realpathSync.native(topLevelRaw);
  const rootReal = fs.realpathSync.native(rootPath);
  const rel = path.relative(topLevelReal, rootReal);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
  const subPrefix = rel.split(path.sep).join("/");
  return { subPrefix, canonicalRoot: rootReal, excludedPaths };
}

function toRootRelative(scope: GitScope, repoPath: string): string | null {
  if (!repoPath || repoPath.includes("\0")) return null;
  let rel: string;
  if (scope.subPrefix === "") {
    rel = repoPath;
  } else if (repoPath.startsWith(`${scope.subPrefix}/`)) {
    rel = repoPath.slice(scope.subPrefix.length + 1);
  } else {
    return null;
  }
  if (!rel || rel.startsWith("/") || rel.split("/").some((segment) => segment === ".." || segment === "")) {
    return null;
  }
  if(scope.excludedPaths.some(excluded=>isWithinRoot(excluded,path.resolve(scope.canonicalRoot,rel))))return null;
  return rel;
}

function literalPathspec(rootRelPath: string): string {
  return `:(literal)${rootRelPath}`;
}

async function readHeadInfo(rootPath: string): Promise<{ branch: string | null; headSha: string | null }> {
  let branch: string | null = null;
  let headSha: string | null = null;
  try {
    branch = (await runGit(rootPath, ["rev-parse", "--abbrev-ref", "HEAD"])).trim() || null;
  } catch {
    branch = null;
  }
  try {
    headSha = (await runGit(rootPath, ["rev-parse", "--short=7", "--verify", "HEAD"])).trim() || null;
  } catch {
    headSha = null;
  }
  return { branch, headSha };
}

interface NumstatEntry {
  additions: number;
  deletions: number;
  isBinary: boolean;
}

/** Parses `git diff --numstat -z` output keyed by repo-relative destination path. */
function parseNumstatZ(output: string): Map<string, NumstatEntry> {
  const map = new Map<string, NumstatEntry>();
  const tokens = output.split("\0");
  let i = 0;
  while (i < tokens.length) {
    const head = tokens[i]!;
    i += 1;
    if (!head) continue;
    const parts = head.split("\t");
    if (parts.length < 3) continue;
    const addRaw = parts[0]!;
    const delRaw = parts[1]!;
    let filePath = parts.slice(2).join("\t");
    if (filePath === "") {
      // Rename/copy: `add\tdel\t\0old\0new\0`; key by the destination path.
      filePath = tokens[i + 1] ?? "";
      i += 2;
    }
    if (!filePath) continue;
    const isBinary = addRaw === "-" || delRaw === "-";
    map.set(filePath, {
      additions: isBinary ? 0 : Number.parseInt(addRaw, 10) || 0,
      deletions: isBinary ? 0 : Number.parseInt(delRaw, 10) || 0,
      isBinary
    });
  }
  return map;
}

export async function getGitStatus(rootPath: string, excludedPaths:readonly string[]=[]): Promise<GitStatusResponse> {
  const fetchedAt = new Date().toISOString();
  const scope = await resolveGitScope(rootPath,excludedPaths);
  if (!scope) {
    return { isGitRepo: false, branch: null, headSha: null, fetchedAt, files: [] };
  }
  const { branch, headSha } = await readHeadInfo(rootPath);

  const [porcelain, unstagedNumstatRaw, stagedNumstatRaw] = await Promise.all([
    runGit(rootPath, ["status", "--porcelain=v1", "-z", "-uall", "--", "."]).catch(() => ""),
    runGit(rootPath, ["diff", "--no-ext-diff", "--no-textconv", "--numstat", "-z", "--", "."]).catch(() => ""),
    runGit(rootPath, ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--numstat", "-z", "--", "."]).catch(() => "")
  ]);

  const unstagedStats = parseNumstatZ(unstagedNumstatRaw);
  const stagedStats = parseNumstatZ(stagedNumstatRaw);

  const files: GitStatusFile[] = [];
  const tokens = porcelain.split("\0");
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i]!;
    if (entry.length < 4) continue;
    const x = entry[0]!;
    const y = entry[1]!;
    const repoPath = entry.slice(3);
    let repoOldPath: string | null = null;
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      i += 1;
      repoOldPath = tokens[i] ?? null;
    }

    const filePath = toRootRelative(scope, repoPath);
    if (!filePath || isSensitiveRelativePath(filePath) || isSensitiveRelativePath(repoPath)) continue;
    let oldPath: string | null = null;
    if (repoOldPath) {
      // Any sensitive source (e.g. `.env` renamed to `config.txt`) hides the whole entry.
      if (isSensitiveRelativePath(repoOldPath)) continue;
      oldPath = toRootRelative(scope, repoOldPath);
      if (oldPath && isSensitiveRelativePath(oldPath)) continue;
    }

    const staged = x !== " " && x !== "?";
    const unstaged = y !== " ";
    const stUn = unstagedStats.get(repoPath);
    const stSt = stagedStats.get(repoPath);
    const isBinary = Boolean(stUn?.isBinary || stSt?.isBinary);
    const additions = (stUn?.additions ?? 0) + (stSt?.additions ?? 0);
    const deletions = (stUn?.deletions ?? 0) + (stSt?.deletions ?? 0);

    let status: GitFileStatusCode = "M";
    if (isBinary) status = "BIN";
    else if (x === "?" && y === "?") status = "?";
    else if (x === "R" || y === "R") status = "R";
    else if (x === "A" || y === "A") status = "A";
    else if (x === "D" || y === "D") status = "D";

    files.push({
      path: filePath,
      status,
      staged,
      unstaged,
      additions,
      deletions,
      ...(oldPath ? { oldPath } : {}),
      isBinary
    });
  }

  return { isGitRepo: true, branch, headSha, fetchedAt, files };
}

export function parseUnifiedDiff(rawDiff: string): GitDiffFile[] {
  const files: GitDiffFile[] = [];
  const lines = rawDiff.split(/\r?\n/);
  let current: GitDiffFile | null = null;
  let currentHunk: GitDiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      if (current) files.push(current);
      const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      const filePath = match?.[2] ?? "unknown";
      current = {
        path: filePath,
        status: "M",
        additions: 0,
        deletions: 0,
        isBinary: false,
        hunks: []
      };
      currentHunk = null;
      continue;
    }
    if (!current) continue;

    if (line.startsWith("new file mode ")) {
      current.status = "A";
    } else if (line.startsWith("deleted file mode ")) {
      current.status = "D";
    } else if (line.startsWith("rename to ")) {
      current.status = "R";
      current.path = line.slice("rename to ".length).trim();
    } else if (line.startsWith("Binary files ") || line.startsWith("GIT binary patch")) {
      current.isBinary = true;
      current.status = "BIN";
    } else if (line.startsWith("@@ ")) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(line);
      if (m) {
        oldLine = Number.parseInt(m[1]!, 10);
        const oldLines = m[2] !== undefined ? Number.parseInt(m[2], 10) : 1;
        newLine = Number.parseInt(m[3]!, 10);
        const newLines = m[4] !== undefined ? Number.parseInt(m[4], 10) : 1;
        currentHunk = {
          header: line,
          oldStart: oldLine,
          oldLines,
          newStart: newLine,
          newLines,
          lines: []
        };
        current.hunks.push(currentHunk);
      }
    } else if (currentHunk) {
      if (line.startsWith("+") && !line.startsWith("+++ ")) {
        current.additions += 1;
        currentHunk.lines.push({
          type: "add",
          content: line.slice(1),
          oldLine: null,
          newLine
        });
        newLine += 1;
      } else if (line.startsWith("-") && !line.startsWith("--- ")) {
        current.deletions += 1;
        currentHunk.lines.push({
          type: "del",
          content: line.slice(1),
          oldLine,
          newLine: null
        });
        oldLine += 1;
      } else if (line.startsWith(" ")) {
        currentHunk.lines.push({
          type: "context",
          content: line.slice(1),
          oldLine,
          newLine
        });
        oldLine += 1;
        newLine += 1;
      }
    }
  }
  if (current) files.push(current);
  return files.filter((file) => !isSensitiveRelativePath(file.path));
}

interface ChangedPathEntry {
  path: string;
  oldPath: string | null;
}

/** Parses `--name-status -z` output into repo-relative destination/source path pairs. */
function parseNameStatusZ(output: string): Array<{ path: string; oldPath: string | null }> {
  const entries: Array<{ path: string; oldPath: string | null }> = [];
  const tokens = output.split("\0");
  let i = 0;
  while (i < tokens.length) {
    const status = tokens[i]!;
    i += 1;
    if (!status) continue;
    if (status.startsWith("R") || status.startsWith("C")) {
      const from = tokens[i] ?? "";
      const to = tokens[i + 1] ?? "";
      i += 2;
      if (to) entries.push({ path: to, oldPath: from || null });
    } else {
      const p = tokens[i] ?? "";
      i += 1;
      if (p) entries.push({ path: p, oldPath: null });
    }
  }
  return entries;
}

/**
 * Converts git's repo-relative changed paths into root-relative paths and drops every entry
 * whose destination or rename source is outside the root or matches a sensitive path.
 */
function filterSafeChangedPaths(
  scope: GitScope,
  entries: Array<{ path: string; oldPath: string | null }>
): ChangedPathEntry[] {
  const safe: ChangedPathEntry[] = [];
  for (const entry of entries) {
    if (isSensitiveRelativePath(entry.path)) continue;
    const rel = toRootRelative(scope, entry.path);
    if (!rel || isSensitiveRelativePath(rel)) continue;
    let oldRel: string | null = null;
    if (entry.oldPath) {
      if (isSensitiveRelativePath(entry.oldPath)) continue;
      oldRel = toRootRelative(scope, entry.oldPath);
      if (!oldRel || isSensitiveRelativePath(oldRel)) continue;
    }
    safe.push({ path: rel, oldPath: oldRel });
  }
  return safe;
}

function matchesRequestedPath(entry: ChangedPathEntry, requested: string): boolean {
  const hit = (candidate: string | null) =>
    candidate !== null && (candidate === requested || candidate.startsWith(`${requested}/`));
  return hit(entry.path) || hit(entry.oldPath);
}

/**
 * Builds an all-additions diff for an untracked file through WorkspaceReader's safe read path.
 * Returns `omitted: true` when the file exceeds the remaining preview budget.
 */
function buildUntrackedDiffFile(
  rootPath: string,
  relPath: string,
  maxBytes: number
): { file: GitDiffFile; bytes: number; omitted: boolean } | null {
  let read: { relPath: string; buffer: Buffer; sizeBytes: number };
  try {
    read = readRootFileBytes(rootPath, relPath, maxBytes);
  } catch (error) {
    if (error instanceof WorkspaceReadError && error.code === "file_too_large") {
      return {
        file: { path: relPath, status: "A", additions: 0, deletions: 0, isBinary: false, hunks: [] },
        bytes: 0,
        omitted: true
      };
    }
    return null;
  }
  if (bufferLooksBinary(read.buffer)) {
    return {
      file: { path: read.relPath, status: "BIN", additions: 0, deletions: 0, isBinary: true, hunks: [] },
      bytes: 0,
      omitted: false
    };
  }
  const text = read.buffer.toString("utf8");
  const contentLines = text.length === 0 ? [] : text.replace(/\r?\n$/, "").split(/\r?\n/);
  const lines: GitDiffLine[] = contentLines.map((content, index) => ({
    type: "add" as const,
    content,
    oldLine: null,
    newLine: index + 1
  }));
  const hunks: GitDiffHunk[] =
    lines.length > 0
      ? [
          {
            header: `@@ -0,0 +1,${lines.length} @@`,
            oldStart: 0,
            oldLines: 0,
            newStart: 1,
            newLines: lines.length,
            lines
          }
        ]
      : [];
  return {
    file: { path: read.relPath, status: "A", additions: lines.length, deletions: 0, isBinary: false, hunks },
    bytes: read.sizeBytes,
    omitted: false
  };
}

async function listUntrackedSafePaths(rootPath: string, scope: GitScope, requested: string | null): Promise<string[]> {
  const pathspec = requested ? literalPathspec(requested) : ".";
  const raw = await runGit(rootPath, ["ls-files", "--others", "--exclude-standard", "--full-name", "-z", "--", pathspec]).catch(
    () => ""
  );
  const out: string[] = [];
  for (const repoPath of raw.split("\0")) {
    if (!repoPath || isSensitiveRelativePath(repoPath)) continue;
    const rel = toRootRelative(scope, repoPath);
    if (!rel || isSensitiveRelativePath(rel)) continue;
    out.push(rel);
  }
  return out;
}

export async function getGitDiff(
  rootPath: string,
  input: {
    comparison: "working" | "staged" | "commit";
    commitSha?: string;
    path?: string;
    maxBytes?: number;
    lineOffset?: number;
    lineLimit?: number;
    expectedRevision?: string;
    excludedPaths?: readonly string[];
  }
): Promise<GitDiffResponse> {
  const fetchedAt = new Date().toISOString();
  const safePath = input.path ? normalizeSafeRelPath(input.path) || null : null;
  if (input.comparison === "commit") {
    if (!input.commitSha || !/^[0-9a-f]{4,40}$/i.test(input.commitSha)) {
      throw new WorkspaceReadError("invalid_path", "invalid commitSha");
    }
  }

  const scope = await resolveGitScope(rootPath,input.excludedPaths);
  if (!scope) {
    throw new WorkspaceReadError("not_found", "not a git repository");
  }
  const { branch, headSha } = await readHeadInfo(rootPath);
  const baseSha = input.comparison === "commit" && input.commitSha ? input.commitSha.slice(0, 7) : headSha;

  const diffFlags = ["--no-ext-diff", "--no-textconv", "--no-color", "--unified=3"];
  let baseArgs: string[];
  if (input.comparison === "working") {
    // Compare the working tree against HEAD so staged and unstaged edits are both visible.
    // A repository without commits has no HEAD; fall back to index-vs-worktree.
    baseArgs = headSha ? ["diff", ...diffFlags, "HEAD"] : ["diff", ...diffFlags];
  } else if (input.comparison === "staged") {
    baseArgs = ["diff", "--cached", ...diffFlags];
  } else {
    baseArgs = ["show", "--format=", ...diffFlags, input.commitSha!];
  }

  let nameStatusRaw: string;
  try {
    nameStatusRaw = await runGit(rootPath, [...baseArgs, "--name-status", "-z", "--", "."]);
  } catch {
    throw new WorkspaceReadError("not_found", "diff base or commit not found");
  }
  let changed = filterSafeChangedPaths(scope, parseNameStatusZ(nameStatusRaw));
  if (safePath) {
    changed = changed.filter((entry) => matchesRequestedPath(entry, safePath));
  }

  let truncated = false;
  if (changed.length > MAX_DIFF_PATHSPECS) {
    changed = changed.slice(0, MAX_DIFF_PATHSPECS);
    truncated = true;
  }

  const limit = Math.min(MAX_DIFF_BYTES, input.maxBytes ?? MAX_DIFF_BYTES);
  const files: GitDiffFile[] = [];
  let usedBytes = 0;

  if (changed.length > 0) {
    const pathspecs = new Set<string>();
    for (const entry of changed) {
      pathspecs.add(literalPathspec(entry.path));
      if (entry.oldPath) pathspecs.add(literalPathspec(entry.oldPath));
    }
    const raw = await runGit(rootPath, [...baseArgs, "--", ...pathspecs]);
    const rawBytes = Buffer.byteLength(raw, "utf8");
    if (rawBytes > limit) truncated = true;
    const boundedRaw = rawBytes > limit ? Buffer.from(raw, "utf8").subarray(0, limit).toString("utf8") : raw;
    usedBytes = Math.min(rawBytes, limit);
    const allowed = new Set(changed.map((entry) => entry.path));
    for (const file of parseUnifiedDiff(boundedRaw)) {
      const rel = toRootRelative(scope, file.path);
      if (!rel || !allowed.has(rel) || isSensitiveRelativePath(rel)) continue;
      files.push({ ...file, path: rel });
    }
  }

  if (input.comparison === "working") {
    const untracked = await listUntrackedSafePaths(rootPath, scope, safePath);
    let previewed = 0;
    for (const rel of untracked) {
      if (previewed >= MAX_UNTRACKED_PREVIEW_FILES || usedBytes >= limit) {
        truncated = true;
        break;
      }
      const perFileCap = Math.min(MAX_UNTRACKED_PREVIEW_BYTES, limit - usedBytes);
      const preview = buildUntrackedDiffFile(scope.canonicalRoot, rel, perFileCap);
      if (!preview) continue;
      if (preview.omitted) truncated = true;
      usedBytes += preview.bytes;
      files.push(preview.file);
      previewed += 1;
    }
  }

  const revision = createHash("sha256")
    .update(JSON.stringify({ comparison: input.comparison, baseSha, path: safePath, files }))
    .digest("hex")
    .slice(0, 16);
  if (input.expectedRevision && input.expectedRevision !== revision) {
    throw new WorkspaceReadError("revision_mismatch", "diff changed while loading");
  }
  const totalLines = files.reduce(
    (count, file) => count + file.hunks.reduce((fileCount, hunk) => fileCount + hunk.lines.length, 0),
    0
  );
  const lineOffset = Math.min(totalLines, Math.max(0, Math.trunc(input.lineOffset ?? 0)));
  const requestedLimit =
    input.lineLimit === undefined ? Number.POSITIVE_INFINITY : Math.max(1, Math.trunc(input.lineLimit));
  const lineEnd = Math.min(totalLines, lineOffset + requestedLimit);
  let cursor = 0;
  const pagedFiles: GitDiffFile[] = [];
  for (const file of files) {
    const hunks: GitDiffHunk[] = [];
    for (const hunk of file.hunks) {
      const hunkStart = cursor;
      const hunkEnd = cursor + hunk.lines.length;
      cursor = hunkEnd;
      const from = Math.max(lineOffset, hunkStart);
      const to = Math.min(lineEnd, hunkEnd);
      if (from < to) {
        hunks.push({ ...hunk, lines: hunk.lines.slice(from - hunkStart, to - hunkStart) });
      }
    }
    if (hunks.length > 0 || (totalLines === 0 && lineOffset === 0)) {
      pagedFiles.push({ ...file, hunks });
    }
  }
  const lineCount = Math.max(0, lineEnd - lineOffset);

  return {
    comparison: input.comparison,
    branch,
    baseSha,
    fetchedAt,
    path: safePath,
    isBinary: files.some((f) => f.isBinary),
    truncated,
    revision,
    lineOffset,
    lineCount,
    totalLines,
    hasMore: lineEnd < totalLines,
    files: input.lineLimit === undefined && input.lineOffset === undefined ? files : pagedFiles
  };
}

export async function listRecentCommits(rootPath: string, limit = 20): Promise<GitCommitSummary[]> {
  const boundedLimit = Math.max(1, Math.min(100, Math.trunc(limit)));
  const scope = await resolveGitScope(rootPath);
  if (!scope) return [];
  let raw: string;
  try {
    raw = await runGit(rootPath, ["log", "--format=%H%x1f%h%x1f%s%x1f%aI%x1e", "-n", String(boundedLimit), "--", "."]);
  } catch {
    // Repository without commits.
    return [];
  }
  const commits: GitCommitSummary[] = [];
  for (const record of raw.split("\x1e")) {
    const trimmed = record.replace(/^\s+/, "");
    if (!trimmed) continue;
    const [sha, shortSha, subject, authoredAt] = trimmed.split("\x1f");
    if (!sha || !shortSha || subject === undefined || !authoredAt) continue;
    commits.push({ sha, shortSha, subject, authoredAt: authoredAt.trim() });
  }
  return commits;
}
