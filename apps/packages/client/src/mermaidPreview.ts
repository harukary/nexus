import { clampPreviewHeight } from "./htmlPreview";

export const MERMAID_PREVIEW_LANGUAGE = "mermaid";

export const MAX_MERMAID_PREVIEW_BYTES = 32_768;
export const MAX_MERMAID_LINES = 500;
export const MAX_MERMAID_NODES = 40;
export const MAX_MERMAID_EDGES = 80;
export const MAX_MERMAID_SEQUENCE_PARTICIPANTS = 12;
export const MAX_MERMAID_SEQUENCE_EVENTS = 60;
export const MAX_MERMAID_LABEL_LENGTH = 160;

export type MermaidDiagramType = "flowchart" | "sequence";

export type MermaidParseError =
  | "empty"
  | "too_large"
  | "unsupported_type"
  | "unsupported_syntax"
  | "unsafe_directive"
  | "too_complex"
  | "syntax_error";

export interface MermaidPreviewSpec {
  type: MermaidDiagramType;
  title: string;
  height: number;
  width: number;
  svg: string;
  byteLength: number;
}

export type MermaidPreviewResult =
  | { ok: true; value: MermaidPreviewSpec }
  | { ok: false; error: MermaidParseError; byteLength: number; detail?: string };

const utf8Encoder = new TextEncoder();

export function isMermaidLanguage(language: string): boolean {
  return language.trim().toLowerCase() === MERMAID_PREVIEW_LANGUAGE;
}

export function formatMermaidFallbackReason(error: MermaidParseError): string {
  switch (error) {
    case "empty":
      return "";
    case "too_large":
      return "too large for preview";
    case "unsupported_type":
      return "unsupported diagram type";
    case "unsupported_syntax":
      return "unsupported syntax";
    case "unsafe_directive":
      return "unsafe directive blocked";
    case "too_complex":
      return "too complex for preview";
    case "syntax_error":
      return "syntax error";
  }
}

/** Strict XML text/attribute escaping with ASCII control characters stripped. */
function escapeXml(raw: string): string {
  return raw
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function cleanLabel(raw: string): string {
  const normalized = raw
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
    .replace(/\r\n/g, "\n")
    .trim();
  if (normalized.length <= MAX_MERMAID_LABEL_LENGTH) return normalized;
  return normalized.slice(0, MAX_MERMAID_LABEL_LENGTH).trimEnd() + "…";
}

function estimateCharUnits(text: string): number {
  let units = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    units += code > 0x7f ? 1.75 : 1.0;
  }
  return units;
}

/** Splits explicit `<br>` / newline breaks and wraps long lines deterministically. */
function wrapLabelLines(raw: string, maxUnitsPerLine: number, maxLines = 4): string[] {
  const cleaned = cleanLabel(raw);
  if (!cleaned) return [""];
  const explicitLines = cleaned
    .replace(/<br\s*\/?>/gi, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line, idx, arr) => line.length > 0 || arr.length === 1);

  const out: string[] = [];
  for (const sourceLine of explicitLines) {
    if (out.length >= maxLines) break;
    if (estimateCharUnits(sourceLine) <= maxUnitsPerLine) {
      out.push(sourceLine);
      continue;
    }
    let current = "";
    let currentUnits = 0;
    const tokens = sourceLine.split(/(\s+)/).filter((t) => t.length > 0);
    for (const token of tokens) {
      if (out.length >= maxLines) break;
      const isSpace = /^\s+$/.test(token);
      if (isSpace) {
        if (current.length > 0 && currentUnits + 1 <= maxUnitsPerLine) {
          current += " ";
          currentUnits += 1;
        }
        continue;
      }
      const tokenUnits = estimateCharUnits(token);
      if (current.length > 0 && currentUnits + tokenUnits <= maxUnitsPerLine) {
        current += token;
        currentUnits += tokenUnits;
        continue;
      }
      if (current.length > 0) {
        out.push(current.trimEnd());
        current = "";
        currentUnits = 0;
        if (out.length >= maxLines) break;
      }
      if (tokenUnits <= maxUnitsPerLine) {
        current = token;
        currentUnits = tokenUnits;
      } else {
        // Hard-wrap very long unbroken tokens (identifiers, CJK phrases).
        for (const ch of token) {
          const u = estimateCharUnits(ch);
          if (currentUnits + u > maxUnitsPerLine && current.length > 0) {
            out.push(current);
            current = "";
            currentUnits = 0;
            if (out.length >= maxLines) break;
          }
          current += ch;
          currentUnits += u;
        }
      }
    }
    if (current.length > 0 && out.length < maxLines) {
      out.push(current.trimEnd());
    }
  }
  return out.length > 0 ? out : [""];
}

function measureWrappedText(lines: readonly string[], fontSize: number, lineHeight: number): { width: number; height: number } {
  let maxUnits = 1;
  for (const line of lines) {
    maxUnits = Math.max(maxUnits, estimateCharUnits(line));
  }
  return {
    width: Math.ceil(maxUnits * (fontSize * 0.62)),
    height: Math.max(lineHeight, lines.length * lineHeight),
  };
}

function renderTextLinesSvg(
  lines: readonly string[],
  cx: number,
  cy: number,
  fontSize: number,
  lineHeight: number,
  fill: string,
  fontWeight = 500,
): string {
  const totalHeight = lines.length * lineHeight;
  const firstY = cy - totalHeight / 2 + lineHeight * 0.72;
  const parts: string[] = [
    `<text x="${Math.round(cx)}" text-anchor="middle" fill="${fill}" font-size="${fontSize}" font-weight="${fontWeight}" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,Hiragino Sans,Noto Sans JP,sans-serif">`,
  ];
  for (let i = 0; i < lines.length; i++) {
    const y = Math.round(firstY + i * lineHeight);
    parts.push(`<tspan x="${Math.round(cx)}" y="${y}">${escapeXml(lines[i]!)}</tspan>`);
  }
  parts.push("</text>");
  return parts.join("");
}

function unquoteLabel(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"');
  }
  return trimmed;
}

// ============================================================================
// Flowchart / Graph Parser & Layered SVG Layout
// ============================================================================

type FlowDirection = "TD" | "TB" | "BT" | "LR" | "RL";
type FlowNodeShape = "rect" | "round" | "stadium" | "diamond" | "circle" | "cylinder" | "subroutine" | "hexagon";
type FlowEdgeStyle = "solid" | "dashed" | "thick";

interface FlowNode {
  id: string;
  label: string;
  shape: FlowNodeShape;
  explicit: boolean;
  order: number;
}

interface FlowEdge {
  from: string;
  to: string;
  label?: string;
  style: FlowEdgeStyle;
  arrowEnd: boolean;
  arrowStart: boolean;
}

interface ParsedFlowchart {
  direction: FlowDirection;
  nodes: FlowNode[];
  edges: FlowEdge[];
}

const FLOW_HEADER_RE = /^(?:flowchart|graph)(?:\s+(TD|TB|BT|LR|RL))?\s*;?\s*$/i;
const FLOW_UNSAFE_STMT_RE = /^(?:click)\b/i;
const FLOW_STYLE_STMT_RE = /^(?:style|classDef|linkStyle)\b/i;
const FLOW_UNSUPPORTED_STMT_RE = /^(?:subgraph|end|class|direction|accTitle|accDescr)\b/i;

function splitStatementsOnLine(line: string): string[] {
  const parts: string[] = [];
  let current = "";
  let inQuote = false;
  let bracketDepth = 0;
  let parenDepth = 0;
  let braceDepth = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === '"' && line[i - 1] !== "\\") {
      inQuote = !inQuote;
      current += ch;
      continue;
    }
    if (!inQuote) {
      if (ch === "[") bracketDepth++;
      else if (ch === "]" && bracketDepth > 0) bracketDepth--;
      else if (ch === "(") parenDepth++;
      else if (ch === ")" && parenDepth > 0) parenDepth--;
      else if (ch === "{") braceDepth++;
      else if (ch === "}" && braceDepth > 0) braceDepth--;
      else if (ch === ";" && bracketDepth === 0 && parenDepth === 0 && braceDepth === 0) {
        if (current.trim()) parts.push(current.trim());
        current = "";
        continue;
      }
    }
    current += ch;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

