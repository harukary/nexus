import type { ApprovalMethod } from "./types.js";
import type { ApprovalRequestEvent } from "../backends/appserver/client.js";

type RequestIdType = "v2-id-string" | "v2-id-number" | "v1-legacy";

export interface ApprovalContext {
  requestKey: string;
  workspaceId: string;
  threadId: string;
  turnId: string;
  method: ApprovalMethod;
  itemId?: string;
  reason?: string;
  permission?: string;
  commandText?: string;
  cwd?: string;
  filepath?: string;
  parentDir?: string;
  patterns?: string[];
  requestIdType: RequestIdType;
  missingFields: string[];
  approvable: boolean;
  summaryText: string;
}

function parsePayload(payloadJson: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(payloadJson);
    if (typeof parsed === "object" && parsed !== null) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Keep payload parse errors visible via missing fields and fallback summary.
  }
  return {};
}

function pickNonEmptyString(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

function parseCommandText(obj: Record<string, unknown>): string | undefined {
  const raw = obj.command;
  if (typeof raw === "string" && raw.trim().length > 0) {
    return raw.trim();
  }
  if (Array.isArray(raw)) {
    const parts = raw.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
    if (parts.length > 0) {
      return parts.join(" ");
    }
  }
  return undefined;
}

function detectRequestIdType(requestKey: string, payload: Record<string, unknown>): RequestIdType {
  if (requestKey.startsWith("s:")) {
    return "v2-id-string";
  }
  if (requestKey.startsWith("n:")) {
    return "v2-id-number";
  }
  if (typeof payload.itemId === "string" || typeof payload.turnId === "string" || typeof payload.threadId === "string") {
    return "v2-id-string";
  }
  return "v1-legacy";
}

export function buildApprovalContext(input: {
  requestKey: string;
  workspaceId: string;
  threadId: string;
  turnId: string;
  method: ApprovalMethod;
  payloadJson: string;
}): ApprovalContext {
  const payload = parsePayload(input.payloadJson);
  const itemId = pickNonEmptyString(payload, ["itemId", "item_id"]);
  const reason = pickNonEmptyString(payload, ["reason"]);
  const permission = input.method === "permission" ? pickNonEmptyString(payload, ["permission"]) : undefined;
  const commandText = input.method === "command" ? parseCommandText(payload) : undefined;
  const cwd = input.method === "command" || input.method === "permission" ? pickNonEmptyString(payload, ["cwd"]) : undefined;
  const filepath =
    input.method === "command" || input.method === "permission" ? pickNonEmptyString(payload, ["filepath", "filePath"]) : undefined;
  const parentDir = input.method === "command" || input.method === "permission" ? pickNonEmptyString(payload, ["parentDir"]) : undefined;
  const patterns =
    (input.method === "command" || input.method === "permission") && Array.isArray(payload.patterns)
      ? payload.patterns.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
      : [];
  const requestIdType = detectRequestIdType(input.requestKey, payload);
  const isExternalDirectory = reason === "external_directory";

  const missingFields: string[] = [];
  if (input.method === "command" && !commandText && !(isExternalDirectory && (filepath || parentDir || patterns.length > 0))) {
    missingFields.push("command");
  }
  if (input.method === "permission" && !permission) {
    missingFields.push("permission");
  }
  if (!itemId) {
    missingFields.push("itemId");
  }

  const approvable = missingFields.length === 0;
  const kind = input.method;
  const lines = [
    `Permission required (${kind === "command" ? "command execution" : "permission change"})`,
    `Reason: ${reason ?? "not provided"}`,
    ...(input.method === "command"
      ? isExternalDirectory
        ? [
            `Target: ${filepath ?? "not provided"}`,
            `Target folder: ${parentDir ?? "not provided"}`,
            `Target patterns: ${patterns.length > 0 ? patterns.join(", ") : "not provided"}`,
            `Working folder: ${cwd ?? "not provided"}`
          ]
        : [`Command: ${commandText ?? "not provided"}`, `Working folder: ${cwd ?? "not provided"}`]
      : []),
    ...(input.method === "permission"
      ? isExternalDirectory
        ? [
            `Permission: ${permission ?? "not provided"}`,
            `Target: ${filepath ?? "not provided"}`,
            `Target folder: ${parentDir ?? "not provided"}`,
            `Target patterns: ${patterns.length > 0 ? patterns.join(", ") : "not provided"}`,
            `Working folder: ${cwd ?? "not provided"}`
          ]
        : [`Permission: ${permission ?? "not provided"}`]
      : []),
    "Scope of approval: this operation only",
    ...(approvable ? [] : [`status: cannot be approved, information is missing (missing=${missingFields.join(",")})`])
  ];

  return {
    requestKey: input.requestKey,
    workspaceId: input.workspaceId,
    threadId: input.threadId,
    turnId: input.turnId,
    method: input.method,
    ...(itemId ? { itemId } : {}),
    ...(reason ? { reason } : {}),
    ...(permission ? { permission } : {}),
    ...(commandText ? { commandText } : {}),
    ...(cwd ? { cwd } : {}),
    ...(filepath ? { filepath } : {}),
    ...(parentDir ? { parentDir } : {}),
    ...(patterns.length > 0 ? { patterns } : {}),
    requestIdType,
    missingFields,
    approvable,
    summaryText: lines.join("\n")
  };
}

export function buildApprovalContextFromEvent(event: ApprovalRequestEvent): ApprovalContext {
  return buildApprovalContext(event);
}

export function approvalDedupeKey(ctx: ApprovalContext): string {
  return [
    ctx.workspaceId,
    ctx.threadId,
    ctx.turnId,
    ctx.method,
    ctx.reason ?? "",
    ctx.itemId ?? "",
    ctx.permission ?? "",
    ctx.commandText ?? "",
    ctx.cwd ?? "",
    ctx.filepath ?? "",
    ctx.parentDir ?? "",
    (ctx.patterns ?? []).join("\u001f")
  ].join("|");
}
