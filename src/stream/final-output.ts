import type { BackendKind } from "../backends/contract.js";
import { parseJsonObject } from "../core/payload.js";
import { extractAssistantStreamOutputFromStoredEvent } from "./assistant-output.js";

export function extractFinalAssistantText(input: {
  backend: BackendKind;
  threadId: string;
  events: Array<{ eventMethod?: string; eventType?: string; payloadJson: string }>;
}): string {
  let text: string | null = null;
  let terminalError: string | null = null;
  for (const event of input.events) {
    const eventType = event.eventMethod ?? event.eventType ?? "";
    const payload = parseJsonObject(event.payloadJson);
    if (input.backend === "codex" && payload) {
      const turn = payload.turn as { status?: string; error?: { message?: string } } | undefined;
      const error = payload.error as { message?: string } | undefined;
      if (eventType === "error" && payload.willRetry !== true && error?.message) terminalError = error.message;
      if (eventType === "turn/completed" && turn?.status === "failed" && turn.error?.message) terminalError = turn.error.message;
    }
    const output = extractAssistantStreamOutputFromStoredEvent({ backend: input.backend, eventType,
      payloadJson: payload ? JSON.stringify({ ...payload, threadId: input.threadId }) : event.payloadJson });
    if (!text && output?.stage === "completed" && output.kind === "assistant" && output.text.trim()) text = output.text;
  }
  if (terminalError) throw new Error(terminalError);
  if (text) return text;
  throw new Error(`review output not found in ${input.backend} backend events`);
}
