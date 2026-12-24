import { isUtf8 } from "node:buffer";
import { spawnSync } from "node:child_process";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  isProtectedWorkspaceWritePath,
  isExcludedRootPath,
  isWithinRoot,
  normalizeSafeRelPath,
  readRootFileBytes,
  resolveWorkspaceEntry,
  WorkspaceReadError,
  type RegisteredProjectRoot,
} from "./workspace-reader.js";

const MAX_EDIT_BYTES = 512 * 1024;
export const MAX_WORKSPACE_UPLOAD_BYTES = 5 * 1024 * 1024;
const MAX_DIRECTORY_ENTRIES = 10_000;
const rootKey = randomBytes(32);
const darwin = process.platform === "darwin";
const linux = process.platform === "linux";
const ruby = "/usr/bin/ruby";
const osascript = "/usr/bin/osascript";

// Use the kernel's exclusive rename, with opened parent directories as syscall arguments.
// Platform or filesystem support can be missing; there is no clobbering or copy/delete fallback.
const renameScript = `
require "fiddle"
platform, source, target, dev, ino = ARGV
libc = Fiddle::Handle::DEFAULT
chdir = Fiddle::Function.new(libc["fchdir"], [Fiddle::TYPE_INT], Fiddle::TYPE_INT)
exit 3 unless chdir.call(3) == 0
stat = File.lstat(source)
exit 3 unless stat.dev.to_s == dev && stat.ino.to_s == ino
name, flags = platform == "darwin" ? ["renameatx_np", 0x14] : ["renameat2", 1]
rename = Fiddle::Function.new(libc[name],
  [Fiddle::TYPE_INT, Fiddle::TYPE_VOIDP, Fiddle::TYPE_INT, Fiddle::TYPE_VOIDP, Fiddle::TYPE_INT], Fiddle::TYPE_INT)
exit 0 if rename.call(3, source, 4, target, flags) == 0
exit(Fiddle.last_error == Errno::EEXIST::Errno ? 2 : 4)
`;

const trashScript = `
ObjC.import("Foundation");
function run(argv) {
  const url = $.NSURL.fileURLWithPath(argv[0]);
  const manager = $.NSFileManager.defaultManager;
  const info = manager.attributesOfItemAtPathError(url.path, null);
  if (ObjC.unwrap(info.objectForKey($.NSFileSystemFileNumber).stringValue) !== argv[1] ||
      ObjC.unwrap(info.objectForKey($.NSFileSystemNumber).stringValue) !== argv[2]) throw new Error("Entry changed");
  const ok = manager.trashItemAtURLResultingItemURLError(url, null, null);
  if (!ok) throw new Error("Trash unavailable");
}
`;

type Entry = ReturnType<typeof resolveWorkspaceEntry>;

export type WorkspaceMutation =
  | { action: "create-file" | "create-directory"; path: string }
  | { action: "save"; path: string; revision: string; text: string }
  | { action: "move" | "duplicate"; path: string; revision: string; destination: string }
  | { action: "trash"; path: string; revision: string }
  | { action: "upload"; path: string; contentBase64: string };

function identity(stat: fs.Stats): string {
  return [stat.dev, stat.ino, stat.birthtimeMs].join(":");
}

function entryRevision(stat: fs.Stats): string {
  return createHash("sha256").update([identity(stat), stat.mode, stat.size, stat.mtimeMs, stat.ctimeMs].join(":")).digest("hex");
}

function editRevision(stat: fs.Stats, bytes: Buffer): string {
  return createHash("sha256").update(entryRevision(stat)).update(bytes).digest("hex");
}

function rootState(root: RegisteredProjectRoot) {
  const entry = resolveWorkspaceEntry(root.canonicalPath, "");
  const anchor = root.writeAnchor ? resolveWorkspaceEntry(root.writeAnchor, "") : entry;
  if (!isWithinRoot(anchor.fullPath, entry.fullPath) || entry.stat.dev !== anchor.stat.dev) denied();
  const token = createHmac("sha256", rootKey).update(JSON.stringify([
    root.rootId, entry.fullPath, identity(entry.stat), anchor.fullPath, identity(anchor.stat),
  ])).digest("hex");
  return { entry, token };
}

function denied(message = "workspace path is protected or read-only"): never {
  throw new WorkspaceReadError("forbidden_path", message);
}

