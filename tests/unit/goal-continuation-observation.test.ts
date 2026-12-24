import { describe, it, expect } from "vitest";
import { observeGoalProgress, groupCompletionEvidence } from "../../src/goals/continuation-observation.js";
import { taskHandoffSchema } from "../../src/goals/handoff.js";

describe("goal continuation experiments", () => {
  const handoff = taskHandoffSchema.parse({ version: 1, objective: "Verify a build", projectRoot: "/tmp/project", sourceRevision: "abc",
    constraints: [], decisions: [], completed: [], remaining: ["read build result"],
    jobs: [{ id: "build", status: "running", artifact: null }], blockers: [], updatedAt: "2026-09-08T00:00:00Z" });
  it("does not mistake an unchanged long-running job for no progress", () => {
    expect(observeGoalProgress(handoff, { ...handoff, updatedAt: "2026-09-08T01:00:00Z" })).toEqual({ state: "waiting_for_evidence", mayStop: false });
    expect(observeGoalProgress(handoff, { ...handoff, sourceRevision: "def" }).state).toBe("changed");
  });
  it("retains failed and pending job evidence when grouping completions", () => {
    const jobs = [...handoff.jobs, { id: "test", status: "failed" as const, artifact: "/tmp/test.log" }];
    expect(groupCompletionEvidence(jobs)).toMatchObject({ completed: [jobs[1]], pending: [jobs[0]], hasFailure: true });
    expect(() => groupCompletionEvidence([...jobs, jobs[0]!])).toThrow("Duplicate");
  });
});
