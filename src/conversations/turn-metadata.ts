import type { BackendKind } from "../backends/contract.js";

export interface TurnMetadata {
  backend?: BackendKind;
  model?: string;
  effort?: string;
  contextModel?: string;
  contextUsedTokens?: number | undefined;
  contextWindowTokens?: number | undefined;
  stepMessageId?: string;
  usage?: TurnUsageSample;
}

export interface TurnUsageSample {
  scope: "latest_sample" | "turn_total";
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  cachedInputTokens?: number;
  cacheCreationInputTokens?: number;
  totalTokens?: number;
}

/** Observations, not provider protocol payloads. Null context usage means an exact count is unavailable. */
export type TurnMetadataFact =
  | { kind: "selection"; model?: string; effort?: string }
  | { kind: "context_snapshot"; used: number; window: number; usage?: TurnUsageSample }
  | { kind: "usage"; usage: TurnUsageSample }
  | { kind: "model_observed"; model: string; used: number | null; usage?: TurnUsageSample }
  | { kind: "model_windows"; windows: Readonly<Record<string, number>> }
  | { kind: "step_started"; stepId: string; model: string; effort: string }
  | { kind: "step_usage"; stepId: string; used: number | null; usage: TurnUsageSample }
  | { kind: "model_window"; model: string; window: number };

function withUsage(previous: TurnMetadata, usage: TurnUsageSample | undefined): Partial<TurnMetadata> {
  if (!usage || (previous.usage?.scope === "turn_total" && usage.scope !== "turn_total")) return {};
  return { usage };
}

/** Apply provider-independent observations to one exact native turn. */
export function advanceTurnMetadata(previous: TurnMetadata, backend: BackendKind, fact: TurnMetadataFact): TurnMetadata {
  switch (fact.kind) {
    case "selection":
      return { ...previous, backend, ...(fact.model ? { model: fact.model } : {}), ...(fact.effort ? { effort: fact.effort } : {}) };
    case "context_snapshot":
      return { ...previous, backend, ...withUsage(previous, fact.usage), contextUsedTokens: fact.used, contextWindowTokens: fact.window };
    case "usage":
      return { ...previous, backend, ...withUsage(previous, fact.usage) };
    case "model_observed": {
      const changed = previous.contextModel !== fact.model;
      return { ...previous, backend, model: fact.model, ...withUsage(previous, fact.usage), contextModel: fact.model,
        ...(changed ? { contextUsedTokens: undefined, contextWindowTokens: undefined } : {}),
        ...(fact.used !== null ? { contextUsedTokens: fact.used } : {}) };
    }
    case "model_windows": {
      const model = previous.contextModel ?? previous.model;
      const window = model && Object.hasOwn(fact.windows, model) ? fact.windows[model] : undefined;
      return model && window ? { ...previous, backend, contextModel: model, contextWindowTokens: window } : previous;
    }
    case "step_started":
      if (previous.stepMessageId === fact.stepId && previous.contextModel === fact.model) return previous;
      return { ...previous, backend, model: fact.model, effort: fact.effort, stepMessageId: fact.stepId,
        contextModel: fact.model, contextUsedTokens: undefined,
        contextWindowTokens: previous.contextModel === fact.model ? previous.contextWindowTokens : undefined };
    case "step_usage":
      if (!previous.stepMessageId || previous.stepMessageId !== fact.stepId) return previous;
      return { ...previous, backend, ...withUsage(previous, fact.usage), contextUsedTokens: fact.used ?? undefined };
    case "model_window":
      return previous.contextModel === fact.model ? { ...previous, backend, contextWindowTokens: fact.window } : previous;
  }
}
