import fs from "node:fs";
import path from "node:path";

import {
  canonicalProjectRoots, directoryAccessError, isProtectedProjectPath, ProjectPathError, resolveProjectDirectory
} from "./project-directory.js";
import { isWithinRoot } from "./workspace-reader.js";

const PAGE_SIZE = 100;
const HIDDEN_DIRECTORY_NAMES = new Set([
  "node_modules", "vendor", "build", "dist", "target", "coverage", "cache", "caches",
  "deriveddata", "__pycache__", "system", "library", "applications", "private", "volumes"
]);
const normallyHiddenFolder = (name: string) => name.startsWith(".") || HIDDEN_DIRECTORY_NAMES.has(name.toLowerCase());

export function isProjectFolderName(name: string): boolean {
  return name === name.trim() && name.length > 0 && Buffer.byteLength(name) <= 255 &&
    name !== "." && name !== ".." && !/[\\/\x00-\x1f\x7f]/.test(name) && !isProtectedProjectPath(name);
}

export function projectDestinationExists(destination: string): boolean {
  try {
    return Boolean(fs.lstatSync(destination, { throwIfNoEntry: false }));
  } catch (error) {
    throw directoryAccessError(error);
  }
}

export function accessibleProjectRoots(configuredRoots: string[]) {
  return canonicalProjectRoots(configuredRoots).filter((root) => {
    if (isProtectedProjectPath(root)) return false;
    try {
      fs.accessSync(root, fs.constants.R_OK | fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

export async function listProjectFolders(input: {
  roots: string[];
  path?: string | undefined;
  prefix?: string | undefined;
  after?: string | undefined;
  folderName?: string | undefined;
  registered: (path: string) => { id: string; name: string } | null;
}) {
  const roots = accessibleProjectRoots(input.roots);
  const currentPath = input.path ? resolveProjectDirectory(input.path, input.roots) : roots[0] ?? null;
  const empty = { roots, currentPath, parentPath: null, entries: [], nextCursor: null, registered: null, destinationExists: null };
  if (!currentPath) return empty;

  const parent = path.dirname(currentPath);
  const parentPath = parent !== currentPath && roots.some((root) => isWithinRoot(root, parent)) ? parent : null;
  if (input.folderName !== undefined) {
    return {
      ...empty, parentPath,
      destinationExists: projectDestinationExists(path.join(currentPath, input.folderName))
    };
  }
  let contents: fs.Dirent[];
  try {
    contents = await fs.promises.readdir(currentPath, { withFileTypes: true });
  } catch (error) {
    throw directoryAccessError(error);
  }
  const candidates = contents.filter((entry) =>
    (entry.isDirectory() || entry.isSymbolicLink()) &&
    !normallyHiddenFolder(entry.name) &&
    entry.name.toLowerCase().startsWith(input.prefix?.toLowerCase() ?? "") &&
    (input.after === undefined || entry.name > input.after)
  ).sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);

  const entries: Array<{ name: string; path: string; registered: { id: string; name: string } | null }> = [];
  for (const entry of candidates) {
    try {
      const lexical = path.join(currentPath, entry.name);
      if (isProtectedProjectPath(lexical)) continue;
      const canonical = entry.isSymbolicLink() ? resolveProjectDirectory(lexical, input.roots) : lexical;
      if (entry.isSymbolicLink() && path.relative(currentPath, canonical).split(path.sep)
        .some((name) => name !== ".." && normallyHiddenFolder(name))) continue;
      entries.push({ name: entry.name, path: canonical, registered: input.registered(canonical) });
    } catch (error) {
      if (error instanceof ProjectPathError) continue;
      throw error;
    }
    if (entries.length > PAGE_SIZE) break;
  }
  const page = entries.slice(0, PAGE_SIZE);
  return {
    roots, currentPath, parentPath, entries: page,
    nextCursor: entries.length > PAGE_SIZE ? page.at(-1)!.name : null,
    registered: input.registered(currentPath),
    destinationExists: null
  };
}
