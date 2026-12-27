import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { classifyWorkspacePath, isSensitiveRelativePath, isProtectedProjectPath } from "./workspace-path-policy.mjs";
export { isSensitiveRelativePath, isProtectedProjectPath };

export interface RegisteredProjectRoot {
  rootId: string;
  label: string;
  canonicalPath: string;
  access: "read_write" | "read_only";
  isPrimary: boolean;
  denySensitive?: true;
  /** Explicit unassigned directories do not grant access to private host paths. */
  denyPrivatePaths?: true;
  /** Managed packages remain bound to their owning repository as well as their package root. */
  writeAnchor?: string;
  /** Registered read-only roots also apply when reached through an overlapping writable root. */
  readOnlyPaths?: string[];
  /** Nested checkouts have independent root identities, not paths in this root. */
  excludedPaths?: string[];
}

export interface FileEntry {
  name: string;
  path: string;
  kind: "dir" | "file";
  size: number;
  ext: string;
  mtimeMs: number;
  sensitivity: "ordinary" | "sensitive";
}

export interface FileSearchMatch {
  path: string;
  kind?: "file" | "directory";
  lineNumber?: number;
  snippet?: string;
}

export interface TextRangeResult {
  rootId: string;
  path: string;
  revision: string;
  language: string;
  totalLines: number;
  startLine: number;
  endLine: number;
  hasMore: boolean;
  isBinary: boolean;
  sizeBytes: number;
  lines: string[];
}

export class WorkspaceReadError extends Error {
  constructor(
    public readonly code:
      | "root_not_found"
      | "invalid_path"
      | "forbidden_path"
      | "sensitive_reveal_required"
      | "not_found"
      | "not_file"
      | "not_directory"
      | "file_too_large"
      | "symlink_blocked"
      | "revision_mismatch"
      | "root_changed"
      | "destination_exists"
      | "write_unsupported"
      | "not_utf8"
      | "write_uncertain",
    message: string
  ) {
    super(message);
    this.name = "WorkspaceReadError";
  }
}

const MAX_TEXT_READ_BYTES = 5 * 1024 * 1024;
const MAX_CONTENT_SEARCH_FILE_BYTES = 512 * 1024;
const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024;
const MAX_GITIGNORE_BYTES = 256 * 1024;

const SEARCH_MAX_DIRS = 2000;
const SEARCH_MAX_FILES_VISITED = 1500;
const SEARCH_MAX_BYTES_READ = 8 * 1024 * 1024;
const SEARCH_MAX_DURATION_MS = 1500;

export interface GitignoreRule {
  regex: RegExp;
  dirOnly: boolean;
}

function globToRegexSource(glob: string): string {
  let out = "";
  let i = 0;
  while (i < glob.length) {
    const ch = glob[i]!;
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        const atSegmentStart = i === 0 || glob[i - 1] === "/";
        if (atSegmentStart && glob[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 3;
          continue;
        }
        out += ".*";
        i += 2;
        continue;
      }
      out += "[^/]*";
      i += 1;
      continue;
    }
    if (ch === "?") {
      out += "[^/]";
      i += 1;
      continue;
    }
    if (ch === "[") {
      const close = glob.indexOf("]", i + 2);
      if (close > i) {
        let body = glob.slice(i + 1, close);
        if (body.startsWith("!")) body = `^${body.slice(1)}`;
        out += `[${body.replace(/\\/g, "\\\\")}]`;
        i = close + 1;
        continue;
      }
    }
    if (ch === "\\" && i + 1 < glob.length) {
      out += glob[i + 1]!.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
      i += 2;
      continue;
    }
    out += ch.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
    i += 1;
  }
  return out;
}

/**
 * Parses a basic subset of `.gitignore` syntax for search exclusion.
 * Negation (`!pattern`) lines are skipped, so excluded paths stay excluded (never re-included).
 */