interface NodeToken {
  id: string;
  label?: string;
  shape?: FlowNodeShape;
}

interface EdgeOp {
  style: FlowEdgeStyle;
  arrowStart: boolean;
  arrowEnd: boolean;
  label?: string;
}

function readNodeToken(
  input: string,
  start: number,
): { ok: true; node: NodeToken; next: number } | { ok: false; error: MermaidParseError } {
  let i = start;
  while (i < input.length && /\s/.test(input[i]!)) i++;
  if (i >= input.length) return { ok: false, error: "syntax_error" };

  // Scan node identifier without eating edge operators (--, -., ->, ==).
  const idStart = i;
  if (!/[A-Za-z0-9_]/.test(input[i]!)) return { ok: false, error: "syntax_error" };
  i++;
  while (i < input.length) {
    const ch = input[i]!;
    if (/[A-Za-z0-9_]/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "-" && i + 1 < input.length && /[A-Za-z0-9_]/.test(input[i + 1]!)) {
      // Single hyphen inside identifier (e.g. `api-gateway`), not `--` / `-.` / `->`.
      i++;
      continue;
    }
    break;
  }
  const id = input.slice(idStart, i);
  if (!id) return { ok: false, error: "syntax_error" };

  // Check for unsupported class shorthand `:::`.
  if (input.startsWith(":::", i)) {
    return { ok: false, error: "unsupported_syntax" };
  }

  // Check for optional node shape delimiter immediately following the ID.
  const shapeSpecs: ReadonlyArray<{ open: string; close: string; shape: FlowNodeShape }> = [
    { open: "([", close: "])", shape: "stadium" },
    { open: "[(", close: ")]", shape: "cylinder" },
    { open: "((", close: "))", shape: "circle" },
    { open: "{{", close: "}}", shape: "hexagon" },
    { open: "[[", close: "]]", shape: "subroutine" },
    { open: "[", close: "]", shape: "rect" },
    { open: "(", close: ")", shape: "round" },
    { open: "{", close: "}", shape: "diamond" },
  ];

  for (const spec of shapeSpecs) {
    if (!input.startsWith(spec.open, i)) continue;
    let j = i + spec.open.length;
    let inQuote = false;
    let closedAt = -1;
    while (j < input.length) {
      const ch = input[j]!;
      if (ch === '"' && input[j - 1] !== "\\") {
        inQuote = !inQuote;
        j++;
        continue;
      }
      if (!inQuote && input.startsWith(spec.close, j)) {
        closedAt = j;
        break;
      }
      j++;
    }
    if (closedAt === -1) return { ok: false, error: "syntax_error" };
    const rawLabel = input.slice(i + spec.open.length, closedAt);
    const nextIdx = closedAt + spec.close.length;
    if (input.startsWith(":::", nextIdx)) {
      return { ok: false, error: "unsupported_syntax" };
    }
    return {
      ok: true,
      node: { id, label: unquoteLabel(rawLabel), shape: spec.shape },
      next: nextIdx,
    };
  }

  return { ok: true, node: { id }, next: i };
}

function readNodeGroup(
  input: string,
  start: number,
): { ok: true; nodes: NodeToken[]; next: number } | { ok: false; error: MermaidParseError } {
  const first = readNodeToken(input, start);
  if (!first.ok) return first;
  const nodes: NodeToken[] = [first.node];
  let i = first.next;
  while (true) {
    let j = i;
    while (j < input.length && /\s/.test(input[j]!)) j++;
    if (input[j] !== "&") break;
    const nextNode = readNodeToken(input, j + 1);
    if (!nextNode.ok) return nextNode;
    nodes.push(nextNode.node);
    i = nextNode.next;
  }
  return { ok: true, nodes, next: i };
}

function readPipeLabel(input: string, start: number): { ok: true; label?: string; next: number } | { ok: false } {
  let i = start;
  while (i < input.length && /\s/.test(input[i]!)) i++;
  if (input[i] !== "|") return { ok: true, next: start };
  let j = i + 1;
  let inQuote = false;
  while (j < input.length) {
    const ch = input[j]!;
    if (ch === '"' && input[j - 1] !== "\\") {
      inQuote = !inQuote;
      j++;
      continue;
    }
    if (!inQuote && ch === "|") {
      return { ok: true, label: unquoteLabel(input.slice(i + 1, j)), next: j + 1 };
    }
    j++;
  }
  return { ok: false };
}

function readEdgeOp(
  input: string,
  start: number,
): { ok: true; edge: EdgeOp; next: number } | { ok: false } {
  let i = start;
  while (i < input.length && /\s/.test(input[i]!)) i++;
  const rest = input.slice(i);

  // 1. Inline-labeled edges: `-- text -->`, `-- text ---`, `-. text .->`, `-. text .-`, `== text ==>`, `== text ===`
  const inlinePatterns: ReadonlyArray<{
    re: RegExp;
    style: FlowEdgeStyle;
    arrowEnd: boolean;
  }> = [
    { re: /^--\s+(.+?)\s+-{2,}>/, style: "solid", arrowEnd: true },
    { re: /^--\s+(.+?)\s+-{3,}/, style: "solid", arrowEnd: false },
    { re: /^-\.\s+(.+?)\s+\.->/, style: "dashed", arrowEnd: true },
    { re: /^-\.\s+(.+?)\s+\.-/, style: "dashed", arrowEnd: false },
    { re: /^==\s+(.+?)\s+={2,}>/, style: "thick", arrowEnd: true },
    { re: /^==\s+(.+?)\s+={3,}/, style: "thick", arrowEnd: false },
  ];
  for (const pat of inlinePatterns) {
    const m = pat.re.exec(rest);
    if (m && !/(?:-->|---|-\.->|==>)/.test(m[1]!)) {
      return {
        ok: true,
        edge: {
          style: pat.style,
          arrowStart: false,
          arrowEnd: pat.arrowEnd,
          label: unquoteLabel(m[1]!),
        },
        next: i + m[0].length,
      };
    }
  }

  // 2. Standard edge operators with optional `|label|`.
  const opPatterns: ReadonlyArray<{
    re: RegExp;
    style: FlowEdgeStyle;
    arrowStart: boolean;
    arrowEnd: boolean;
  }> = [
    { re: /^<-+\.+-+>/, style: "dashed", arrowStart: true, arrowEnd: true },
    { re: /^-\.+-*>/, style: "dashed", arrowStart: false, arrowEnd: true },
    { re: /^-\.+-/, style: "dashed", arrowStart: false, arrowEnd: false },
    { re: /^<={2,}>/, style: "thick", arrowStart: true, arrowEnd: true },
    { re: /^={2,}>/, style: "thick", arrowStart: false, arrowEnd: true },
    { re: /^={3,}/, style: "thick", arrowStart: false, arrowEnd: false },
    { re: /^<-{2,}>/, style: "solid", arrowStart: true, arrowEnd: true },
    { re: /^-{2,}>/, style: "solid", arrowStart: false, arrowEnd: true },
    { re: /^-{3,}/, style: "solid", arrowStart: false, arrowEnd: false },
  ];
  for (const pat of opPatterns) {
    const m = pat.re.exec(rest);
    if (!m) continue;
    const afterOp = i + m[0].length;
    const pipe = readPipeLabel(input, afterOp);
    if (!pipe.ok) return { ok: false };
    return {
      ok: true,
      edge: {
        style: pat.style,
        arrowStart: pat.arrowStart,
        arrowEnd: pat.arrowEnd,
        label: pipe.label,
      },
      next: pipe.next,
    };
  }

  return { ok: false };
}

