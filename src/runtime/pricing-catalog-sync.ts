/**
 * Keeps the pricing tables used by usage analytics. The public LiteLLM price list is fetched at most
 * once a day, cached under NEXUS_HOME, and every failure silently leaves the previous tables in place.
 * Nothing about the user or their usage is sent: it is a plain unauthenticated GET.
 */
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { USAGE_PRICING_VERSION, type ModelApiRates } from "../storage/usage-pricing.js";
import { parseLiteLlmCatalog, parsePricingOverride } from "../storage/usage-pricing-catalog.js";
import type { UsagePricingSnapshot } from "../storage/usage-analytics-repository.js";

export const PRICING_CATALOG_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
const MAX_BYTES = 32 * 1024 * 1024;
const TIMEOUT_MS = 20_000;
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
const START_DELAY_MS = 10_000;

export type PricingRefreshResult =
  | { status: "updated"; models: number; fetchedAt: string }
  | { status: "failed"; reason: string };

export class PricingCatalogSync {
  private remote: { fetchedAt: string; models: Map<string, ModelApiRates> } | null = null;
  private override: { mtimeMs: number; models: Map<string, ModelApiRates> } | null = null;
  private inFlight: Promise<PricingRefreshResult> | null = null;
  private timers: NodeJS.Timeout[] = [];
  private readonly cachePath: string;
  private readonly overridePath: string;

  constructor(private readonly options: { nexusHome: string; fetch?: typeof fetch; maxBytes?: number }) {
    this.cachePath = path.join(options.nexusHome, "data", "pricing-catalog.json");
    this.overridePath = path.join(options.nexusHome, "pricing.json");
    this.loadCache();
  }

  snapshot(): UsagePricingSnapshot {
    const override = this.loadOverride();
    const day = this.remote?.fetchedAt.slice(0, 10);
    return {
      version: day ? `litellm-${day}+${USAGE_PRICING_VERSION}` : USAGE_PRICING_VERSION,
      source: [override ? "override" : null, this.remote ? "litellm" : null, "builtin"].filter(Boolean).join("+"),
      tables: {
        ...(override ? { override } : {}),
        ...(this.remote ? { remote: this.remote.models } : {})
      }
    };
  }

  /** Background refresh only; never awaited by startup or by a Dashboard request. */
  start(): void {
    const refreshIfStale = () => {
      const age = this.remote ? Date.now() - Date.parse(this.remote.fetchedAt) : Infinity;
      if (!(age < MAX_AGE_MS)) void this.refresh();
    };
    const first = setTimeout(refreshIfStale, START_DELAY_MS);
    const repeat = setInterval(refreshIfStale, CHECK_EVERY_MS);
    this.timers = [first, repeat];
    for (const timer of this.timers) timer.unref();
  }

  stop(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers = [];
  }

  refresh(): Promise<PricingRefreshResult> {
    this.inFlight ??= this.download().finally(() => { this.inFlight = null; });
    return this.inFlight;
  }

  private async download(): Promise<PricingRefreshResult> {
    try {
      const response = await (this.options.fetch ?? fetch)(PRICING_CATALOG_URL, {
        signal: AbortSignal.timeout(TIMEOUT_MS)
      });
      if (!response.ok || !response.body) return { status: "failed", reason: `http_${response.status}` };
      const limit = this.options.maxBytes ?? MAX_BYTES;
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        size += chunk.byteLength;
        if (size > limit) return { status: "failed", reason: "too_large" };
        chunks.push(chunk);
      }
      const models = parseLiteLlmCatalog(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      if (!models.size) return { status: "failed", reason: "no_models" };
      const fetchedAt = new Date().toISOString();
      this.remote = { fetchedAt, models };
      this.saveCache();
      return { status: "updated", models: models.size, fetchedAt };
    } catch {
      return { status: "failed", reason: "unreachable_or_invalid" };
    }
  }

  private saveCache(): void {
    if (!this.remote) return;
    try {
      mkdirSync(path.dirname(this.cachePath), { recursive: true });
      const temporary = `${this.cachePath}.${process.pid}.tmp`;
      writeFileSync(temporary, JSON.stringify({
        fetchedAt: this.remote.fetchedAt, models: [...this.remote.models]
      }), { mode: 0o600 });
      renameSync(temporary, this.cachePath);
    } catch {
      // The in-memory catalog still applies; the next start fetches again.
    }
  }

  private loadCache(): void {
    try {
      if (statSync(this.cachePath).size > MAX_BYTES) return;
      const cached = JSON.parse(readFileSync(this.cachePath, "utf8")) as {
        fetchedAt: string; models: Array<[string, ModelApiRates]>;
      };
      const valid = typeof cached.fetchedAt === "string" && Number.isFinite(Date.parse(cached.fetchedAt)) &&
        cached.models.every(([name, rates]) => typeof name === "string" &&
          [rates.uncachedInput, rates.cacheRead, rates.cacheWrite5m, rates.cacheWrite1h, rates.output]
            .every((value) => Number.isFinite(value) && value >= 0));
      if (valid && cached.models.length) this.remote = { fetchedAt: cached.fetchedAt, models: new Map(cached.models) };
    } catch {
      // Missing or broken cache: use the built-in table.
    }
  }

  private loadOverride(): Map<string, ModelApiRates> | null {
    try {
      const { mtimeMs, size } = statSync(this.overridePath);
      if (this.override?.mtimeMs !== mtimeMs) {
        let models = new Map<string, ModelApiRates>();
        try {
          if (size > 1024 * 1024) throw new Error("too_large");
          models = parsePricingOverride(JSON.parse(readFileSync(this.overridePath, "utf8")));
        } catch {
          console.warn(JSON.stringify({ tag: "nexus.pricing_override_invalid" }));
        }
        this.override = { mtimeMs, models };
      }
      return this.override.models.size ? this.override.models : null;
    } catch {
      this.override = null;
      return null;
    }
  }
}
