import { z } from "zod";
import type { ModelInfo } from "../contract.js";
import { AntigravityPolicyError } from "./policy.js";

const choice = z.object({ value: z.string().min(1), name: z.string() });
const option = z.object({
  id: z.string().min(1), type: z.literal("select"), currentValue: z.string(),
  options: z.array(z.union([choice, z.object({ options: z.array(choice) })]))
});
const config = z.object({ configOptions: z.array(z.unknown()).optional() });
const modelsSchema = z.object({
  models: z.object({ availableModels: z.array(z.object({ modelId: z.string() })) }).optional()
});
const effortValues = ["low", "medium", "high", "xhigh"] as const;
export type AcpSelection = z.infer<typeof option>;

export function readSelections(payload: unknown): { model?: AcpSelection; effort?: AcpSelection } {
  const result = config.safeParse(payload);
  const options = result.success ? result.data.configOptions ?? [] : [];
  const selection = (id: string) => {
    for (const raw of options) {
      const parsed = option.safeParse(raw);
      if (parsed.success && parsed.data.id === id) return parsed.data;
    }
    return undefined;
  };
  const model = selection("model");
  const effort = selection("thought_level");
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

function choices(selection: AcpSelection) {
  return selection.options.flatMap((option) => "options" in option ? option.options : [option]);
}

export function readAcpCatalog(payload: unknown): ModelInfo[] {
  const { model, effort } = readSelections(payload);
  const variants = modelsSchema.safeParse(payload);
  if (!model || !effort || !variants.success || !variants.data.models) throw new AntigravityPolicyError("model");
  const advertised = new Set(variants.data.models.availableModels.map(({ modelId }) => modelId));
  const allowedEfforts = new Map(choices(effort).map(({ value, name }) => [value, name]));
  return choices(model).flatMap(({ value, name }) => {
    const isDefault = value === model.currentValue;
    // Native variant IDs are model IDs suffixed by the advertised thought level.
    const supportedReasoningEfforts = effortValues.flatMap((level) => {
      const label = allowedEfforts.get(level);
      return label && advertised.has(value + "-" + level) ? [{ reasoningEffort: level, description: label }] : [];
    });
    if (!supportedReasoningEfforts.length) return [];
    return [{
      id: value, model: value, displayName: name, description: "", isDefault, supportedReasoningEfforts,
      ...(isDefault && supportedReasoningEfforts.some(({ reasoningEffort }) => reasoningEffort === effort.currentValue)
        ? { defaultReasoningEffort: effort.currentValue } : {})
    }];
  });
}