export function parseGitignore(content: string, baseRelDir = ""): GitignoreRule[] {
  const rules: GitignoreRule[] = [];
  const normalizedBase = baseRelDir.replace(/^\/+|\/+$/g, "");
  const basePrefix = normalizedBase ? `${normalizedBase.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}/` : "";
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.replace(/(?<!\\)\s+$/, "");
    if (!line || line.startsWith("#") || line.startsWith("!")) continue;
    let pattern = line.startsWith("\\#") || line.startsWith("\\!") ? line.slice(1) : line;
    let dirOnly = false;
    if (pattern.endsWith("/")) {
      dirOnly = true;
      pattern = pattern.replace(/\/+$/, "");
    }
    if (!pattern) continue;
    const anchored = pattern.startsWith("/") || pattern.includes("/");
    pattern = pattern.replace(/^\/+/, "");
    if (!pattern) continue;
    const source = globToRegexSource(pattern);
    try {
      const regex = anchored
        ? new RegExp(`^${basePrefix}${source}$`)
        : new RegExp(`^${basePrefix}(?:.*/)?${source}$`);
      rules.push({ regex, dirOnly });
    } catch {
      // Unsupported or malformed pattern (e.g. reversed character range) is skipped.
      continue;
    }
  }
  return rules;
}

export function isGitignored(rules: GitignoreRule[], relPath: string, isDir: boolean): boolean {
  for (const rule of rules) {
    if (rule.dirOnly && !isDir) continue;
    if (rule.regex.test(relPath)) return true;
  }
  return false;
}

function loadDirectoryGitignore(rootReal: string, absDir: string, relDir: string): GitignoreRule[] {
  const gitignorePath = path.join(absDir, ".gitignore");
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(gitignorePath);
  } catch {
    return [];
  }
  if (!lstat.isFile() || lstat.size > MAX_GITIGNORE_BYTES) return [];
  try {
    const { buffer } = readFileNoFollow(rootReal, gitignorePath, MAX_GITIGNORE_BYTES);
    return parseGitignore(buffer.toString("utf8"), relDir);
  } catch {
    return [];
  }
}

export function computeRootId(canonicalPath: string, isPrimary: boolean): string {
  if (isPrimary) return "primary";
  const hash = createHash("sha256").update(canonicalPath).digest("hex").slice(0, 12);
  return `root_${hash}`;
}

function registeredRootPath(value: string): string | null {
  const absolute = path.resolve(value);
  try {
    return fs.realpathSync.native(absolute) === absolute && fs.lstatSync(absolute).isDirectory() ? absolute : null;
  } catch {
    return null;
  }
}

export function buildRegisteredProjectRoots(input: {
  primaryRoot: string;
  secondaryRoots: Array<{ path: string; access: "read_write" | "read_only" }>;
}): RegisteredProjectRoot[] {
  const roots: RegisteredProjectRoot[] = [];
  const canonical = registeredRootPath(input.primaryRoot);
  if (canonical) {
    roots.push({
      rootId: "primary",
      label: path.basename(canonical) || "primary",
      canonicalPath: canonical,
      access: "read_write",
      isPrimary: true
    });
  }
  for (const sec of input.secondaryRoots) {
    const canonical = registeredRootPath(sec.path);
    if (!canonical || roots.some((r) => r.canonicalPath === canonical)) continue;
    roots.push({
      rootId: computeRootId(canonical, false),
      label: path.basename(canonical) || "root",
      canonicalPath: canonical,
      access: sec.access,
      isPrimary: false
    });
  }
  const readOnlyPaths = input.secondaryRoots.filter(root => root.access === "read_only").map(root => path.resolve(root.path));
  if (readOnlyPaths.length) for (const root of roots) root.readOnlyPaths = readOnlyPaths;
  return roots;
}

export function isProtectedWorkspaceWritePath(relPath: string, isDirectory: boolean): boolean {
  const policy = classifyWorkspacePath(relPath, isDirectory);
  return policy.sensitive || policy.normallyHidden;
}

function normalizeWorkspacePath(rawRelPath: string | undefined): string {
  const raw = rawRelPath ?? "";
  if (raw === "" || raw === ".") return "";
  if (raw.includes("\0") || raw.includes("\\") || path.isAbsolute(raw) || raw.startsWith("/")) {
    throw new WorkspaceReadError("invalid_path", "invalid relative path");
  }
  const parts = raw.split("/");
  const clean: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      throw new WorkspaceReadError("invalid_path", "path traversal rejected");
    }
    clean.push(part);
  }
  return clean.join("/");
}