function parseFlowchart(
  headerDirection: FlowDirection,
  lines: readonly string[],
  byteLength: number,
): { ok: true; value: ParsedFlowchart } | { ok: false; error: MermaidParseError; byteLength: number } {
  const nodeMap = new Map<string, FlowNode>();
  const edges: FlowEdge[] = [];

  const upsertNode = (token: NodeToken): boolean => {
    const existing = nodeMap.get(token.id);
    if (existing) {
      if (token.label !== undefined && (!existing.explicit || token.shape !== undefined)) {
        existing.label = token.label || token.id;
        existing.shape = token.shape ?? existing.shape;
        existing.explicit = true;
      }
      return true;
    }
    if (nodeMap.size >= MAX_MERMAID_NODES) return false;
    nodeMap.set(token.id, {
      id: token.id,
      label: token.label !== undefined && token.label.length > 0 ? token.label : token.id,
      shape: token.shape ?? "rect",
      explicit: token.label !== undefined,
      order: nodeMap.size,
    });
    return true;
  };

  for (const rawLine of lines) {
    const trimmedLine = rawLine.trim();
    if (!trimmedLine || trimmedLine.startsWith("%%")) continue;
    for (const stmt of splitStatementsOnLine(trimmedLine)) {
      if (!stmt) continue;
      if (FLOW_UNSAFE_STMT_RE.test(stmt) || /\bhref\s*["']/i.test(stmt)) {
        return { ok: false, error: "unsafe_directive", byteLength };
      }
      if (FLOW_STYLE_STMT_RE.test(stmt)) {
        if (/url\s*\(|javascript:/i.test(stmt)) {
          return { ok: false, error: "unsafe_directive", byteLength };
        }
        return { ok: false, error: "unsupported_syntax", byteLength };
      }
      if (FLOW_UNSUPPORTED_STMT_RE.test(stmt)) {
        return { ok: false, error: "unsupported_syntax", byteLength };
      }

      const firstGroup = readNodeGroup(stmt, 0);
      if (!firstGroup.ok) {
        return { ok: false, error: firstGroup.error, byteLength };
      }
      for (const n of firstGroup.nodes) {
        if (!upsertNode(n)) return { ok: false, error: "too_complex", byteLength };
      }

      let prevGroup = firstGroup.nodes;
      let cursor = firstGroup.next;

      while (cursor < stmt.length) {
        while (cursor < stmt.length && /\s/.test(stmt[cursor]!)) cursor++;
        if (cursor >= stmt.length) break;

        const op = readEdgeOp(stmt, cursor);
        if (!op.ok) {
          return { ok: false, error: "syntax_error", byteLength };
        }
        const nextGroup = readNodeGroup(stmt, op.next);
        if (!nextGroup.ok) {
          return { ok: false, error: nextGroup.error, byteLength };
        }
        for (const n of nextGroup.nodes) {
          if (!upsertNode(n)) return { ok: false, error: "too_complex", byteLength };
        }
        for (const src of prevGroup) {
          for (const dst of nextGroup.nodes) {
            if (edges.length >= MAX_MERMAID_EDGES) {
              return { ok: false, error: "too_complex", byteLength };
            }
            edges.push({
              from: src.id,
              to: dst.id,
              label: op.edge.label,
              style: op.edge.style,
              arrowStart: op.edge.arrowStart,
              arrowEnd: op.edge.arrowEnd,
            });
          }
        }
        prevGroup = nextGroup.nodes;
        cursor = nextGroup.next;
      }
    }
  }

  if (nodeMap.size === 0) {
    return { ok: false, error: "syntax_error", byteLength };
  }

  return {
    ok: true,
    value: {
      direction: headerDirection,
      nodes: [...nodeMap.values()],
      edges,
    },
  };
}

interface PositionedNode {
  node: FlowNode;
  lines: string[];
  width: number;
  height: number;
  layer: number;
  x: number; // center x
  y: number; // center y
}

function renderFlowchartSvg(graph: ParsedFlowchart): { svg: string; width: number; height: number } {
  const isHorizontal = graph.direction === "LR" || graph.direction === "RL";
  const isReversed = graph.direction === "BT" || graph.direction === "RL";

  // 1. Identify back-edges via DFS so cycles never hang ranking.
  const outgoing = new Map<string, FlowEdge[]>();
  for (const node of graph.nodes) outgoing.set(node.id, []);
  for (const edge of graph.edges) outgoing.get(edge.from)?.push(edge);

  const visitState = new Map<string, 0 | 1 | 2>();
  const backEdges = new Set<FlowEdge>();
  const dfs = (id: string) => {
    visitState.set(id, 1);
    for (const edge of outgoing.get(id) ?? []) {
      if (edge.from === edge.to) {
        backEdges.add(edge);
        continue;
      }
      const st = visitState.get(edge.to) ?? 0;
      if (st === 1) {
        backEdges.add(edge);
      } else if (st === 0) {
        dfs(edge.to);
      }
    }
    visitState.set(id, 2);
  };
  for (const node of graph.nodes) {
    if ((visitState.get(node.id) ?? 0) === 0) dfs(node.id);
  }

  // 2. Longest-path layer assignment on the acyclic forward edges.
  const forwardIncoming = new Map<string, string[]>();
  const forwardOutgoing = new Map<string, string[]>();
  for (const node of graph.nodes) {
    forwardIncoming.set(node.id, []);
    forwardOutgoing.set(node.id, []);
  }
  for (const edge of graph.edges) {
    if (backEdges.has(edge)) continue;
    forwardOutgoing.get(edge.from)!.push(edge.to);
    forwardIncoming.get(edge.to)!.push(edge.from);
  }

  const indeg = new Map<string, number>();
  const layerOf = new Map<string, number>();
  const queue: string[] = [];
  for (const node of graph.nodes) {
    const d = forwardIncoming.get(node.id)!.length;
    indeg.set(node.id, d);
    layerOf.set(node.id, 0);
    if (d === 0) queue.push(node.id);
  }
  let head = 0;
  while (head < queue.length) {
    const u = queue[head++]!;
    const uLayer = layerOf.get(u) ?? 0;
    for (const v of forwardOutgoing.get(u) ?? []) {
      if ((layerOf.get(v) ?? 0) < uLayer + 1) {
        layerOf.set(v, uLayer + 1);
      }
      const nextDeg = (indeg.get(v) ?? 1) - 1;
      indeg.set(v, nextDeg);
      if (nextDeg === 0) queue.push(v);
    }
  }

  let maxLayer = 0;
  for (const l of layerOf.values()) maxLayer = Math.max(maxLayer, l);
  const layers: FlowNode[][] = Array.from({ length: maxLayer + 1 }, () => []);
  for (const node of graph.nodes) {
    layers[layerOf.get(node.id) ?? 0]!.push(node);
  }

  // 3. Two-pass barycenter ordering within layers to reduce crossings.
  const orderIndex = new Map<string, number>();
  const refreshOrder = () => {
    for (const layer of layers) {
      layer.forEach((n, idx) => orderIndex.set(n.id, idx));
    }
  };
  refreshOrder();
  for (let pass = 0; pass < 2; pass++) {
    for (let l = 1; l < layers.length; l++) {
      layers[l]!.sort((a, b) => {
        const aPred = forwardIncoming.get(a.id)!;
        const bPred = forwardIncoming.get(b.id)!;
        const aScore = aPred.length ? aPred.reduce((s, id) => s + (orderIndex.get(id) ?? 0), 0) / aPred.length : a.order;
        const bScore = bPred.length ? bPred.reduce((s, id) => s + (orderIndex.get(id) ?? 0), 0) / bPred.length : b.order;
        return aScore !== bScore ? aScore - bScore : a.order - b.order;
      });
      refreshOrder();
    }
    for (let l = layers.length - 2; l >= 0; l--) {
      layers[l]!.sort((a, b) => {
        const aSucc = forwardOutgoing.get(a.id)!;
        const bSucc = forwardOutgoing.get(b.id)!;
        const aScore = aSucc.length ? aSucc.reduce((s, id) => s + (orderIndex.get(id) ?? 0), 0) / aSucc.length : a.order;
        const bScore = bSucc.length ? bSucc.reduce((s, id) => s + (orderIndex.get(id) ?? 0), 0) / bSucc.length : b.order;
        return aScore !== bScore ? aScore - bScore : a.order - b.order;
      });
      refreshOrder();
    }
  }

  // 4. Measure each node box.
  const FONT_SIZE = 13;
  const LINE_HEIGHT = 18;
  const positionedMap = new Map<string, PositionedNode>();
  for (const node of graph.nodes) {
    const lines = wrapLabelLines(node.label, 24, 4);
    const textBox = measureWrappedText(lines, FONT_SIZE, LINE_HEIGHT);
    let width = Math.max(96, textBox.width + 32);
    let height = Math.max(42, textBox.height + 20);
    if (node.shape === "diamond") {
      width = Math.max(112, textBox.width + 54);
      height = Math.max(58, textBox.height + 40);
    } else if (node.shape === "circle") {
      const diameter = Math.max(56, Math.ceil(Math.hypot(textBox.width + 20, textBox.height + 16)));
      width = diameter;
      height = diameter;
    } else if (node.shape === "cylinder") {
      height = Math.max(50, textBox.height + 28);
    } else if (node.shape === "hexagon" || node.shape === "subroutine") {
      width = Math.max(108, textBox.width + 44);
    }
    positionedMap.set(node.id, {
      node,
      lines,
      width,
      height,
      layer: layerOf.get(node.id) ?? 0,
      x: 0,
      y: 0,
    });
  }

  // 5. Assign coordinates along primary (layer) and secondary axes.
  const PADDING = 28;
  const LAYER_GAP = isHorizontal ? 68 : 54;
  const SIBLING_GAP = isHorizontal ? 26 : 32;
  const hasBackOrSelfEdge = backEdges.size > 0;
  const extraMargin = hasBackOrSelfEdge ? 32 : 0;

  const visualLayers = isReversed ? [...layers].reverse() : layers;
  const layerPrimarySizes = visualLayers.map((layer) =>
    layer.reduce((max, n) => {
      const p = positionedMap.get(n.id)!;
      return Math.max(max, isHorizontal ? p.width : p.height);
    }, 0),
  );
  const layerSecondaryTotals = visualLayers.map((layer) => {
    if (layer.length === 0) return 0;
    const sum = layer.reduce((acc, n) => {
      const p = positionedMap.get(n.id)!;
      return acc + (isHorizontal ? p.height : p.width);
    }, 0);
    return sum + SIBLING_GAP * (layer.length - 1);
  });

  const maxSecondary = Math.max(120, ...layerSecondaryTotals);
  const totalPrimary =
    layerPrimarySizes.reduce((a, b) => a + b, 0) + LAYER_GAP * Math.max(0, visualLayers.length - 1);

  let primaryCursor = PADDING;
  for (let i = 0; i < visualLayers.length; i++) {
    const layer = visualLayers[i]!;
    const primarySize = layerPrimarySizes[i]!;
    const secondaryTotal = layerSecondaryTotals[i]!;
    let secondaryCursor = PADDING + (maxSecondary - secondaryTotal) / 2;

    for (const n of layer) {
      const p = positionedMap.get(n.id)!;
      if (isHorizontal) {
        p.x = primaryCursor + primarySize / 2;
        p.y = secondaryCursor + p.height / 2;
        secondaryCursor += p.height + SIBLING_GAP;
      } else {
        p.x = secondaryCursor + p.width / 2;
        p.y = primaryCursor + primarySize / 2;
        secondaryCursor += p.width + SIBLING_GAP;
      }
    }
    primaryCursor += primarySize + LAYER_GAP;
  }

  let maxBoundX = (isHorizontal ? totalPrimary : maxSecondary) + PADDING;
  let maxBoundY = (isHorizontal ? maxSecondary : totalPrimary) + PADDING;

  // 6. Render SVG elements (edges behind nodes, labels cleanly pill-backed).
  const edgeParts: string[] = [];
  const labelParts: string[] = [];
  const nodeParts: string[] = [];

  for (let idx = 0; idx < graph.edges.length; idx++) {
    const edge = graph.edges[idx]!;
    const src = positionedMap.get(edge.from)!;
    const dst = positionedMap.get(edge.to)!;
    const strokeWidth = edge.style === "thick" ? 2.5 : 1.5;
    const dashAttr = edge.style === "dashed" ? ` stroke-dasharray="5 4"` : "";
    const markerEnd = edge.arrowEnd ? ` marker-end="url(#m-arrow)"` : "";
    const markerStart = edge.arrowStart ? ` marker-start="url(#m-arrow-rev)"` : "";

    let pathD: string;
    let labelX: number;
    let labelY: number;

    if (src.node.id === dst.node.id) {
      // Self-loop on the right (TD/BT) or bottom (LR/RL).
      const rx = src.x + src.width / 2;
      const ry = src.y;
      pathD = `M ${Math.round(rx)} ${Math.round(ry - 10)} C ${Math.round(rx + 42)} ${Math.round(ry - 32)}, ${Math.round(rx + 42)} ${Math.round(ry + 32)}, ${Math.round(rx)} ${Math.round(ry + 10)}`;
      labelX = rx + 36;
      labelY = ry;
      maxBoundX = Math.max(maxBoundX, rx + 48);
    } else if (isHorizontal) {
      const forward = dst.x > src.x;
      const sameCol = Math.abs(dst.x - src.x) < 1;
      if (sameCol) {
        const down = dst.y >= src.y;
        const x1 = src.x;
        const y1 = src.y + (down ? src.height / 2 : -src.height / 2);
        const x2 = dst.x;
        const y2 = dst.y + (down ? -dst.height / 2 : dst.height / 2);
        const bow = 30;
        pathD = `M ${Math.round(x1)} ${Math.round(y1)} C ${Math.round(x1 + bow)} ${Math.round(y1)}, ${Math.round(x2 + bow)} ${Math.round(y2)}, ${Math.round(x2)} ${Math.round(y2)}`;
        labelX = x1 + bow * 0.8;
        labelY = (y1 + y2) / 2;
        maxBoundX = Math.max(maxBoundX, x1 + bow + 12);
      } else if (backEdges.has(edge) || Math.abs(dst.layer - src.layer) > 1) {
        const x1 = src.x + (forward ? src.width / 2 : -src.width / 2);
        const y1 = src.y;
        const x2 = dst.x + (forward ? -dst.width / 2 : dst.width / 2);
        const y2 = dst.y;
        const bowY = backEdges.has(edge)
          ? Math.max(src.y + src.height / 2, dst.y + dst.height / 2) + 34
          : (y1 + y2) / 2 + (idx % 2 === 0 ? -34 : 34);
        const cx1 = x1 + (x2 - x1) * 0.3;
        const cx2 = x1 + (x2 - x1) * 0.7;
        pathD = `M ${Math.round(x1)} ${Math.round(y1)} C ${Math.round(cx1)} ${Math.round(bowY)}, ${Math.round(cx2)} ${Math.round(bowY)}, ${Math.round(x2)} ${Math.round(y2)}`;
        labelX = (x1 + x2) / 2;
        labelY = (y1 + y2) * 0.25 + bowY * 0.75;
        maxBoundY = Math.max(maxBoundY, bowY + 12);
      } else {
        const x1 = src.x + (forward ? src.width / 2 : -src.width / 2);
        const y1 = src.y;
        const x2 = dst.x + (forward ? -dst.width / 2 : dst.width / 2);
        const y2 = dst.y;
        const midX = (x1 + x2) / 2;
        pathD = `M ${Math.round(x1)} ${Math.round(y1)} C ${Math.round(midX)} ${Math.round(y1)}, ${Math.round(midX)} ${Math.round(y2)}, ${Math.round(x2)} ${Math.round(y2)}`;
        labelX = midX;
        labelY = (y1 + y2) / 2;
      }
    } else {
      const forward = dst.y > src.y;
      const sameRow = Math.abs(dst.y - src.y) < 1;
      if (sameRow) {
        const right = dst.x >= src.x;
        const x1 = src.x + (right ? src.width / 2 : -src.width / 2);
        const y1 = src.y;
        const x2 = dst.x + (right ? -dst.width / 2 : dst.width / 2);
        const y2 = dst.y;
        const bow = 28;
        pathD = `M ${Math.round(x1)} ${Math.round(y1)} C ${Math.round(x1)} ${Math.round(y1 - bow)}, ${Math.round(x2)} ${Math.round(y2 - bow)}, ${Math.round(x2)} ${Math.round(y2)}`;
        labelX = (x1 + x2) / 2;
        labelY = y1 - bow * 0.8;
      } else if (backEdges.has(edge) || Math.abs(dst.layer - src.layer) > 1) {
        const x1 = src.x;
        const y1 = src.y + (forward ? src.height / 2 : -src.height / 2);
        const x2 = dst.x;
        const y2 = dst.y + (forward ? -dst.height / 2 : dst.height / 2);
        const bowX = backEdges.has(edge)
          ? Math.max(src.x + src.width / 2, dst.x + dst.width / 2) + 36
          : (x1 + x2) / 2 + (idx % 2 === 0 ? 44 : -44);
        const cy1 = y1 + (y2 - y1) * 0.3;
        const cy2 = y1 + (y2 - y1) * 0.7;
        pathD = `M ${Math.round(x1)} ${Math.round(y1)} C ${Math.round(bowX)} ${Math.round(cy1)}, ${Math.round(bowX)} ${Math.round(cy2)}, ${Math.round(x2)} ${Math.round(y2)}`;
        labelX = (x1 + x2) * 0.25 + bowX * 0.75;
        labelY = (y1 + y2) / 2;
        maxBoundX = Math.max(maxBoundX, bowX + 12);
      } else {
        const x1 = src.x;
        const y1 = src.y + (forward ? src.height / 2 : -src.height / 2);
        const x2 = dst.x;
        const y2 = dst.y + (forward ? -dst.height / 2 : dst.height / 2);
        const midY = (y1 + y2) / 2;
        pathD = `M ${Math.round(x1)} ${Math.round(y1)} C ${Math.round(x1)} ${Math.round(midY)}, ${Math.round(x2)} ${Math.round(midY)}, ${Math.round(x2)} ${Math.round(y2)}`;
        labelX = (x1 + x2) / 2;
        labelY = midY;
      }
    }

    edgeParts.push(
      `<path d="${pathD}" fill="none" stroke="var(--muted)" stroke-width="${strokeWidth}"${dashAttr}${markerStart}${markerEnd}/>`,
    );

    if (edge.label) {
      const labelLines = wrapLabelLines(edge.label, 20, 2);
      const box = measureWrappedText(labelLines, 11, 15);
      const padX = 8;
      const padY = 4;
      const rw = box.width + padX * 2;
      const rh = box.height + padY * 2;
      maxBoundX = Math.max(maxBoundX, labelX + rw / 2);
      maxBoundY = Math.max(maxBoundY, labelY + rh / 2);
      labelParts.push(
        `<rect x="${Math.round(labelX - rw / 2)}" y="${Math.round(labelY - rh / 2)}" width="${Math.round(rw)}" height="${Math.round(rh)}" rx="5" fill="var(--bg)" stroke="var(--border)" stroke-width="1"/>` +
          renderTextLinesSvg(labelLines, labelX, labelY, 11, 15, "var(--muted)", 500),
      );
    }
  }

  const svgWidth = Math.ceil(maxBoundX + PADDING + (isHorizontal ? 0 : extraMargin));
  const svgHeight = Math.ceil(maxBoundY + PADDING + (isHorizontal ? extraMargin : 0));

  for (const p of positionedMap.values()) {
    const left = Math.round(p.x - p.width / 2);
    const top = Math.round(p.y - p.height / 2);
    const w = Math.round(p.width);
    const h = Math.round(p.height);
    const cx = Math.round(p.x);
    const cy = Math.round(p.y);
    let shapeSvg: string;

    switch (p.node.shape) {
      case "round":
        shapeSvg = `<rect x="${left}" y="${top}" width="${w}" height="${h}" rx="12" ry="12" fill="var(--surface)" stroke="var(--accent)" stroke-width="1.5"/>`;
        break;
      case "stadium": {
        const r = Math.round(h / 2);
        shapeSvg = `<rect x="${left}" y="${top}" width="${w}" height="${h}" rx="${r}" ry="${r}" fill="var(--accent-soft)" stroke="var(--accent)" stroke-width="1.5"/>`;
        break;
      }
      case "diamond": {
        const pts = `${cx},${top} ${left + w},${cy} ${cx},${top + h} ${left},${cy}`;
        shapeSvg = `<polygon points="${pts}" fill="var(--accent-soft)" stroke="var(--accent)" stroke-width="1.5" stroke-linejoin="round"/>`;
        break;
      }
      case "circle": {
        const r = Math.round(w / 2);
        shapeSvg = `<circle cx="${cx}" cy="${cy}" r="${r}" fill="var(--surface)" stroke="var(--accent)" stroke-width="1.5"/>`;
        break;
      }
      case "cylinder": {
        const ry = 8;
        const rx = Math.round(w / 2);
        const bodyTop = top + ry;
        const bodyBottom = top + h - ry;
        shapeSvg =
          `<path d="M ${left} ${bodyTop} L ${left} ${bodyBottom} A ${rx} ${ry} 0 0 0 ${left + w} ${bodyBottom} L ${left + w} ${bodyTop} Z" fill="var(--surface)" stroke="var(--border)" stroke-width="1.5"/>` +
          `<ellipse cx="${cx}" cy="${bodyTop}" rx="${rx}" ry="${ry}" fill="var(--surface)" stroke="var(--border)" stroke-width="1.5"/>`;
        break;
      }
      case "subroutine":
        shapeSvg =
          `<rect x="${left}" y="${top}" width="${w}" height="${h}" rx="6" fill="var(--surface)" stroke="var(--border)" stroke-width="1.5"/>` +
          `<line x1="${left + 10}" y1="${top}" x2="${left + 10}" y2="${top + h}" stroke="var(--border)" stroke-width="1.2"/>` +
          `<line x1="${left + w - 10}" y1="${top}" x2="${left + w - 10}" y2="${top + h}" stroke="var(--border)" stroke-width="1.2"/>`;
        break;
      case "hexagon": {
        const inset = 14;
        const pts = `${left + inset},${top} ${left + w - inset},${top} ${left + w},${cy} ${left + w - inset},${top + h} ${left + inset},${top + h} ${left},${cy}`;
        shapeSvg = `<polygon points="${pts}" fill="var(--surface)" stroke="var(--accent)" stroke-width="1.5" stroke-linejoin="round"/>`;
        break;
      }
      default:
        shapeSvg = `<rect x="${left}" y="${top}" width="${w}" height="${h}" rx="8" fill="var(--surface)" stroke="var(--border)" stroke-width="1.5"/>`;
        break;
    }

    const textY = p.node.shape === "cylinder" ? p.y + 4 : p.y;
    nodeParts.push(`<g>${shapeSvg}${renderTextLinesSvg(p.lines, p.x, textY, FONT_SIZE, LINE_HEIGHT, "var(--fg)", 500)}</g>`);
  }

  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${svgWidth} ${svgHeight}" width="${svgWidth}" height="${svgHeight}" role="img" aria-label="Mermaid flowchart diagram" style="display:block;margin:0 auto;max-width:100%;height:auto">`,
    `<defs>`,
    `<marker id="m-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="var(--muted)"/></marker>`,
    `<marker id="m-arrow-rev" viewBox="0 0 10 10" refX="1" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M 10 1.5 L 1 5 L 10 8.5 z" fill="var(--muted)"/></marker>`,
    `</defs>`,
    `<g>${edgeParts.join("")}</g>`,
    `<g>${nodeParts.join("")}</g>`,
    `<g>${labelParts.join("")}</g>`,
    `</svg>`,
  ].join("");

  return { svg, width: svgWidth, height: svgHeight };
}

// ============================================================================
// Sequence Diagram Parser & Static SVG Layout
// ============================================================================

interface SeqParticipant {
  id: string;
  label: string;
  kind: "participant" | "actor";
}

type SeqArrowKind = "solid-arrow" | "dashed-arrow" | "solid-line" | "dashed-line" | "solid-cross" | "dashed-cross" | "solid-open" | "dashed-open";

type SeqEvent =
  | {
      type: "message";
      from: string;
      to: string;
      arrow: SeqArrowKind;
      text: string;
      activate?: "+" | "-";
      number?: number;
    }
  | {
      type: "note";
      placement: "left" | "right" | "over";
      participants: [string] | [string, string];
      text: string;
    }
  | {
      type: "activate";
      participant: string;
    }
  | {
      type: "deactivate";
      participant: string;
    };

interface ParsedSequenceDiagram {
  title?: string;
  participants: SeqParticipant[];
  events: SeqEvent[];
}

const SEQ_UNSAFE_RE = /^(?:link|links|properties)\b/i;
const SEQ_UNSUPPORTED_RE = /^(?:loop|alt|else|opt|par|and|critical|option|break|rect|end|box|create|destroy)\b/i;
const SEQ_PARTICIPANT_RE = /^(participant|actor)\s+([A-Za-z0-9_.-]+)(?:\s+as\s+(.+))?$/i;
const SEQ_NOTE_RE = /^Note\s+(left of|right of|over)\s+([A-Za-z0-9_.-]+)(?:\s*,\s*([A-Za-z0-9_.-]+))?\s*:\s*(.*)$/i;
const SEQ_ACTIVATE_RE = /^(activate|deactivate)\s+([A-Za-z0-9_.-]+)$/i;
const SEQ_MESSAGE_RE = /^([A-Za-z0-9_.-]+)\s*(-->>|->>|-->|->|--x|-x|--\)|-\))([+-]?)\s*([A-Za-z0-9_.-]+)\s*:\s*(.*)$/;

