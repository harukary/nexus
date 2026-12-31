/** Fills the token counts of earlier context-only turns from the sessions' transcripts. */
import type { AntigravityTurnWindow, UsageAnalyticsRepository } from "../../storage/usage-analytics-repository.js";
import { antigravityTranscriptPath, readTranscript, totalTranscriptTokens, type TranscriptStep } from "./transcript.js";

/** Clock granularity between transcript steps and Nexus events. */
const TOLERANCE_MS = 2_000;
/** A turn is recorded when the first output arrives, which can be well after the prompt. */
const MAX_LEAD_MS = 120_000;

/**
 * Splits a USER_INPUT-bounded step group when it spans a gap between consecutive Nexus turns
 * (for example, when Antigravity resumed on a new turn without emitting another USER_INPUT).
 */
function splitPromptAtTurnBoundaries(
  prompt: TranscriptStep[],
  ordered: readonly AntigravityTurnWindow[]
): TranscriptStep[][] {
  if (prompt.length < 2) return [prompt];
  const segments: TranscriptStep[][] = [];
  let start = 0;
  for (let i = 1; i < prompt.length; i++) {
    const prev = prompt[i - 1]!;
    const curr = prompt[i]!;
    const crossesBoundary = ordered.some((turnA, index) => {
      if (prev.atMs > turnA.endMs + TOLERANCE_MS) return false;
      if (curr.atMs <= turnA.endMs + TOLERANCE_MS) return false;
      const before = prompt.slice(start, i);
      if (!before.some((step) => step.atMs >= turnA.startMs - TOLERANCE_MS && step.atMs <= turnA.endMs + TOLERANCE_MS)) {
        return false;
      }
      const turnB = ordered[index + 1];
      if (!turnB || turnB.startMs <= turnA.endMs) return false;
      if (curr.atMs > turnB.endMs + TOLERANCE_MS || turnB.startMs - curr.atMs > MAX_LEAD_MS) return false;
      return prompt.slice(i).some(
        (step) => step.atMs >= turnB.startMs - TOLERANCE_MS && step.atMs <= turnB.endMs + TOLERANCE_MS
      );
    });
    if (crossesBoundary) {
      segments.push(prompt.slice(start, i));
      start = i;
    }
  }
  segments.push(prompt.slice(start));
  return segments;
}

/**
 * Assigns each prompt's steps (from one USER_INPUT to the next, split at turn boundaries when a
 * turn resumed without a USER_INPUT) to the Nexus turn they overlap.
 * Prompts outside every turn, such as direct CLI use of the same session, are left out.
 */
export function assignStepsToTurns(
  steps: readonly TranscriptStep[],
  turns: readonly AntigravityTurnWindow[],
  shifted = new Set<string>()
): Map<string, TranscriptStep[]> {
  const rawPrompts: TranscriptStep[][] = [];
  for (const step of steps) {
    if (step.type === "USER_INPUT") rawPrompts.push([step]);
    else rawPrompts.at(-1)?.push(step);
  }
  const ordered = [...turns].sort((a, b) => a.startMs - b.startMs);
  const prompts = rawPrompts.flatMap((prompt) => splitPromptAtTurnBoundaries(prompt, ordered));
  const assigned = new Map<string, TranscriptStep[]>();
  const unmatched: TranscriptStep[][] = [];
  const add = (turnId: string, prompt: TranscriptStep[]) =>
    assigned.set(turnId, [...(assigned.get(turnId) ?? []), ...prompt]);
  for (const prompt of prompts) {
    const from = prompt[0]!.atMs;
    const to = Math.max(...prompt.map((step) => step.atMs));
    let best: { turnId: string; rawOverlap: number; tolOverlap: number } | null = null;
    for (let i = 0; i < ordered.length; i++) {
      const turn = ordered[i]!;
      const rawOverlap = Math.min(to, turn.endMs) - Math.max(from, turn.startMs);
      const tolOverlap = Math.min(to, turn.endMs + TOLERANCE_MS) - Math.max(from, turn.startMs - TOLERANCE_MS);
      if (tolOverlap < 0) continue;
      // Do not let trailing tolerance bleed claim a prompt that started strictly after this turn ended
      // when a following turn begins within the lead-in window.
      if (rawOverlap < 0 && from > turn.endMs) {
        const next = ordered[i + 1];
        if (next && next.startMs >= from && next.startMs - from <= MAX_LEAD_MS) continue;
      }
      const better =
        !best ||
        (rawOverlap >= 0 && best.rawOverlap < 0) ||
        (rawOverlap >= 0 && best.rawOverlap >= 0 && rawOverlap > best.rawOverlap) ||
        (rawOverlap < 0 && best.rawOverlap < 0 && tolOverlap > best.tolOverlap);
      if (better) best = { turnId: turn.turnId, rawOverlap, tolOverlap };
    }
    if (best) add(best.turnId, prompt);
    else unmatched.push(prompt);
  }
  // Whole-second timestamps can put the next input on the previous turn's end.
  // Preserve prompt order when both short replies precede their recorded starts.
  for (let i = 1; i < ordered.length; i++) {
    const prev = ordered[i - 1]!;
    const next = ordered[i]!;
    const late = assigned.get(prev.turnId);
    if (assigned.has(next.turnId) || !late || late.filter(s => s.type === "USER_INPUT").length !== 1 ||
        late[0]!.atMs < prev.endMs - TOLERANCE_MS || late[0]!.atMs > next.startMs ||
        next.startMs - late[0]!.atMs > MAX_LEAD_MS || !totalTranscriptTokens(late)) continue;
    const early = [...unmatched].reverse().find(candidate => candidate[0]!.atMs > (ordered[i - 2]?.endMs ?? -Infinity) &&
      candidate[0]!.atMs <= prev.startMs && prev.startMs - candidate[0]!.atMs <= MAX_LEAD_MS &&
      candidate.at(-1)!.stepIndex < late[0]!.stepIndex && totalTranscriptTokens(candidate));
    if (early) {
      unmatched.splice(unmatched.indexOf(early), 1);
      assigned.set(prev.turnId, early);
      assigned.set(next.turnId, late);
      shifted.add(next.turnId);
    }
  }
  // A reply can begin before the turn was recorded, so its prompt may not overlap. A turn that lacks
  // its initiating prompt takes the latest unmatched one just before it.
  for (const turn of ordered) {
    if (assigned.get(turn.turnId)?.some((step) => step.type === "USER_INPUT" && step.atMs <= turn.startMs + TOLERANCE_MS)) {
      continue;
    }
    const prompt = unmatched.filter((candidate) => {
      const from = candidate[0]!.atMs;
      return from <= turn.startMs && turn.startMs - from <= MAX_LEAD_MS &&
        !ordered.some((other) => other !== turn && other.endMs >= from && other.startMs <= turn.startMs);
    }).at(-1);
    if (prompt) {
      unmatched.splice(unmatched.indexOf(prompt), 1);
      assigned.set(turn.turnId, [...prompt, ...(assigned.get(turn.turnId) ?? [])]);
    }
  }
  return assigned;
}

