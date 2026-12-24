import type { BackendKind } from "../backends/contract.js";
import fsSync from "node:fs";
import { parseJsonObject as parsePayloadRecord, pickString, pickNestedString } from "../core/payload.js";
import path from "node:path";

import { normalizeMediaInput } from "./media-reference.js";
import { isLocalSourceReference, markdownLines } from "./local-file-reference.js";
import {
  isAutoAttachLocalExtension,
  isRemoteAutoAttachExtension
} from "./attachment-policy.js";

export type AssistantOutputBackend = BackendKind;
export type AssistantOutputKind = "assistant" | "reasoning";
export type AssistantOutputStage = "delta" | "snapshot" | "completed";
export type AssistantOutputPartKind = "assistant" | "reasoning";

export interface AssistantOutputPart {
  kind: AssistantOutputPartKind;
  text: string;
  mediaUrls: string[];
}

export interface AssistantStreamOutput {
  backend: AssistantOutputBackend;
  workspaceId?: string;
  threadId: string;
  text: string;
  mediaUrls: string[];
  kind: AssistantOutputKind;
  stage: AssistantOutputStage;
  turnId?: string;
  itemId?: string;
  phase?: "intermediate" | "final" | "partial";
  parts?: AssistantOutputPart[];
}

const MARKDOWN_IMAGE_RE = /!\[[^\]]*?\]\(([^)\n]+)\)/g;
const MARKDOWN_LINK_RE = /\[([^\]]*?)\]\(([^)\n]+)\)/g;

function localFileExtension(input: string): string {
  const filePath = input.startsWith("file://") ? input.slice("file://".length) : input;
  return path.extname(filePath).toLowerCase();
}

function isResolvableLocalFile(input: string, resolutionRoot: string): boolean {
  const filePath = input.startsWith("file://") ? input.slice("file://".length) : input;
  const absolute = path.resolve(resolutionRoot, filePath);
  try {
    const stat = fsSync.statSync(absolute);
    return stat.isFile();
  } catch {
    return false;
  }
}

function splitMediaDirectives(text: string, resolutionRoot: string): { text: string; mediaUrls: string[] } {
  const mediaUrls: string[] = [];
  const lines: string[] = [];

  for (const { line: rawLine, code } of markdownLines(text)) {
    if (code) { lines.push(rawLine); continue; }
    const converted = extractMarkdownMediaLinks(rawLine, resolutionRoot);
    for (const mediaUrl of converted.mediaUrls) {
      mediaUrls.push(mediaUrl);
    }
    const trimmed = converted.text.trim();
    if (!trimmed) {
      lines.push(converted.text);
      continue;
    }

    const candidates = [trimmed, stripSimpleListMarker(trimmed)]
      .map((value) => unwrapStandaloneCodeSpan(value))
      .filter((value, index, all) => value.length > 0 && all.indexOf(value) === index);
    let matched = false;
    for (const candidate of candidates) {
      const normalized = normalizeMediaInput(candidate);
      if (!normalized || /^https?:\/\//i.test(normalized) || !isResolvableLocalFile(normalized, resolutionRoot)) {
        continue;
      }
      const ext = localFileExtension(normalized);
      if (!isAutoAttachLocalExtension(ext)) {
        continue;
      }
      mediaUrls.push(normalized);
      matched = true;
      break;
    }
    if (!matched) {
      lines.push(converted.text);
    }
  }

  return {
    text: lines.join("\n").trim(),
    mediaUrls: uniqueMediaUrls(mediaUrls)
  };
}

