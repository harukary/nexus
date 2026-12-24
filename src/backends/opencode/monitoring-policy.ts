import { extractAssistantStreamOutputFromRawEvent } from "../../stream/assistant-output.js";

const PERSISTED_OPENCODE_LIFECYCLE_EVENTS = new Set([
  "backend.opencode.usage",
  "backend.opencode.assistant_output_completed",
  "backend.opencode.turn_started",
  "backend.opencode.turn_completed",
  "backend.opencode.turn_failed",
  "backend.opencode.turn_interrupted",
  "backend.opencode.step_started",
  "backend.opencode.step_ended",
  "backend.opencode.model_window",
  "backend.opencode.work_item",
  "backend.opencode.compaction_started",
  "backend.opencode.compaction_completed",
  "backend.opencode.compaction_failed",
  "backend.opencode.turn_no_events",
  "backend.opencode.turn_stale_no_events",
  "backend.opencode.event_invalid",
  "backend.opencode.event_loop_failed",
  "backend.opencode.event_loop_restarting",
  "backend.opencode.event_loop_reconnect_scheduled",
  "backend.opencode.event_loop_reconnect_exhausted",
  "backend.opencode.event_loop_retry_failed",
  "backend.opencode.transport_retrying",
  "backend.opencode.process_recovering"
]);

export function shouldPersistOpencodeLifecycleEvent(eventType: string): boolean {
  return PERSISTED_OPENCODE_LIFECYCLE_EVENTS.has(eventType);
}

export function normalizePersistedOpencodeStreamEvent(input: {
  method: string;
  payloadJson: string;
}): { eventType: "backend.opencode.assistant_output_completed"; payloadJson: string } | null {
  const extracted = extractAssistantStreamOutputFromRawEvent({
    backend: "opencode",
    method: input.method,
    payloadJson: input.payloadJson
  });
  if (!extracted || extracted.kind !== "assistant" || extracted.stage !== "completed") {
    return null;
  }
  return {
    eventType: "backend.opencode.assistant_output_completed",
    payloadJson: input.payloadJson
  };
}
