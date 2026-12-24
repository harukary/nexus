import { describe, expect, it } from "vitest";
import type { FileContentResponse, GitDiffResponse } from "@nexus/client/types";
import {
  DIFF_PAGE_LINES,
  RevisionRangeCache,
  initialFileRange,
  mergeFileRange,
  mergeGitDiffPage
} from "../src/utils/incrementalContent";

function fileRange(revision: string, startLine: number, endLine: number, totalLines = 5_000): FileContentResponse {
  return {
    rootId: "primary",
    path: "src/large.ts",
    revision,
    language: "typescript",
    totalLines,
    startLine,
    endLine,
    hasMore: endLine < totalLines,
    isBinary: false,
    sizeBytes: 250_000,
    lines: Array.from({ length: endLine - startLine + 1 }, (_, index) => `line ${startLine + index}`)
  };
}

function diffPage(revision: string, lineOffset: number, lineCount: number, totalLines = 2_000): GitDiffResponse {
  return {
    rootId: "primary",
    comparison: "working",
    branch: "main",
    baseSha: "1234567",
    fetchedAt: "2026-12-03T00:00:00.000Z",
    path: "src/large.ts",
    isBinary: false,
    truncated: false,
    revision,
    lineOffset,
    lineCount,
    totalLines,
    hasMore: lineOffset + lineCount < totalLines,
    files: [{
      path: "src/large.ts",
      status: "M",
      additions: 1_000,
      deletions: 1_000,
      isBinary: false,
      hunks: [{
        header: "@@ -1,1000 +1,1000 @@",
        oldStart: 1,
        oldLines: 1_000,
        newStart: 1,
        newLines: 1_000,
        lines: Array.from({ length: lineCount }, (_, index) => ({
          type: (lineOffset + index) % 2 === 0 ? "del" as const : "add" as const,
          content: `const value${lineOffset + index} = ${lineOffset + index};`,
          oldLine: (lineOffset + index) % 2 === 0 ? lineOffset + index + 1 : null,
          newLine: (lineOffset + index) % 2 === 1 ? lineOffset + index + 1 : null
        }))
      }]
    }]
  };
}

describe("incremental file and diff windows", () => {
  it("requests an anchor neighborhood and merges only adjacent ranges of one revision", () => {
    expect(initialFileRange(2_500)).toEqual({ startLine: 2_400, endLine: 2_599 });
    const first = mergeFileRange(null, fileRange("rev-a", 2_400, 2_599));
    const next = mergeFileRange(first, fileRange("rev-a", 2_600, 2_799));
    expect(next).toMatchObject({ revision: "rev-a", startLine: 2_400, endLine: 2_799 });
    expect(next.lines).toHaveLength(400);

    const changed = mergeFileRange(next, fileRange("rev-b", 2_800, 2_999));
    expect(changed).toMatchObject({ revision: "rev-b", startLine: 2_800, endLine: 2_999 });
    expect(changed.lines).toHaveLength(200);
  });

  it("bounds the decoded range cache and keeps its most recently used entries", () => {
    const cache = new RevisionRangeCache(2);
    cache.set("a", mergeFileRange(null, fileRange("a", 1, 200)));
    cache.set("b", mergeFileRange(null, fileRange("b", 1, 200)));
    expect(cache.get("a")?.revision).toBe("a");
    cache.set("c", mergeFileRange(null, fileRange("c", 1, 200)));
    expect(cache.size).toBe(2);
    expect(cache.get("b")).toBeNull();
    expect(cache.get("a")?.revision).toBe("a");
  });

  it("appends only the next page of the same diff revision", () => {
    const first = diffPage("diff-a", 0, DIFF_PAGE_LINES);
    const merged = mergeGitDiffPage(first, diffPage("diff-a", DIFF_PAGE_LINES, DIFF_PAGE_LINES));
    expect(merged).toMatchObject({ revision: "diff-a", lineOffset: 0, lineCount: 500 });
    expect(merged.files[0]?.hunks[0]?.lines).toHaveLength(500);

    const changed = mergeGitDiffPage(merged, diffPage("diff-b", 500, DIFF_PAGE_LINES));
    expect(changed).toMatchObject({ revision: "diff-b", lineOffset: 500, lineCount: DIFF_PAGE_LINES });
  });

  it("measures bounded first payloads for representative 5k-line files and 2k-line diffs", () => {
    const fullFileBytes = Buffer.byteLength(JSON.stringify(fileRange("rev", 1, 5_000)));
    const filePageBytes = Buffer.byteLength(JSON.stringify(fileRange("rev", 2_400, 2_599)));
    const fullDiffBytes = Buffer.byteLength(JSON.stringify(diffPage("diff", 0, 2_000)));
    const diffPageBytes = Buffer.byteLength(JSON.stringify(diffPage("diff", 0, DIFF_PAGE_LINES)));

    expect(filePageBytes / fullFileBytes).toBeLessThan(0.06);
    expect(diffPageBytes / fullDiffBytes).toBeLessThan(0.15);
  });
});
