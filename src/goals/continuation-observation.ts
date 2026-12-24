import { createHash } from "node:crypto";
import { taskHandoffSchema } from "./handoff.js";
import type { z } from "zod";

type Handoff = z.infer<typeof taskHandoffSchema>;
const digest = (handoff: Handoff) => createHash("sha256").update(JSON.stringify({
  revision: handoff.sourceRevision, completed: handoff.completed,
  remaining: handoff.remaining, jobs: handoff.jobs, blockers: handoff.blockers
})).digest("hex");

// Observation only: unchanged evidence cannot prove that a running task made no progress.
export function observeGoalProgress(previous: Handoff, current: Handoff) {
  if (previous.objective !== current.objective || previous.projectRoot !== current.projectRoot) {
    return { state: "incomparable", mayStop: false } as const;
  }
  if (digest(previous) !== digest(current)) return { state: "changed", mayStop: false } as const;
  const pending = current.jobs.some(job => job.status === "accepted" || job.status === "running");
  return { state: pending ? "waiting_for_evidence" : "unchanged", mayStop: false } as const;
}

export function groupCompletionEvidence(jobs: Handoff["jobs"]) {
  if (new Set(jobs.map(job => job.id)).size !== jobs.length) throw new Error("Duplicate job identity");
  return { completed: jobs.filter(job => job.status === "succeeded" || job.status === "failed"),
    pending: jobs.filter(job => job.status === "accepted" || job.status === "running"),
    hasFailure: jobs.some(job => job.status === "failed") };
}
