import { parseJsonObject, pickNestedString, pickString } from "../../core/payload.js";

type LifecycleEvent = {eventType: string; payloadJson: string};
type StepLookup = {workspaceId: string; threadId: string; turnId: string; eventType: "backend.opencode.step_started"};

/** Interpret native evidence, not send receipts. Keep raw payloads intact for
 * storage and projection; in particular a failed turn is not a completed goal. */
export function normalizeOpencodeLifecycle(event: LifecycleEvent, defaultWorkspace: string) {
  const type = event.eventType;
  const terminal = /^backend\.opencode\.turn_(?:completed|failed|interrupted)$/.test(type);
  const phase = type === "backend.opencode.compaction_started" ? "started" as const
    : type === "backend.opencode.compaction_completed" ? "completed" as const
    : type === "backend.opencode.compaction_failed" ? "failed" as const : null;
  const project = terminal || phase !== null ||
    /^backend\.opencode\.(?:turn_started|step_(?:started|ended)|assistant_output_completed|work_item)$/.test(type);
  const payload = terminal || phase || type === "backend.opencode.event" ? parseJsonObject(event.payloadJson) : null;
  const workspaceId = pickString(payload, ["workspaceId", "workspace_id"]);
  const threadId = pickString(payload, ["threadId", "thread_id", "sessionId", "sessionID"]);
  const turnId = pickString(payload, ["turnId", "turn_id"]);
  const question = type === "backend.opencode.event" ? payload?.type : null;
  const modelStep: StepLookup | null = terminal && threadId && turnId
    ? {workspaceId: workspaceId ?? defaultWorkspace, threadId, turnId, eventType: "backend.opencode.step_started"}
    : null;

  return {
    project, modelStep,
    compaction: phase ? {
      workspaceId, threadId, phase, conversationId: pickString(payload, ["conversationId", "conversation_id"])
    } : null,
    completed: type === "backend.opencode.turn_completed" && threadId ? {threadId, workspaceIdHint: workspaceId} : null,
    questionChanged: question === "question.asked" || question === "question.replied" || question === "question.rejected"
  };
}

export async function opencodeModelWindow(
  {workspaceId, threadId, turnId}: StepLookup,
  step: {payloadJson: string},
  readWindow: (model: string) => Promise<number | null>
): Promise<LifecycleEvent | null> {
  const payload = parseJsonObject(step.payloadJson);
  const provider = pickNestedString(payload, "model", ["providerID"]);
  const id = pickNestedString(payload, "model", ["id", "modelID"]);
  if (!provider || !id) return null;
  const model = provider + "/" + id;
  const window = await readWindow(model);
  return window === null ? null : {
    eventType: "backend.opencode.model_window",
    payloadJson: JSON.stringify({workspaceId, threadId, turnId, model, window})
  };
}
