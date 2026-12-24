import { describe, expect, it } from "vitest";
import { smokeSelection, verifyPromptSelection } from "../helpers/antigravity-smoke-selection.js";

const model = "fixture-future-model";
const choice = { model, reasoningEffort: "medium" as const };
const catalog = [{ id: model, model, displayName: model, description: "", isDefault: false,
  supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "" }] }];
const sessionId = "sent";
const prompt = { method: "session/prompt", sessionId };
const reply = (model: string, effort: string) => ({ sessionId, configOptions: [
  { id: "model", type: "select", currentValue: model, options: [] },
  { id: "thought_level", type: "select", currentValue: effort, options: [] }
] });
const opened = (m: string, e: string) => ({ method: "session/new", result: reply(m, e) });
const changed = (m: string, e: string) => ({ method: "session/set_config_option", sessionId, result: reply(m, e) });

describe("opt-in native ACP smoke selection", () => {
  it("keeps the original default when neither option is set", () => expect(smokeSelection(undefined, undefined, [])).toBeUndefined());
  it("uses any advertised exact pair irrespective of default", () => expect(smokeSelection(model, "medium", catalog)).toEqual(choice));
  it.each([[model, undefined], [undefined, "medium"], ["", ""], [model, ""], [" ", "medium"],
    ["absent-model", "medium"], [model, "high"]])("rejects incomplete or unadvertised selection %s/%s", (m, e) => {
    expect(() => smokeSelection(m, e, catalog)).toThrow();
  });
  it("accepts already selected native defaults or confirmed changes on the prompted session", () => {
    verifyPromptSelection(choice, sessionId, [opened(model, "medium"), prompt]);
    verifyPromptSelection(choice, sessionId, [opened("default", "low"), changed(model, "low"), changed(model, "medium"), prompt]);
  });
  it.each([
    [opened("default", "low"), prompt],
    [opened(model, "high"), prompt, changed(model, "medium")],
    [opened(model, "medium"), changed("other", "medium"), prompt],
    [opened(model, "medium"), { method: "session/set_config_option", sessionId, result: {} }, prompt],
    [opened("default", "low"), { ...changed(model, "medium"), sessionId: "other" }, prompt],
    [{ method: "session/new", result: { ...reply(model, "medium"), sessionId: "other" } }, prompt],
    [opened(model, "medium"), { ...prompt, sessionId: "other" }]
  ].map(requests => ({ requests })))("rejects missing, stale or unrelated native confirmation ($#)", ({ requests }) => {
    expect(() => verifyPromptSelection(choice, sessionId, requests)).toThrow();
  });
});
