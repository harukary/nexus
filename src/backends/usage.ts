export type UsageBackend = "codex" | "claude" | "opencode";
export interface NormalizedUsage {
  scope: "thread_cumulative" | "turn" | "message";
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  reasoning: number | null;
  total: number | null;
  purpose: string;
}
const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const count = (value: unknown): number | null => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
const sum = (...values: Array<number | null>): number | null => values.every(value => value !== null) ? values.reduce<number>((total, value) => total + value!, 0) : null;

export function normalizeBackendUsage(backend: UsageBackend, eventType: string, payload: unknown): NormalizedUsage | null {
  const p = record(payload);
  const purpose = ["interactive", "goal", "cron", "heartbeat", "review", "worker"].includes(String(p.purpose)) ? String(p.purpose) : "unknown";
  if (backend === "codex" && eventType === "thread/tokenUsage/updated") {
    const usage = record(record(p.tokenUsage).total);
    const input = count(usage.inputTokens), output = count(usage.outputTokens);
    return { scope: "thread_cumulative", input, output, cacheRead: count(usage.cachedInputTokens), cacheWrite: null,
      reasoning: count(usage.reasoningOutputTokens), total: count(usage.totalTokens) ?? sum(input, output), purpose };
  }
  if (backend === "claude" && eventType === "backend.claude.usage") {
    const usage = record(p.usage);
    const input = count(usage.input_tokens), output = count(usage.output_tokens);
    const cacheRead = count(usage.cache_read_input_tokens), cacheWrite = count(usage.cache_creation_input_tokens);
    return { scope: "turn", input, output, cacheRead, cacheWrite, reasoning: null,
      total: sum(input, output, cacheRead, cacheWrite), purpose };
  }
  if (backend === "opencode" && eventType === "backend.opencode.usage") {
    const usage = record(p.tokens), cache = record(usage.cache);
    const input = count(usage.input), output = count(usage.output), reasoning = count(usage.reasoning);
    const cacheRead = count(cache.read), cacheWrite = count(cache.write);
    // session.usage.updated is cumulative; message-level context comes from session.step.ended.
    return { scope: "thread_cumulative", input, output, cacheRead, cacheWrite, reasoning, total: count(usage.total), purpose };
  }
  return null;
}
