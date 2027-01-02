import fs from "node:fs";
import path from "node:path";
import {
  assertRootPath,
  isExcludedRootPath,
  normalizeSafeRelPath,
  readRootFileBytes,
  resolveWorkspaceEntry,
  WorkspaceReadError,
  type RegisteredProjectRoot
} from "./workspace-reader.js";
import { classifyWorkspacePath } from "./workspace-path-policy.mjs";
import { extractPageTitle, MAX_PAGE_HTML_BYTES } from "./page-renderer.js";

export const PAGE_FILE_NAME = "index.html";
const MAX_DEPTH = 6;
const MAX_DIRECTORIES = 500;
const MAX_PAGES_PER_FOLDER = 200;
const MAX_CACHED_TITLES = 2000;

export interface PageEntry {
  /** Relative to the root, so it also works as the file path. */
  path: string;
  title: string;
  mtimeMs: number;
}

const titles = new Map<string, { stamp: string; title: string }>();

function pageTitle(root: RegisteredProjectRoot, relPath: string, stat: fs.Stats): string {
  const key = path.join(root.canonicalPath, relPath);
  const stamp = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  const cached = titles.get(key);
  if (cached?.stamp === stamp) return cached.title;
  let title = "";
  try {
    title = extractPageTitle(readRootFileBytes(root.canonicalPath, relPath, MAX_PAGE_HTML_BYTES).buffer.toString("utf8"));
  } catch (error) {
    if (!(error instanceof WorkspaceReadError)) throw error;
  }
  // The folder name identifies a page that has no title of its own.
  title ||= path.basename(path.dirname(key));
  if (titles.size >= MAX_CACHED_TITLES) titles.clear();
  titles.set(key, { stamp, title });
  return title;
}

/** Validates a folder to register and returns its normalized path. Build output may be chosen explicitly. */
export function resolvePageFolder(root: RegisteredProjectRoot, rawPath: string): string {
  const relPath = normalizeSafeRelPath(rawPath);
  assertRootPath(root, relPath);
  if (!resolveWorkspaceEntry(root.canonicalPath, relPath).stat.isDirectory()) {
    throw new WorkspaceReadError("not_directory", "not a directory");
  }
  return relPath;
}

/** Every `index.html` under a registered folder, newest first. Symlinks, dot folders and dependencies are skipped. */
export function listFolderPages(root: RegisteredProjectRoot, folder: string): { pages: PageEntry[]; truncated: boolean } {
  const start = resolvePageFolder(root, folder);
  const pages: PageEntry[] = [];
  const queue: Array<{ rel: string; depth: number }> = [{ rel: start, depth: 0 }];
  let truncated = false;
  for (let visited = 0; visited < queue.length; visited += 1) {
    if (visited >= MAX_DIRECTORIES || pages.length >= MAX_PAGES_PER_FOLDER) {
      truncated = true;
      break;
    }
    const { rel, depth } = queue[visited]!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(resolveWorkspaceEntry(root.canonicalPath, rel).fullPath, { withFileTypes: true });
    } catch {
      // A folder removed during the scan is skipped.
      continue;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isFile() && entry.name === PAGE_FILE_NAME) {
        try {
          const { stat } = resolveWorkspaceEntry(root.canonicalPath, child);
          pages.push({ path: child, title: pageTitle(root, child, stat), mtimeMs: Math.round(stat.mtimeMs) });
        } catch (error) {
          if (!(error instanceof WorkspaceReadError)) throw error;
        }
      } else if (entry.isDirectory()) {
        // Judged by its own name: the registered folder may itself be build output.
        const policy = classifyWorkspacePath(entry.name);
        if (entry.name.startsWith(".") || policy.normallyHidden || policy.sensitive || isExcludedRootPath(root, child)) continue;
        if (depth >= MAX_DEPTH) truncated = true;
        else queue.push({ rel: child, depth: depth + 1 });
      }
    }
  }
  pages.sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path));
  return { pages, truncated };
}
