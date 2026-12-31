export const CLAUDE_SHARED_QUOTA_GROUP = "claude:shared";

type AntigravityQuotaPool = "3p" | "gemini";

export function antigravityModelPool(model: string | null): AntigravityQuotaPool | null {
  if (model?.startsWith("claude-") || model?.startsWith("gpt-")) return "3p";
  if (model?.startsWith("gemini-") && !model.includes("orchestrator")) return "gemini";
  return null;
}

export function antigravityBucketPool(bucketId: string): AntigravityQuotaPool | null {
  if (bucketId.startsWith("3p-")) return "3p";
  if (bucketId.startsWith("gemini-")) return "gemini";
  return null;
}

export function antigravityQuotaGroupId(pool: AntigravityQuotaPool): string {
  return "antigravity:" + pool;
}

/** Distinct subscriptions stay distinct even when they serve the same model family. */
export function usagePool(backend: string, model: string | null): string {
  if (backend === "claude" || backend === "codex") return backend;
  const pool = backend === "antigravity" && antigravityModelPool(model);
  return pool ? antigravityQuotaGroupId(pool) : "other";
}