function classifySeqArrow(op: string): SeqArrowKind {
  switch (op) {
    case "-->>":
      return "dashed-arrow";
    case "->>":
      return "solid-arrow";
    case "-->":
      return "dashed-line";
    case "->":
      return "solid-line";
    case "--x":
      return "dashed-cross";
    case "-x":
      return "solid-cross";
    case "--)":
      return "dashed-open";
    default:
      return "solid-open";
  }
}

function parseSequenceDiagram(
  lines: readonly string[],
  byteLength: number,
): { ok: true; value: ParsedSequenceDiagram } | { ok: false; error: MermaidParseError; byteLength: number } {
  const participantMap = new Map<string, SeqParticipant>();
  const events: SeqEvent[] = [];
  let autonumber = false;
  let messageSeq = 0;
  let title: string | undefined;

  const ensureParticipant = (id: string, kind: "participant" | "actor" = "participant", label?: string): boolean => {
    const existing = participantMap.get(id);
    if (existing) {
      if (label !== undefined) existing.label = label;
      if (kind === "actor") existing.kind = "actor";
      return true;
    }
    if (participantMap.size >= MAX_MERMAID_SEQUENCE_PARTICIPANTS) return false;
    participantMap.set(id, { id, label: label ?? id, kind });
    return true;
  };

  for (const rawLine of lines) {
    const line = rawLine.trim().replace(/;+\s*$/, "").trim();
    if (!line || line.startsWith("%%")) continue;

    if (SEQ_UNSAFE_RE.test(line)) {
      return { ok: false, error: "unsafe_directive", byteLength };
    }
    if (SEQ_UNSUPPORTED_RE.test(line)) {
      return { ok: false, error: "unsupported_syntax", byteLength };
    }
    if (/^autonumber$/i.test(line)) {
      autonumber = true;
      continue;
    }
    const titleMatch = /^title\s*:?\s*(.+)$/i.exec(line);
    if (titleMatch) {
      title = cleanLabel(titleMatch[1]!);
      continue;
    }

    const partMatch = SEQ_PARTICIPANT_RE.exec(line);
    if (partMatch) {
      const kind = partMatch[1]!.toLowerCase() === "actor" ? "actor" : "participant";
      const id = partMatch[2]!;
      const label = partMatch[3] ? unquoteLabel(partMatch[3]) : id;
      if (!ensureParticipant(id, kind, label)) {
        return { ok: false, error: "too_complex", byteLength };
      }
      continue;
    }

    const actMatch = SEQ_ACTIVATE_RE.exec(line);
    if (actMatch) {
      const op = actMatch[1]!.toLowerCase() === "activate" ? "activate" : "deactivate";
      const id = actMatch[2]!;
      if (!ensureParticipant(id)) return { ok: false, error: "too_complex", byteLength };
      if (events.length >= MAX_MERMAID_SEQUENCE_EVENTS) return { ok: false, error: "too_complex", byteLength };
      events.push({ type: op, participant: id });
      continue;
    }

    const noteMatch = SEQ_NOTE_RE.exec(line);
    if (noteMatch) {
      const placementRaw = noteMatch[1]!.toLowerCase();
      const placement = placementRaw === "left of" ? "left" : placementRaw === "right of" ? "right" : "over";
      const p1 = noteMatch[2]!;
      const p2 = noteMatch[3];
      if (p2 && placement !== "over") {
        return { ok: false, error: "syntax_error", byteLength };
      }
      if (!ensureParticipant(p1) || (p2 && !ensureParticipant(p2))) {
        return { ok: false, error: "too_complex", byteLength };
      }
      if (events.length >= MAX_MERMAID_SEQUENCE_EVENTS) return { ok: false, error: "too_complex", byteLength };
      events.push({
        type: "note",
        placement,
        participants: p2 ? [p1, p2] : [p1],
        text: cleanLabel(noteMatch[4] ?? ""),
      });
      continue;
    }

    const msgMatch = SEQ_MESSAGE_RE.exec(line);
    if (msgMatch) {
      const from = msgMatch[1]!;
      const arrow = classifySeqArrow(msgMatch[2]!);
      const actMod = msgMatch[3] === "+" ? "+" : msgMatch[3] === "-" ? "-" : undefined;
      const to = msgMatch[4]!;
      const text = cleanLabel(msgMatch[5] ?? "");
      if (!ensureParticipant(from) || !ensureParticipant(to)) {
        return { ok: false, error: "too_complex", byteLength };
      }
      if (events.length >= MAX_MERMAID_SEQUENCE_EVENTS) return { ok: false, error: "too_complex", byteLength };
      messageSeq += 1;
      events.push({
        type: "message",
        from,
        to,
        arrow,
        text,
        activate: actMod,
        number: autonumber ? messageSeq : undefined,
      });
      continue;
    }

    return { ok: false, error: "syntax_error", byteLength };
  }

  if (participantMap.size === 0) {
    return { ok: false, error: "syntax_error", byteLength };
  }

  return {
    ok: true,
    value: {
      title,
      participants: [...participantMap.values()],
      events,
    },
  };
}

