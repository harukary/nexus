import { createHash } from "node:crypto";
import { z } from "zod";
import type { SqliteStore } from "../storage/sqlite.js";

/** Stage 1 of a Bot check: deterministic and free. Bots cannot define probes. */
export const mechanicalRuleSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("changed") }).strict(),
  z.object({ kind: z.literal("exit_code"), expected: z.number().int().optional() }).strict(),
  z.object({ kind: z.literal("contains"), text: z.string().min(1).max(500) }).strict(),
  z.object({ kind: z.literal("regex"), pattern: z.string().min(1).max(200) }).strict(),
  z.object({ kind: z.literal("always") }).strict()
]).superRefine((rule, context) => {
  if (rule.kind !== "regex") return;
  try { new RegExp(rule.pattern); } catch { context.addIssue({ code: z.ZodIssueCode.custom, message: "invalid regex" }); }
});
export type MechanicalRule = z.infer<typeof mechanicalRuleSchema>;

export interface BotObservation {
  text: string;
  exitCode?: number;
}

/** `bot_checks.mechanical_rule_json` is the rule, plus `botPaused` while the Bot itself paused the check. */
export function parseCheckRule(json: string | null): { rule: MechanicalRule; botPaused: boolean } {
  if (!json) return { rule: { kind: "always" }, botPaused: false };
  const { botPaused, ...rule } = JSON.parse(json) as Record<string, unknown>;
  return { rule: mechanicalRuleSchema.parse(rule), botPaused: botPaused === true };
}

export function serializeCheckRule(rule: MechanicalRule, botPaused: boolean): string {
  return JSON.stringify({ ...rule, ...(botPaused ? { botPaused } : {}) });
}

export function observationHash(text: string): string {
  const normalized = text.replace(/\r\n?/g, "\n").split("\n").map(line => line.trimEnd()).join("\n").trim();
  return createHash("sha256").update(normalized).digest("hex");
}

export function matchesRule(rule: MechanicalRule, observation: BotObservation, previousHash: string | null): boolean {
  switch (rule.kind) {
    case "changed": return observationHash(observation.text) !== previousHash;
    case "exit_code": return observation.exitCode === (rule.expected ?? 0);
    case "contains": return observation.text.includes(rule.text);
    case "regex": return new RegExp(rule.pattern).test(observation.text);
    case "always": return true;
  }
}

/** An operator change to the schedule supersedes the Bot's own pause. */
export function clearBotPause(store: SqliteStore, target: { botId: string; checkId?: string }): void {
  const check = target.checkId ? store.bots.getCheck(target.botId, target.checkId) : null;
  if (!check) return;
  const { rule, botPaused } = parseCheckRule(check.mechanicalRuleJson);
  if (!botPaused) return;
  store.bots.upsertCheck({
    id: check.id, botId: check.botId, name: check.name, automationId: check.automationId,
    mechanicalRuleJson: serializeCheckRule(rule, false), decisionRules: check.decisionRules
  });
}
