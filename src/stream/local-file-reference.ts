import path from "node:path";
import { fileURLToPath } from "node:url";
import { isInlineTextExtension } from "./attachment-policy.js";

type LocalFileReference = { fileName: string; start?: string; end?: string };

function parseLocalFileReference(raw: string): LocalFileReference | null {
  let target = raw.trim().replace(/\s+"[^"]*"$/, "").trim();
  if (target.startsWith("<") && target.endsWith(">")) target = target.slice(1, -1);
  if (!target || /^(?:https?:|\/\/|#)/i.test(target)) return null;
  const range = target.match(/(?:#L?(\d+)(?:-L?(\d+))?|:(\d+)(?:-(\d+))?)$/i);
  if (range) target = target.slice(0, range.index);
  if (/^file:\/\//i.test(target)) {
    try { target = fileURLToPath(target); } catch { return null; }
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(target)) {
    return null;
  } else if (!target.startsWith("/") && !/^(?:\.\.?\/|~\/)/.test(target) &&
      !/^[^\s]+\.[a-z0-9]{1,16}$/i.test(target)) {
    return null;
  }
  const fileName = path.posix.basename(target);
  if (!fileName || fileName === "." || fileName === "..") return null;
  const start = range?.[1] ?? range?.[3];
  const end = range?.[2] ?? range?.[4];
  return { fileName, ...(start ? { start } : {}), ...(end ? { end } : {}) };
}

/** A source citation is not an instruction to upload the referenced file. */
export function isLocalSourceReference(target: string, match: string, line: string): boolean {
  const reference = parseLocalFileReference(target);
  if (!reference) return false;
  if (reference.start) return true;
  const extension = path.extname(reference.fileName).toLowerCase();
  if (!isInlineTextExtension(extension) && extension !== ".html" && extension !== ".css") return false;
  const standalone = line.trim().replace(/^(?:[-*+]|\d+[.)])\s+/, "") === match.trim();
  return !standalone;
}

/** Keep fenced examples literal while processing complete Markdown prose lines. */
export function* markdownLines(text: string): Iterable<{ line: string; code: boolean }> {
  let fence: string | undefined;
  for (const line of text.split("\n")) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) {
      yield { line, code: true };
      if (marker && marker[1]![0] === fence[0] && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = undefined;
    } else if (marker) {
      fence = marker[1];
      yield { line, code: true };
    } else {
      yield { line, code: false };
    }
  }
}