function extractMarkdownMediaLinks(rawLine: string, resolutionRoot: string): { text: string; mediaUrls: string[] } {
  const mediaUrls: string[] = [];
  let text = rawLine;

  text = text.replace(MARKDOWN_IMAGE_RE, (fullMatch: string, targetRaw: string) => {
    const normalized = normalizeAutoMediaTarget(targetRaw, resolutionRoot);
    if (!normalized) {
      return fullMatch;
    }
    mediaUrls.push(normalized);
    return "";
  });

  text = text.replace(MARKDOWN_LINK_RE, (fullMatch: string, labelRaw: string, targetRaw: string, offset: number, fullText: string) => {
    if ((offset > 0 && fullText[offset - 1] === "!") || isLocalSourceReference(targetRaw, fullMatch, rawLine)) {
      return fullMatch;
    }
    const normalized = normalizeAutoMediaTarget(targetRaw, resolutionRoot);
    if (!normalized) {
      return fullMatch;
    }
    mediaUrls.push(normalized);
    const label = typeof labelRaw === "string" ? labelRaw.trim() : "";
    return label;
  });

  return {
    text,
    mediaUrls: uniqueMediaUrls(mediaUrls)
  };
}

function stripSimpleListMarker(raw: string): string {
  const match = raw.match(/^(?:[-*+]|\d+[.)])\s+([\s\S]+)$/);
  if (!match) {
    return raw;
  }
  return (match[1] ?? "").trim();
}

