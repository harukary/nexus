/**
 * Token counts from the transcript that the Antigravity CLI writes per session. Only step numbers,
 * timestamps, step types, model names and token counts are taken; conversation text, thinking and
 * tool output are never returned, logged or stored.
 *
 * The transcript has `input_tokens` (excluding cache reads), `cache_read_tokens` and `output_tokens`.
 * It has no cache-write or reasoning field, so callers record those as 0.
 */
import { closeSync, openSync, readSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export interface TranscriptStep {
  stepIndex: number;
  type: string;
  atMs: number;
  usage: { model: string | null; input: number; cacheRead: number; output: number } | null;
}

export interface TranscriptTokenTotals {
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  llmCalls: number;
  /** Model of the calls with the most tokens, without its effort suffix. */
  model: string | null;
}

export interface TranscriptMark { offset: number; atMs: number }

const CHUNK_BYTES = 1024 * 1024;
const MAX_LINE_BYTES = 16 * 1024 * 1024;

export function antigravityBrainDir(env: NodeJS.ProcessEnv = process.env): string {
  // The child environment drops Nexus variables, so the Host's own value is consulted too.
  return (env.NEXUS_ANTIGRAVITY_BRAIN_DIR ?? process.env.NEXUS_ANTIGRAVITY_BRAIN_DIR)?.trim() ||
    path.join(env.HOME || os.homedir(), ".gemini", "antigravity-cli", "brain");
}

export function antigravityTranscriptPath(brainDir: string, sessionId: string): string | null {
  return /^[A-Za-z0-9_-]+$/.test(sessionId)
    ? path.join(brainDir, sessionId, ".system_generated", "logs", "transcript.jsonl")
    : null;
}

/** Position before a prompt is sent, so that only that turn's lines are read afterwards. */
export function markTranscript(file: string): TranscriptMark {
  let offset = 0;
  try { offset = statSync(file).size; } catch { /* A new session has no transcript yet. */ }
  return { offset, atMs: Date.now() };
}

const count = (value: unknown): number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;

function parseStep(line: string): TranscriptStep | null {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!raw || typeof raw.step_index !== "number" || typeof raw.type !== "string") return null;
  const atMs = typeof raw.created_at === "string" ? Date.parse(raw.created_at) : NaN;
  if (!Number.isFinite(atMs)) return null;
  const usage = typeof raw.input_tokens === "number" || typeof raw.output_tokens === "number" ? {
    model: typeof raw.model === "string" && /^[\w.:/-]{1,128}$/.test(raw.model) ? raw.model : null,
    input: count(raw.input_tokens),
    cacheRead: count(raw.cache_read_tokens),
    output: count(raw.output_tokens)
  } : null;
  return { stepIndex: raw.step_index, type: raw.type, atMs, usage };
}

/** Reads complete lines from `fromOffset`. Returns null when there is no readable transcript. */
export function readTranscript(file: string, fromOffset = 0): TranscriptStep[] | null {
  let descriptor: number;
  try {
    descriptor = openSync(file, "r");
  } catch {
    return null;
  }
  try {
    const steps: TranscriptStep[] = [];
    const chunk = Buffer.alloc(CHUNK_BYTES);
    let pending: Buffer[] = [];
    let pendingBytes = 0;
    let oversized = false;
    let position = fromOffset;
    for (;;) {
      const length = readSync(descriptor, chunk, 0, CHUNK_BYTES, position);
      if (!length) break;
      position += length;
      let start = 0;
      for (let end = chunk.indexOf(10, start); end >= 0 && end < length; end = chunk.indexOf(10, start)) {
        if (!oversized) {
          const step = parseStep(Buffer.concat([...pending, chunk.subarray(start, end)]).toString("utf8"));
          // A step that is rewritten in place counts once.
          if (step && steps.at(-1)?.stepIndex === step.stepIndex) steps[steps.length - 1] = step;
          else if (step) steps.push(step);
        }
        pending = [];
        pendingBytes = 0;
        oversized = false;
        start = end + 1;
      }
      pendingBytes += length - start;
      if (pendingBytes > MAX_LINE_BYTES) {
        oversized = true;
        pending = [];
      } else if (!oversized) {
        pending.push(Buffer.from(chunk.subarray(start, length)));
      }
    }
    return steps;
  } catch {
    return null;
  } finally {
    closeSync(descriptor);
  }
}

/** Steps written since the mark. A transcript that shrank was rewritten and is filtered by time instead. */
export function readTranscriptSince(file: string, mark: TranscriptMark): TranscriptStep[] {
  let size: number;
  try { size = statSync(file).size; } catch { return []; }
  if (size >= mark.offset) return readTranscript(file, mark.offset) ?? [];
  // Transcript times have whole-second precision.
  return (readTranscript(file) ?? []).filter((step) => step.atMs >= Math.floor(mark.atMs / 1000) * 1000);
}

export function totalTranscriptTokens(steps: readonly TranscriptStep[]): TranscriptTokenTotals | null {
  const totals = { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, llmCalls: 0 };
  const models = new Map<string, number>();
  for (const { usage } of steps) {
    if (!usage) continue;
    totals.llmCalls += 1;
    totals.inputTokens += usage.input;
    totals.cacheReadTokens += usage.cacheRead;
    totals.outputTokens += usage.output;
    const model = usage.model?.replace(/-(?:low|medium|high)$/, "");
    if (model) models.set(model, (models.get(model) ?? 0) + usage.input + usage.cacheRead + usage.output);
  }
  if (!totals.llmCalls) return null;
  return { ...totals, model: [...models].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null };
}