export function normalizeSafeRelPath(rawRelPath: string | undefined): string {
  const normalized = normalizeWorkspacePath(rawRelPath);
  if (isSensitiveRelativePath(normalized)) {
    throw new WorkspaceReadError("forbidden_path", "access to sensitive path denied");
  }
  return normalized;
}

export function isWithinRoot(canonicalRoot: string, candidate: string): boolean {
  const rel = path.relative(canonicalRoot, candidate);
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

export function isExcludedRootPath(root: RegisteredProjectRoot, relative: string): boolean {
  const absolute=path.resolve(root.canonicalPath,relative);
  if(root.denyPrivatePaths&&(isProtectedProjectPath(absolute.split(path.sep).join("/"))||
      relative.split("/").includes(".worktree")))return true;
  return root.excludedPaths?.some(excluded=>isWithinRoot(excluded,absolute))??false;
}

export function assertRootPath(root: RegisteredProjectRoot, relative: string | undefined): void {
  if(isExcludedRootPath(root,normalizeWorkspacePath(relative))) {
    throw new WorkspaceReadError("forbidden_path","path is outside the authorized file scope");
  }
}

export function resolveWorkspaceEntry(
  canonicalRoot: string,
  relPathRaw: string | undefined
): { relPath: string; fullPath: string; stat: fs.Stats } {
  const relPath = normalizeWorkspacePath(relPathRaw);
  const rootReal = registeredRootPath(canonicalRoot);
  if (!rootReal) throw new WorkspaceReadError("root_not_found", "registered root is unavailable");
  let current = rootReal;
  if (relPath) {
    for (const segment of relPath.split("/")) {
      current = path.join(current, segment);
      let lstat: fs.Stats;
      try {
        lstat = fs.lstatSync(current);
      } catch {
        throw new WorkspaceReadError("not_found", `path not found: ${relPath}`);
      }
      if (lstat.isSymbolicLink()) {
        throw new WorkspaceReadError("symlink_blocked", `symlink traversal blocked: ${relPath}`);
      }
      if (!lstat.isFile() && !lstat.isDirectory()) {
        throw new WorkspaceReadError("forbidden_path", `special file rejected: ${relPath}`);
      }
    }
  }
  const realTarget = fs.realpathSync.native(current);
  if (!isWithinRoot(rootReal, realTarget)) {
    throw new WorkspaceReadError("forbidden_path", "path escapes root");
  }
  if (realTarget !== current) {
    throw new WorkspaceReadError("symlink_blocked", "path changed during resolution");
  }
  const stat = fs.lstatSync(realTarget);
  if (stat.isSymbolicLink()) {
    throw new WorkspaceReadError("symlink_blocked", "symlink blocked");
  }
  return { relPath, fullPath: realTarget, stat };
}

/** A package must satisfy workspace policy at its original location, before rebasing paths. */
export function buildSkillReadRoot(sourceRoot: string, packagePath: string, label: string): RegisteredProjectRoot {
  const { fullPath, relPath, stat } = resolveWorkspaceEntry(sourceRoot, normalizeSafeRelPath(packagePath));
  if (!stat.isDirectory() || classifyWorkspacePath(relPath).normallyHidden ||
      isSensitiveRelativePath(fullPath.split(path.sep).join("/"))) {
    throw new WorkspaceReadError("forbidden_path", "skill package is unavailable");
  }
  return { rootId: "primary", label, canonicalPath: fullPath, access: "read_only", isPrimary: true, denySensitive: true };
}

export function resolveWorkspaceFile(
  canonicalRoot: string,
  requestedPath: string,
  sensitiveAccess: "deny" | "prompt" | "reveal"
) {
  const entry = resolveWorkspaceEntry(canonicalRoot, requestedPath);
  if (!entry.relPath || !entry.stat.isFile()) {
    throw new WorkspaceReadError("not_file", "not a regular file");
  }
  const sensitive = isSensitiveRelativePath(entry.relPath);
  if (sensitive && sensitiveAccess !== "reveal") {
    throw new WorkspaceReadError(sensitiveAccess === "prompt" ? "sensitive_reveal_required" : "forbidden_path",
      "explicit reveal required for sensitive files");
  }
  return { ...entry, sensitive };
}

export function detectLanguage(relPath: string): string {
  const ext = path.extname(relPath).toLowerCase();
  const map: Record<string, string> = {
    ".ts": "typescript",
    ".tsx": "tsx",
    ".js": "javascript",
    ".jsx": "jsx",
    ".mjs": "javascript",
    ".cjs": "javascript",
    ".json": "json",
    ".jsonc": "json",
    ".md": "markdown",
    ".mdx": "markdown",
    ".html": "html",
    ".htm": "html",
    ".css": "css",
    ".scss": "scss",
    ".py": "python",
    ".rb": "ruby",
    ".go": "go",
    ".rs": "rust",
    ".swift": "swift",
    ".kt": "kotlin",
    ".java": "java",
    ".sql": "sql",
    ".sh": "bash",
    ".zsh": "bash",
    ".yaml": "yaml",
    ".yml": "yaml",
    ".toml": "toml",
    ".xml": "xml",
    ".svg": "xml"
  };
  return map[ext] ?? "text";
}

export function detectMimeType(relPath: string, sample?: Buffer): string {
  if (sample && sample.length >= 4) {
    if (sample[0] === 0x89 && sample[1] === 0x50 && sample[2] === 0x4e && sample[3] === 0x47) return "image/png";
    if (sample[0] === 0xff && sample[1] === 0xd8 && sample[2] === 0xff) return "image/jpeg";
    if (sample[0] === 0x47 && sample[1] === 0x49 && sample[2] === 0x46) return "image/gif";
    if (sample[0] === 0x25 && sample[1] === 0x50 && sample[2] === 0x44 && sample[3] === 0x46) return "application/pdf";
  }
  const ext = path.extname(relPath).toLowerCase();
  const map: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".heic": "image/heic",
    ".heif": "image/heif",
    ".svg": "image/svg+xml",
    ".pdf": "application/pdf",
    ".mp4": "video/mp4",
    ".mov": "video/quicktime",
    ".webm": "video/webm",
    ".mp3": "audio/mpeg",
    ".m4a": "audio/mp4",
    ".aac": "audio/aac",
    ".wav": "audio/wav",
    ".ogg": "audio/ogg",
    ".oga": "audio/ogg",
    ".opus": "audio/ogg",
    ".flac": "audio/flac",
    ".json": "application/json; charset=utf-8",
    ".md": "text/markdown; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".ts": "text/plain; charset=utf-8",
    ".tsx": "text/plain; charset=utf-8",
    ".js": "text/plain; charset=utf-8",
    ".html": "text/plain; charset=utf-8"
  };
  return map[ext] ?? "application/octet-stream";
}

