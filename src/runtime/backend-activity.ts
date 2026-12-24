import type { BackendKind } from "../backends/port.js";
import { parseJsonObject as parseRecord } from "../core/payload.js";

export type BackendActivityPhase = "started" | "progress" | "completed";

export type BackendActivitySignal = {
  backendKind: BackendKind;
  phase: BackendActivityPhase;
  eventType: string;
  workspaceId?: string;
  conversationId?: string;
  threadId?: string;
  turnId?: string;
};


function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function collectIdentityRecords(payload: Record<string, unknown>): Record<string, unknown>[] {
  const records: Record<string, unknown>[] = [payload];
  const directNestedKeys = ["turn", "item", "properties", "session", "info", "part"];
  for (const key of directNestedKeys) {
    const nested = asRecord(payload[key]);
    if (nested) {
      records.push(nested);
    }
  }

  const properties = asRecord(payload.properties);
  if (properties) {
    for (const key of ["turn", "item", "session", "info", "part"]) {
      const nested = asRecord(properties[key]);
      if (nested) {
        records.push(nested);
      }
    }
  }

  return records;
}

function pickString(records: Record<string, unknown>[], keys: string[]): string | null {
  for (const record of records) {
    for (const key of keys) {
      const value = record[key];
      if (typeof value === "string" && value.trim().length > 0) {
        return value.trim();
      }
    }
  }
  return null;
}

function classifyPhase(input: {
  backendKind: BackendKind;
  eventType: string;
  payload: Record<string, unknown>;
}): BackendActivityPhase | null {
  const { backendKind, eventType, payload } = input;

  if (
    eventType === "turn/started" ||
    eventType === "codex/event/task_started" ||
    eventType === "backend.opencode.turn_started" ||
    eventType === "backend.claude.turn_started"
  ) {
    return "started";
  }

  if (
    eventType === "turn/completed" ||
    eventType === "turn/failed" ||
    eventType === "codex/event/task_complete" ||
    eventType === "codex/event/turn_aborted" ||
    eventType === "backend.opencode.turn_completed" ||
    eventType === "backend.opencode.turn_failed" ||
    eventType === "backend.opencode.turn_interrupted" ||
    eventType === "backend.claude.turn_completed" ||
    eventType === "backend.claude.turn_interrupted" ||
    eventType === "backend.claude.turn_failed"
  ) {
    return "completed";
  }

  if (backendKind === "opencode" && eventType === "backend.opencode.event") {
    const rawType = typeof payload.type === "string" ? payload.type.trim() : "";
    return rawType === "server.heartbeat" ? null : "progress";
  }

  if (
    eventType.startsWith("backend.antigravity.") ||
    eventType.startsWith("item/") ||
    eventType.startsWith("thread/") ||
    eventType.startsWith("codex/event/") ||
    eventType === "backend.opencode.compaction_started" ||
    eventType === "backend.opencode.compaction_completed"
  ) {
    return "progress";
  }

  return null;
}

export function extractBackendActivitySignal(input: {
  backendKind: BackendKind;
  eventType: string;
  payloadJson: string;
}): BackendActivitySignal | null {
  const payload = parseRecord(input.payloadJson);
  if (!payload) {
    return null;
  }

  const phase = classifyPhase({
    backendKind: input.backendKind,
    eventType: input.eventType,
    payload,
  });
  if (!phase) {
    return null;
  }

  const records = collectIdentityRecords(payload);
  const workspaceId = pickString(records, ["workspaceId", "workspace_id"]);
  const conversationId = pickString(records, ["conversationId", "conversation_id"]);
  const threadId = pickString(records, [
    "threadId",
    "thread_id",
    "sessionId",
    "session_id",
    "sessionID",
  ]);
  const turnRecord = asRecord(payload.turn);
  const turnId =
    pickString(records, ["turnId", "turn_id", "turnID"]) ??
    (turnRecord ? pickString([turnRecord], ["id"]) : null);

  if (!conversationId && !threadId) {
    return null;
  }

  return {
    backendKind: input.backendKind,
    phase,
    eventType: input.eventType,
    ...(workspaceId ? { workspaceId } : {}),
    ...(conversationId ? { conversationId } : {}),
    ...(threadId ? { threadId } : {}),
    ...(turnId ? { turnId } : {}),
  };
}