function renderSequenceSvg(diagram: ParsedSequenceDiagram): { svg: string; width: number; height: number } {
  const PADDING_X = 28;
  const PADDING_Y = 24;
  const HEADER_H = 40;
  const FONT_SIZE = 12.5;
  const LINE_HEIGHT = 16;

  // Measure participant boxes and compute column centers.
  const partBoxes = diagram.participants.map((p) => {
    const lines = wrapLabelLines(p.label, 18, 2);
    const box = measureWrappedText(lines, FONT_SIZE, LINE_HEIGHT);
    return {
      participant: p,
      lines,
      width: Math.max(92, box.width + 24),
      height: Math.max(HEADER_H, box.height + 16),
    };
  });

  const indexOf = new Map<string, number>();
  partBoxes.forEach((b, idx) => indexOf.set(b.participant.id, idx));

  // Ensure enough gap between adjacent lifelines for messages between them.
  const gaps: number[] = Array.from({ length: Math.max(0, partBoxes.length - 1) }, (_, i) =>
    Math.max(132, Math.ceil((partBoxes[i]!.width + partBoxes[i + 1]!.width) / 2 + 28)),
  );
  for (const ev of diagram.events) {
    if (ev.type !== "message" || ev.from === ev.to) continue;
    const i1 = indexOf.get(ev.from)!;
    const i2 = indexOf.get(ev.to)!;
    if (Math.abs(i1 - i2) === 1) {
      const gapIdx = Math.min(i1, i2);
      const labelUnits = estimateCharUnits((ev.number ? `${ev.number}. ` : "") + ev.text);
      const needed = Math.min(240, Math.max(132, Math.ceil(labelUnits * 7.6 + 34)));
      gaps[gapIdx] = Math.max(gaps[gapIdx]!, needed);
    }
  }

  let leftExtraMargin = 0;
  let hasRightNoteOrSelfOnLast = false;
  for (const ev of diagram.events) {
    if (ev.type === "note") {
      const idx = indexOf.get(ev.participants[0])!;
      if (ev.placement === "left" && idx === 0) {
        const lines = wrapLabelLines(ev.text, 24, 4);
        const box = measureWrappedText(lines, 11.5, 15);
        const noteW = Math.max(96, box.width + 20);
        leftExtraMargin = Math.max(leftExtraMargin, Math.max(0, noteW + 14 - partBoxes[0]!.width / 2));
      } else if (ev.placement === "over" && ev.participants.length === 1 && idx === 0) {
        const lines = wrapLabelLines(ev.text, 24, 4);
        const box = measureWrappedText(lines, 11.5, 15);
        const noteW = Math.max(96, box.width + 20);
        leftExtraMargin = Math.max(leftExtraMargin, Math.max(0, noteW / 2 - partBoxes[0]!.width / 2));
      }
      if (ev.placement === "right" && idx === partBoxes.length - 1) hasRightNoteOrSelfOnLast = true;
    } else if (ev.type === "message" && ev.from === ev.to && indexOf.get(ev.from) === partBoxes.length - 1) {
      hasRightNoteOrSelfOnLast = true;
    }
  }

  const colX: number[] = [];
  let cursorX = PADDING_X + leftExtraMargin + partBoxes[0]!.width / 2;
  for (let i = 0; i < partBoxes.length; i++) {
    colX.push(cursorX);
    if (i < gaps.length) cursorX += gaps[i]!;
  }

  const maxHeaderH = Math.max(...partBoxes.map((b) => b.height));
  const titleOffset = diagram.title ? 28 : 0;
  const topBoxY = PADDING_Y + titleOffset;
  let cursorY = topBoxY + maxHeaderH + 24;

  // Track activation bars and event rendering.
  const activeStacks = new Map<string, number[]>();
  const activeRects: Array<{ participant: string; startY: number; endY: number; depth: number }> = [];
  const startActivate = (id: string, y: number) => {
    const stack = activeStacks.get(id) ?? [];
    stack.push(y);
    activeStacks.set(id, stack);
  };
  const endActivate = (id: string, y: number) => {
    const stack = activeStacks.get(id);
    if (!stack || stack.length === 0) return;
    const startY = stack.pop()!;
    activeRects.push({ participant: id, startY, endY: Math.max(startY + 12, y), depth: stack.length });
  };

  const eventParts: string[] = [];
  let maxExtraRight = 0;

  for (const ev of diagram.events) {
    if (ev.type === "activate") {
      startActivate(ev.participant, cursorY - 6);
      continue;
    }
    if (ev.type === "deactivate") {
      endActivate(ev.participant, cursorY - 6);
      continue;
    }
    if (ev.type === "note") {
      const lines = wrapLabelLines(ev.text, 24, 4);
      const box = measureWrappedText(lines, 11.5, 15);
      const noteW = Math.max(96, box.width + 20);
      const noteH = Math.max(30, box.height + 14);
      const i1 = indexOf.get(ev.participants[0])!;
      let noteX: number;
      let actualW = noteW;
      if (ev.placement === "left") {
        noteX = colX[i1]! - noteW - 14;
      } else if (ev.placement === "right") {
        noteX = colX[i1]! + 14;
      } else if (ev.participants.length === 2) {
        const i2 = indexOf.get(ev.participants[1])!;
        const minX = Math.min(colX[i1]!, colX[i2]!);
        const maxX = Math.max(colX[i1]!, colX[i2]!);
        actualW = Math.max(noteW, maxX - minX + 44);
        noteX = (minX + maxX) / 2 - actualW / 2;
      } else {
        noteX = colX[i1]! - noteW / 2;
      }
      maxExtraRight = Math.max(maxExtraRight, noteX + actualW);
      eventParts.push(
        `<g><rect x="${Math.round(noteX)}" y="${Math.round(cursorY)}" width="${Math.round(actualW)}" height="${Math.round(noteH)}" rx="6" fill="var(--accent-soft)" stroke="var(--border)" stroke-width="1"/>` +
          renderTextLinesSvg(lines, noteX + actualW / 2, cursorY + noteH / 2, 11.5, 15, "var(--fg)", 400) +
          `</g>`,
      );
      cursorY += noteH + 16;
      continue;
    }

    // Message event
    const fromX = colX[indexOf.get(ev.from)!]!;
    const toX = colX[indexOf.get(ev.to)!]!;
    const labelText = ev.number !== undefined ? `${ev.number}. ${ev.text}` : ev.text;
    const labelLines = labelText ? wrapLabelLines(labelText, 28, 2) : [];
    const labelHeight = labelLines.length > 0 ? labelLines.length * 15 : 0;
    const isDashed = ev.arrow.startsWith("dashed-");
    const dashAttr = isDashed ? ` stroke-dasharray="5 4"` : "";
    let markerEnd = "";
    if (ev.arrow.endsWith("-arrow")) markerEnd = ` marker-end="url(#m-arrow)"`;
    else if (ev.arrow.endsWith("-open")) markerEnd = ` marker-end="url(#m-arrow-open)"`;
    else if (ev.arrow.endsWith("-cross")) markerEnd = ` marker-end="url(#m-cross)"`;

    if (ev.from === ev.to) {
      const yTop = cursorY + labelHeight + 6;
      const loopW = 36;
      const loopH = 26;
      const d = `M ${Math.round(fromX)} ${Math.round(yTop)} H ${Math.round(fromX + loopW)} V ${Math.round(yTop + loopH)} H ${Math.round(fromX + 2)}`;
      eventParts.push(
        `<path d="${d}" fill="none" stroke="var(--fg)" stroke-width="1.4"${dashAttr}${markerEnd}/>`,
      );
      if (labelLines.length > 0) {
        const box = measureWrappedText(labelLines, 11.5, 15);
        const lx = fromX + loopW / 2 + box.width / 2 - 4;
        maxExtraRight = Math.max(maxExtraRight, lx + box.width / 2 + 12);
        eventParts.push(
          renderTextLinesSvg(labelLines, Math.max(fromX + loopW + 4, lx), yTop - labelHeight / 2 - 4, 11.5, 15, "var(--fg)", 400),
        );
      }
      if (ev.activate === "+") startActivate(ev.to, yTop);
      if (ev.activate === "-") endActivate(ev.from, yTop + loopH);
      cursorY = yTop + loopH + 18;
    } else {
      const y = cursorY + labelHeight + 8;
      const dir = toX > fromX ? 1 : -1;
      const startX = fromX + dir * 2;
      const endX = toX - dir * 2;
      eventParts.push(
        `<line x1="${Math.round(startX)}" y1="${Math.round(y)}" x2="${Math.round(endX)}" y2="${Math.round(y)}" stroke="var(--fg)" stroke-width="1.4"${dashAttr}${markerEnd}/>`,
      );
      if (labelLines.length > 0) {
        eventParts.push(
          renderTextLinesSvg(labelLines, (fromX + toX) / 2, y - labelHeight / 2 - 5, 11.5, 15, "var(--fg)", 400),
        );
      }
      if (ev.activate === "+") startActivate(ev.to, y);
      if (ev.activate === "-") endActivate(ev.from, y);
      cursorY = y + 20;
    }
  }

  // Close any open activations cleanly at the bottom of the lifelines.
  const lifelineEndY = cursorY + 6;
  for (const [id, stack] of activeStacks.entries()) {
    while (stack.length > 0) {
      const startY = stack.pop()!;
      activeRects.push({ participant: id, startY, endY: Math.max(startY + 12, lifelineEndY - 6), depth: stack.length });
    }
  }

  const bottomBoxY = lifelineEndY;
  const lastRight = colX[colX.length - 1]! + partBoxes[partBoxes.length - 1]!.width / 2 + (hasRightNoteOrSelfOnLast ? 110 : 0);
  const svgWidth = Math.ceil(Math.max(lastRight, maxExtraRight) + PADDING_X);
  const svgHeight = Math.ceil(bottomBoxY + maxHeaderH + PADDING_Y);

  const lifelineParts: string[] = [];
  const boxParts: string[] = [];
  for (let i = 0; i < partBoxes.length; i++) {
    const b = partBoxes[i]!;
    const cx = Math.round(colX[i]!);
    const left = Math.round(cx - b.width / 2);
    const w = Math.round(b.width);
    const h = Math.round(b.height);
    const rx = b.participant.kind === "actor" ? Math.round(h / 2) : 8;
    const stroke = b.participant.kind === "actor" ? "var(--accent)" : "var(--border)";
    const fill = b.participant.kind === "actor" ? "var(--accent-soft)" : "var(--surface)";

    lifelineParts.push(
      `<line x1="${cx}" y1="${Math.round(topBoxY + maxHeaderH)}" x2="${cx}" y2="${Math.round(bottomBoxY)}" stroke="var(--border)" stroke-width="1.2" stroke-dasharray="4 4"/>`,
    );
    const topY = Math.round(topBoxY + (maxHeaderH - h) / 2);
    const botY = Math.round(bottomBoxY + (maxHeaderH - h) / 2);
    boxParts.push(
      `<g><rect x="${left}" y="${topY}" width="${w}" height="${h}" rx="${rx}" fill="${fill}" stroke="${stroke}" stroke-width="1.5"/>${renderTextLinesSvg(b.lines, cx, topY + h / 2, FONT_SIZE, LINE_HEIGHT, "var(--fg)", 600)}</g>`,
      `<g><rect x="${left}" y="${botY}" width="${w}" height="${h}" rx="${rx}" fill="${fill}" stroke="${stroke}" stroke-width="1.5"/>${renderTextLinesSvg(b.lines, cx, botY + h / 2, FONT_SIZE, LINE_HEIGHT, "var(--fg)", 600)}</g>`,
    );
  }

  const activationParts = activeRects.map((a) => {
    const cx = Math.round(colX[indexOf.get(a.participant)!]! + a.depth * 4);
    const y = Math.round(a.startY);
    const h = Math.max(12, Math.round(a.endY - a.startY));
    return `<rect x="${cx - 5}" y="${y}" width="10" height="${h}" rx="2" fill="var(--accent-soft)" stroke="var(--accent)" stroke-width="1.2"/>`;
  });

  const titlePart = diagram.title
    ? `<text x="${Math.round(svgWidth / 2)}" y="${PADDING_Y + 12}" text-anchor="middle" fill="var(--fg)" font-size="14" font-weight="600" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,Hiragino Sans,Noto Sans JP,sans-serif">${escapeXml(diagram.title)}</text>`
    : "";

  const ariaLabel = diagram.title ? `Mermaid sequence diagram: ${diagram.title}` : "Mermaid sequence diagram";

  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${svgWidth} ${svgHeight}" width="${svgWidth}" height="${svgHeight}" role="img" aria-label="${escapeXml(ariaLabel)}" style="display:block;margin:0 auto;max-width:100%;height:auto">`,
    `<defs>`,
    `<marker id="m-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="var(--fg)"/></marker>`,
    `<marker id="m-arrow-open" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M 1 1.5 L 9 5 L 1 8.5" fill="none" stroke="var(--fg)" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></marker>`,
    `<marker id="m-cross" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M 2 2 L 8 8 M 8 2 L 2 8" fill="none" stroke="var(--fg)" stroke-width="1.6" stroke-linecap="round"/></marker>`,
    `</defs>`,
    titlePart,
    `<g>${lifelineParts.join("")}</g>`,
    `<g>${activationParts.join("")}</g>`,
    `<g>${eventParts.join("")}</g>`,
    `<g>${boxParts.join("")}</g>`,
    `</svg>`,
  ].join("");

  return { svg, width: svgWidth, height: svgHeight };
}

