/** Fills the token counts of earlier context-only turns from the sessions' transcripts. */
import type { AntigravityTurnWindow, UsageAnalyticsRepository } from "../../storage/usage-analytics-repository.js";
import { antigravityTranscriptPath, readTranscript, totalTranscriptTokens, type TranscriptStep } from "./transcript.js";

/** Clock granularity between transcript steps and Nexus events. */
const TOLERANCE_MS = 2_000;
/** A turn is recorded when the first output arrives, which can be well after the prompt. */
const MAX_LEAD_MS = 120_000;

/**
 * Assigns each prompt's steps (from one USER_INPUT to the next) to the Nexus turn they overlap.
 * Prompts outside every turn, such as direct CLI use of the same session, are left out.
 */
export function assignStepsToTurns(
  steps: readonly TranscriptStep[],
  turns: readonly AntigravityTurnWindow[]
): Map<string, TranscriptStep[]> {
  const prompts: TranscriptStep[][] = [];
  for (const step of steps) {
    if (step.type === "USER_INPUT") prompts.push([step]);
    else prompts.at(-1)?.push(step);
  }
  const ordered = [...turns].sort((a, b) => a.startMs - b.startMs);
  const assigned = new Map<string, TranscriptStep[]>();
  const unmatched: TranscriptStep[][] = [];
  const add = (turnId: string, prompt: TranscriptStep[]) =>
    assigned.set(turnId, [...(assigned.get(turnId) ?? []), ...prompt]);
  for (const prompt of prompts) {
    const from = prompt[0]!.atMs;
    const to = Math.max(...prompt.map((step) => step.atMs));
    let best: { turnId: string; overlap: number } | null = null;
    for (const turn of ordered) {
      const overlap = Math.min(to, turn.endMs + TOLERANCE_MS) - Math.max(from, turn.startMs - TOLERANCE_MS);
      if (overlap >= 0 && (!best || overlap > best.overlap)) best = { turnId: turn.turnId, overlap };
    }
    if (best) add(best.turnId, prompt);
    else unmatched.push(prompt);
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
    if (prompt) add(turn.turnId, prompt);
  }
  return assigned;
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
      const assigned = assignStepsToTurns(steps, windows);
      let updated = 0;
      for (const window of windows) {
        if (!window.contextOnly) continue;
        const totals = totalTranscriptTokens(assigned.get(window.turnId) ?? []);
        if (!totals) continue;
        repository.applyAntigravityTokenUsage(workspaceId, backendSessionId, window.turnId, totals);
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
