import { matchStandaloneArtifactLine } from "@nexus/client/artifactRef";

export interface MarkdownListItem {
  marker: string;
  text: string;
}

export interface MarkdownBlock {
  type: "heading" | "code" | "quote" | "list" | "table" | "hr" | "paragraph" | "artifact";
  level?: number;
  language?: string;
  content: string;
  artifactId?: string;
  alt?: string;
  items?: MarkdownListItem[];
  rows?: string[][];
}

export type InlineToken =
  | { type: "text"; text: string }
  | { type: "code"; text: string }
  | { type: "bold"; children: InlineToken[] }
  | { type: "italic"; children: InlineToken[] }
  | { type: "link"; label: string; url: string };

const HR_PATTERN = /^\s*([-*_])(?:\s*\1){2,}\s*$/;
const HEADING_PATTERN = /^(#{1,6})\s+(.+)$/;
const LIST_PATTERN = /^(\s*)([-*+]|\d+\.)\s+(.*)$/;

function isBlockStart(line: string): boolean {
  const trimmed = line.trim();
  return (
    trimmed.startsWith("```") ||
    HR_PATTERN.test(line) ||
    HEADING_PATTERN.test(line) ||
    trimmed.startsWith(">") ||
    LIST_PATTERN.test(line) ||
    matchStandaloneArtifactLine(line) !== null
  );
}

function normalizeTableLineBreaks(cell: string): string {
  // Convert <br>, <br/>, <br /> to newlines outside inline code spans.
  return cell
    .split(/(`[^`]*`)/g)
    .map((part, index) => (index % 2 === 1 ? part : part.replace(/<br\s*\/?>/gi, "\n")))
    .join("");
}

export function parseMarkdownBlocks(markdown: string): MarkdownBlock[] {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i += 1;
      continue;
    }

    if (line.trim().startsWith("```")) {
      const language = line.trim().slice(3).trim() || "text";
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i]!.trim().startsWith("```")) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ type: "code", language, content: codeLines.join("\n") });
      continue;
    }

    if (HR_PATTERN.test(line)) {
      blocks.push({ type: "hr", content: "" });
      i += 1;
      continue;
    }

    const artifactMatch = matchStandaloneArtifactLine(line);
    if (artifactMatch) {
      blocks.push({ type: "artifact", content: line, artifactId: artifactMatch.artifactId, alt: artifactMatch.alt });
      i += 1;
      continue;
    }

    const headingMatch = HEADING_PATTERN.exec(line);
    if (headingMatch) {
      blocks.push({ type: "heading", level: headingMatch[1]!.length, content: headingMatch[2]! });
      i += 1;
      continue;
    }

    if (line.trim().startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i]!.trim().startsWith(">")) {
        quoteLines.push(lines[i]!.trim().replace(/^>\s?/, ""));
        i += 1;
      }
      blocks.push({ type: "quote", content: quoteLines.join("\n") });
      continue;
    }

    if (line.includes("|") && i + 1 < lines.length && /^[\s|:-]+$/.test(lines[i + 1]!)) {
      const rows: string[][] = [];
      const parseRow = (raw: string) =>
        raw
          .trim()
          .replace(/^\|/, "")
          .replace(/\|$/, "")
          .split("|")
          .map((c) => normalizeTableLineBreaks(c.trim()));
      rows.push(parseRow(line));
      i += 2;
      while (i < lines.length && lines[i]!.includes("|") && lines[i]!.trim().length > 0) {
        rows.push(parseRow(lines[i]!));
        i += 1;
      }
      blocks.push({ type: "table", content: "", rows });
      continue;
    }

    if (LIST_PATTERN.test(line)) {
      const items: MarkdownListItem[] = [];
      while (i < lines.length) {
        const match = LIST_PATTERN.exec(lines[i]!);
        if (!match) break;
        const marker = /^\d+\.$/.test(match[2]!) ? match[2]! : "•";
        items.push({ marker, text: match[3]! });
        i += 1;
      }
      blocks.push({ type: "list", content: "", items });
      continue;
    }

    const paraLines: string[] = [line];
    i += 1;
    while (i < lines.length && lines[i]!.trim().length > 0 && !isBlockStart(lines[i]!)) {
      paraLines.push(lines[i]!);
      i += 1;
    }
    blocks.push({ type: "paragraph", content: paraLines.join("\n") });
  }

  return blocks;
}

