import { antigravityModelPool, antigravityQuotaGroupId, CLAUDE_SHARED_QUOTA_GROUP } from "./quota-groups.js";
import type { BackendKind, ListModelsResponse, ModelInfo } from "./contract.js";
import type { AgentBackendPort } from "./port.js";

/** Settings and execution must resolve against the same complete backend catalog. */
export async function listAllBackendModels(
  client: Pick<AgentBackendPort, "listModels">,
  backend: BackendKind
): Promise<ListModelsResponse> {
  const models: ModelInfo[] = [];
  let cursor: string | undefined;
  const visited = new Set<string>();
  do {
    const page = await client.listModels({ limit: 100, backend, ...(cursor ? { cursor } : {}) });
    models.push(...page.data);
    const next = page.nextCursor ?? undefined;
    if (next && visited.has(next)) throw new Error("backend_models_cursor_repeated");
    if (next) visited.add(next);
    cursor = next;
  } while (cursor);
  return { data: models, nextCursor: null };
}

/** An automatic model is valid only when the complete catalog identifies one. */
export function uniqueCatalogDefault(models: ModelInfo[]): ModelInfo | null {
  const defaults=models.filter(model=>model.isDefault);
  return defaults.length===1?defaults[0]!:null;
}

/** Codex and OpenCode catalogs currently carry no verified model-to-quota mapping. */
export function modelQuotaGroupId(backend: BackendKind, model: string): string | null {
  if (backend === "claude") return CLAUDE_SHARED_QUOTA_GROUP;
  if (backend !== "antigravity") return null;
  const pool = antigravityModelPool(model);
  return pool ? antigravityQuotaGroupId(pool) : null;
}
