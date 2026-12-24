import fs from "node:fs";
import path from "node:path";

import { listFilesRecursively } from "./shared-context-policy.js";

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
}

/** Reject links in managed paths, while allowing a caller-selected root to be canonicalized. */
export function assertSyncPathWithinRoot(root: string, candidate: string): void {
  const absoluteRoot = path.resolve(root);
  const absoluteCandidate = path.resolve(candidate);
  if (!isWithin(absoluteRoot, absoluteCandidate)) throw new Error(`context sync path escapes root: ${candidate}`);
  const realRoot = fs.realpathSync.native(absoluteRoot);
  let current = absoluteRoot;
  for (const part of path.relative(absoluteRoot, absoluteCandidate).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) continue;
    if (stat.isSymbolicLink()) throw new Error(`context sync symlink is not supported: ${current}`);
    if (!isWithin(realRoot, fs.realpathSync.native(current))) throw new Error(`context sync path escapes root: ${current}`);
  }
}

function validateManifestPath(relative: string): void {
  if (path.isAbsolute(relative) || path.win32.isAbsolute(relative) || relative.split(/[\\/]/).some((part) => part === ".." || part === "." || part === "")) {
    throw new Error(`invalid context sync manifest path: ${relative}`);
  }
}

export function ensureDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true });
}

function writeBufferAtomically(targetPath: string, content: Buffer | string, encoding?: BufferEncoding, mode?: number): void {
  ensureDir(path.dirname(targetPath));
  const tempPath = `${targetPath}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
  try {
    if (typeof content === "string") {
      fs.writeFileSync(tempPath, content, encoding ?? "utf8");
    } else {
      fs.writeFileSync(tempPath, content);
    }
    if (mode !== undefined) fs.chmodSync(tempPath, mode);
    fs.renameSync(tempPath, targetPath);
  } finally {
    fs.rmSync(tempPath, { force: true });
  }
}

export function copyFileIfChanged(sourcePath: string, targetPath: string): boolean {
  const source = fs.readFileSync(sourcePath);
  const mode = fs.statSync(sourcePath).mode & 0o777;
  if (fs.existsSync(targetPath)) {
    const current = fs.readFileSync(targetPath);
    if (Buffer.compare(source, current) === 0 && (fs.statSync(targetPath).mode & 0o777) === mode) {
      return false;
    }
  }
  writeBufferAtomically(targetPath, source, undefined, mode);
  return true;
}

export function writeGeneratedFile(targetPath: string, content: string): boolean {
  if (fs.existsSync(targetPath)) {
    const current = fs.readFileSync(targetPath, "utf8");
    if (current === content) {
      return false;
    }
  }
  writeBufferAtomically(targetPath, content, "utf8");
  return true;
}

export function pruneEmptyDirs(startDir: string, stopDir: string): void {
  let current = startDir;
  while (isWithin(path.resolve(stopDir), path.resolve(current)) && path.resolve(current) !== path.resolve(stopDir)) {
    if (!fs.existsSync(current)) {
      current = path.dirname(current);
      continue;
    }
    const entries = fs.readdirSync(current);
    if (entries.length > 0) {
      return;
    }
    fs.rmdirSync(current);
    current = path.dirname(current);
  }
}

export function readLineManifest(filePath: string): string[] {
  if (!fs.existsSync(filePath)) {
    return [];
  }
  return fs
    .readFileSync(filePath, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export function writeLineManifest(filePath: string, manifest: string[]): void {
  ensureDir(path.dirname(filePath));
  const normalized = [...new Set(manifest)].sort();
  const content = normalized.length > 0 ? `${normalized.join("\n")}\n` : "";
  writeBufferAtomically(filePath, content, "utf8");
}

type SyncTreeInput = {
  sourceDir: string;
  targetDir: string;
  manifestPath: string;
  excludeTopLevelDotSystem?: boolean;
  pruneUntrackedTargetFiles?: boolean;
};

export function inspectSyncTree(input: SyncTreeInput) {
  const sourceFiles = listFilesRecursively(input.sourceDir, {
    excludeTopLevelDotSystem: input.excludeTopLevelDotSystem === true,
    rejectSymlinks: true
  });
  // A pruned tree is entirely managed. Otherwise only current and previous
  // manifest paths belong to us; backend-owned system and unmanaged files do not.
  const targetFiles = input.pruneUntrackedTargetFiles
    ? listFilesRecursively(input.targetDir, { rejectSymlinks: true }) : [];
  if (fs.lstatSync(input.targetDir, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error(`context sync symlink is not supported: ${input.targetDir}`);
  }
  if (fs.lstatSync(input.manifestPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error(`context sync symlink is not supported: ${input.manifestPath}`);
  }
  const previous = new Set(readLineManifest(input.manifestPath));
  for (const relative of previous) validateManifestPath(relative);
  const target = fs.lstatSync(input.targetDir, { throwIfNoEntry: false });
  if (target) {
    if (!target.isDirectory()) throw new Error(`context sync target is not a directory: ${input.targetDir}`);
    for (const relative of new Set([...sourceFiles, ...previous])) {
      assertGeneratedFile(input.targetDir, path.join(input.targetDir, relative));
    }
  }
  return { sourceFiles, targetFiles, previous };
}

export function assertGeneratedFile(root: string, target: string): void {
  assertSyncPathWithinRoot(root, target);
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error(`context sync target is not a file: ${target}`);
}

export function syncTree(input: SyncTreeInput): { synced: number; deleted: number } {
  const { sourceFiles, targetFiles, previous } = inspectSyncTree(input);
  ensureDir(input.targetDir);
  let synced = 0;

  for (const rel of sourceFiles) {
    if (copyFileIfChanged(path.join(input.sourceDir, rel), path.join(input.targetDir, rel))) {
      synced += 1;
    }
  }

  const current = new Set(sourceFiles);
  let deleted = 0;
  for (const rel of previous) {
    if (current.has(rel)) {
      continue;
    }
    const targetPath = path.join(input.targetDir, rel);
    if (fs.existsSync(targetPath)) {
      fs.rmSync(targetPath, { force: true });
      deleted += 1;
      pruneEmptyDirs(path.dirname(targetPath), input.targetDir);
    }
  }

  for (const rel of targetFiles) {
    if (current.has(rel)) {
      continue;
    }
    const targetPath = path.join(input.targetDir, rel);
    if (fs.existsSync(targetPath)) {
      fs.rmSync(targetPath, { force: true });
      deleted += 1;
      pruneEmptyDirs(path.dirname(targetPath), input.targetDir);
    }
  }

  // Confirm the bytes of the managed projection, rather than treating a successful
  // copy call as proof that the generated files reflect the requested source.
  for (const rel of sourceFiles) {
    const target = path.join(input.targetDir, rel);
    assertSyncPathWithinRoot(input.targetDir, target);
    const stat = fs.lstatSync(target);
    if (!stat.isFile() || !fs.readFileSync(target).equals(fs.readFileSync(path.join(input.sourceDir, rel)))) {
      throw new Error("Context generated-file read-back failed");
    }
  }
  for (const rel of new Set([...previous, ...targetFiles])) {
    if (!current.has(rel) && fs.lstatSync(path.join(input.targetDir, rel), { throwIfNoEntry: false })) {
      throw new Error("Context generated-file removal not confirmed");
    }
  }
  writeLineManifest(input.manifestPath, sourceFiles);
  return { synced, deleted };
}
