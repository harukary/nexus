import {listAllBackendModels} from "../backends/model-catalog.js";
import {AntigravityPolicyError,antigravityErrorBody} from "../backends/antigravity/policy.js";
import type {AgentBackendPort,BackendKind,BackendCapabilities} from "../backends/port.js";
import type {SessionTurnOverrides} from "../backends/contract.js";
import type {CodexControlClient} from "../backends/appserver/client.js";
import {createCatalogModelResolver,inferProviderFromModel} from "../backends/model-resolution.js";
import {BackendSessionUnavailableError} from "../backends/send-error.js";
import type {SqliteStore} from "../storage/sqlite.js";
import {APP_WORKSPACE_ID as WORKSPACE_ID} from "../config/workspace.js";

function isRecoverableBackendSessionError(input: {
  backendKind: BackendKind;
  error: unknown;
}): boolean {
  if (input.error instanceof BackendSessionUnavailableError) return true;
  if (!(input.error instanceof Error)) {
    return false;
  }
  const message = input.error.message;
  if (/(thread not found|thread not loaded|no rollout found for thread id\s+[A-Za-z0-9-]+)/i.test(message)) {
    return true;
  }
  if (input.backendKind === "claude") {
    return /no conversation found with session id|^session (?:is )?not found$/i.test(message);
  }
  return input.backendKind==="opencode" && /^opencode request failed: GET \/session\/\S+ status=404(?: |$)/.test(message);
}

const KNOWN_REASONING_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const;


/** Conversation backend identity and effective execution selection. Read-only
 * settings resolution never registers a working directory or a new session. */
