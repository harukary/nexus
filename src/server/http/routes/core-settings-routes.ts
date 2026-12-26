import type { FastifyInstance } from "fastify";
import { z } from "zod";
import path from "node:path";
import { APP_WORKSPACE_ID as WORKSPACE_ID } from "../../../config/workspace.js";

import type { Env } from "../../../config/env.js";
import { evaluateSecrets } from "../../../config/secrets.js";
import { isOpenRouterModel } from "../../../backends/codex/openrouter-model.js";
import type { CodexControlClient } from "../../../backends/appserver/client.js";
import type { SqliteStore } from "../../../storage/sqlite.js";
import type { EventBus } from "../../../core/event-bus.js";
import { isValidTimeZone } from "../../../core/time-zone.js";
import type { CronRuntime } from "../../../runtime/cron-runtime.js";
import type { HeartbeatRuntime } from "../../../runtime/heartbeat-runtime.js";
import { FEATURE_IDS, FEATURE_REGISTRY } from "../../../config/feature-registry.js";
import {
  disableFeatureWithDependents,
  discoverManagedSkillNames,
  effectiveConfigReport,
  enableFeatureWithDependencies,
  nexusConfigSchema,
  loadNexusConfig,
  resolveSkillEnabled,
  validateFeatureDependencies,
  writeNexusConfig,
} from "../../../config/product-config.js";


const settingsSchema = z.object({
  model: z.string().trim(),
  webSearchMode: z.enum(["disabled", "cached", "live"]),
  cwdPolicy: z.enum(["restricted", "unrestricted"]).optional(),
}).strict();

const automationSettingsSchema = z.object({
  cronEnabled: z.boolean(),
  cronTickSec: z.coerce.number().int().min(60).max(3600)
});

const heartbeatTimeZoneSchema = z
  .string()
  .min(1)
  .refine((value) => isValidTimeZone(value), { message: "invalid timeZone" });

const heartbeatSettingsSchema = z.object({
  enabled: z.boolean(),
  intervalHour: z.coerce.number().int().min(1).max(168),
  scheduleKind: z.enum(["interval", "daily"]).default("interval"),
  dailyHour: z.coerce.number().int().min(0).max(23).optional(),
  dailyMinute: z.coerce.number().int().min(0).max(59).optional(),
  timeZone: heartbeatTimeZoneSchema.optional(),
  workspaceId: z.string().min(1),
  conversationId: z.string().min(1),
  runOnStartup: z.boolean()
}).superRefine((value, ctx) => {
  if (value.scheduleKind !== "daily") {
    return;
  }
  if (value.dailyHour === undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["dailyHour"], message: "dailyHour is required for daily schedule" });
  }
  if (value.dailyMinute === undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["dailyMinute"], message: "dailyMinute is required for daily schedule" });
  }
  if (!value.timeZone) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["timeZone"], message: "timeZone is required for daily schedule" });
  }
});

function publishLogChanged(eventBus: EventBus, source: "ui" | "system", action: string): void {
  eventBus.publish({ type: "logs_changed", payload: { source, action } });
}