function unwrapStandaloneCodeSpan(raw: string): string {
  const match = raw.match(/^(`+)([\s\S]*?)\1$/);
  if (!match) {
    return raw;
  }
  return (match[2] ?? "").trim();
}

function normalizeAutoMediaTarget(targetRaw: string, resolutionRoot: string): string | null {
  const normalized = normalizeMediaInput(targetRaw.trim().replace(/^<|>$/g, ""));
  if (!normalized) {
    return null;
  }
  if (/^https?:\/\//i.test(normalized)) {
    const ext = localFileExtension(normalized);
    return isRemoteAutoAttachExtension(ext) ? normalized : null;
  }
  if (!isResolvableLocalFile(normalized, resolutionRoot)) {
    return null;
  }
  const ext = localFileExtension(normalized);
  return isAutoAttachLocalExtension(ext) ? normalized : null;
}




function uniqueMediaUrls(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (seen.has(value)) {
      continue;
    }
    seen.add(value);
    out.push(value);
  }
  return out;
}

function extractStructuredContentItems(input: unknown): { text: string; mediaUrls: string[] } {
  if (!Array.isArray(input)) {
    return { text: "", mediaUrls: [] };
  }

  const textParts: string[] = [];
  const mediaUrls: string[] = [];
  for (const rawPart of input) {
    if (!rawPart || typeof rawPart !== "object") {
      continue;
    }
    const part = rawPart as Record<string, unknown>;
    const rawType = typeof part.type === "string" ? part.type.trim() : "";
    const type = rawType.toLowerCase();

    if (type === "text" || type === "inputtext" || type === "outputtext" || type === "input_text" || type === "output_text") {
      const textValue = typeof part.text === "string" ? part.text : "";
      if (textValue.length > 0) {
        textParts.push(textValue);
      }
      continue;
    }

    if (type === "image" || type === "inputimage" || type === "outputimage" || type === "input_image" || type === "output_image") {
      for (const candidate of [part.imageUrl, part.url, part.path]) {
        if (typeof candidate !== "string") {
          continue;
        }
        const normalized = normalizeMediaInput(candidate);
        if (normalized) {
          mediaUrls.push(normalized);
        }
      }
    }
  }

  return {
    text: textParts.join(""),
    mediaUrls: uniqueMediaUrls(mediaUrls)
  };
}

function normalizeAssistantOutputParts(input: unknown): AssistantOutputPart[] {
  if (!Array.isArray(input)) {
    return [];
  }
  const parts: AssistantOutputPart[] = [];
  for (const rawPart of input) {
    if (!rawPart || typeof rawPart !== "object" || Array.isArray(rawPart)) {
      continue;
    }
    const part = rawPart as Record<string, unknown>;
    const kindRaw = typeof part.kind === "string" ? part.kind.trim() : "";
    const kind = kindRaw === "reasoning" ? "reasoning" : kindRaw === "assistant" ? "assistant" : null;
    if (!kind) {
      continue;
    }
    const text = typeof part.text === "string" ? part.text.trim() : "";
    const mediaUrls = Array.isArray(part.mediaUrls)
      ? uniqueMediaUrls(
          part.mediaUrls.flatMap((value) => {
            if (typeof value !== "string") {
              return [];
            }
            const normalized = normalizeMediaInput(value);
            return normalized ? [normalized] : [];
          })
        )
      : [];
    if (text.length === 0 && mediaUrls.length === 0) {
      continue;
    }
    parts.push({ kind, text, mediaUrls });
  }
  return parts;
}

function extractItemPayload(
  item: Record<string, unknown>,
  resolutionRoot: string,
  literalText = false
): { text: string; mediaUrls: string[]; type: string | null; parts?: AssistantOutputPart[] } | null {
  const itemType = typeof item.type === "string" ? item.type.trim() : null;
  if (itemType === "userMessage" || itemType === "contextCompaction") {
    return null;
  }
  if (literalText) {
    return typeof item.text === "string" && item.text.trim()
      ? { text: item.text, mediaUrls: [], type: itemType } : null;
  }

  const normalizedParts = normalizeAssistantOutputParts(item.parts);
  if (normalizedParts.length > 0) {
    const assistantPart = normalizedParts.find((part) => part.kind === "assistant") ?? null;
    const reasoningPart = normalizedParts.find((part) => part.kind === "reasoning") ?? null;
    const primary = assistantPart ?? reasoningPart;
    if (!primary) {
      return null;
    }
    return {
      text: primary.text,
      mediaUrls: primary.mediaUrls,
      type: assistantPart ? "agentMessage" : "reasoning",
      parts: normalizedParts
    };
  }

  const reasoningSummary =
    itemType === "reasoning" && Array.isArray(item.summary)
      ? item.summary
          .flatMap((value) => (typeof value === "string" ? [value] : []))
          .join("\n\n")
          .trim()
      : "";
  const directText = typeof item.text === "string" ? item.text : reasoningSummary;
  const structured = extractStructuredContentItems(item.content);
  const split = splitMediaDirectives(directText.length > 0 ? directText : structured.text, resolutionRoot);
  const mediaUrls = [
    ...split.mediaUrls,
    ...structured.mediaUrls,
    ...(Array.isArray(item.mediaUrls)
      ? item.mediaUrls.flatMap((value) => {
          if (typeof value !== "string") {
            return [];
          }
          const normalized = normalizeMediaInput(value);
          return normalized ? [normalized] : [];
        })
      : [])
  ];
  const text = split.text;

  if (text.trim().length === 0 && mediaUrls.length === 0) {
    return null;
  }
  return {
    text,
    mediaUrls: uniqueMediaUrls(mediaUrls),
    type: itemType
  };
}

function extractThreadId(payload: Record<string, unknown>): string | null {
  return (
    pickString(payload, ["threadId", "thread_id", "sessionId", "session_id", "sessionID"]) ??
    pickNestedString(payload, "item", ["threadId", "thread_id", "sessionId", "session_id", "sessionID"])
  );
}

function extractWorkspaceId(payload: Record<string, unknown>): string | null {
  return pickString(payload, ["workspaceId", "workspace_id"]);
}

function normalizeCompletedAssistantOutput(input: {
  backend: AssistantOutputBackend;
  payload: Record<string, unknown>;
  resolutionRoot: string;
}): AssistantStreamOutput | null {
  const threadId = extractThreadId(input.payload);
  if (!threadId) {
    return null;
  }
  const itemRaw = input.payload.item;
  if (!itemRaw || typeof itemRaw !== "object" || Array.isArray(itemRaw)) {
    return null;
  }
  const extracted = extractItemPayload(itemRaw as Record<string, unknown>, input.resolutionRoot);
  if (!extracted) {
    return null;
  }
  return {
    backend: input.backend,
    ...(extractWorkspaceId(input.payload) ? { workspaceId: extractWorkspaceId(input.payload)! } : {}),
    threadId,
    text: extracted.text,
    mediaUrls: extracted.mediaUrls,
    kind: extracted.type === "reasoning" ? "reasoning" : "assistant",
    stage: "completed",
    ...(pickString(input.payload, ["turnId", "turn_id"]) ? { turnId: pickString(input.payload, ["turnId", "turn_id"])! } : {}),
    ...(pickNestedString(input.payload, "item", ["id", "messageId"]) ? { itemId: pickNestedString(input.payload, "item", ["id", "messageId"])! } : {}),
    ...(pickNestedString(input.payload, "item", ["phase"]) === "final_answer" ? { phase: "final" as const }
      : pickNestedString(input.payload, "item", ["phase"]) === "partial" ? {phase:"partial" as const} : {}),
    ...(extracted.parts ? { parts: extracted.parts } : {})
  };
}

export function extractAssistantStreamOutputFromRawEvent(input: {
  backend: AssistantOutputBackend;
  method: string;
  payloadJson: string;
  resolutionRoot?: string;
}): AssistantStreamOutput | null {
  const payload = parsePayloadRecord(input.payloadJson);
  if (!payload) {
    return null;
  }

  const completed =
    input.method === "item/completed" || input.method === "item/agentMessage/completed" || input.method === "item/started";
  const snapshot = input.method === "item/updated";
  const delta = input.method === "item/agentMessage/delta";
  if (!completed && !snapshot && !delta) {
    return null;
  }

  const threadId = extractThreadId(payload);
  if (!threadId) {
    return null;
  }
  const itemRaw = payload.item;
  if (!itemRaw || typeof itemRaw !== "object" || Array.isArray(itemRaw)) {
    return null;
  }
  const stage: AssistantOutputStage = delta ? "delta" : snapshot || input.method === "item/started" ? "snapshot" : "completed";
  const extracted = extractItemPayload(
    itemRaw as Record<string, unknown>,
    input.resolutionRoot ?? process.cwd(),
    stage !== "completed"
  );
  if (!extracted) {
    return null;
  }
  const itemType = extracted.type;
  const isAgentMessage = itemType === "agentMessage";
  const isReasoning = itemType === "reasoning";
  if (!isAgentMessage && !isReasoning) {
    return null;
  }

  return {
    backend: input.backend,
    ...(extractWorkspaceId(payload) ? { workspaceId: extractWorkspaceId(payload)! } : {}),
    threadId,
    text: extracted.text,
    mediaUrls: extracted.mediaUrls,
    kind: isReasoning ? "reasoning" : "assistant",
    stage,
    ...(pickString(payload, ["turnId", "turn_id"]) ?? pickNestedString(payload, "turn", ["id"])
      ? { turnId: (pickString(payload, ["turnId", "turn_id"]) ?? pickNestedString(payload, "turn", ["id"]))! }
      : {}),
    ...(pickNestedString(payload, "item", ["id", "messageId"]) ? { itemId: pickNestedString(payload, "item", ["id", "messageId"])! } : {}),
    ...(pickNestedString(payload, "item", ["phase"]) === "final_answer" ? { phase: "final" as const }
      : pickNestedString(payload,"item",["phase"])==="partial" ? {phase:"partial" as const}
      : input.backend === "antigravity" ? { phase: "intermediate" as const } : {}),
    ...(extracted.parts ? { parts: extracted.parts } : {})
  };
}

export function extractAssistantStreamOutputFromStoredEvent(input: {
  backend: AssistantOutputBackend;
  eventType: string;
  payloadJson: string;
  resolutionRoot?: string;
}): AssistantStreamOutput | null {
  if (input.backend === "codex" || input.backend === "antigravity") {
    return extractAssistantStreamOutputFromRawEvent({
      backend: input.backend,
      method: input.eventType,
      payloadJson: input.payloadJson,
      ...(input.resolutionRoot ? { resolutionRoot: input.resolutionRoot } : {})
    });
  }

  if (
    input.eventType !== "assistant.output_completed" &&
    input.eventType !== "backend.opencode.assistant_output_completed" &&
    input.eventType !== "stream_event"
  ) {
    return null;
  }

  const payload = parsePayloadRecord(input.payloadJson);
  if (!payload) {
    return null;
  }
  return normalizeCompletedAssistantOutput({
    backend: input.backend,
    payload,
    resolutionRoot: input.resolutionRoot ?? process.cwd()
  });
}
