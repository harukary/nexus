import type { BackendKind } from "./contract.js";
import type { TurnMetadataFact, TurnUsageSample } from "../conversations/turn-metadata.js";

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const count = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
const label = (value: unknown): string | null =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : null;

function sumCounts(values: unknown[]): number | null {
  const amounts = values.map(count);
  if (amounts.some(v => v === null)) return null;
  return count(amounts.reduce<number>((total, v) => total + (v ?? 0), 0));
}

/** Preserve only known counts; never infer missing counts or add overlapping cache fields. */
function usageSample(scope: TurnUsageSample["scope"], values: Record<string, unknown>): TurnUsageSample | undefined {
  const fields = Object.fromEntries(Object.entries(values).flatMap(([name, value]) => {
    const n = count(value);
    return n === null ? [] : [[name, n]];
  }));
  return Object.keys(fields).length ? { scope, ...fields } : undefined;
}

function selection(model: string | null, effort: string | null): TurnMetadataFact | null {
  return model || effort ? { kind: "selection", ...(model ? { model } : {}), ...(effort ? { effort } : {}) } : null;
}

/** Translate provider telemetry to observations without consulting or mutating Thread state. */
export function decodeTurnMetadata(backend: BackendKind, method: string, payload: unknown): TurnMetadataFact | null {
  const p = record(payload);
  switch (backend) {
    case "codex": {
      if (method === "turn/started") {
        const turn = record(p.turn);
        return selection(label(p.model) ?? label(turn.model), label(p.reasoningEffort) ?? label(turn.reasoningEffort));
      }
      if (method !== "thread/tokenUsage/updated") return null;
      const usage = record(p.tokenUsage), last = record(usage.last);
      const window = count(usage.modelContextWindow), used = count(last.totalTokens);
      const sample = usageSample("latest_sample", { inputTokens: last.inputTokens, outputTokens: last.outputTokens,
        reasoningTokens: last.reasoningOutputTokens, cachedInputTokens: last.cachedInputTokens, totalTokens: last.totalTokens });
      if (window && used !== null && used <= window) return { kind: "context_snapshot", used, window, ...(sample ? { usage: sample } : {}) };
      return sample && used !== null && (!window || used <= window) ? { kind: "usage", usage: sample } : null;
    }
    case "antigravity": {
      if (method === "turn/started") return selection(label(p.model), label(p.reasoningEffort));
      if (method !== "backend.antigravity.usage_update") return null;
      const used = count(p.used), window = count(p.size);
      return window && used !== null && used <= window ? { kind: "context_snapshot", used, window } : null;
    }
    case "claude": {
      // Start selection is not an observation of the resolved model.
      if (method === "backend.claude.turn_started") return selection(null, label(p.effort) ?? "Default");
      if (method === "backend.claude.model_windows") {
        const windows = Object.fromEntries(Object.entries(record(p.modelWindows)).flatMap(([model, raw]) => {
          const window = count(raw);
          return window && label(model) ? [[model, window]] : [];
        }));
        return { kind: "model_windows", windows };
      }
      if (method !== "backend.claude.assistant_usage" && method !== "backend.claude.usage") return null;
      const usage = record(p.usage);
      const sample = usageSample(method === "backend.claude.usage" ? "turn_total" : "latest_sample", {
        inputTokens: usage.input_tokens, outputTokens: usage.output_tokens,
        cacheCreationInputTokens: usage.cache_creation_input_tokens, cachedInputTokens: usage.cache_read_input_tokens
      });
      if (method === "backend.claude.usage") return sample ? { kind: "usage", usage: sample } : null;
      const model = label(p.model);
      return model ? { kind: "model_observed", model,
        used: sumCounts([usage.input_tokens, usage.cache_creation_input_tokens, usage.cache_read_input_tokens]),
        ...(sample ? { usage: sample } : {}) } : null;
    }
    case "opencode": {
      if (method === "backend.opencode.step_started") {
        const model = record(p.model), provider = label(model.providerID), name = label(model.id) ?? label(model.modelID);
        const stepId = label(p.assistantMessageID);
        return provider && name && stepId ? { kind: "step_started", model: provider + "/" + name, stepId, effort: label(model.variant) ?? "Default" } : null;
      }
      if (method === "backend.opencode.step_ended") {
        const stepId = label(p.assistantMessageID), tokens = record(p.tokens), cache = record(tokens.cache);
        const total = sumCounts([tokens.input, tokens.output, tokens.reasoning, cache.read, cache.write]);
        const usage = usageSample("latest_sample", { inputTokens: tokens.input, outputTokens: tokens.output,
          reasoningTokens: tokens.reasoning, cachedInputTokens: cache.read, cacheCreationInputTokens: cache.write });
        if (!stepId || total === null || !usage) return null;
        // OpenCode v2 normalizes these five fields into disjoint token counts.
        // Match the native Context meter: the latest step, not session totals.
        return { kind: "step_usage", stepId, usage, used: total };
      }
      if (method === "backend.opencode.model_window") {
        const model = label(p.model), window = count(p.window);
        return model && window ? { kind: "model_window", model, window } : null;
      }
      return null;
    }
  }
}