export function registerCoreSettingsRoutes(
  secured: FastifyInstance,
  deps: {
    env: Env;
    repoRoot: string;
    store: SqliteStore;
    eventBus: EventBus;
    codexControlClient: CodexControlClient;
    cronRuntime?: CronRuntime;
    heartbeatRuntime?: HeartbeatRuntime;
    buildHealthPayload: () => Promise<Record<string, unknown>> | Record<string, unknown>;
    reloadContext?: () => Promise<unknown> | unknown;
  }
): void {
  const updateExistingProductConfig = (
    mutate: (config: ReturnType<typeof nexusConfigSchema.parse>) => ReturnType<typeof nexusConfigSchema.parse>,
  ) => {
    const loaded = loadNexusConfig({ nexusHome: deps.env.NEXUS_HOME });
    if (!loaded.config) return null;
    const next = mutate(structuredClone(loaded.config));
    const dependencyErrors = validateFeatureDependencies(next);
    if (dependencyErrors.length > 0) {
      throw new Error(`Invalid nexus config: ${dependencyErrors.join("; ")}`);
    }
    writeNexusConfig(loaded.path, next);
    return next;
  };

  secured.get("/api/health", async () => deps.buildHealthPayload());

  secured.get("/api/secrets/status", async () => {
    const report = evaluateSecrets(deps.env);
    return {
      summary: {
        total: report.status.length,
        missingRequired: report.missingRequired.length,
        missingRecommended: report.missingRecommended.length
      },
      status: report.status,
      missingRequired: report.missingRequired.map((v) => ({
        name: v.name,
        scope: v.scope,
        reason: v.reason
      })),
      missingRecommended: report.missingRecommended.map((v) => ({
        name: v.name,
        scope: v.scope,
        reason: v.reason
      }))
    };
  });

  secured.get("/api/config", async () => {
    const loaded = loadNexusConfig({ nexusHome: deps.env.NEXUS_HOME });
    return {
      path: loaded.path,
      exists: loaded.exists,
      ...effectiveConfigReport(
        loaded.config,
        discoverManagedSkillNames({
          commonRoot: path.join(deps.repoRoot, "global"),
          userRoot: path.join(deps.env.NEXUS_CONTEXT_HOME, "user"),
        }),
      ),
    };
  });

  secured.put("/api/config", async (request, reply) => {
    const parsed = nexusConfigSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues });
    }
    if (isOpenRouterModel(parsed.data.backends.codex.model) && !deps.env.OPENROUTER_API_KEY.trim()) {
      return reply.code(503).send({ error: "openrouter_api_key_missing" });
    }
    const dependencyErrors = validateFeatureDependencies(parsed.data);
    if (dependencyErrors.length > 0) {
      return reply.code(400).send({ error: dependencyErrors });
    }
    const previous = loadNexusConfig({ nexusHome: deps.env.NEXUS_HOME });
    const previousEffective = previous.config ?? nexusConfigSchema.parse({});
    const managedSkillNames = discoverManagedSkillNames({
      commonRoot: path.join(deps.repoRoot, "global"),
      userRoot: path.join(deps.env.NEXUS_CONTEXT_HOME, "user"),
    });
    const skillsChanged = managedSkillNames.some(
      (name) => resolveSkillEnabled(previousEffective, name).mode !== resolveSkillEnabled(parsed.data, name).mode,
    );
    const changedFeatures = FEATURE_IDS.filter((id) => previousEffective.features[id] !== parsed.data.features[id]);
    const restartRequired = changedFeatures.filter((id) => FEATURE_REGISTRY[id].restartRequired).map((id) => `features.${id}`);
    if (JSON.stringify(previousEffective.server) !== JSON.stringify(parsed.data.server)) restartRequired.push("server");
    // Models are read on each turn (Claude) or projected into runtime settings below (Codex).
    const restartBackends = (backends: typeof parsed.data.backends) => ({
      ...backends, claude: { ...backends.claude, model: "" }, codex: { ...backends.codex, model: "" }
    });
    if (JSON.stringify(restartBackends(previousEffective.backends)) !== JSON.stringify(restartBackends(parsed.data.backends))) restartRequired.push("backends");
    writeNexusConfig(previous.path, parsed.data);

    deps.store.updateSettings({
      model: parsed.data.backends.codex.model,
      approvalPolicy: parsed.data.backends.codex.approvalPolicy,
      webSearchMode: parsed.data.security.webSearchMode,
      cwdPolicy: parsed.data.security.cwdPolicy,
    });
    const currentAutomation = deps.store.getAutomationSettings();
    const automation = deps.store.updateAutomationSettings({
      cronEnabled: parsed.data.features.cron,
      cronTickSec: currentAutomation.cronTickSec,
    });
    deps.cronRuntime?.updateConfig({ enabled: automation.cronEnabled, tickSec: automation.cronTickSec });
    const currentHeartbeat = deps.store.getHeartbeatSettings();
    const heartbeat = deps.store.updateHeartbeatSettings({
      enabled: parsed.data.features.heartbeat,
      intervalHour: currentHeartbeat.intervalHour,
      scheduleKind: currentHeartbeat.scheduleKind,
      ...(currentHeartbeat.dailyHour !== undefined ? { dailyHour: currentHeartbeat.dailyHour } : {}),
      ...(currentHeartbeat.dailyMinute !== undefined ? { dailyMinute: currentHeartbeat.dailyMinute } : {}),
      ...(currentHeartbeat.timeZone ? { timeZone: currentHeartbeat.timeZone } : {}),
      workspaceId: currentHeartbeat.workspaceId,
      conversationId: currentHeartbeat.conversationId,
      runOnStartup: currentHeartbeat.runOnStartup,
    });
    deps.heartbeatRuntime?.updateConfig({
      enabled: heartbeat.enabled,
      intervalSec: heartbeat.intervalHour * 3600,
      scheduleKind: heartbeat.scheduleKind,
      ...(heartbeat.dailyHour !== undefined ? { dailyHour: heartbeat.dailyHour } : {}),
      ...(heartbeat.dailyMinute !== undefined ? { dailyMinute: heartbeat.dailyMinute } : {}),
      ...(heartbeat.timeZone ? { timeZone: heartbeat.timeZone } : {}),
      workspaceId: heartbeat.workspaceId,
      conversationId: heartbeat.conversationId,
      runOnStartup: heartbeat.runOnStartup,
    });

    let reload: unknown = null;
    let reloadError: string | null = null;
    if ((skillsChanged || JSON.stringify(previousEffective.backends.antigravity) !== JSON.stringify(parsed.data.backends.antigravity)) && deps.reloadContext) {
      try {
        reload = await deps.reloadContext();
      } catch (error) {
        reloadError = error instanceof Error ? error.message : "unknown error";
      }
    }
    deps.store.addEventLog({
      workspaceId: WORKSPACE_ID,
      source: "ui",
      eventType: "settings.config_updated",
      payloadJson: JSON.stringify({ changedFeatures, restartRequired, skillsChanged, reloadError }),
    });
    publishLogChanged(deps.eventBus, "ui", "config_updated");
    return reply.code(reloadError ? 202 : 200).send({
      path: previous.path,
      config: parsed.data,
      changedFeatures,
      restartRequired,
      skillsChanged,
      reload,
      reloadError,
    });
  });

  secured.get("/api/settings", async () => deps.store.getSettings());

  secured.get("/api/automation/settings", async () => deps.store.getAutomationSettings());

  secured.put("/api/automation/settings", async (request, reply) => {
    const parsed = automationSettingsSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues });
    }
    updateExistingProductConfig((config) =>
      parsed.data.cronEnabled
        ? enableFeatureWithDependencies(config, "cron")
        : disableFeatureWithDependents(config, "cron"),
    );
    const updated = deps.store.updateAutomationSettings(parsed.data);
    deps.cronRuntime?.updateConfig({
      enabled: updated.cronEnabled,
      tickSec: updated.cronTickSec
    });
    deps.store.addEventLog({
      workspaceId: WORKSPACE_ID,
      source: "ui",
      eventType: "automation.settings_updated",
      payloadJson: JSON.stringify(updated)
    });
    publishLogChanged(deps.eventBus, "ui", "automation_settings_updated");
    return updated;
  });

  secured.get("/api/heartbeat/settings", async () => deps.store.getHeartbeatSettings());

  secured.put("/api/heartbeat/settings", async (request, reply) => {
    const parsed = heartbeatSettingsSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues });
    }
    if (parsed.data.enabled) {
      const targetError = deps.store.conversations.workTargetError(parsed.data.workspaceId, parsed.data.conversationId);
      if (targetError) return reply.code(targetError==="conversation_not_found"?404:409).send({error:targetError});
    }
    updateExistingProductConfig((config) =>
      parsed.data.enabled
        ? enableFeatureWithDependencies(config, "heartbeat")
        : disableFeatureWithDependents(config, "heartbeat"),
    );
    const updated = deps.store.updateHeartbeatSettings({
      enabled: parsed.data.enabled,
      intervalHour: parsed.data.intervalHour,
      scheduleKind: parsed.data.scheduleKind,
      ...(parsed.data.dailyHour !== undefined ? { dailyHour: parsed.data.dailyHour } : {}),
      ...(parsed.data.dailyMinute !== undefined ? { dailyMinute: parsed.data.dailyMinute } : {}),
      ...(parsed.data.timeZone ? { timeZone: parsed.data.timeZone } : {}),
      workspaceId: parsed.data.workspaceId,
      conversationId: parsed.data.conversationId,
      runOnStartup: parsed.data.runOnStartup
    });
    deps.heartbeatRuntime?.updateConfig({
      enabled: updated.enabled,
      intervalSec: updated.intervalHour * 3600,
      scheduleKind: updated.scheduleKind,
      ...(updated.dailyHour !== undefined ? { dailyHour: updated.dailyHour } : {}),
      ...(updated.dailyMinute !== undefined ? { dailyMinute: updated.dailyMinute } : {}),
      ...(updated.timeZone ? { timeZone: updated.timeZone } : {}),
      workspaceId: updated.workspaceId,
      conversationId: updated.conversationId,
      runOnStartup: updated.runOnStartup
    });
    deps.store.addEventLog({
      workspaceId: WORKSPACE_ID,
      source: "ui",
      eventType: "heartbeat.settings_updated",
      payloadJson: JSON.stringify(updated)
    });
    publishLogChanged(deps.eventBus, "ui", "heartbeat_settings_updated");
    return updated;
  });

  secured.put("/api/settings", async (request, reply) => {
    const parsed = settingsSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues });
    }
    if (isOpenRouterModel(parsed.data.model) && !deps.env.OPENROUTER_API_KEY.trim()) {
      return reply.code(503).send({ error: "openrouter_api_key_missing" });
    }
    const current = deps.store.getSettings();
    const next = {
      model: parsed.data.model,
      webSearchMode: parsed.data.webSearchMode,
      cwdPolicy: parsed.data.cwdPolicy ?? current.cwdPolicy,
    };
    let codexModelUpdated = false;
    let previousNativeModel:unknown=current.model;
    let codexWebSearchUpdated = false;

    if (next.model && next.model !== current.model && !isOpenRouterModel(next.model)) {
      try {
        // Automatic Nexus selection and OpenRouter do not own the native
        // config model; read its real prior value before changing it.
        if(!current.model||isOpenRouterModel(current.model)){
          previousNativeModel=(await deps.codexControlClient.readConfig({})).config.model??null;
        }
        await deps.codexControlClient.writeConfigValue({
          keyPath: "model",
          value: next.model,
          mergeStrategy: "upsert"
        });
        codexModelUpdated = true;
      } catch (error) {
        deps.store.addEventLog({
          workspaceId: WORKSPACE_ID,
          source: "system",
          eventType: "codex.model_sync_failed",
          payloadJson: JSON.stringify({
            message: error instanceof Error ? error.message : "unknown error",
            requestedModel: next.model
          })
        });
        publishLogChanged(deps.eventBus, "system", "codex_model_sync_failed");
        return reply.code(503).send({ error: "codex_model_sync_failed" });
      }
    }

    if (next.webSearchMode !== current.webSearchMode) {
      try {
        await deps.codexControlClient.writeConfigValue({
          keyPath: "web_search",
          value: next.webSearchMode,
          mergeStrategy: "upsert"
        });
        codexWebSearchUpdated = true;
      } catch (error) {
        deps.store.addEventLog({
          workspaceId: WORKSPACE_ID,
          source: "system",
          eventType: "codex.web_search_sync_failed",
          payloadJson: JSON.stringify({
            message: error instanceof Error ? error.message : "unknown error",
            requestedWebSearchMode: next.webSearchMode
          })
        });
        publishLogChanged(deps.eventBus, "system", "codex_web_search_sync_failed");
        return reply.code(503).send({ error: "codex_web_search_sync_failed" });
      }
    }

    updateExistingProductConfig((config) => {
      config.backends.codex.model = next.model;
      config.security.webSearchMode = next.webSearchMode;
      config.security.cwdPolicy = next.cwdPolicy;
      return nexusConfigSchema.parse(config);
    });

    let settings;
    try {
      settings = deps.store.updateSettings({...next, approvalPolicy: deps.store.getSettings().approvalPolicy});
    } catch (error) {
      if (codexModelUpdated) {
        await rollbackConfigValue({
          codexControlClient: deps.codexControlClient,
          store: deps.store,
          eventBus: deps.eventBus,
          keyPath: "model",
          value: previousNativeModel
        });
      }
      if (codexWebSearchUpdated) {
        await rollbackConfigValue({
          codexControlClient: deps.codexControlClient,
          store: deps.store,
          eventBus: deps.eventBus,
          keyPath: "web_search",
          value: current.webSearchMode
        });
      }
      throw error;
    }

    deps.store.addEventLog({
      workspaceId: WORKSPACE_ID,
      source: "ui",
      eventType: "settings.updated",
      payloadJson: JSON.stringify(settings)
    });
    publishLogChanged(deps.eventBus, "ui", "settings_updated");
    return settings;
  });
}

async function rollbackConfigValue(input: {
  codexControlClient: CodexControlClient;
  store: SqliteStore;
  eventBus: EventBus;
  keyPath: string;
  value: unknown;
}): Promise<void> {
  try {
    await input.codexControlClient.writeConfigValue({
      keyPath: input.keyPath,
      value: input.value,
      mergeStrategy: "upsert"
    });
  } catch (rollbackError) {
    input.store.addEventLog({
      workspaceId: WORKSPACE_ID,
      source: "system",
      eventType: "settings.rollback_failed",
      payloadJson: JSON.stringify({
        keyPath: input.keyPath,
        message: rollbackError instanceof Error ? rollbackError.message : "unknown error"
      })
    });
    publishLogChanged(input.eventBus, "system", "settings_rollback_failed");
  }
}
