import { describe, it, expect } from "vitest";
import { compareEfficiencyRuns, rankEmbeddings, retrievalScore, type EfficiencyRun } from "../../src/evaluation/efficiency.js";

describe("efficiency evaluation gates", () => {
  const run: EfficiencyRun = { taskId: "goal-continuation", variant: "baseline", passed: true, inputTokens: null, outputTokens: null, toolCalls: 3, durationMs: 10, artifact: "test-result.json" };
  it("does not promote cheaper failed tasks or invent missing token counts", () => {
    expect(compareEfficiencyRuns([run, { ...run, variant: "candidate", passed: false, toolCalls: 1 }])[0]).toMatchObject({ regression: true, toolCallDelta: -2, inputTokenDelta: null });
  });
  it("requires paired unique evidence", () => {
    expect(() => compareEfficiencyRuns([run])).toThrow("Missing paired");
    expect(() => compareEfficiencyRuns([run, run])).toThrow("Duplicate");
  });
  it("scores labelled retrieval rather than similarity alone", () => {
    const ranked = rankEmbeddings([1, 0], [{ id: "wrong", vector: [1, 0] }, { id: "right", vector: [0, 1] }]).map(row => row.id);
    expect(retrievalScore(ranked, ["right"], 1)).toEqual({ recallAtK: 0, reciprocalRank: 0 });
    expect(retrievalScore(ranked, ["right"], 2)).toEqual({ recallAtK: 1, reciprocalRank: 0.5 });
    expect(() => rankEmbeddings([1, 0], [{ id: "bad", vector: [0] }])).toThrow();
  });
});
