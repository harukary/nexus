import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  estimateTurnApiCost,
  normalizePricingModelName,
  resolveModelPricing
} from "../../src/storage/usage-pricing.js";
import { parseLiteLlmCatalog } from "../../src/storage/usage-pricing-catalog.js";
import { PricingCatalogSync } from "../../src/runtime/pricing-catalog-sync.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function home(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-pricing-"));
  dirs.push(dir);
  return dir;
}

const million = {
  uncachedInputTokens: 1_000_000, cacheReadTokens: 1_000_000, cacheWrite5mTokens: 1_000_000,
  cacheWrite1hTokens: 1_000_000, cacheWriteOtherTokens: 0, outputTokens: 1_000_000, reasoningTokens: 0
};

const catalog = {
  sample_spec: { input_cost_per_token: 0 },
  "claude-sonnet-5-6": {
    litellm_provider: "anthropic", input_cost_per_token: 3e-6, output_cost_per_token: 15e-6,
    cache_read_input_token_cost: 3e-7
  },
  "gemini/gemini-test": {
    litellm_provider: "gemini", input_cost_per_token: 1e-6, output_cost_per_token: 2e-6,
    input_cost_per_token_above_200k_tokens: 2e-6, output_cost_per_token_above_200k_tokens: 4e-6
  },
  "broken-model": { litellm_provider: "openai", input_cost_per_token: -1, output_cost_per_token: 1e-6 }
};

const respond = (body: string, status = 200) => vi.fn(async () => new Response(body, { status })) as unknown as typeof fetch;

describe("built-in usage pricing", () => {
  it("uses the published 0.05x cache read for Claude 5.6", () => {
    expect(resolveModelPricing("claude-sonnet-5-6")).toMatchObject({
      uncachedInput: 2, output: 10, cacheRead: 0.1, cacheWrite5m: 2.5, cacheWrite1h: 4
    });
    expect(resolveModelPricing("anthropic/claude-opus-5-6")).toMatchObject({
      uncachedInput: 4, output: 20, cacheRead: 0.2, cacheWrite5m: 5, cacheWrite1h: 8
    });
    expect(estimateTurnApiCost({ model: "claude-sonnet-5-6", ...million })?.totalUsd).toBe(18.6);
  });

  it("switches GPT models to long-context rates only above 272k peak context", () => {
    const usage = { ...million, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0 };
    expect(estimateTurnApiCost({ model: "gpt-6.2-sol", ...usage, peakPromptTokens: 272_000 })?.totalUsd).toBe(12.1);
    expect(estimateTurnApiCost({ model: "gpt-6.2-sol", ...usage, peakPromptTokens: 272_001 })?.totalUsd).toBe(19.2);
    expect(estimateTurnApiCost({ model: "gpt-6.3-astra", ...usage })?.totalUsd).toBe(48.4);
  });

  it("resolves free variants to base API-equivalent rates and leaves unknown free models unpriced", () => {
    expect(normalizePricingModelName("opencode/deepseek-v4.1-flash-free")).toBe("deepseek-v4.1-flash");
    expect(normalizePricingModelName("openrouter/z-ai/glm-5.3:free")).toBe("glm-5.3");
    const noCacheWrite = { ...million, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0 };
    expect(estimateTurnApiCost({ model: "opencode/deepseek-v4.1-flash-free", ...noCacheWrite }))
      .toMatchObject({ pricingId: "deepseek-v4.1-flash", totalUsd: 1.506 });
    expect(estimateTurnApiCost({
      model: "opencode/deepseek-v4.1-flash-free", backend: "opencode", ...noCacheWrite, reasoningTokens: 1_000_000
    })).toMatchObject({ pricingId: "deepseek-v4.1-flash", totalUsd: 2.706 });
    expect(estimateTurnApiCost({ model: "openrouter/z-ai/glm-5.3:free", ...noCacheWrite }))
      .toMatchObject({ pricingId: "glm-5.3", totalUsd: 6.06 });
    expect(resolveModelPricing("opencode/seaglass-alpha-free")).toBeNull();
    expect(resolveModelPricing("<synthetic>")).toBeNull();
    expect(resolveModelPricing("gemini-helium")).toBeNull();
  });

  it("prefers remote catalog and local override for stripped free-variant model names", () => {
    const remote = parseLiteLlmCatalog({
      "openrouter/z-ai/glm-5.3": {
        litellm_provider: "openrouter", input_cost_per_token: 2e-6, output_cost_per_token: 5e-6,
        cache_read_input_token_cost: 5e-7
      }
    });
    expect(resolveModelPricing("openrouter/z-ai/glm-5.3:free", { remote })).toMatchObject({
      id: "openrouter/z-ai/glm-5.3", uncachedInput: 2, cacheRead: 0.5, output: 5
    });
    const override = new Map([[
      "deepseek-v4.1-flash",
      {
        id: "override:deepseek-v4.1-flash",
        uncachedInput: 0.5, cacheRead: 0.01, cacheWrite5m: 0.5, cacheWrite1h: 0.5, cacheWriteOther: 0.5,
        output: 2, reasoning: 2, reasoningIncludedInOutput: true
      }
    ]]);
    expect(resolveModelPricing("opencode/deepseek-v4.1-flash-free", { override, remote }))
      .toMatchObject({ id: "override:deepseek-v4.1-flash", uncachedInput: 0.5, output: 2 });
  });
});

