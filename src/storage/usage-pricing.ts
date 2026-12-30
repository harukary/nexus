/**
 * Dated, versioned public API token rate table for estimated API-equivalent USD calculation.
 *
 * All figures are USD per 1,000,000 tokens and represent published API reference rates
 * (estimated, not subscription billing). Unlisted models intentionally return `null`
 * (unpriced) rather than $0 so missing coverage is never hidden.
 */

export const USAGE_PRICING_VERSION = "api-rates-2026-12-est";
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
  /** Long-context rates, used when a turn's peak request context exceeds the threshold. */
  longContext?: LongContextRates;
}

export interface LongContextRates {
  abovePromptTokens: number;
  uncachedInput: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  cacheWriteOther: number;
  output: number;
}

/** Rate tables that take precedence over the built-in one. Keys are lower-case model ids. */
export interface PricingTables {
  override?: ReadonlyMap<string, ModelApiRates>;
  remote?: ReadonlyMap<string, ModelApiRates>;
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

interface TokenRates {
  input: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  output: number;
}

/** Exact published rates for models whose cache discount does not follow the family ratio. */
function tableRates(id: string, base: TokenRates, long?: TokenRates & { abovePromptTokens: number }): ModelApiRates {
  const convert = (rates: TokenRates) => ({
    uncachedInput: rates.input,
    cacheRead: rates.cacheRead,
    cacheWrite5m: rates.cacheWrite5m,
    cacheWrite1h: rates.cacheWrite1h,
    cacheWriteOther: rates.cacheWrite5m,
    output: rates.output
  });
  return {
    id,
    ...convert(base),
    reasoning: base.output,
    reasoningIncludedInOutput: true,
    ...(long ? { longContext: { abovePromptTokens: long.abovePromptTokens, ...convert(long) } } : {})
  };
}

function exactModel(name: string): RegExp {
  return new RegExp(`^${name.replace(/\./g, "\\.")}(?:-\\d{8}|-\\d{4}-\\d{2}-\\d{2})?$`, "i");
}

function currentRule(name: string, base: TokenRates, long?: TokenRates & { abovePromptTokens: number }): PricingRule {
  return { pattern: exactModel(name), rates: tableRates(name, base, long) };
}

// Claude 5.x cache reads are 0.05x (Fable 0.025x) of input, not the 0.1x of earlier generations.
const SONNET_5 = { input: 2, cacheRead: 0.1, cacheWrite5m: 2.5, cacheWrite1h: 4, output: 10 };
const OPUS_5 = { input: 4, cacheRead: 0.2, cacheWrite5m: 5, cacheWrite1h: 8, output: 20 };

const PRICING_RULES: readonly PricingRule[] = [
  currentRule("claude-sonnet-5-5", SONNET_5),
  currentRule("claude-sonnet-5-6", SONNET_5),
  currentRule("claude-opus-5-5", OPUS_5),
  currentRule("claude-opus-5-6", OPUS_5),
  currentRule("claude-fable-5-2", { input: 8, cacheRead: 0.2, cacheWrite5m: 10, cacheWrite1h: 16, output: 40 }),
  currentRule(
    "claude-haiku-5-5",
    { input: 0.1, cacheRead: 0.01, cacheWrite5m: 0.125, cacheWrite1h: 0.2, output: 0.5 },
    { abovePromptTokens: 100_000, input: 0.5, cacheRead: 0.05, cacheWrite5m: 0.625, cacheWrite1h: 1, output: 2.5 }
  ),
  currentRule(
    "gpt-6.2-sol",
    { input: 2, cacheRead: 0.1, cacheWrite5m: 2.5, cacheWrite1h: 2.5, output: 10 },
    { abovePromptTokens: 272_000, input: 4, cacheRead: 0.2, cacheWrite5m: 5, cacheWrite1h: 5, output: 15 }
  ),
  currentRule(
    "gpt-6.3-astra",
    { input: 8, cacheRead: 0.4, cacheWrite5m: 10, cacheWrite1h: 10, output: 40 },
    { abovePromptTokens: 272_000, input: 16, cacheRead: 0.8, cacheWrite5m: 20, cacheWrite1h: 20, output: 60 }
  ),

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
  { pattern: /^gemini-2\.0-flash(?:-[a-z0-9-]+)?$/i, rates: geminiRates("gemini-2.0-flash", 0.1, 0.025, 0.4) },

  // DeepSeek V4.1 Flash (official API peak rates, matching LiteLLM's deepseek-flash; off-peak is 50% lower)
  currentRule("deepseek-v4.1-flash", { input: 0.3, cacheRead: 0.006, cacheWrite5m: 0, cacheWrite1h: 0, output: 1.2 }),

  // Z.ai GLM-5.3 (official docs.z.ai rates; cached input storage is free)
  currentRule("glm-5.3", { input: 1.4, cacheRead: 0.26, cacheWrite5m: 0, cacheWrite1h: 0, output: 4.4 })
];

export function normalizePricingModelName(model: string | null | undefined): string | null {
  if (!model) return null;
  const trimmed = model.trim();
  if (!trimmed) return null;
  // Strip provider prefix like "anthropic/claude-sonnet-4-6" or "openai/gpt-5.4"
  const slash = trimmed.lastIndexOf("/");
  const base = slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
  // Strip trailing effort/variant tag like ":high", ":free", or "@latest", and free-tier "-free" suffix
  const cleaned = base.replace(/[:@].*$/, "").replace(/-free$/i, "").trim();
  return cleaned.length > 0 ? cleaned : null;
}

/** Internal markers such as "<synthetic>" are not models and are neither priced nor reported as unpriced. */
export function isPlaceholderModel(model: string | null | undefined): boolean {
  return /^<.*>$/.test(model?.trim() ?? "");
}

function lookupTable(
  table: ReadonlyMap<string, ModelApiRates> | undefined,
  full: string,
  bare: string | null
): ModelApiRates | null {
  if (!table) return null;
  const strippedFull = full.replace(/[:-]free$/, "");
  const candidates = [full, strippedFull, bare, bare?.replace(/-\d{8}$/, "")];
  for (const key of candidates) {
    const rates = key ? table.get(key) : undefined;
    if (rates) return rates;
  }
  return null;
}

/** Order: local override, synced public catalog, built-in table. */
export function resolveModelPricing(
  model: string | null | undefined,
  tables: PricingTables = {}
): ModelApiRates | null {
  const full = model?.trim().toLowerCase();
  if (!full || isPlaceholderModel(full)) return null;
  const normalized = normalizePricingModelName(full);
  const override = lookupTable(tables.override, full, normalized);
  if (override) return override;
  const remote = lookupTable(tables.remote, full, normalized);
  if (remote) return remote;
  if (!normalized) return null;
  return PRICING_RULES.find((rule) => rule.pattern.test(normalized))?.rates ?? null;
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
  /** Largest single-request context seen in the turn; selects long-context rates. */
  peakPromptTokens?: number | null;
}, tables: PricingTables = {}): TurnCostEstimate | null {
  const resolved = resolveModelPricing(input.model, tables);
  if (!resolved) return null;
  const long = resolved.longContext;
  const rates = long && (input.peakPromptTokens ?? 0) > long.abovePromptTokens ? { ...resolved, ...long, reasoning: long.output } : resolved;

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
