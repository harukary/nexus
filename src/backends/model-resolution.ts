import { listAllBackendModels, uniqueCatalogDefault } from "./model-catalog.js";
import type { AgentBackendPort } from "./port.js";
import type { BackendKind, ModelInfo } from "./contract.js";
import { isOpenRouterModel } from "./codex/openrouter-model.js";
import type { CodexControlClient } from "./appserver/client.js";
import type { SqliteStore } from "../storage/sqlite.js";

export type ModelResolutionSource = "codex_global_config" | "backend_default" | "unknown";

export const inferProviderFromModel = (model?: string | null): string | null => {
  const normalized = model?.trim();
  if (!normalized) {
    return null;
  }
  if (isOpenRouterModel(normalized)) {
    return "openrouter";
  }
  const slash = normalized.indexOf("/");
  if (slash > 0) {
    return normalized.slice(0, slash);
  }
  if (normalized.startsWith("gpt-") || normalized.startsWith("o1") || normalized.startsWith("o3")) {
    return "openai";
  }
  return null;
};

/** Resolves the configured model and reasoning setting using each backend's catalog. */
export function createCatalogModelResolver(deps: {
  store: Pick<SqliteStore, "getSettings">;
  appServerClient: Pick<AgentBackendPort, "listModels">;
  codexControlClient: Pick<CodexControlClient, "readConfig">;
}) {
  const getDefaultModelEntry = (models: ModelInfo[]): ModelInfo | null =>
    models.find((item) => item.isDefault) ?? models[0] ?? null;
  const fallbackModelAndReasoningWithoutCatalog = (input: {
    backend: BackendKind;
    preferredModel?: string | null;
    preferredReasoningEffort?: string | null;
  }): {
    model: string | null;
    reasoningEffort: string | null;
    modelSource: ModelResolutionSource;
    reasoningSource: ModelResolutionSource;
    usedPreferredModel: boolean;
    usedPreferredReasoningEffort: boolean;
  } => {
    const usedPreferredReasoningEffort =
      input.preferredReasoningEffort !== undefined && input.preferredReasoningEffort !== null;
    if (input.backend === "antigravity") {
      return {
        model: input.preferredModel ?? null, reasoningEffort: input.preferredReasoningEffort ?? null,
        modelSource: "unknown", reasoningSource: "unknown",
        usedPreferredModel: Boolean(input.preferredModel), usedPreferredReasoningEffort
      };
    }

    const configuredModel =
      deps.store.getSettings().model && deps.store.getSettings().model.trim().length > 0
        ? deps.store.getSettings().model.trim()
        : null;
    return {
      model: input.preferredModel ?? configuredModel ?? null,
      reasoningEffort: input.preferredReasoningEffort ?? null,
      modelSource: input.preferredModel ? "unknown" : configuredModel ? "codex_global_config" : "unknown",
      reasoningSource: "unknown",
      usedPreferredModel: Boolean(input.preferredModel),
      usedPreferredReasoningEffort
    };
  };
  const resolveCatalogBackedModelAndReasoning = async (input: {
    backend: BackendKind;
    preferredModel?: string | null;
    preferredReasoningEffort?: string | null;
  }): Promise<{
    model: string | null;
    reasoningEffort: string | null;
    modelSource: ModelResolutionSource;
    reasoningSource: ModelResolutionSource;
    usedPreferredModel: boolean;
    usedPreferredReasoningEffort: boolean;
  }> => {
    if (input.backend === "codex") {
      // Match the dispatch policy: a Thread override wins, followed by the
      // explicit Nexus host setting, then the unique advertised catalog default.
      // Native Codex config may have an unrelated model for standalone clients.
      const configuredModel=deps.store.getSettings().model.trim()||null;
      const explicitModel=input.preferredModel||configuredModel;
      if (explicitModel && input.preferredReasoningEffort != null) {
        return {
          model: explicitModel, reasoningEffort: input.preferredReasoningEffort,
          modelSource: input.preferredModel ? "unknown" : "codex_global_config",
          reasoningSource: "unknown", usedPreferredModel: Boolean(input.preferredModel),
          usedPreferredReasoningEffort: true
        };
      }
      const [config,catalog]=await Promise.all([
        input.preferredReasoningEffort==null?deps.codexControlClient.readConfig({}).catch(()=>null):null,
        listAllBackendModels(deps.appServerClient,"codex").catch(()=>null)
      ]);
      const selectedEntry=explicitModel
        ? catalog?.data.find(item=>item.model===explicitModel)??null
        : uniqueCatalogDefault(catalog?.data??[]);
      const configReasoningEffort = config?.config.model_reasoning_effort;
      const configuredEffort = typeof configReasoningEffort === "string" && configReasoningEffort.trim()
        ? configReasoningEffort : null;
      return {
        model: explicitModel??selectedEntry?.model??null,
        reasoningEffort: input.preferredReasoningEffort ?? configuredEffort ?? selectedEntry?.defaultReasoningEffort ?? null,
        modelSource: !input.preferredModel&&configuredModel ? "codex_global_config" : selectedEntry ? "backend_default" : "unknown",
        reasoningSource: input.preferredReasoningEffort ? "unknown" : configuredEffort ? "codex_global_config" : selectedEntry ? "backend_default" : "unknown",
        usedPreferredModel: Boolean(input.preferredModel),
        usedPreferredReasoningEffort: input.preferredReasoningEffort !== undefined && input.preferredReasoningEffort !== null
      };
    }

    let catalog: Awaited<ReturnType<typeof deps.appServerClient.listModels>> | null = null;
    try {
      catalog = await listAllBackendModels(deps.appServerClient, input.backend);
    } catch {
      return fallbackModelAndReasoningWithoutCatalog(input);
    }
    if (input.backend === "antigravity") {
      const entry = input.preferredModel
        ? catalog.data.find((model) => model.model === input.preferredModel)
        : catalog.data.find((model) => model.isDefault);
      if (!entry) return fallbackModelAndReasoningWithoutCatalog(input);
      return {
        model: entry.model, reasoningEffort: input.preferredReasoningEffort ?? entry.defaultReasoningEffort ?? null,
        modelSource: "backend_default", reasoningSource: entry.defaultReasoningEffort ? "backend_default" : "unknown",
        usedPreferredModel: Boolean(input.preferredModel), usedPreferredReasoningEffort: Boolean(input.preferredReasoningEffort)
      };
    }
    const defaultEntry = getDefaultModelEntry(catalog.data);
    const preferredModelEntry =
      input.preferredModel ? catalog.data.find((item) => item.model === input.preferredModel) ?? null : null;
    const configuredModel =
      typeof deps.store.getSettings().model === "string" && deps.store.getSettings().model.trim().length > 0
        ? deps.store.getSettings().model.trim()
        : null;
    const configuredModelEntry =
      configuredModel ? catalog.data.find((item) => item.model === configuredModel) ?? null : null;
    const resolvedModel =
      preferredModelEntry?.model ??
      configuredModelEntry?.model ??
      defaultEntry?.model ??
      configuredModel ??
      input.preferredModel ??
      null;
    const selectedEntry = (resolvedModel ? catalog.data.find((item) => item.model === resolvedModel) : null) ?? defaultEntry;
    return {
      model: resolvedModel,
      reasoningEffort: input.preferredReasoningEffort ?? selectedEntry?.defaultReasoningEffort ?? null,
      modelSource:
        configuredModelEntry && configuredModelEntry.model === resolvedModel
          ? "codex_global_config"
          : selectedEntry
            ? "backend_default"
            : "unknown",
      reasoningSource: selectedEntry ? "backend_default" : "unknown",
      usedPreferredModel: Boolean(preferredModelEntry && preferredModelEntry.model === resolvedModel),
      usedPreferredReasoningEffort: input.preferredReasoningEffort !== undefined && input.preferredReasoningEffort !== null
    };
  };

  return resolveCatalogBackedModelAndReasoning;
}
