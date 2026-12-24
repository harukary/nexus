import type { ModelInfo, SessionTurnOverrides } from "../../src/backends/contract.js";
import { readSelections } from "../../src/backends/antigravity/catalog.js";

type Selection = Required<Pick<SessionTurnOverrides, "model" | "reasoningEffort">>;

export function smokeSelection(model: string | undefined, effort: string | undefined, catalog: ModelInfo[]): Selection | undefined {
  if (model === undefined && effort === undefined) return undefined;
  if (!model?.trim() || !effort?.trim()) throw new Error("Set both REAL_ANTIGRAVITY_ACP_MODEL and REAL_ANTIGRAVITY_ACP_EFFORT");
  const advertised = catalog.find(entry => entry.model === model)?.supportedReasoningEfforts;
  if (!advertised?.some(entry => entry.reasoningEffort === effort)) throw new Error("Requested ACP model/effort is not advertised");
  // ACP's native catalog parser admits only supported SessionTurnOverrides efforts.
  return { model, reasoningEffort: effort as Selection["reasoningEffort"] };
}

export type SmokeObservation = { method: string; sessionId?: unknown; result?: unknown };

// Read only selection replies before this specific session's prompt, never the echoed send overrides.
export function verifyPromptSelection(selection: Selection, sessionId: string, requests: SmokeObservation[]): void {
  let latest: ReturnType<typeof readSelections> | undefined;
  for (const request of requests) {
    if (request.method === "session/new") {
      const reply = request.result;
      if (reply && typeof reply === "object" && "sessionId" in reply && reply.sessionId === sessionId) latest = readSelections(reply);
    } else if (request.sessionId === sessionId && request.method === "session/set_config_option") {
      latest = readSelections(request.result);
    } else if (request.sessionId === sessionId && request.method === "session/prompt") {
      if (latest?.model?.currentValue !== selection.model || latest.effort?.currentValue !== selection.reasoningEffort) {
        throw new Error("Native ACP readback before the prompt did not confirm the requested model/effort");
      }
      return;
    }
  }
  throw new Error("No prompt was observed on the selected ACP session");
}