export function createConversationBackendPolicy(deps:{
  store:SqliteStore;appServerClient:AgentBackendPort;codexControlClient:Pick<CodexControlClient,"readConfig">;
  defaultBackend:BackendKind;resolveSessionDefaultCwd:(id:string)=>string|undefined;
  logSystemEvent:(eventType:string,action:string,payload:Record<string,unknown>)=>void;
}){
  const {resolveSessionDefaultCwd,logSystemEvent}=deps;
  const resolveBackendForConversation = (input: {
    conversationId: string;
    requestedBackend?: BackendKind;
    defaultBackend?: BackendKind;

  }): BackendKind => {
    if (input.requestedBackend) {
      return input.requestedBackend;
    }
    const directOverride = deps.store.conversations.getAiOverride(WORKSPACE_ID,input.conversationId).backendKind;
    if (directOverride) return directOverride;
    const preferred = deps.store.getPreferredBackendSession({
      workspaceId: WORKSPACE_ID,
      conversationId: input.conversationId
    });
    if (preferred?.backendKind) {
      return preferred.backendKind;
    }
    return input.defaultBackend ?? deps.defaultBackend;
  };
  const resolveBackendKind = (input?: {
    conversationId?: string;
    backend?: BackendKind;

  }): BackendKind => {
    if (input?.backend) {
      return input.backend;
    }
    if (input?.conversationId) {
      return resolveBackendForConversation({
        conversationId: input.conversationId,

      });
    }
    return deps.defaultBackend;
  };
  const isCapabilitySupported = (
    capability: keyof BackendCapabilities,
    input?: {
      conversationId?: string;
      backend?: BackendKind;

    }
  ): boolean => {
    const backend = resolveBackendKind(input);
    const capabilities = deps.appServerClient.getCapabilities?.({
      backend,
      ...(input?.conversationId ? { workspaceId: WORKSPACE_ID, conversationId: input.conversationId } : {})
    });
    if (!capabilities) {
      return true;
    }
    return capabilities[capability] === true;
  };
  const getExistingBackendSessionForConversation = (input: {
    conversationId: string;
    backend: BackendKind;
  }): { threadId: string; directory?: string } | null => {
    const row = deps.store.getBackendSession({
      workspaceId: WORKSPACE_ID,
      conversationId: input.conversationId,
      backendKind: input.backend
    });
    if (!row) {
      return null;
    }
    return {
      threadId: row.backendSessionId,
      ...(row.backendSessionDirectory ? { directory: row.backendSessionDirectory } : {})
    };
  };
  const getPreferredBackendSessionForConversation = (conversationId: string): {
    backend: BackendKind;
    threadId: string;
    directory?: string;
  } | null => {
    const preferred = deps.store.getPreferredBackendSession({
      workspaceId: WORKSPACE_ID,
      conversationId
    });
    if (!preferred) {
      return null;
    }
    return {
      backend: preferred.backendKind,
      threadId: preferred.backendSessionId,
      ...(preferred.backendSessionDirectory ? { directory: preferred.backendSessionDirectory } : {})
    };
  };
  const hasCompleteBackendSessionBinding = (input: {
    backend: BackendKind;
    binding: { threadId: string; directory?: string } | null;
  }): boolean => {
    if (!input.binding) {
      return false;
    }
    if (input.backend !== "opencode") {
      return true;
    }
    return typeof input.binding.directory === "string" && input.binding.directory.trim().length > 0;
  };
  /** Read-only: unlike send overrides, this never resolves a working directory, which would register a project. */
  const resolveSessionAiOverrides = (conversationId: string): SessionTurnOverrides => {
    const settings = deps.store.conversations.getAiOverride(WORKSPACE_ID,conversationId);
    const overrides: SessionTurnOverrides = {};
    if (settings.model) overrides.model = settings.model;
    if (settings.reasoningEffort && (settings.reasoningEffort === "none" ||
      KNOWN_REASONING_EFFORTS.some(value=>value===settings.reasoningEffort))) {
      overrides.reasoningEffort = settings.reasoningEffort as NonNullable<SessionTurnOverrides["reasoningEffort"]>;
    }
    return overrides;
  };

  const resolveSessionSendOverrides = (conversationId: string): SessionTurnOverrides | undefined => {
    const overrides = resolveSessionAiOverrides(conversationId);
    const defaultCwd = resolveSessionDefaultCwd(conversationId);
    if (defaultCwd) {
      overrides.cwd = defaultCwd;
    }
    return Object.keys(overrides).length > 0 ? overrides : undefined;
  };

  const resolveCatalogBackedModelAndReasoning = createCatalogModelResolver({
    store: deps.store,
    appServerClient: deps.appServerClient,
    codexControlClient: deps.codexControlClient
  });
  const resolveEffectiveTurnExecution = async (input: {
    conversationId: string;

    requestedBackend?: BackendKind | undefined;
    overrides?: SessionTurnOverrides | undefined;
  }): Promise<{
    backend: BackendKind;
    model: string | null;
    provider: string | null;
    reasoningEffort: string | null;

  }> => {
    const backend = resolveBackendForConversation({
      conversationId: input.conversationId,
      ...(input.requestedBackend ? { requestedBackend: input.requestedBackend } : {}),

    });
    const overrides = input.overrides ?? resolveSessionSendOverrides(input.conversationId);
    let model = overrides?.model ?? null;
    let reasoningEffort: string | null | undefined = overrides?.reasoningEffort ?? undefined;
    const resolved = await resolveCatalogBackedModelAndReasoning({
      backend,
      ...(model ? { preferredModel: model } : {}),
      ...(reasoningEffort !== undefined ? { preferredReasoningEffort: reasoningEffort } : {})
    });
    model = resolved.model;
    reasoningEffort = resolved.reasoningEffort;

    return {
      backend,
      model,
      provider: inferProviderFromModel(model),
      reasoningEffort: reasoningEffort ?? null,

    };
  };
  const rememberMonitoringTurnExecution = (input: {
    conversationId: string;
    threadId: string;
    turnId: string;
    backend: BackendKind;
    model: string | null;
    provider: string | null;
    reasoningEffort: string | null;
  }): void => {
    deps.store.upsertMonitoringTurnDimension({
      workspaceId: WORKSPACE_ID,
      conversationId: input.conversationId,
      backend: input.backend,
      threadId: input.threadId,
      turnId: input.turnId,
      ...(input.model ? { model: input.model } : {}),
      ...(input.provider ? { provider: input.provider } : {}),
      reasoningEffort: input.reasoningEffort
    });
  };
  const scheduleMonitoringTurnExecution = (input: {
    conversationId: string;
    threadId: string;
    turnId: string;
    backend: BackendKind;
    requestedBackend?: BackendKind;
    overrides?: SessionTurnOverrides;
  }): void => {
    if (input.backend === "antigravity") return; // The native start event carries the effective selections.
    void resolveEffectiveTurnExecution({
      conversationId: input.conversationId,

      ...(input.requestedBackend ? { requestedBackend: input.requestedBackend } : {}),
      ...(input.overrides ? { overrides: input.overrides } : {})
    })
      .then((effectiveExecution) => {
        rememberMonitoringTurnExecution({
          conversationId: input.conversationId,
          threadId: input.threadId,
          turnId: input.turnId,
          backend: input.backend,
          model: effectiveExecution.model,
          provider: effectiveExecution.provider,
          reasoningEffort: effectiveExecution.reasoningEffort
        });
      })
      .catch((error) => {
        logSystemEvent(
          "backend.monitoring_metadata_failed",
          "backend_monitoring_metadata_failed",
          { backend: input.backend, conversationId: input.conversationId, threadId: input.threadId, turnId: input.turnId, message: error instanceof Error ? error.message : "unknown error" }
        );
      });
  };

  const effectiveSettings = (id: string) => {
    const override = deps.store.conversations.getAiOverride(WORKSPACE_ID,id);
    const resolved = resolveSessionAiOverrides(id);
    const backend = resolveBackendForConversation({conversationId:id});
    return {
      effective: {backend, model: resolved.model ?? (backend === "codex" ? deps.store.getSettings().model || null : null),
        reasoningEffort: resolved.reasoningEffort ?? null},
      override: {backend:override.backendKind, model:override.model, reasoningEffort:override.reasoningEffort},
      revision: override.revision
    };
  };
  const validateAiSettings = async (
    backend: BackendKind,
    model: string | null,
    reasoningEffort: string | null
  ): Promise<{code:number;error:string;reason?:string;message?:string}|null> => {
    const configured=deps.appServerClient.listConfiguredBackends?.();
    if (configured && !configured.includes(backend)) return {code:400,error:"backend_unavailable"};
    if (!model && !reasoningEffort && backend !== "antigravity") return null;
    let catalog: Awaited<ReturnType<typeof deps.appServerClient.listModels>>;
    try {
      catalog=await listAllBackendModels(deps.appServerClient,backend);
    } catch (error) {
      if (error instanceof AntigravityPolicyError) return {code:503,...antigravityErrorBody(error)};
      return {code:503,error:"backend_models_unavailable"};
    }
    if (model && !catalog.data.some((entry)=>entry.model===model)) {
      return {code:400,error:"invalid_ai_model"};
    }
    if (backend === "antigravity" && !model && !catalog.data.some((entry) => entry.isDefault)) {
      return {code:409,...antigravityErrorBody(new AntigravityPolicyError("model"))};
    }
    if (reasoningEffort) {
      const selected=catalog.data.find((entry)=>entry.model===model) ??
        catalog.data.find((entry)=>entry.isDefault) ?? catalog.data[0];
      const supported=new Set((selected?.supportedReasoningEfforts??[]).map((effort)=>effort.reasoningEffort));
      if (backend==="codex") {
        for (const effort of ["none","minimal","low","medium","high","xhigh","max","ultra"]) supported.add(effort);
      }
      if (!supported.has(reasoningEffort)) return {code:400,error:"invalid_reasoning_effort"};
    }
    return null;
  };


  return {effectiveSettings,validateAiSettings,resolveBackendForConversation,resolveBackendKind,isCapabilitySupported,
    getExistingBackendSessionForConversation,getPreferredBackendSessionForConversation,
    hasCompleteBackendSessionBinding,isRecoverableBackendSessionError,
    resolveSessionAiOverrides,resolveSessionSendOverrides,resolveEffectiveTurnExecution,scheduleMonitoringTurnExecution};
}