/** Backend command projections belong to Context publication, not the Files editor. */
function isGeneratedProjectContext(absolutePath:string):boolean {
  return /(?:^|\/)(?:\.codex\/(?:prompts|\.nexus-project-commands-manifest)|\.opencode\/(?:commands|\.nexus-project-commands-manifest))(?:\/|$)/.test(absolutePath.split(path.sep).join("/"));
}

function checkPolicy(root: RegisteredProjectRoot, relPath: string, isDirectory: boolean) {
  const absolute = path.resolve(root.canonicalPath, relPath);
  if (root.access !== "read_write" || isExcludedRootPath(root,relPath) || isGeneratedProjectContext(absolute) || isProtectedWorkspaceWritePath(absolute.split(path.sep).join("/"), isDirectory) ||
      root.readOnlyPaths?.some(locked => isWithinRoot(locked, absolute))) denied();
}

function checkPermissions(entry: Entry, device: number) {
  if (entry.stat.dev !== device || (entry.stat.mode & 0o222) === 0 ||
      (entry.stat.isFile() && entry.stat.nlink !== 1)) denied();
  try {
    fs.accessSync(entry.fullPath, fs.constants.W_OK | (entry.stat.isDirectory() ? fs.constants.X_OK : 0));
  } catch {
    denied();
  }
}

function canMove(): boolean {
  return (darwin || linux) && fs.existsSync(ruby);
}

function canTrash(device: number): boolean {
  if (!darwin || !fs.existsSync(osascript)) return false;
  try {
    return fs.statSync(os.homedir()).dev === device;
  } catch {
    return false;
  }
}

export function workspaceWriteCapabilities(root: RegisteredProjectRoot, directory: string, entries: { path: string; kind: "file" | "dir" }[]) {
  try {
    const { entry, token } = rootState(root);
    const device = entry.stat.dev;
    checkPolicy(root, directory, true);
    checkPermissions(entry, device);
    const parent = resolveWorkspaceEntry(root.canonicalPath, directory);
    checkPermissions(parent, device);
    const writableEntries = entries.flatMap(item => {
      try {
        mutationPath(item.path);
        checkPolicy(root, item.path, item.kind === "dir");
        const stat = fs.lstatSync(path.join(root.canonicalPath, item.path));
        if (item.kind === "file" ? !stat.isFile() : !stat.isDirectory()) return [];
        checkPermissions({ fullPath: path.join(root.canonicalPath, item.path), relPath: item.path, stat }, device);
        return [{ path: item.path, revision: entryRevision(stat), edit: stat.isFile() && stat.size <= MAX_EDIT_BYTES }];
      } catch {
        return [];
      }
    });
    return { rootToken: token, move: canMove(), trash: canTrash(device), maxUploadBytes: MAX_WORKSPACE_UPLOAD_BYTES, entries: writableEntries };
  } catch {
    return undefined;
  }
}

function checkedRoot(root: RegisteredProjectRoot, token: string): Entry {
  checkPolicy(root, "", true);
  let current: ReturnType<typeof rootState>;
  try {
    current = rootState(root);
  } catch {
    throw new WorkspaceReadError("root_changed", "workspace root changed; refresh Files");
  }
  if (current.token !== token) throw new WorkspaceReadError("root_changed", "workspace root changed; refresh Files");
  checkPermissions(current.entry, current.entry.stat.dev);
  return current.entry;
}

