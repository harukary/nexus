import fs from "node:fs";
import path from "node:path";

import { resolvePathLike } from "../config/paths.js";
import { isProtectedProjectPath, isWithinRoot } from "./workspace-reader.js";
export {isProtectedProjectPath} from "./workspace-reader.js";

export class ProjectPathError extends Error {
  constructor(
    public readonly code: "project_path_not_absolute" | "project_path_not_allowed" | "project_path_not_directory" | "project_path_unreadable"
  ) {
    super(code);
    this.name = "ProjectPathError";
  }
}

function projectRootAliases(roots: string[]) {
  return roots.flatMap((root) => {
    const lexical = resolvePathLike(root);
    try {
      const canonical = fs.realpathSync.native(lexical);
      return fs.statSync(canonical).isDirectory() ? [{ lexical, canonical }] : [];
    } catch {
      return [];
    }
  });
}

export function canonicalProjectRoots(roots: string[]): string[] {
  return [...new Set(projectRootAliases(roots).map(({ canonical }) => canonical))];
}

/** `canonicalPath` must already be a real path. */
export function isDevicePathAllowed(canonicalPath: string, allowedRoots: string[]): boolean {
  return !isProtectedProjectPath(canonicalPath) &&
    canonicalProjectRoots(allowedRoots).some((root) => isWithinRoot(root, canonicalPath));
}

export function directoryAccessError(error: unknown): ProjectPathError {
  const { code } = error as NodeJS.ErrnoException;
  return new ProjectPathError(code === "ENOENT" || code === "ENOTDIR" ? "project_path_not_directory" : "project_path_unreadable");
}

function readDirectoryLink(candidate: string) {
  try {
    const stat = fs.lstatSync(candidate);
    if (stat.isSymbolicLink()) return fs.readlinkSync(candidate);
    if (stat.isDirectory()) return null;
  } catch (error) {
    throw directoryAccessError(error);
  }
  throw new ProjectPathError("project_path_not_directory");
}

function resolveAllowedDirectory(target: string, allowedRoots: string[]): string {
  const anchors = projectRootAliases(allowedRoots).flatMap(({ lexical, canonical }) => [
    { anchor: lexical, canonical }, { anchor: canonical, canonical }
  ]).sort((left, right) => right.anchor.length - left.anchor.length);

  // Walk directory links before probing their targets so even dangling out-of-root links are denied.
  for (let links = 0; links <= 40; links++) {
    const matched = anchors.find(({ anchor }) => isWithinRoot(anchor, target));
    if (!matched || isProtectedProjectPath(target) || isProtectedProjectPath(matched.canonical)) {
      throw new ProjectPathError("project_path_not_allowed");
    }
    let current = matched.canonical;
    const relative = path.relative(matched.anchor, target);
    const components = relative ? relative.split(path.sep) : [];
    let followedLink = false;
    for (const [index, entry] of components.entries()) {
      const requested = path.join(current, entry);
      const link = readDirectoryLink(requested);
      if (link !== null) {
        target = path.resolve(current, link, ...components.slice(index + 1));
        followedLink = true;
        break;
      }
      current = requested;
    }
    if (!followedLink) {
      try {
        current = fs.realpathSync.native(current);
      } catch (error) {
        throw directoryAccessError(error);
      }
      if (isProtectedProjectPath(current) || !anchors.some(({ canonical }) => isWithinRoot(canonical, current))) {
        throw new ProjectPathError("project_path_not_allowed");
      }
      try {
        fs.accessSync(current, fs.constants.R_OK | fs.constants.X_OK);
      } catch (error) {
        throw directoryAccessError(error);
      }
      return current;
    }
  }
  throw new ProjectPathError("project_path_not_allowed");
}

/**
 * Resolves an absolute or home-relative path to an existing directory.
 * A null root list is reserved for unrestricted local administrator registration.
 */
export function resolveProjectDirectory(requestedPath: string, allowedRoots: string[] | null): string {
  if (requestedPath.includes("\0") || (allowedRoots && requestedPath.split("/").includes(".."))) {
    throw new ProjectPathError("project_path_not_allowed");
  }
  if (!path.isAbsolute(requestedPath) && requestedPath !== "~" && !requestedPath.startsWith("~/")) {
    throw new ProjectPathError("project_path_not_absolute");
  }
  const resolved = resolvePathLike(requestedPath);
  if (allowedRoots) return resolveAllowedDirectory(resolved, allowedRoots);

  try {
    const canonical = fs.realpathSync.native(resolved);
    if (fs.statSync(canonical).isDirectory()) return canonical;
  } catch (error) {
    throw directoryAccessError(error);
  }
  throw new ProjectPathError("project_path_not_directory");
}
