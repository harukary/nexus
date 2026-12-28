import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { NexusApiClient } from "@nexus/client/client";
import {
  DECISION_MODEL_AUTH_OFF_MESSAGE, DECISION_PROMPT_MAX_CHARS, DECISION_PROMPT_TEMPLATES, decisionModelErrorLabel, decisionQuickOptions, insertDecisionTemplate
} from "@nexus/client/decisionModel";

const japanese = /[\u3040-\u30ff\u3400-\u9fff]/;

describe("Decision filter prompt templates", () => {
  it("offers four English templates that fit the prompt limit", () => {
    expect(DECISION_PROMPT_TEMPLATES.map(item => item.label))
      .toEqual(["Support / CS", "Errors / Incidents", "Issues / PRs", "Metrics / Spend"]);
    for (const item of DECISION_PROMPT_TEMPLATES) {
      expect(item.prompt.length).toBeLessThanOrEqual(DECISION_PROMPT_MAX_CHARS);
      expect(item.label + item.prompt).not.toMatch(japanese);
    }
  });

  it("fills an empty prompt and never drops what was written", () => {
    const template = DECISION_PROMPT_TEMPLATES[0]!.prompt;
    expect(insertDecisionTemplate("  ", template)).toBe(template);
    expect(insertDecisionTemplate("Only VIP customers.", template)).toBe("Only VIP customers.\n\n" + template);
    expect(insertDecisionTemplate(template, template)).toBe(template);
    const full = "x".repeat(DECISION_PROMPT_MAX_CHARS);
    expect(insertDecisionTemplate(full, template)).toBe(full);
  });
});

describe("Decision Model connections", () => {
  const profile = { preset: "openai" as const, baseUrl: null, apiKeyConfigured: true, disabledReason: null };
  const settings = { preset: "openai" as const, baseUrl: null, effectiveBaseUrl: null, model: "b", enabled: true,
    apiKeyConfigured: true, apiKeyHint: null, activeProfileId: "two",
    profiles: [{ ...profile, id: "one", label: "One", savedModels: ["b"] }, { ...profile, id: "two", label: "Two", savedModels: ["a", "b"] }] };

  it("marks only the active connection and model, and tolerates a single-connection Host", () => {
    expect(decisionQuickOptions(settings).map(item => [item.profile.id, item.model, item.active]))
      .toEqual([["one", "b", false], ["two", "a", false], ["two", "b", true]]);
    expect(decisionQuickOptions({ ...settings, profiles: undefined })).toEqual([]);
  });

  it("calls the connection routes", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify(settings), { headers: { "content-type": "application/json" } }));
    const client = new NexusApiClient({ origin: "https://host.example", token: "t", fetchImpl: fetchImpl as unknown as typeof fetch });
    await client.createDecisionProfile({ preset: "openai" });
    await client.updateDecisionProfile("a/b", { apiKey: null });
    await client.deleteDecisionProfile("one");
    await client.setActiveDecisionModel({ profileId: "two", model: "a" });
    await client.testDecisionModel("two");
    await client.listDecisionModelModels({ profileId: "two" });
    expect(fetchImpl.mock.calls.map(call => {
      const [url, init] = call as unknown as [string, RequestInit];
      return init.method + " " + url.replace("https://host.example/api/decision-model", "") + (init.body ? " " + String(init.body) : "");
    })).toEqual([
      'POST /profiles {"preset":"openai"}', 'PATCH /profiles/a%2Fb {"apiKey":null}', "DELETE /profiles/one",
      'PUT /active {"profileId":"two","model":"a"}', 'POST /test {"profileId":"two"}', "GET /models?profileId=two"
    ]);
  });
});

describe("Decision Model UI language", () => {
  it("is English only", () => {
    expect(DECISION_MODEL_AUTH_OFF_MESSAGE).not.toMatch(japanese);
    expect(decisionModelErrorLabel("model_not_found")).toContain("404");
    const section = readFileSync(new URL("../src/features/tabs/DecisionModelSection.tsx", import.meta.url), "utf8");
    expect(section).not.toMatch(japanese);
    expect(section).not.toContain("useI18n");
    expect(section).toContain("BottomSheetModal");
    for (const file of ["ScheduledTasksSheet.tsx", "ScheduledRunsSheet.tsx"]) {
      const lines = readFileSync(new URL("../src/features/tabs/" + file, import.meta.url), "utf8").split("\n")
        .filter(line => /decision/i.test(line));
      expect(lines.length).toBeGreaterThan(0);
      expect(lines.join("\n")).not.toMatch(japanese);
    }
  });
});
