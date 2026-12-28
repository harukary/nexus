/**
 * Parsers for the two external rate sources: the public LiteLLM price list and the local
 * `$NEXUS_HOME/pricing.json` override. Both return lower-case model id → USD per 1M tokens.
 */
import { z } from "zod";
import type { LongContextRates, ModelApiRates } from "./usage-pricing.js";

const PROVIDERS = new Set([
  "anthropic", "openai", "gemini", "vertex_ai-language-models", "deepseek", "xai", "mistral", "openrouter"
]);

/** USD per token above which an entry is treated as corrupt ($1,000 per 1M tokens). */
const MAX_COST_PER_TOKEN = 0.001;

function perMillion(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_COST_PER_TOKEN
    ? Math.round(value * 1e12) / 1e6
    : null;
}

function catalogRates(entry: Record<string, unknown>, suffix: string): Omit<LongContextRates, "abovePromptTokens"> | null {
  const input = perMillion(entry[`input_cost_per_token${suffix}`]);
  const output = perMillion(entry[`output_cost_per_token${suffix}`]);
  if (input === null || output === null) return null;
  // Without a published discount or write price, those tokens are billed as ordinary input.
  const cacheWrite = perMillion(entry[`cache_creation_input_token_cost${suffix}`]) ?? input;
  return {
    uncachedInput: input,
    cacheRead: perMillion(entry[`cache_read_input_token_cost${suffix}`]) ?? input,
    cacheWrite5m: cacheWrite,
    cacheWrite1h: perMillion(entry[`cache_creation_input_token_cost_above_1hr${suffix}`]) ?? cacheWrite,
    cacheWriteOther: cacheWrite,
    output
  };
}

export function parseLiteLlmCatalog(json: unknown): Map<string, ModelApiRates> {
  const result = new Map<string, ModelApiRates>();
  if (!json || typeof json !== "object" || Array.isArray(json)) return result;
  for (const [name, value] of Object.entries(json as Record<string, unknown>)) {
    if (!value || typeof value !== "object") continue;
    const entry = value as Record<string, unknown>;
    const provider = entry.litellm_provider;
    if (typeof provider !== "string" || !PROVIDERS.has(provider)) continue;
    const base = catalogRates(entry, "");
    // All-zero entries usually mean "price not published"; free variants are matched by name instead.
    if (!base || (base.uncachedInput === 0 && base.output === 0)) continue;
    const key = (provider === "gemini" ? name.replace(/^gemini\//, "") : name).toLowerCase();
    const tier = Object.keys(entry)
      .map((field) => /^input_cost_per_token_above_(\d+)k_tokens$/.exec(field)?.[1])
      .find((size) => size !== undefined);
    const long = tier ? catalogRates(entry, `_above_${tier}k_tokens`) : null;
    result.set(key, {
      id: key,
      ...base,
      reasoning: base.output,
      reasoningIncludedInOutput: true,
      ...(long ? { longContext: { abovePromptTokens: Number(tier) * 1000, ...long } } : {})
    });
  }
  return result;
}

const rate = z.number().finite().nonnegative().max(MAX_COST_PER_TOKEN * 1_000_000);
const overrideSchema = z.object({
  models: z.record(z.string().min(1), z.object({
    input: rate,
    output: rate,
    cacheRead: rate.optional(),
    cacheWrite5m: rate.optional(),
    cacheWrite1h: rate.optional()
  }).strict())
}).strict();

/** Throws on an invalid document so a typo never applies partially. */
export function parsePricingOverride(json: unknown): Map<string, ModelApiRates> {
  return new Map(Object.entries(overrideSchema.parse(json).models).map(([name, entry]) => {
    const key = name.trim().toLowerCase();
    const cacheWrite = entry.cacheWrite5m ?? entry.input;
    return [key, {
      id: `override:${key}`,
      uncachedInput: entry.input,
      cacheRead: entry.cacheRead ?? entry.input,
      cacheWrite5m: cacheWrite,
      cacheWrite1h: entry.cacheWrite1h ?? cacheWrite,
      cacheWriteOther: cacheWrite,
      output: entry.output,
      reasoning: entry.output,
      reasoningIncludedInOutput: true
    }];
  }));
}
