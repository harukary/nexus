import { z } from "zod";

export const efficiencyRunSchema = z.object({
  taskId: z.string().min(1), variant: z.enum(["baseline", "candidate"]),
  passed: z.boolean(), inputTokens: z.number().int().nonnegative().nullable(),
  outputTokens: z.number().int().nonnegative().nullable(), toolCalls: z.number().int().nonnegative(),
  durationMs: z.number().nonnegative(), artifact: z.string().min(1)
}).strict();
export type EfficiencyRun = z.infer<typeof efficiencyRunSchema>;

export function compareEfficiencyRuns(runs: EfficiencyRun[]) {
  const tasks = new Map<string, Partial<Record<EfficiencyRun["variant"], EfficiencyRun>>>();
  for (const run of runs) {
    const pair = tasks.get(run.taskId) ?? {};
    if (pair[run.variant]) throw new Error(`Duplicate task variant: ${run.taskId}/${run.variant}`);
    pair[run.variant] = run;
    tasks.set(run.taskId, pair);
  }
  if (!tasks.size) throw new Error("No evaluation tasks supplied");
  const delta = (before: number | null, after: number | null) => before === null || after === null ? null : after - before;
  return [...tasks].map(([taskId, pair]) => {
    if (!pair.baseline || !pair.candidate) throw new Error(`Missing paired run: ${taskId}`);
    const { baseline, candidate } = pair;
    return { taskId, regression: baseline.passed && !candidate.passed, candidatePassed: candidate.passed,
      inputTokenDelta: delta(baseline.inputTokens, candidate.inputTokens), outputTokenDelta: delta(baseline.outputTokens, candidate.outputTokens),
      toolCallDelta: candidate.toolCalls - baseline.toolCalls, durationDeltaMs: candidate.durationMs - baseline.durationMs };
  });
}

export function retrievalScore(ranked: string[], relevant: string[], k: number) {
  if (!Number.isInteger(k) || k < 1 || !relevant.length) throw new Error("k and relevance labels are required");
  const top = [...new Set(ranked)].slice(0, k), expected = new Set(relevant);
  const hits = top.filter(id => expected.has(id)).length;
  const first = top.findIndex(id => expected.has(id));
  return { recallAtK: hits / expected.size, reciprocalRank: first < 0 ? 0 : 1 / (first + 1) };
}

export function rankEmbeddings(query: number[], items: Array<{ id: string; vector: number[] }>) {
  const norm = (vector: number[]) => Math.sqrt(vector.reduce((n, value) => n + value * value, 0));
  if (!query.length || query.some(value => !Number.isFinite(value)) || norm(query) === 0) throw new Error("Invalid query embedding");
  return items.map(item => {
    if (item.vector.length !== query.length || item.vector.some(value => !Number.isFinite(value)) || norm(item.vector) === 0) throw new Error(`Invalid embedding: ${item.id}`);
    return { id: item.id, score: query.reduce((n, value, i) => n + value * item.vector[i]!, 0) / (norm(query) * norm(item.vector)) };
  }).sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
}
