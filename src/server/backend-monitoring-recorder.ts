import type { BackendKind } from "../backends/port.js";
import type { SqliteStore } from "../storage/sqlite.js";
import {
  parseJsonObject as parsePayloadRecord,
  pickString as pickPayloadString,
  pickNestedString as pickNestedPayloadString
} from "../core/payload.js";
import { shouldPersistCodexMonitoringRawEvent } from "../backends/codex/monitoring-policy.js";
import {
  normalizePersistedOpencodeStreamEvent,
  shouldPersistOpencodeLifecycleEvent
} from "../backends/opencode/monitoring-policy.js";
import { extractAssistantStreamOutputFromRawEvent } from "../stream/assistant-output.js";

/** Records backend monitoring events outside of process bootstrap. */
export function createBackendMonitoringRecorder(deps: {
  store: Pick<SqliteStore, "addCodexBackendEvent" | "addOpencodeBackendEvent" | "addClaudeBackendEvent" | "addAntigravityBackendEvent">;
  workspaceId: string;
  resolveConversationInfoForBackendThread: (input: {
    backendKind: BackendKind;
    threadId?: string | null;
    workspaceIdHint?: string | null;
  }) => { conversationId?: string; workspaceId?: string };
}) {
  const { store, workspaceId, resolveConversationInfoForBackendThread } = deps;

  type MonitoringRawEvent = { method?: string; eventType?: string; payloadJson: string };

  const MONITORING_THREAD_ID_KEYS: Record<BackendKind, string[]> = {
    codex: ["threadId", "thread_id"],
    opencode: ["threadId", "thread_id", "sessionID"],
    claude: ["threadId", "thread_id", "sessionId", "session_id", "sessionID"],
    antigravity: ["threadId"]
  };

  function buildMonitoringEventRecord(input: {
    backendKind: BackendKind;
    threadIdKeys: string[];
    includeNestedTurnId?: boolean;
    eventType: string;
    payloadJson: string;
  }): {
    workspaceId: string;
    conversationId?: string;
    threadId?: string;
    turnId?: string;
    requestId?: string;
    eventType: string;
    payloadJson: string;
  } {
    const payload = parsePayloadRecord(input.payloadJson);
    const threadId = pickPayloadString(payload, input.threadIdKeys);
    const turnId = pickPayloadString(payload, ["turnId", "turn_id"]) ??
      (input.includeNestedTurnId ? pickNestedPayloadString(payload, "turn", ["id"]) : undefined);
    const requestId = pickPayloadString(payload, ["requestId", "request_id", "id"]);
    const workspaceIdHint = pickPayloadString(payload, ["workspaceId", "workspace_id"]);
    const conversationId = pickPayloadString(payload, ["conversationId", "conversation_id"]);
    const resolved = resolveConversationInfoForBackendThread({
      backendKind: input.backendKind,
      threadId,
      workspaceIdHint
    });
    return {
      workspaceId: resolved.workspaceId ?? workspaceIdHint ?? workspaceId,
      ...(conversationId ?? resolved.conversationId ? { conversationId: conversationId ?? resolved.conversationId! } : {}),
      ...(threadId ? { threadId } : {}),
      ...(turnId ? { turnId } : {}),
      ...(requestId ? { requestId } : {}),
      eventType: input.eventType,
      payloadJson: input.payloadJson
    };
  }

  function persistMonitoringEventRecord(backendKind: BackendKind, record: {
    workspaceId: string;
    conversationId?: string;
    threadId?: string;
    turnId?: string;
    requestId?: string;
    eventType: string;
    payloadJson: string;
  }): void {
    const common = {
      workspaceId: record.workspaceId,
      ...(record.conversationId ? { conversationId: record.conversationId } : {}),
      ...(record.threadId ? { threadId: record.threadId } : {}),
      ...(record.turnId ? { turnId: record.turnId } : {}),
      ...(record.requestId ? { requestId: record.requestId } : {}),
      payloadJson: record.payloadJson
    };
    switch (backendKind) {
      case "codex":
        store.addCodexBackendEvent({ ...common, eventMethod: record.eventType });
        return;
      case "opencode":
        store.addOpencodeBackendEvent({ ...common, eventType: record.eventType });
        return;
      case "antigravity":
        store.addAntigravityBackendEvent({ ...common, eventType: record.eventType });
        return;
      case "claude":
        store.addClaudeBackendEvent({ ...common, eventType: record.eventType });
        return;
    }
  }

  function persistBackendMonitoringEvent(
    backendKind: BackendKind,
    input: MonitoringRawEvent,
    gate?: (event: MonitoringRawEvent) => { eventType: string; payloadJson: string } | null
  ): void {
    const shaped = gate ? gate(input) : { eventType: input.eventType ?? input.method ?? "", payloadJson: input.payloadJson };
    if (!shaped) {
      return;
    }
    persistMonitoringEventRecord(
      backendKind,
      buildMonitoringEventRecord({
        backendKind,
        threadIdKeys: MONITORING_THREAD_ID_KEYS[backendKind],
        includeNestedTurnId: backendKind === "codex",
        eventType: shaped.eventType,
        payloadJson: shaped.payloadJson
      })
    );
  }

  function persistCodexMonitoringRawEvent(event: { method: string; payloadJson: string }): void {
    persistBackendMonitoringEvent("codex", event, (backendEvent) =>
      shouldPersistCodexMonitoringRawEvent({ method: backendEvent.method ?? "", payloadJson: backendEvent.payloadJson })
        ? { eventType: backendEvent.method ?? "", payloadJson: backendEvent.payloadJson }
        : null
    );
  }

  function persistOpencodeMonitoringRawEvent(event: { eventType: string; payloadJson: string }): void {
    persistBackendMonitoringEvent("opencode", event, (backendEvent) =>
      shouldPersistOpencodeLifecycleEvent(backendEvent.eventType ?? "")
        ? { eventType: backendEvent.eventType ?? "", payloadJson: backendEvent.payloadJson }
        : null
    );
  }

  function persistOpencodeMonitoringStreamEvent(event: { method: string; payloadJson: string }): void {
    persistBackendMonitoringEvent("opencode", event, (backendEvent) =>
      normalizePersistedOpencodeStreamEvent({ method: backendEvent.method ?? "", payloadJson: backendEvent.payloadJson })
    );
  }

  function persistClaudeMonitoringRawEvent(event: { eventType: string; payloadJson: string }): void {
    persistBackendMonitoringEvent("claude", event);
  }

  function persistClaudeMonitoringStreamEvent(event: { method: string; payloadJson: string }): void {
    persistBackendMonitoringEvent("claude", event, (backendEvent) =>
      backendEvent.method === "item/completed" && extractAssistantStreamOutputFromRawEvent({
        backend: "claude",
        method: backendEvent.method,
        payloadJson: backendEvent.payloadJson
      })?.kind === "assistant"
        ? { eventType: "assistant.output_completed", payloadJson: backendEvent.payloadJson }
        : null
    );
  }

  return {
    persistCodexMonitoringRawEvent,
    persistOpencodeMonitoringRawEvent,
    persistOpencodeMonitoringStreamEvent,
    persistClaudeMonitoringRawEvent,
    persistClaudeMonitoringStreamEvent,
    persistAntigravityEvent: (event: { method: string; payloadJson: string }) => {
      if (event.method !== "item/updated") persistBackendMonitoringEvent("antigravity", event);
    }
  };
}

export function shouldPersistLifecycleEventToEventLog(eventType: string): boolean {
  return eventType !== "backend.opencode.event" && eventType !== "backend.opencode.process_output";
}