function sameTotals(
  a: { inputTokens: number; cacheReadTokens: number; outputTokens: number },
  b: { inputTokens: number; cacheReadTokens: number; outputTokens: number }
): boolean {
  return a.inputTokens === b.inputTokens &&
    a.cacheReadTokens === b.cacheReadTokens &&
    a.outputTokens === b.outputTokens;
}

/**
 * Missing or unreadable transcripts leave their rows unchanged. Yields between sessions and does not
 * touch the store once `stopped` returns true, so shutdown can close it.
 */
export async function backfillAntigravityUsage(
  repository: UsageAnalyticsRepository,
  brainDir: string,
  stopped: () => boolean = () => false
): Promise<{ sessions: number; turns: number }> {
  let sessions = 0;
  let turns = 0;
  for (const { workspaceId, backendSessionId } of repository.listAntigravityContextOnlySessions()) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (stopped()) break;
    try {
      const file = antigravityTranscriptPath(brainDir, backendSessionId);
      const steps = file ? readTranscript(file) : null;
      if (!steps) continue;
      const windows = repository.listAntigravityTurnWindows(workspaceId, backendSessionId);
      const ordered = [...windows].sort((a, b) => a.startMs - b.startMs);
      const shifted = new Set<string>();
      const assigned = assignStepsToTurns(steps, ordered, shifted);
      let updated = 0;
      for (let i = 0; i < ordered.length; i++) {
        const window = ordered[i]!;
        if (!window.contextOnly) continue;
        const targetSteps = assigned.get(window.turnId) ?? [];
        const totals = totalTranscriptTokens(targetSteps);
        if (!totals) continue;
        // Only replace an exact neighbor with proof of a merge or a shifted reply.
        const neighbor = [ordered[i - 1], ordered[i + 1]].find(n => {
          if (!n?.recordedTotals) return false;
          const combined = totalTranscriptTokens([...(assigned.get(n.turnId) ?? []), ...targetSteps]);
          return (combined && sameTotals(n.recordedTotals, combined)) ||
            (n === ordered[i - 1] && shifted.has(window.turnId) && sameTotals(n.recordedTotals, totals));
        });
        if (neighbor) {
          const split = totalTranscriptTokens(assigned.get(neighbor.turnId) ?? []);
          if (!split || !neighbor.recordedTotals || sameTotals(split, neighbor.recordedTotals)) continue;
          repository.repairAntigravityPair(workspaceId, backendSessionId, neighbor.turnId, split, window.turnId, totals);
        } else {
          repository.applyAntigravityTokenUsage(workspaceId, backendSessionId, window.turnId, totals);
        }
        updated += 1;
      }
      if (updated) sessions += 1;
      turns += updated;
    } catch {
      // One broken session must not stop the others.
    }
  }
  return { sessions, turns };
}
