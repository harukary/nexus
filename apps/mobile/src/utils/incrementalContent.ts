import type { FileContentResponse, GitDiffFile, GitDiffHunk, GitDiffResponse } from "@nexus/client/types";

export const FILE_PAGE_LINES = 200;
export const DIFF_PAGE_LINES = 250;
export const MAX_CACHED_FILE_LINES = 1_200;

export interface LoadedFileContent extends FileContentResponse {
  hasMoreBefore: boolean;
}

export function initialFileRange(anchorLine?: number): { startLine: number; endLine: number } {
  if (!anchorLine || anchorLine <= 1) return { startLine: 1, endLine: FILE_PAGE_LINES };
  const startLine = Math.max(1, anchorLine - Math.floor(FILE_PAGE_LINES / 2));
  return { startLine, endLine: startLine + FILE_PAGE_LINES - 1 };
}

function asLoaded(range: FileContentResponse): LoadedFileContent {
  return { ...range, hasMoreBefore: range.startLine > 1 };
}

/** Merge only adjacent ranges from the exact same file revision. */
export function mergeFileRange(
  current: LoadedFileContent | null,
  incoming: FileContentResponse,
  maxLines = MAX_CACHED_FILE_LINES
): LoadedFileContent {
  if (
    !current ||
    current.rootId !== incoming.rootId ||
    current.path !== incoming.path ||
    current.revision !== incoming.revision ||
    incoming.startLine > current.endLine + 1 ||
    incoming.endLine < current.startLine - 1
  ) {
    return asLoaded(incoming);
  }

  const startLine = Math.min(current.startLine, incoming.startLine);
  const endLine = Math.max(current.endLine, incoming.endLine);
  const lines = new Array<string>(endLine - startLine + 1);
  current.lines.forEach((line, index) => { lines[current.startLine - startLine + index] = line; });
  incoming.lines.forEach((line, index) => { lines[incoming.startLine - startLine + index] = line; });

  const bounded = Math.max(FILE_PAGE_LINES, maxLines);
  const loadedEarlier = incoming.startLine < current.startLine;
  let keptStart = startLine;
  let keptLines = lines;
  if (lines.length > bounded) {
    if (loadedEarlier) {
      keptLines = lines.slice(0, bounded);
    } else {
      keptLines = lines.slice(lines.length - bounded);
      keptStart = endLine - bounded + 1;
    }
  }
  const keptEnd = keptStart + keptLines.length - 1;
  return {
    ...incoming,
    startLine: keptStart,
    endLine: keptEnd,
    lines: keptLines,
    hasMoreBefore: keptStart > 1,
    hasMore: keptEnd < incoming.totalLines
  };
}

/** Small LRU used only for already-decoded text windows; revisions are part of each value. */
export class RevisionRangeCache {
  private readonly entries = new Map<string, LoadedFileContent>();

  constructor(private readonly maxEntries = 8) {}

  get(key: string): LoadedFileContent | null {
    const value = this.entries.get(key);
    if (!value) return null;
    this.entries.delete(key);
    this.entries.set(key, value);
    return value;
  }

  set(key: string, value: LoadedFileContent): void {
    this.entries.delete(key);
    this.entries.set(key, value);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  deleteMatching(predicate:(key:string)=>boolean):void {for(const key of this.entries.keys())if(predicate(key))this.entries.delete(key);}

  get size(): number {
    return this.entries.size;
  }
}

export const fileRangeCache=new RevisionRangeCache(8);
export function clearFileRangeCache(serverId:string){fileRangeCache.deleteMatching(key=>{try{return JSON.parse(key)[0]===serverId;}catch{return false;}});}

function mergeHunks(left: GitDiffHunk[], right: GitDiffHunk[]): GitDiffHunk[] {
  const merged = left.map((hunk) => ({ ...hunk, lines: [...hunk.lines] }));
  for (const hunk of right) {
    const last = merged.at(-1);
    if (last?.header === hunk.header) last.lines.push(...hunk.lines);
    else merged.push({ ...hunk, lines: [...hunk.lines] });
  }
  return merged;
}

function mergeDiffFiles(left: GitDiffFile[], right: GitDiffFile[]): GitDiffFile[] {
  const byPath = new Map(left.map((file) => [file.path, { ...file, hunks: file.hunks.map((h) => ({ ...h, lines: [...h.lines] })) }]));
  for (const file of right) {
    const current = byPath.get(file.path);
    byPath.set(file.path, current ? { ...current, hunks: mergeHunks(current.hunks, file.hunks) } : file);
  }
  return [...byPath.values()];
}

/** Append a diff page only when it is the next page of the same immutable revision. */
export function mergeGitDiffPage(current: GitDiffResponse | null, incoming: GitDiffResponse): GitDiffResponse {
  if (
    !current ||
    current.revision !== incoming.revision ||
    current.path !== incoming.path ||
    current.comparison !== incoming.comparison ||
    incoming.lineOffset !== current.lineOffset + current.lineCount
  ) {
    return incoming;
  }
  return {
    ...incoming,
    lineOffset: current.lineOffset,
    lineCount: current.lineCount + incoming.lineCount,
    files: mergeDiffFiles(current.files, incoming.files)
  };
}