describe("LiteLLM catalog and PricingCatalogSync", () => {
  it("parses per-token prices and tiers and drops invalid entries", () => {
    const models = parseLiteLlmCatalog(catalog);
    expect([...models.keys()].sort()).toEqual(["claude-sonnet-5-6", "gemini-test"]);
    expect(models.get("gemini-test")).toMatchObject({
      uncachedInput: 1, cacheRead: 1, longContext: { abovePromptTokens: 200_000, uncachedInput: 2, output: 4 }
    });
    expect(parseLiteLlmCatalog([1, 2]).size).toBe(0);
  });

  it("prefers the synced catalog, persists it, and lets the local file override it", async () => {
    const nexusHome = home();
    const sync = new PricingCatalogSync({ nexusHome, fetch: respond(JSON.stringify(catalog)) });
    expect(sync.snapshot().source).toBe("builtin");
    expect(await sync.refresh()).toMatchObject({ status: "updated", models: 2 });

    const reloaded = new PricingCatalogSync({ nexusHome, fetch: respond("", 500) });
    expect(reloaded.snapshot().source).toBe("litellm+builtin");
    expect(resolveModelPricing("claude-sonnet-5-6", reloaded.snapshot().tables)?.uncachedInput).toBe(3);
    expect(resolveModelPricing("claude-opus-5-6", reloaded.snapshot().tables)?.uncachedInput).toBe(4);

    fs.writeFileSync(path.join(nexusHome, "pricing.json"),
      JSON.stringify({ models: { "claude-sonnet-5-6": { input: 9, output: 9 } } }));
    expect(reloaded.snapshot().source).toBe("override+litellm+builtin");
    expect(resolveModelPricing("claude-sonnet-5-6", reloaded.snapshot().tables)?.uncachedInput).toBe(9);
  });

  it.each([
    ["offline", vi.fn(async () => { throw new TypeError("offline"); }) as unknown as typeof fetch, undefined],
    ["http error", respond("nope", 503), undefined],
    ["broken JSON", respond("{"), undefined],
    ["wrong shape", respond("[]"), undefined],
    ["too large", respond(JSON.stringify(catalog)), 10]
  ])("falls back to the built-in table when %s", async (_name, fetcher, maxBytes) => {
    const sync = new PricingCatalogSync({ nexusHome: home(), fetch: fetcher, ...(maxBytes ? { maxBytes } : {}) });
    expect((await sync.refresh()).status).toBe("failed");
    expect(sync.snapshot()).toMatchObject({ source: "builtin", tables: {} });
  });

  it("ignores a broken cache file and an invalid override", () => {
    const nexusHome = home();
    fs.mkdirSync(path.join(nexusHome, "data"));
    fs.writeFileSync(path.join(nexusHome, "data", "pricing-catalog.json"), "{broken");
    fs.writeFileSync(path.join(nexusHome, "pricing.json"), JSON.stringify({ models: { x: { input: -1 } } }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const sync = new PricingCatalogSync({ nexusHome });
    expect(sync.snapshot()).toMatchObject({ source: "builtin", tables: {} });
    expect(warn).toHaveBeenCalledOnce();
  });
});