export function bufferLooksBinary(buf: Buffer): boolean {
  const len = Math.min(buf.length, 8192);
  for (let i = 0; i < len; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/**
 * Opens a file without following a final symlink, then verifies that the opened descriptor is a
 * regular file whose canonical path is inside `rootReal` and is the same inode that was opened.
 */
export function readFileNoFollow(rootReal: string, fullPath: string, maxBytes: number): { buffer: Buffer; sizeBytes: number } {
  let realPath: string;
  try {
    realPath = fs.realpathSync.native(fullPath);
  } catch {
    throw new WorkspaceReadError("not_found", "unable to resolve file");
  }
  if (!isWithinRoot(rootReal, realPath) || realPath !== fullPath) {
    throw new WorkspaceReadError("forbidden_path", "path escapes root");
  }
  const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
  let fd: number;
  try {
    fd = fs.openSync(fullPath, flags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP") {
      throw new WorkspaceReadError("symlink_blocked", "symlink blocked on open");
    }
    throw new WorkspaceReadError("not_found", "unable to open file");
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new WorkspaceReadError("not_file", "target is not a regular file");
    }
    let realStat: fs.Stats;
    try {
      if (fs.realpathSync.native(fullPath) !== realPath) {
        throw new WorkspaceReadError("symlink_blocked", "path changed during open");
      }
      realStat = fs.lstatSync(realPath);
    } catch {
      throw new WorkspaceReadError("not_found", "file changed during open");
    }
    if (!realStat.isFile() || realStat.ino !== stat.ino || realStat.dev !== stat.dev) {
      throw new WorkspaceReadError("forbidden_path", "file changed during open");
    }
    if (stat.size > maxBytes) {
      throw new WorkspaceReadError("file_too_large", `file exceeds ${maxBytes} bytes limit`);
    }
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const read = fs.readSync(fd, buffer, offset, stat.size - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    return { buffer: buffer.subarray(0, offset), sizeBytes: offset };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Reads a regular file under a canonical root through the same traversal, symlink, and
 * sensitive-path checks as the file browser. Used by git preview for untracked files.
 */
export function readRootFileBytes(
  canonicalRoot: string,
  relPathRaw: string,
  maxBytes: number
): { relPath: string; buffer: Buffer; sizeBytes: number } {
  const { relPath, fullPath } = resolveWorkspaceFile(canonicalRoot, relPathRaw, "deny");
  const { buffer, sizeBytes } = readFileNoFollow(canonicalRoot, fullPath, maxBytes);
  return { relPath, buffer, sizeBytes };
}

export function findRootOrThrow(roots: RegisteredProjectRoot[], rootId?: string): RegisteredProjectRoot {
  const id = rootId?.trim() || "primary";
  const found = roots.find((r) => r.rootId === id);
  if (!found) {
    throw new WorkspaceReadError("root_not_found", `unknown rootId: ${id}`);
  }
  return found;
}

export function listDirectory(input: {
  roots: RegisteredProjectRoot[];
  rootId?: string;
  relPath?: string;
  includeHidden?: boolean;
}): {
  rootId: string;
  path: string;
  breadcrumbs: Array<{ name: string; path: string }>;
  entries: FileEntry[];
  normallyHidden: boolean;
} {
  const root = findRootOrThrow(input.roots, input.rootId);
  const requestedPath = root.denySensitive ? normalizeSafeRelPath(input.relPath) : input.relPath;
  assertRootPath(root,requestedPath);
  const { relPath, fullPath, stat } = resolveWorkspaceEntry(root.canonicalPath, requestedPath);
  if (!stat.isDirectory()) {
    throw new WorkspaceReadError("not_directory", `not a directory: ${relPath}`);
  }
  const { normallyHidden } = classifyWorkspacePath(relPath);
  if (!input.includeHidden && normallyHidden) {
    throw new WorkspaceReadError("not_found", "folder is hidden by the Files visibility setting");
  }
  const dirents = fs.readdirSync(fullPath, { withFileTypes: true });
  const entries: FileEntry[] = [];
  for (const dirent of dirents) {
    const entryRel = relPath ? `${relPath}/${dirent.name}` : dirent.name;
    if (isExcludedRootPath(root,entryRel)) continue;
    const classification = classifyWorkspacePath(entryRel, dirent.isDirectory());
    if (root.denySensitive && classification.sensitive) continue;
    if (!input.includeHidden && classification.normallyHidden) continue;
    if (dirent.isSymbolicLink()) continue;
    const entryFull = path.join(fullPath, dirent.name);
    let entryStat: fs.Stats;
    try {
      entryStat = fs.lstatSync(entryFull);
    } catch {
      continue;
    }
    if (entryStat.isSymbolicLink()) continue;
    if (!entryStat.isDirectory() && !entryStat.isFile()) continue;
    entries.push({
      name: dirent.name,
      path: entryRel,
      kind: entryStat.isDirectory() ? "dir" : "file",
      size: entryStat.isFile() ? entryStat.size : 0,
      ext: entryStat.isFile() ? path.extname(dirent.name).toLowerCase() : "",
      mtimeMs: Math.round(entryStat.mtimeMs),
      sensitivity: classification.sensitive ? "sensitive" : "ordinary"
    });
  }
  entries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  const breadcrumbs: Array<{ name: string; path: string }> = [{ name: root.label, path: "" }];
  if (relPath) {
    const parts = relPath.split("/");
    let acc = "";
    for (const part of parts) {
      acc = acc ? `${acc}/${part}` : part;
      breadcrumbs.push({ name: part, path: acc });
    }
  }

  return { rootId: root.rootId, path: relPath, breadcrumbs, entries, normallyHidden };
}

export function searchFiles(input: {
  roots: RegisteredProjectRoot[];
  rootId?: string;
  query: string;
  mode: "name" | "content";
  limit?: number;
  /** Composer uses the same bounded and ignore-aware traversal for folder references. */
  includeDirectories?: boolean;
}): { rootId: string; mode: "name" | "content"; matches: FileSearchMatch[]; truncated: boolean } {
  const root = findRootOrThrow(input.roots, input.rootId);
  const needle = input.query.trim().toLowerCase();
  const limit = Math.max(1, Math.min(100, input.limit ?? 50));
  if (!needle && !(input.mode==="name"&&input.includeDirectories)) {
    return { rootId: root.rootId, mode: input.mode, matches: [], truncated: false };
  }

  const rootReal = registeredRootPath(root.canonicalPath);
  if (!rootReal) throw new WorkspaceReadError("root_not_found", "registered root is unavailable");
  const rootRules = loadDirectoryGitignore(rootReal, rootReal, "");
  const matches: FileSearchMatch[] = [];
  let truncated = false;
  let visitedDirs = 0;
  let visitedFiles = 0;
  let bytesRead = 0;
  const startedAt = Date.now();

  const budgetExhausted = (): boolean =>
    matches.length >= limit ||
    visitedDirs >= SEARCH_MAX_DIRS ||
    visitedFiles >= SEARCH_MAX_FILES_VISITED ||
    bytesRead >= SEARCH_MAX_BYTES_READ ||
    Date.now() - startedAt >= SEARCH_MAX_DURATION_MS;

  const walk = (absDir: string, relDir: string, activeRules: GitignoreRule[]) => {
    if (budgetExhausted()) {
      truncated = true;
      return;
    }
    visitedDirs += 1;
    const localRules = relDir ? loadDirectoryGitignore(rootReal, absDir, relDir) : [];
    const rules = localRules.length > 0 ? [...activeRules, ...localRules] : activeRules;
    let dirents: fs.Dirent[];
    try {
      if (fs.realpathSync.native(absDir) !== absDir) return;
      dirents = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const dirent of dirents) {
      if (budgetExhausted()) {
        truncated = true;
        return;
      }
      if (dirent.isSymbolicLink()) continue;
      const entryRel = relDir ? `${relDir}/${dirent.name}` : dirent.name;
      if (isExcludedRootPath(root,entryRel)) continue;
      const classification = classifyWorkspacePath(entryRel, dirent.isDirectory());
      if (classification.sensitive || classification.normallyHidden) continue;
      if (dirent.isDirectory()) {
        if (isGitignored(rules, entryRel, true)) continue;
        if(input.mode==="name"&&input.includeDirectories&&entryRel.toLowerCase().includes(needle)){
          matches.push({path:entryRel,kind:"directory"});
        }
        walk(path.join(absDir, dirent.name), entryRel, rules);
      } else if (dirent.isFile()) {
        if (isGitignored(rules, entryRel, false)) continue;
        visitedFiles += 1;
        if (input.mode === "name") {
          if (entryRel.toLowerCase().includes(needle)) {
            matches.push({path:entryRel,...(input.includeDirectories?{kind:"file" as const}:{})});
          }
        } else {
          const absFile = path.join(absDir, dirent.name);
          try {
            const st = fs.lstatSync(absFile);
            if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_CONTENT_SEARCH_FILE_BYTES) continue;
            if (bytesRead + st.size > SEARCH_MAX_BYTES_READ) {
              truncated = true;
              return;
            }
            const { buffer } = readFileNoFollow(rootReal, absFile, MAX_CONTENT_SEARCH_FILE_BYTES);
            bytesRead += buffer.length;
            if (bufferLooksBinary(buffer)) continue;
            const lines = buffer.toString("utf8").split(/\r?\n/);
            for (let i = 0; i < lines.length; i += 1) {
              const line = lines[i]!;
              if (line.toLowerCase().includes(needle)) {
                matches.push({
                  path: entryRel,
                  lineNumber: i + 1,
                  snippet: line.trim().slice(0, 200)
                });
                if (matches.length >= limit) {
                  truncated = true;
                  return;
                }
              }
            }
          } catch {
            continue;
          }
        }
      }
    }
  };

  walk(rootReal, "", rootRules);
  return { rootId: root.rootId, mode: input.mode, matches, truncated };
}

export function readTextRange(input: {
  roots: RegisteredProjectRoot[];
  rootId?: string;
  relPath: string;
  startLine?: number;
  endLine?: number;
  expectedRevision?: string;
  sensitiveAccess?: "prompt" | "reveal";
}): TextRangeResult {
  const root = findRootOrThrow(input.roots, input.rootId);
  assertRootPath(root,input.relPath);
  const { relPath, fullPath } = resolveWorkspaceFile(root.canonicalPath, input.relPath, root.denySensitive ? "deny" : input.sensitiveAccess ?? "deny");
  const { buffer, sizeBytes } = readFileNoFollow(root.canonicalPath, fullPath, MAX_TEXT_READ_BYTES);
  const revision = createHash("sha256").update(buffer).digest("hex").slice(0, 16);
  if (input.expectedRevision && input.expectedRevision !== revision) {
    throw new WorkspaceReadError("revision_mismatch", "file changed while loading");
  }
  const language = detectLanguage(relPath);
  if (bufferLooksBinary(buffer)) {
    return {
      rootId: root.rootId,
      path: relPath,
      revision,
      language,
      totalLines: 0,
      startLine: 1,
      endLine: 0,
      hasMore: false,
      isBinary: true,
      sizeBytes,
      lines: []
    };
  }
  const allLines = buffer.toString("utf8").split(/\r?\n/);
  const totalLines = allLines.length;
  const startLine = Math.max(1, Math.min(totalLines || 1, input.startLine ?? 1));
  const requestedEnd = input.endLine ?? startLine + 199;
  const endLine = Math.max(startLine, Math.min(totalLines, requestedEnd, startLine + 499));
  const lines = totalLines > 0 ? allLines.slice(startLine - 1, endLine) : [];
  return {
    rootId: root.rootId,
    path: relPath,
    revision,
    language,
    totalLines,
    startLine,
    endLine,
    hasMore: endLine < totalLines,
    isBinary: false,
    sizeBytes,
    lines
  };
}

export function readDownload(input: {
  roots: RegisteredProjectRoot[];
  rootId?: string;
  relPath: string;
  maxBytes?: number;
  sensitiveAccess?: "prompt" | "reveal";
}): {
  rootId: string;
  path: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  revision: string;
  buffer: Buffer;
  sensitive: boolean;
} {
  const root = findRootOrThrow(input.roots, input.rootId);
  assertRootPath(root,input.relPath);
  const { relPath, fullPath, sensitive } = resolveWorkspaceFile(root.canonicalPath, input.relPath, root.denySensitive ? "deny" : input.sensitiveAccess ?? "deny");
  const maxBytes = Math.min(MAX_DOWNLOAD_BYTES, input.maxBytes ?? MAX_DOWNLOAD_BYTES);
  const { buffer, sizeBytes } = readFileNoFollow(root.canonicalPath, fullPath, maxBytes);
  const revision = createHash("sha256").update(buffer).digest("hex").slice(0, 16);
  const mimeType = detectMimeType(relPath, buffer);
  return {
    rootId: root.rootId,
    path: relPath,
    fileName: path.basename(relPath),
    mimeType,
    sizeBytes,
    revision,
    buffer,
    sensitive
  };
}
