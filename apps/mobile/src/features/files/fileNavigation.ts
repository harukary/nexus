import type { FileSource } from "@nexus/client/types";

export type FileLocation =
  | { kind: "directory"; path: string }
  | { kind: "file"; path: string; line?: number };

export const ROOT_DIRECTORY: FileLocation = { kind: "directory", path: "" };

export function fileSourceKey(source: FileSource): readonly string[] {
  switch (source.kind) {
    case "project": return [source.kind, source.projectId, source.rootId];
    case "thread": return [source.kind, source.conversationId, source.rootId];
    case "repository-skill": return [source.kind, source.projectId, source.checkoutRootId, source.skillName];
    case "shared-skill": return [source.kind, source.packageId];
  }
}

export function parentDirectory(path: string): string {
  const separator = path.lastIndexOf("/");
  return separator < 0 ? "" : path.slice(0, separator);
}

/** Resolve a Markdown target within the current file source. Existence and kind come from the server. */
export function relativeFileTarget(currentPath: string, target: string, inlineCode = false) {
  if (inlineCode && !/^(?:\.{1,2}\/|[\w.@-]+\/)[\w./@%+-]+\/?$|^[\w@+-]+\.[\w.-]+$/u.test(target)) return null;
  const [raw, fragment] = target.split("#", 2);
  if (!raw || raw.includes("?")) return null;
  let relative: string;
  try {
    relative = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (/^(?:\/|~|[\w+.-]+:)|[\\\x00-\x1f\x7f]/u.test(relative)) return null;
  const parts = parentDirectory(currentPath).split("/").filter(Boolean);
  for (const component of relative.split("/")) {
    if (!component || component === ".") continue;
    if (component === "..") {
      if (!parts.length) return null;
      parts.pop();
    } else {
      parts.push(component);
    }
  }
  const line = Number(/^L([1-9]\d*)(?:-L?\d+)?$/i.exec(fragment ?? "")?.[1]);
  return { path: parts.join("/"), ...(Number.isSafeInteger(line) && line > 0 ? { line } : {}) };
}

type FileVisit = { location: FileLocation; id: number };
export type FileHistory = { current: FileVisit; previous: FileVisit[]; nextId: number };

export function initialFileHistory(location: FileLocation, source: FileSource): FileHistory {
  return {
    current: { location, id: 1 },
    previous: (source.kind === "project"||source.kind==="thread") && location.path ? [{ location: ROOT_DIRECTORY, id: 0 }] : [],
    nextId: 2,
  };
}

export function visitFileLocation(history: FileHistory, location: FileLocation): FileHistory {
  const current = history.current.location;
  if (current.kind === location.kind && current.path === location.path &&
      (current.kind !== "file" || location.kind !== "file" || current.line === location.line)) return history;
  return {
    current: { location, id: history.nextId },
    previous: [...history.previous, history.current],
    nextId: history.nextId + 1,
  };
}

/**
 * FlatList can emit a zero offset and measure only part of its virtualized
 * content on mount. Keep the saved target until the native scroll reaches it
 * (or the user starts dragging), and retry as the content is measured.
 */
export function createFileListScrollRestoration(savedOffset: number | undefined) {
  let pending = savedOffset !== undefined && savedOffset > 0 ? savedOffset : null;
  let viewportHeight = 0;
  let contentHeight = 0;

  return {
    initialIndex(rowHeight: number, itemCount: number): number | undefined {
      if (!savedOffset || itemCount === 0) return undefined;
      return Math.max(0, Math.min(itemCount - 1, Math.floor(savedOffset / rowHeight)));
    },
    layout(measured: { viewportHeight?: number; contentHeight?: number }): number | null {
      viewportHeight = measured.viewportHeight ?? viewportHeight;
      contentHeight = measured.contentHeight ?? contentHeight;
      if (pending === null || viewportHeight <= 0 || contentHeight <= viewportHeight) return null;
      return Math.min(pending, contentHeight - viewportHeight);
    },
    acceptOffset(offset: number): boolean {
      if (pending !== null && Math.abs(offset - pending) > 1) return false;
      pending = null;
      return true;
    },
    interrupt() { pending = null; },
  };
}

export function previousFileLocation(history: FileHistory): FileHistory {
  const previous = history.previous.at(-1);
  return previous ? { ...history, current: previous, previous: history.previous.slice(0, -1) } : history;
}
