/**
 * Dated, versioned public API token rate table for estimated API-equivalent USD calculation.
 *
 * All figures are USD per 1,000,000 tokens and represent published API reference rates
 * (estimated, not subscription billing). Unlisted models intentionally return `null`
 * (unpriced) rather than $0 so missing coverage is never hidden.
 */

export const USAGE_PRICING_VERSION = "api-rates-2026-04-est";
export const USAGE_PRICING_NOTE =
  "Estimated from published API rates (versioned reference table). Unpriced models and context-only turns are reported separately, never coerced to $0.";

export interface ModelApiRates {
  /** Canonical pricing entry ID for transparency. */
  id: string;
  /** USD per 1M uncached input tokens. */
  uncachedInput: number;
  /** USD per 1M cache read tokens. */
  cacheRead: number;
  /** USD per 1M 5-minute ephemeral cache write tokens. */
  cacheWrite5m: number;
  /** USD per 1M 1-hour ephemeral cache write tokens. */
  cacheWrite1h: number;
  /** USD per 1M other/unspecified cache write tokens. */
  cacheWriteOther: number;
  /** USD per 1M output tokens. */
  output: number;
  /** USD per 1M reasoning tokens when billed separately from output tokens. */
  reasoning: number;
  /** True when backend output_tokens already includes reasoning/thinking tokens. */
  reasoningIncludedInOutput: boolean;
}

export interface EstimatedUsdBreakdown {
  uncachedInput: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
}

export interface TurnCostEstimate {
  pricingId: string;
  totalUsd: number;
  breakdown: EstimatedUsdBreakdown;
}

interface PricingRule {
  pattern: RegExp;
  rates: ModelApiRates;
}

function claudeRates(id: string, input: number, output: number): ModelApiRates {
  return {
    id,
    uncachedInput: input,
    cacheRead: input * 0.1,
    cacheWrite5m: input * 1.25,
    cacheWrite1h: input * 2.0,
    cacheWriteOther: input * 1.25,
    output,
    reasoning: output,
    reasoningIncludedInOutput: true
  };
}

function openaiRates(id: string, input: number, cachedInput: number, output: number): ModelApiRates {
  return {
    id,
    uncachedInput: input,
    cacheRead: cachedInput,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    cacheWriteOther: 0,
    output,
    reasoning: output,
    reasoningIncludedInOutput: true
  };
}

function geminiRates(id: string, input: number, cachedInput: number, output: number): ModelApiRates {
  return {
    id,
    uncachedInput: input,
    cacheRead: cachedInput,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    cacheWriteOther: 0,
    output,
    reasoning: output,
    reasoningIncludedInOutput: true
  };
}