function mutationPath(raw: string): string {
  const normalized = normalizeSafeRelPath(raw);
  if (!normalized || raw !== normalized || Buffer.from(raw).toString("utf8") !== raw ||
      /^[A-Za-z]:/.test(raw) || /[\x00-\x1f\x7f]/u.test(raw) ||
      (process.platform === "win32" && raw.split("/").some(segment => /[<>:"|?*]|[ .]$/.test(segment)))) {
    throw new WorkspaceReadError("invalid_path", "provide an exact path relative to the workspace root");
  }
  return normalized;
}

function writableEntry(root: RegisteredProjectRoot, rel: string, device: number): Entry {
  checkPolicy(root, rel, false);
  const entry = resolveWorkspaceEntry(root.canonicalPath, rel);
  if (entry.stat.isDirectory()) checkPolicy(root, rel, true);
  checkPermissions(entry, device);
  return entry;
}

function writableParent(root: RegisteredProjectRoot, rel: string, device: number): Entry {
  const index = rel.lastIndexOf("/");
  const entry = writableEntry(root, index < 0 ? "" : rel.slice(0, index), device);
  if (!entry.stat.isDirectory()) throw new WorkspaceReadError("not_directory", "destination parent must be a directory");
  return entry;
}

function existingPath(absolute: string): boolean {
  try {
    return fs.lstatSync(absolute, { throwIfNoEntry: false }) !== undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOTDIR") {
      throw new WorkspaceReadError("not_directory", "destination parent must be a directory");
    }
    throw error;
  }
}

function ensureAbsent(absolute: string) {
  if (existingPath(absolute)) throw new WorkspaceReadError("destination_exists", "an item already exists at the destination");
}

function verifyEntry(root: RegisteredProjectRoot, original: Entry) {
  const current = resolveWorkspaceEntry(root.canonicalPath, original.relPath);
  if (entryRevision(current.stat) !== entryRevision(original.stat)) stale();
}

function verifyParent(root: RegisteredProjectRoot, original: Entry) {
  const current = resolveWorkspaceEntry(root.canonicalPath, original.relPath);
  if (!current.stat.isDirectory() || identity(current.stat) !== identity(original.stat)) stale();
  checkPermissions(current, original.stat.dev);
}

function stale(): never {
  throw new WorkspaceReadError("revision_mismatch", "workspace entry changed; refresh Files");
}

function checkSubtree(root: RegisteredProjectRoot, entry: Entry, device: number): Entry[] {
  if (!entry.stat.isDirectory()) return [];
  if ([...(root.readOnlyPaths??[]),...(root.excludedPaths??[])].some(locked => isWithinRoot(entry.fullPath, locked))) denied();
  const directories = [entry];
  const entries = [entry];
  let remaining = MAX_DIRECTORY_ENTRIES;
  for (const directory of directories) {
    const handle = fs.opendirSync(directory.fullPath);
    try {
      for (let child = handle.readSync(); child; child = handle.readSync()) {
        if (--remaining < 0) denied("folder is too large to verify its contents safely");
        const childPath = mutationPath(directory.relPath + "/" + child.name);
        const checked = writableEntry(root, childPath, device);
        entries.push(checked);
        if (checked.stat.isDirectory()) directories.push(checked);
      }
    } finally {
      handle.closeSync();
    }
  }
  return entries;
}

function readEditable(root: RegisteredProjectRoot, entry: Entry) {
  if (!entry.stat.isFile()) throw new WorkspaceReadError("not_file", "only a regular file can be edited");
  const { buffer } = readRootFileBytes(root.canonicalPath, entry.relPath, MAX_EDIT_BYTES);
  verifyEntry(root, entry);
  if (!isUtf8(buffer) || buffer.includes(0)) throw new WorkspaceReadError("not_utf8", "the file is not UTF-8 text");
  return { path: entry.relPath, text: buffer.toString("utf8"), revision: editRevision(entry.stat, buffer) };
}

export function readWorkspaceEditableText(root: RegisteredProjectRoot, rootToken: string, rawPath: string) {
  const current = checkedRoot(root, rootToken);
  const rel = mutationPath(rawPath);
  writableParent(root, rel, current.stat.dev);
  const result = readEditable(root, writableEntry(root, rel, current.stat.dev));
  checkedRoot(root, rootToken);
  return result;
}

function copyFileContents(root: RegisteredProjectRoot, source: Entry, destination: number) {
  if (!source.stat.isFile()) throw new WorkspaceReadError("not_file", "only a regular file can be duplicated");
  const fd = fs.openSync(source.fullPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    if (entryRevision(fs.fstatSync(fd)) !== entryRevision(source.stat)) stale();
    verifyEntry(root, source);
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let offset = 0;
    while (offset < source.stat.size) {
      const size = fs.readSync(fd, buffer, 0, Math.min(buffer.length, source.stat.size - offset), offset);
      if (!size) stale();
      fs.writeFileSync(destination, buffer.subarray(0, size));
      offset += size;
    }
  } finally {
    fs.closeSync(fd);
  }
}

function stageFile(parent: Entry, mode: number, write: (fd: number) => void, publish: (temporaryPath: string, verify: () => void) => void) {
  const temporaryPath = path.join(parent.fullPath, `.nexus-file-${randomUUID()}.tmp`);
  const fd = fs.openSync(temporaryPath, "wx", 0o600);
  const original = fs.fstatSync(fd);
  try {
    write(fd);
    fs.fchmodSync(fd, mode & 0o777);
    fs.fsyncSync(fd);
    const staged = entryRevision(fs.fstatSync(fd));
    publish(temporaryPath, () => {
      if (entryRevision(fs.lstatSync(temporaryPath)) !== staged) stale();
    });
  } finally {
    fs.closeSync(fd);
    try {
      const remaining = fs.lstatSync(temporaryPath, { throwIfNoEntry: false });
      if (remaining && identity(remaining) === identity(original)) fs.unlinkSync(temporaryPath);
    } catch {
      // If the parent changed, never remove any other path while cleaning up the staged file.
    }
  }
}

function openParent(entry: Entry): number {
  const fd = fs.openSync(entry.fullPath, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  if (identity(fs.fstatSync(fd)) === identity(entry.stat)) return fd;
  fs.closeSync(fd);
  return stale();
}

function renameExclusive(entry: Entry, sourceParent: Entry, to: string, destinationParent: Entry) {
  if (!canMove()) throw new WorkspaceReadError("write_unsupported", "safe rename is unavailable on this host");
  const fromFd = openParent(sourceParent);
  try {
    const toFd = openParent(destinationParent);
    try {
      const result = spawnSync(ruby, ["--disable-gems", "-e", renameScript, process.platform,
        path.basename(entry.fullPath), path.basename(to), String(entry.stat.dev), String(entry.stat.ino)], {
        stdio: ["ignore", "ignore", "ignore", fromFd, toFd], env: {}, timeout: 5000,
      });
      if (result.status === 0) return;
      if (result.status === 2) throw new WorkspaceReadError("destination_exists", "an item already exists at the destination");
      if (result.status === 3) stale();
      if (result.error || result.signal) throw new WorkspaceReadError("write_uncertain", "rename result is uncertain");
      throw new WorkspaceReadError("write_unsupported", "safe rename failed on this filesystem");
    } finally {
      fs.closeSync(toFd);
    }
  } finally {
    fs.closeSync(fromFd);
  }
}

function treeRevision(token: string, entries: Entry[]): string {
  return createHash("sha256").update(JSON.stringify([token, entries.map(entry =>
    [entry.relPath, entryRevision(entry.stat)]).sort((a, b) => a[0]!.localeCompare(b[0]!))])).digest("hex");
}

/** A destructive package operation is bound to every descendant, not just the directory mtime. */
export function workspaceTreeTrashRevision(root: RegisteredProjectRoot, relative: string): string | null {
  try {
    const { entry, token } = rootState(root);
    checkedRoot(root, token);
    if (!canTrash(entry.stat.dev)) return null;
    const target = writableEntry(root, mutationPath(relative), entry.stat.dev);
    if (!target.stat.isDirectory()) return null;
    writableParent(root, target.relPath, entry.stat.dev);
    return treeRevision(token, checkSubtree(root, target, entry.stat.dev));
  } catch {
    return null;
  }
}

export function trashWorkspaceTree(root: RegisteredProjectRoot, relative: string, expectedRevision: string): { path: string } {
  const { entry, token } = rootState(root);
  checkedRoot(root, token);
  const target = writableEntry(root, mutationPath(relative), entry.stat.dev);
  if (!target.stat.isDirectory()) denied("only a directory can be removed as a package");
  const result=mutateWorkspace(root, token, { action: "trash", path: relative, revision: entryRevision(target.stat) }, expectedRevision);
  if (fs.lstatSync(target.fullPath, {throwIfNoEntry:false})) {
    throw new WorkspaceReadError("write_uncertain", "Skill removal could not be confirmed");
  }
  return result;
}

export function mutateWorkspace(root: RegisteredProjectRoot, rootToken: string, operation: WorkspaceMutation, expectedTreeRevision?: string): { path: string } {
  const current = checkedRoot(root, rootToken);
  const rel = mutationPath(operation.path);
  const device = current.stat.dev;
  const destinationRel = "destination" in operation ? mutationPath(operation.destination) : rel;
  const fullPath = path.join(root.canonicalPath, destinationRel);
  const sourceParent = writableParent(root, rel, device);
  const entry = "revision" in operation ? writableEntry(root, rel, device) : null;
  if (entry && "revision" in operation && operation.action !== "save" && entryRevision(entry.stat) !== operation.revision) stale();

  checkPolicy(root, destinationRel, operation.action === "create-directory" || entry?.stat.isDirectory() === true);
  const destinationParent = destinationRel === rel ? sourceParent : writableParent(root, destinationRel, device);
  if (operation.action !== "save" && operation.action !== "trash") ensureAbsent(fullPath);
  if (entry?.stat.isDirectory() && operation.action === "move" && isWithinRoot(entry.fullPath, fullPath)) {
    denied("a folder cannot be moved into itself");
  }
  const descendants = entry && (operation.action === "move" || operation.action === "trash")
    ? checkSubtree(root, entry, device) : [];
  if (expectedTreeRevision !== undefined && treeRevision(rootToken, descendants) !== expectedTreeRevision) stale();

  const validate = () => {
    checkedRoot(root, rootToken);
    verifyParent(root, sourceParent);
    if (destinationParent !== sourceParent) verifyParent(root, destinationParent);
    if (descendants.length) for (const descendant of descendants) verifyEntry(root, descendant);
    else if (entry) verifyEntry(root, entry);
  };

  try {
    if (operation.action === "create-directory") {
      validate();
      fs.mkdirSync(fullPath);
    } else if (operation.action === "move" && entry) {
      validate();
      renameExclusive(entry, sourceParent, fullPath, destinationParent);
    } else if (operation.action === "trash" && entry) {
      if (!canTrash(device)) throw new WorkspaceReadError("write_unsupported", "OS trash is unavailable on this host or volume");
      validate();
      const result = spawnSync(osascript, ["-l", "JavaScript", "-e", trashScript, fullPath, String(entry.stat.ino), String(entry.stat.dev)],
        { stdio: "ignore", env: { HOME: process.env.HOME, PATH: "/usr/bin:/bin" }, timeout: 10_000 });
      if (result.status !== 0) throw new WorkspaceReadError("write_uncertain", "OS trash did not confirm the move");
    } else {
      let bytes: Buffer = Buffer.alloc(0);
      if (operation.action === "save" && entry) {
        if (readEditable(root, entry).revision !== operation.revision) stale();
        if (Buffer.byteLength(operation.text) > MAX_EDIT_BYTES) throw new WorkspaceReadError("file_too_large", "text exceeds the editing limit");
        bytes = Buffer.from(operation.text, "utf8");
        if (bytes.toString("utf8") !== operation.text || bytes.includes(0)) {
          throw new WorkspaceReadError("not_utf8", "the draft is not UTF-8 text");
        }
      } else if (operation.action === "upload") {
        bytes = Buffer.from(operation.contentBase64, "base64");
        if (bytes.length > MAX_WORKSPACE_UPLOAD_BYTES) throw new WorkspaceReadError("file_too_large", "upload exceeds 5 MiB");
        if (bytes.toString("base64") !== operation.contentBase64) throw new WorkspaceReadError("invalid_path", "invalid base64 upload");
      }
      validate();
      const write = operation.action === "duplicate" && entry
        ? (fd: number) => copyFileContents(root, entry, fd)
        : (fd: number) => fs.writeFileSync(fd, bytes);
      const mode = entry?.stat.mode ?? (0o644 & ~process.umask());
      stageFile(destinationParent, mode, write, (temporary, verifyStaged) => {
        validate();
        if (operation.action === "save" && entry && readEditable(root, entry).revision !== operation.revision) stale();
        verifyStaged();
        if (operation.action === "save") fs.renameSync(temporary, fullPath);
        else fs.linkSync(temporary, fullPath);
      });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new WorkspaceReadError("destination_exists", "an item already exists at the destination");
    }
    if (["EACCES", "EPERM", "EROFS"].includes((error as NodeJS.ErrnoException).code ?? "")) denied();
    if (["ENOSYS", "ENOTSUP", "EOPNOTSUPP", "EXDEV"].includes((error as NodeJS.ErrnoException).code ?? "")) {
      throw new WorkspaceReadError("write_unsupported", "the filesystem does not support this safe operation");
    }
    throw error;
  }
  return { path: destinationRel };
}