// ============================================================================
// Public Entrypoint
// ============================================================================

const MERMAID_INIT_DIRECTIVE_RE = /%%\{/;

/** Parses a bounded, safe Mermaid subset (`flowchart`/`graph` and `sequenceDiagram`)
 * into a strictly escaped static SVG suitable for `buildSandboxedHtmlDocument`. */
export function renderMermaidPreview(raw: string): MermaidPreviewResult {
  const byteLength = utf8Encoder.encode(raw).byteLength;
  if (!raw.trim()) return { ok: false, error: "empty", byteLength };
  if (byteLength > MAX_MERMAID_PREVIEW_BYTES) return { ok: false, error: "too_large", byteLength };

  if (MERMAID_INIT_DIRECTIVE_RE.test(raw)) {
    return { ok: false, error: "unsafe_directive", byteLength };
  }

  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  if (lines.length > MAX_MERMAID_LINES) {
    return { ok: false, error: "too_complex", byteLength };
  }

  // Locate first non-empty, non-comment line.
  let headerIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("%%")) {
      if (trimmed.startsWith("%%{")) return { ok: false, error: "unsafe_directive", byteLength };
      continue;
    }
    headerIdx = i;
    break;
  }

  if (headerIdx === -1) {
    return { ok: false, error: "empty", byteLength };
  }

  const headerLine = lines[headerIdx]!.trim();
  const bodyLines = lines.slice(headerIdx + 1);

  if (headerLine === "---") {
    return { ok: false, error: "unsupported_syntax", byteLength };
  }

  const flowMatch = FLOW_HEADER_RE.exec(headerLine);
  if (flowMatch) {
    const direction = ((flowMatch[1] ?? "TD").toUpperCase() as FlowDirection);
    const parsed = parseFlowchart(direction, bodyLines, byteLength);
    if (!parsed.ok) return parsed;
    const rendered = renderFlowchartSvg(parsed.value);
    return {
      ok: true,
      value: {
        type: "flowchart",
        title: "Flowchart",
        width: rendered.width,
        height: clampPreviewHeight(rendered.height + 32),
        svg: rendered.svg,
        byteLength,
      },
    };
  }

  if (/^sequenceDiagram\s*;?\s*$/i.test(headerLine)) {
    const parsed = parseSequenceDiagram(bodyLines, byteLength);
    if (!parsed.ok) return parsed;
    const rendered = renderSequenceSvg(parsed.value);
    return {
      ok: true,
      value: {
        type: "sequence",
        title: parsed.value.title || "Sequence diagram",
        width: rendered.width,
        height: clampPreviewHeight(rendered.height + 32),
        svg: rendered.svg,
        byteLength,
      },
    };
  }

  return { ok: false, error: "unsupported_type", byteLength };
}