const PRICING_RULES: readonly PricingRule[] = [
  // Anthropic Claude (USD / 1M tokens, published API reference rates)
  { pattern: /^claude-opus-4[-.]?(?:5|6)(?:-\d{8})?$/i, rates: claudeRates("claude-opus-4.5+", 5.0, 25.0) },
  { pattern: /^claude-opus-4(?:[-.]?(?:0|1))?(?:-\d{8})?$/i, rates: claudeRates("claude-opus-4", 15.0, 75.0) },
  { pattern: /^claude-3-opus(?:-\d{8})?$/i, rates: claudeRates("claude-3-opus", 15.0, 75.0) },
  { pattern: /^claude-sonnet-4(?:[-.]?(?:0|5|6))?(?:-\d{8})?$/i, rates: claudeRates("claude-sonnet-4", 3.0, 15.0) },
  { pattern: /^claude-3[-.](?:5|7)-sonnet(?:-\d{8})?$/i, rates: claudeRates("claude-3.5-sonnet", 3.0, 15.0) },
  { pattern: /^claude-haiku-4(?:[-.]?5)?(?:-\d{8})?$/i, rates: claudeRates("claude-haiku-4.5", 1.0, 5.0) },
  { pattern: /^claude-3[-.]5-haiku(?:-\d{8})?$/i, rates: claudeRates("claude-3.5-haiku", 0.8, 4.0) },

  // OpenAI / Codex (USD / 1M tokens, published API reference rates)
  { pattern: /^gpt-5\.4(?:-codex)?(?:-\d{4}-\d{2}-\d{2})?$/i, rates: openaiRates("gpt-5.4", 2.5, 0.25, 15.0) },
  { pattern: /^gpt-5\.[23](?:-codex)?(?:-\d{4}-\d{2}-\d{2})?$/i, rates: openaiRates("gpt-5.2+", 1.75, 0.175, 14.0) },
  { pattern: /^gpt-5(?:\.1)?(?:-codex)?(?:-\d{4}-\d{2}-\d{2})?$/i, rates: openaiRates("gpt-5", 1.25, 0.125, 10.0) },
  { pattern: /^gpt-5-mini(?:-\d{4}-\d{2}-\d{2})?$/i, rates: openaiRates("gpt-5-mini", 0.25, 0.025, 2.0) },
  { pattern: /^gpt-5-nano(?:-\d{4}-\d{2}-\d{2})?$/i, rates: openaiRates("gpt-5-nano", 0.05, 0.005, 0.4) },
  { pattern: /^gpt-4\.1(?:-\d{4}-\d{2}-\d{2})?$/i, rates: openaiRates("gpt-4.1", 2.0, 0.5, 8.0) },
  { pattern: /^gpt-4\.1-mini(?:-\d{4}-\d{2}-\d{2})?$/i, rates: openaiRates("gpt-4.1-mini", 0.4, 0.1, 1.6) },
  { pattern: /^gpt-4o(?:-\d{4}-\d{2}-\d{2})?$/i, rates: openaiRates("gpt-4o", 2.5, 1.25, 10.0) },
  { pattern: /^o3(?:-\d{4}-\d{2}-\d{2})?$/i, rates: openaiRates("o3", 2.0, 0.5, 8.0) },
  { pattern: /^o4-mini(?:-\d{4}-\d{2}-\d{2})?$/i, rates: openaiRates("o4-mini", 1.1, 0.275, 4.4) },

  // Google Gemini (when exact token counts are recorded; Antigravity context_only turns stay unpriced)
  { pattern: /^gemini-2\.5-pro(?:-[a-z0-9-]+)?$/i, rates: geminiRates("gemini-2.5-pro", 1.25, 0.3125, 10.0) },
  { pattern: /^gemini-2\.5-flash(?:-[a-z0-9-]+)?$/i, rates: geminiRates("gemini-2.5-flash", 0.3, 0.075, 2.5) },
  { pattern: /^gemini-2\.0-flash(?:-[a-z0-9-]+)?$/i, rates: geminiRates("gemini-2.0-flash", 0.1, 0.025, 0.4) }
];

export function normalizePricingModelName(model: string | null | undefined): string | null {
  if (!model) return null;
  const trimmed = model.trim();
  if (!trimmed) return null;
  // Strip provider prefix like "anthropic/claude-sonnet-4-6" or "openai/gpt-5.4"
  const slash = trimmed.lastIndexOf("/");
  const base = slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
  // Strip trailing effort/variant tag like ":high" or "@latest"
  const cleaned = base.replace(/[:@].*$/, "").trim();
  return cleaned.length > 0 ? cleaned : null;
}

export function resolveModelPricing(model: string | null | undefined): ModelApiRates | null {
  const normalized = normalizePricingModelName(model);
  if (!normalized) return null;
  for (const rule of PRICING_RULES) {
    if (rule.pattern.test(normalized)) {
      return rule.rates;
    }
  }
  return null;
}

export function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export function estimateTurnApiCost(input: {
  model: string | null | undefined;
  backend?: string;
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheWrite5mTokens: number;
  cacheWrite1hTokens: number;
  cacheWriteOtherTokens: number;
  outputTokens: number;
  reasoningTokens: number;
}): TurnCostEstimate | null {
  const rates = resolveModelPricing(input.model);
  if (!rates) return null;

  const uncachedInput = (input.uncachedInputTokens * rates.uncachedInput) / 1_000_000;
  const cacheRead = (input.cacheReadTokens * rates.cacheRead) / 1_000_000;
  const cacheWrite =
    (input.cacheWrite5mTokens * rates.cacheWrite5m +
      input.cacheWrite1hTokens * rates.cacheWrite1h +
      input.cacheWriteOtherTokens * rates.cacheWriteOther) /
    1_000_000;
  const output = (input.outputTokens * rates.output) / 1_000_000;
  // OpenCode reports reasoning tokens separately from output tokens; Claude & Codex include them in output_tokens.
  const separateReasoning = input.backend === "opencode" || !rates.reasoningIncludedInOutput;
  const reasoning = separateReasoning ? (input.reasoningTokens * rates.reasoning) / 1_000_000 : 0;
  const totalUsd = roundUsd(uncachedInput + cacheRead + cacheWrite + output + reasoning);

  return {
    pricingId: rates.id,
    totalUsd,
    breakdown: {
      uncachedInput: roundUsd(uncachedInput),
      cacheRead: roundUsd(cacheRead),
      cacheWrite: roundUsd(cacheWrite),
      output: roundUsd(output),
      reasoning: roundUsd(reasoning)
    }
  };
}
