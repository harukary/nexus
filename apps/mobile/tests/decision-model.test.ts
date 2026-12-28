import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  DECISION_MODEL_AUTH_OFF_MESSAGE, DECISION_PROMPT_MAX_CHARS, DECISION_PROMPT_TEMPLATES, decisionModelErrorLabel, insertDecisionTemplate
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