const INLINE_PATTERN_SOURCE = "(`[^`]+`|\\*\\*(?=\\S)(?:(?!\\*\\*).)+?(?<=\\S)\\*\\*|(?<!\\*)\\*(?=\\S)[^*\\r\\n]+?(?<=\\S)\\*(?!\\*)|(?<!!)\\[[^\\]\\r\\n]+\\]\\([^()\\r\\n]+\\))";

export function parseInlineMarkdown(raw: string, depth = 0): InlineToken[] {
  if (!raw) return [];
  if (depth > 4) return [{ type: "text", text: raw }];

  const tokens: InlineToken[] = [];
  let cursor = 0;
  const pattern = new RegExp(INLINE_PATTERN_SOURCE, "g");
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(raw)) !== null) {
    if (match.index > cursor) {
      tokens.push({ type: "text", text: raw.slice(cursor, match.index) });
    }
    const tok = match[0]!;
    if (tok.startsWith("`") && tok.endsWith("`") && tok.length >= 2) {
      tokens.push({ type: "code", text: tok.slice(1, -1) });
    } else if (tok.startsWith("**") && tok.endsWith("**") && tok.length >= 4) {
      tokens.push({ type: "bold", children: parseInlineMarkdown(tok.slice(2, -2), depth + 1) });
    } else if (tok.startsWith("*") && tok.endsWith("*") && tok.length >= 2) {
      tokens.push({ type: "italic", children: parseInlineMarkdown(tok.slice(1, -1), depth + 1) });
    } else {
      const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(tok);
      if (link) {
        const url = link[2]!.trim().replace(/^<(.+)>$/, "$1");
        tokens.push({ type: "link", label: link[1]!, url });
      } else {
        tokens.push({ type: "text", text: tok });
      }
    }
    cursor = match.index + tok.length;
  }

  if (cursor < raw.length) {
    tokens.push({ type: "text", text: raw.slice(cursor) });
  }
  return tokens;
}

export function isSafeExternalUrl(url: string): boolean {
  return /^https?:\/\/[^\s]+$/i.test(url.trim());
}

export function isFileSchemeUrl(url: string): boolean {
  return /^file:\/\//i.test(url.trim());
}

function inlineTextLengthUnits(raw: string): number {
  const plain = raw
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[`*]/g, "")
    .trim();
  let units = 0;
  for (const ch of plain) {
    units += ch.charCodeAt(0) > 0x7f ? 1.0 : 0.58;
  }
  return units;
}

/**
 * Computes consistent column widths for a markdown table so columns align
 * vertically and long cells wrap cleanly without forcing the table to fit the viewport.
 */
export function estimateTableColumnWidths(
  rows: readonly (readonly string[])[],
  fontSize: number,
  options?: { minWidth?: number; maxWidth?: number; padding?: number }
): number[] {
  const minWidth = options?.minWidth ?? 92;
  const maxWidth = options?.maxWidth ?? 240;
  const padding = options?.padding ?? 24;
  const colCount = rows.reduce((max, row) => Math.max(max, row.length), 0);
  const widths: number[] = [];
  for (let c = 0; c < colCount; c++) {
    let maxUnits = 0;
    for (const row of rows) {
      const cell = row[c] ?? "";
      for (const line of cell.split("\n")) {
        const units = inlineTextLengthUnits(line);
        if (units > maxUnits) maxUnits = units;
      }
    }
    const estimated = Math.round(maxUnits * fontSize + padding);
    widths.push(Math.min(maxWidth, Math.max(minWidth, estimated)));
  }
  return widths;
}
