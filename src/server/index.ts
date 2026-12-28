import type { ResolveAutomationBackend } from "../backends/antigravity/policy.js";
import { loadNexusConfig } from "../config/product-config.js";
import { AntigravityClient } from "../backends/antigravity/client.js";
import { antigravityBrainDir } from "../backends/antigravity/transcript.js";
import { backfillAntigravityUsage } from "../backends/antigravity/usage-backfill.js";
import { PricingCatalogSync } from "../runtime/pricing-catalog-sync.js";
import path from "node:path";
import {execFile,execFileSync} from "node:child_process";
import {acquireRuntimeOwner} from "../storage/runtime-owner.js";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { APP_WORKSPACE_ID } from "../config/workspace.js";
import { startupOperation, startupOutcome } from "../runtime/restart-activity.js";

import type { FastifyRequest } from "fastify";
import {
  StdioAppServerClient,
  type QuestionRequestEvent
} from "../backends/appserver/client.js";
import { ApprovalManager } from "../approval/manager.js";
import { createCodexBackendAdapter } from "../backends/adapters/codex.js";
import { listAllBackendModels, uniqueCatalogDefault } from "../backends/model-catalog.js";
import { createClaudeBackendAdapter } from "../backends/adapters/claude.js";
import { createOpencodeBackendAdapter } from "../backends/adapters/opencode.js";
import { normalizeOpencodeLifecycle, opencodeModelWindow } from "../backends/adapters/opencode-events.js";
import { CompositeBackendClient } from "../backends/composite.js";
import type { BackendKind } from "../backends/port.js";
import type { BackendSessionStorePort } from "../backends/session-store-port.js";
import { ConversationEventProjector } from "../conversations/events.js";
import type { RuntimeConversationSender } from "../conversations/service.js";
import { parseDelimitedList } from "../config/env.js";
import { resolveOpencodeConfigPath } from "../config/paths.js";
import { assertRequiredSecrets } from "../config/secrets.js";
import { buildBackendEnvironment, localHostCliEnvironment, safeChildEnvironment } from "../config/child-env.js";
import { emptySharedMcpRegistry, readSharedMcpRegistry, type SharedMcpRegistry, type McpBackend } from "../context/shared-mcp.js";
import { readPublishedAntigravityAcpMcp } from "../context/antigravity-context.js";
import { NativeMcpLoginService } from "../context/native-mcp-login.js";
import { ensureMcpGatewayConfig } from "../context/mcp-gateway-config.js";
import { KeychainMcpOAuthVault } from "../context/mcp-gateway-vault.js";
import { McpGatewayOAuthService } from "../context/mcp-gateway-oauth.js";
import { HeartbeatRuntime } from "../runtime/heartbeat-runtime.js";
import { runLogRetentionSweep as runRetentionSweep } from "../runtime/log-retention.js";
import { DecisionModel } from "../runtime/decision-model.js";
import { CronRuntime } from "../runtime/cron-runtime.js";
import { resolveNexusContextHome } from "../context/shared-context-sync.js";
import { OpencodeClient } from "../backends/opencode/client.js";
import { ClaudeCliClient } from "../backends/claude/client.js";
import { CodexDeviceLoginService } from "../backends/codex/device-login.js";
import { ClaudeLoginService } from "../backends/claude/login.js";
import { SqliteStore } from "../storage/sqlite.js";
import { createBackendMonitoringRecorder, shouldPersistLifecycleEventToEventLog } from "./backend-monitoring-recorder.js";
import { loadStorageMigrations } from "../storage/migrations-loader.js";
import {
  parseJsonObject as parsePayloadRecord,
  pickString as pickPayloadString,
  pickNestedString as pickNestedPayloadString
} from "../core/payload.js";
import { createApp } from "./http/app.js";
import { ProviderManagement } from "./provider-management.js";
import { ProviderPermissions } from "./provider-permissions.js";
import { ProviderCli } from "./provider-cli.js";
import { registerBackendApprovalRequest } from "./approval-dispatch.js";
import { createCloudflareAccessAuth } from "./http/cloudflare-access.js";
import { APP_SERVER_DEVELOPER_INSTRUCTIONS } from "./developer-instructions.js";
import {
  ensureRuntimeDirectories,
  loadResolvedEnv,
  logStartupPaths,
  resolveRepoRoot
} from "./runtime-env-setup.js";
import { syncSharedContextOnStartup } from "../context/startup-sync.js";
import { isGoalContinuationQuestion, buildGoalContinuationQuestionAnswer, answerGoalContinuationQuestion } from "./goal-continuation-questions.js";
import { EventBus } from "../core/event-bus.js";
import { ROLLOUT_MISSING_HINT_RE, ThreadRecoveryManager } from "../execution/thread-recovery.js";
import { publishGatewayRuntime, withdrawGatewayRuntime } from "./gateway-runtime-file.js";
import { CloudHostLink } from "../runtime/cloud-host-link.js";
import { createUsageAlerts } from "../runtime/usage-alerts.js";

const SLOW_ROUTE_THRESHOLD_MS = 250;
const CHANNEL_STATUS_ROUTE_DEBUG_THRESHOLD_MS = 50;
const HEALTH_ROUTE_DEBUG_THRESHOLD_MS = 50;
const EVENT_LOOP_DELAY_WARN_THRESHOLD_MS = 200;
async function bootstrap(): Promise<void> {
    const repoRoot = resolveRepoRoot();
    const { envRaw, env, loadedConfig, secretResolver } = loadResolvedEnv();
    ensureRuntimeDirectories(env);
    logStartupPaths(repoRoot, env);

    assertRequiredSecrets(env);
    const runtimeOwner=acquireRuntimeOwner(env.SQLITE_PATH);
    const releaseCommand=(command:string,...args:string[])=>execFileSync(process.execPath,
      [path.join(repoRoot,"scripts/runtime-release.mjs"),command,env.NEXUS_HOME,repoRoot,...args],
      {encoding:"utf8",timeout:15000,stdio:["ignore","pipe","pipe"]}).trim();
    // Claim the exact release before opening the application database. A
    // failed startup leaves a durable fence rather than replaying mutations.
    const releaseStartup=JSON.parse(releaseCommand("begin-startup",String(process.pid),String(process.ppid))) as {operationId:string;remote:boolean}|null;
    const store = new SqliteStore(env.SQLITE_PATH, { busyTimeoutMs: env.SQLITE_BUSY_TIMEOUT_MS });
    const backendSessionStore: BackendSessionStorePort = store;
    const eventBus = new EventBus();
    const pricingCatalog = new PricingCatalogSync({ nexusHome: env.NEXUS_HOME });
    store.usageAnalytics.setPricingProvider(() => pricingCatalog.snapshot());
    const nexusContextHome = resolveNexusContextHome(env.NEXUS_CONTEXT_HOME);
    const migrationBundle = loadStorageMigrations({ repoRoot });
    if (APP_SERVER_DEVELOPER_INSTRUCTIONS.length === 0) {
      throw new Error("developer instructions are empty");
    }

    const migrationSnapshot=store.protectMigrations(migrationBundle.migrations,path.join(env.NEXUS_HOME,"data","migration-recovery"));
    const migrationResult = store.applyMigrations(migrationBundle.migrations);
    const cloudLink = new CloudHostLink(env.NEXUS_HOME, store.cloudOutbox, store.devices.getOrCreateServerId(), env.NEXUS_CLOUD_ORIGIN);
    console.info(
      JSON.stringify(
        {
          tag: "nexus.migrations",
          dir: migrationBundle.dir,
          applied: migrationResult.applied,
          skippedCount: migrationResult.skipped.length,
          recoverySnapshotCreated: migrationSnapshot!==null
        },
        null,
        0
      )
    );
    if (loadedConfig.config) {
      store.updateSettings({
        model: loadedConfig.config.backends.codex.model,
        approvalPolicy: loadedConfig.config.backends.codex.approvalPolicy,
        webSearchMode: loadedConfig.config.security.webSearchMode,
        cwdPolicy: loadedConfig.config.security.cwdPolicy,
      });
      const currentAutomation = store.getAutomationSettings();
      store.updateAutomationSettings({
        cronEnabled: loadedConfig.config.features.cron,
        cronTickSec: currentAutomation.cronTickSec,
      });
      const currentHeartbeat = store.getHeartbeatSettings();
      store.updateHeartbeatSettings({
        enabled: loadedConfig.config.features.heartbeat,
        intervalHour: currentHeartbeat.intervalHour,
        scheduleKind: currentHeartbeat.scheduleKind,
        ...(currentHeartbeat.dailyHour !== undefined ? { dailyHour: currentHeartbeat.dailyHour } : {}),
        ...(currentHeartbeat.dailyMinute !== undefined ? { dailyMinute: currentHeartbeat.dailyMinute } : {}),
        ...(currentHeartbeat.timeZone ? { timeZone: currentHeartbeat.timeZone } : {}),
        workspaceId: currentHeartbeat.workspaceId,
        conversationId: currentHeartbeat.conversationId,
        runOnStartup: currentHeartbeat.runOnStartup,
      });
    }
    ensureMcpGatewayConfig(env.NEXUS_HOME, env.GATEWAY_PORT);
    syncSharedContextOnStartup({ env, store, eventBus, repoRoot });
    const APP_PROCESS_STARTED_AT = new Date().toISOString();
    // A competing bootstrap that fails to bind must not recover a live owner's work.
    const recoverOwnership = () => {
      store.conversations.markStaleReservationsUncertain(APP_WORKSPACE_ID);
      store.conversations.markStaleQuestionRepliesUncertain(APP_WORKSPACE_ID);
      store.markInterruptedApprovalSubmissionsUncertain(APP_WORKSPACE_ID);
      const previousRestart = store.host.getRestartRuntimeState();
      const startupMaintenance = startupOperation(previousRestart,store.listEventLogsByTypes({
        eventTypes:["system.restart_scheduled"],workspaceId:APP_WORKSPACE_ID,limit:1
      })[0],store.host.update());
      const recoveredRestartState = store.host.recoverRestartRuntimeState({
        ownerPid: process.pid,
        ownerStartedAt: APP_PROCESS_STARTED_AT,
        failureReason: "startup ownership recovery"
      });
      if (recoveredRestartState) {
        store.addEventLog({
          workspaceId: "default",
          source: "system",
          eventType: "system.restart_runtime_recovered",
          payloadJson: JSON.stringify({...recoveredRestartState,...(startupMaintenance?{
            requestId:startupMaintenance.requestId,operationKind:startupMaintenance.operationKind
          }:{})})
        });
        eventBus.publish({ type: "logs_changed", payload: { source: "system", action: "system_restart_runtime_recovered" } });
      }
      return startupMaintenance;
    };
    const automationSettings = store.getAutomationSettings();
    const HEARTBEAT_SETTINGS_FACTORY_DEFAULT = {
      enabled: false,
      intervalHour: 1,
      scheduleKind: "interval",
      workspaceId: "default",
      conversationId: "heartbeat-main",
      runOnStartup: false
    } as const;
    const isSameHeartbeatRuntimeSettings = (
      a: {
        enabled: boolean;
        intervalHour: number;
        scheduleKind: "interval" | "daily";
        dailyHour?: number;
        dailyMinute?: number;
        timeZone?: string;
        workspaceId: string;
        conversationId: string;
        runOnStartup: boolean;
      },
      b: {
        enabled: boolean;
        intervalHour: number;
        scheduleKind: "interval" | "daily";
        dailyHour?: number;
        dailyMinute?: number;
        timeZone?: string;
        workspaceId: string;
        conversationId: string;
        runOnStartup: boolean;
      }
    ): boolean =>
      a.enabled === b.enabled &&
      a.intervalHour === b.intervalHour &&
      a.scheduleKind === b.scheduleKind &&
      a.dailyHour === b.dailyHour &&
      a.dailyMinute === b.dailyMinute &&
      a.timeZone === b.timeZone &&
      a.workspaceId === b.workspaceId &&
      a.conversationId === b.conversationId &&
      a.runOnStartup === b.runOnStartup;

    let heartbeatSettings = store.getHeartbeatSettings();
    const heartbeatFromEnv = {
      enabled: env.HEARTBEAT_ENABLED,
      intervalHour: env.HEARTBEAT_INTERVAL_HOUR,
      scheduleKind: "interval" as const,
      workspaceId: env.HEARTBEAT_WORKSPACE_ID,
      conversationId: env.HEARTBEAT_CONVERSATION_ID,
      runOnStartup: env.HEARTBEAT_RUN_ON_STARTUP
    };
    if (
      isSameHeartbeatRuntimeSettings(heartbeatSettings, HEARTBEAT_SETTINGS_FACTORY_DEFAULT) &&
      !isSameHeartbeatRuntimeSettings(heartbeatSettings, heartbeatFromEnv)
    ) {
      const previous = heartbeatSettings;
      heartbeatSettings = store.updateHeartbeatSettings(heartbeatFromEnv);
      store.addEventLog({
        workspaceId: "default",
        source: "system",
        eventType: "heartbeat.settings_bootstrapped_from_env",
        payloadJson: JSON.stringify({
          previous: {
            enabled: previous.enabled,
            intervalHour: previous.intervalHour,
            scheduleKind: previous.scheduleKind,
            ...(previous.dailyHour !== undefined ? { dailyHour: previous.dailyHour } : {}),
            ...(previous.dailyMinute !== undefined ? { dailyMinute: previous.dailyMinute } : {}),
            ...(previous.timeZone ? { timeZone: previous.timeZone } : {}),
            workspaceId: previous.workspaceId,
            conversationId: previous.conversationId,
            runOnStartup: previous.runOnStartup
          },
          next: heartbeatFromEnv
        })
      });
      eventBus.publish({ type: "logs_changed", payload: { source: "system", action: "heartbeat_settings_bootstrapped_from_env" } });
    }

    const approvalManager = new ApprovalManager(store);
    const workspaceDir = path.resolve(env.CODEX_WORKSPACE_PATH);
    const conversationProjector = new ConversationEventProjector(
      store, APP_WORKSPACE_ID, workspaceDir,
      () => eventBus.publish({type:"sessions_changed",payload:{provider:"ui"}})
    );
    conversationProjector.recoverPending();
    const compactionState = new Map<string, boolean>();

    function projectConversationEvent(input: { source: BackendKind; method: string; payloadJson: string }): void {
      try {
        conversationProjector.onBackendEvent({backend: input.source, method: input.method, payloadJson: input.payloadJson});
      } catch (error) {
        store.addEventLog({
          workspaceId: APP_WORKSPACE_ID,
          source: "system",
          eventType: "conversation.projection_failed",
          payloadJson: JSON.stringify({backend: input.source, method: input.method,
            message: error instanceof Error ? error.message : "unknown error"})
        });
      }
    }

    function recordCompactionState(input: {
      backendKind: BackendKind;
      workspaceId?: string | null | undefined;
      conversationId?: string | null | undefined;
      threadId?: string | null | undefined;
      phase: "started" | "completed" | "failed";
      sourceEventType: string;
    }): void {
      const threadId = input.threadId?.trim();
      if (!threadId) return;
      const workspaceId = input.workspaceId?.trim() || APP_WORKSPACE_ID;
      const key = `${input.backendKind}:${workspaceId}:${threadId}`;
      const started = input.phase === "started";
      if (compactionState.has(key) === started) return;
      if (started) compactionState.set(key, true);
      else compactionState.delete(key);

      const resolved = input.conversationId?.trim()
        ? { workspaceId, conversationId: input.conversationId.trim() }
        : resolveConversationInfoForBackendThread({
            backendKind: input.backendKind, threadId, workspaceIdHint: workspaceId
          });
      const eventType = `backend.${input.backendKind}.compaction_${input.phase}`;
      store.addEventLog({
        workspaceId: resolved.workspaceId ?? workspaceId,
        source: "system",
        eventType,
        payloadJson: JSON.stringify({
          backendKind: input.backendKind,
          threadId,
          workspaceId: resolved.workspaceId ?? workspaceId,
          conversationId: resolved.conversationId ?? input.conversationId ?? null,
          sourceEventType: input.sourceEventType
        })
      });
      eventBus.publish({ type: "logs_changed", payload: { source: "system", action: eventType.replace(/\./g, "_") } });
    }
    const codexBackendEnabled = loadedConfig.config?.backends.codex.enabled ?? true;
    const codexDeviceLogin = new CodexDeviceLoginService({
      command: env.CODEX_COMMAND,
      cwd: workspaceDir,
      codexHome: env.CODEX_HOME,
      env: safeChildEnvironment(envRaw)
    });
    const hostCliEnv=localHostCliEnvironment({nexusHome:env.NEXUS_HOME,contextHome:nexusContextHome,
      repoRoot,workspaceDir,gatewayPort:env.GATEWAY_PORT,source:envRaw});
    const appServerEnv: NodeJS.ProcessEnv = { ...envRaw,...hostCliEnv };
    appServerEnv.CODEX_HOME = path.resolve(env.CODEX_HOME);
    appServerEnv.OPENCODE_HOME = path.resolve(env.OPENCODE_HOME);
    appServerEnv.CLAUDE_HOME = path.resolve(env.CLAUDE_HOME);
    appServerEnv.OPENCODE_CONFIG = resolveOpencodeConfigPath(env.OPENCODE_HOME);
    appServerEnv.OPENCODE_CONFIG_DIR = path.resolve(env.OPENCODE_HOME);

    let mcpRegistry: SharedMcpRegistry = emptySharedMcpRegistry();
    try {
      mcpRegistry = readSharedMcpRegistry(path.join(env.NEXUS_CONTEXT_HOME, "user"));
    } catch {
      console.warn(JSON.stringify({ tag: "nexus.mcp_registry_invalid" }));
    }
    const backendEnvironment = (backend: McpBackend) => buildBackendEnvironment({
      backend, source: appServerEnv, registry: loadedConfig.config?.backends[backend]?.enabled === false ? emptySharedMcpRegistry() : mcpRegistry, resolver: secretResolver,
      nexusHome: env.NEXUS_HOME,
      onUnavailable: (name, status) => console.warn(JSON.stringify({ tag: "nexus.mcp_secret", backend, name, status }))
    });
    const codexEnv = backendEnvironment("codex");
    const claudeEnv = backendEnvironment("claude");
    const opencodeEnv = backendEnvironment("opencode");
    const antigravityEnv = backendEnvironment("antigravity");
    const claudeBackendEnabled = loadedConfig.config?.backends.claude.enabled ?? true;
    // Same env as ClaudeCliClient so login writes the credentials that Claude turns read.
    const claudeLogin = new ClaudeLoginService({
      command: env.CLAUDE_COMMAND,
      cwd: workspaceDir,
      claudeHome: env.CLAUDE_HOME,
      env: claudeEnv
    });

    function detectCodexCompactionTransition(input: {
      method: string;
      payloadJson: string;
    }): { threadId?: string | null; phase: "started" | "completed" | "failed" } | null {
      const payload = parsePayloadRecord(input.payloadJson);
      const threadId = pickPayloadString(payload, ["threadId", "thread_id"]);
      const itemType = pickNestedPayloadString(payload, "item", ["type"]);
      const turnStatus = pickNestedPayloadString(payload, "turn", ["status"]);
      if (input.method === "item/started" && itemType === "contextCompaction") {
        return { threadId, phase: "started" };
      }
      if (input.method === "thread/compacted" ||
          (input.method === "item/completed" && itemType === "contextCompaction")) {
        return { threadId, phase: "completed" };
      }
      if ((input.method === "item/failed" && itemType === "contextCompaction") ||
          input.method === "codex/event/turn_aborted" || input.method === "turn/failed" ||
          (input.method === "turn/completed" && ["failed", "interrupted", "cancelled"].includes(turnStatus ?? ""))) {
        return { threadId, phase: "failed" };
      }
      return null;
    }

    function resolveConversationInfoForBackendThread(input: {
      backendKind: BackendKind;
      threadId?: string | null;
      workspaceIdHint?: string | null;
    }): { conversationId?: string; workspaceId?: string } {
      const threadId = input.threadId?.trim();
      if (!threadId) {
        return {};
      }
      const workspaceHint = input.workspaceIdHint?.trim();
      const exactMatches = workspaceHint
        ? backendSessionStore.listBackendSessionsBySessionId({
            workspaceId: workspaceHint,
            backendKind: input.backendKind,
            backendSessionId: threadId
          })
        : [];
      if (exactMatches[0]) {
        return { conversationId: exactMatches[0].conversationId, workspaceId: exactMatches[0].workspaceId };
      }
      const allMatches = backendSessionStore.listBackendSessionsBySessionId({
        backendKind: input.backendKind, backendSessionId: threadId
      });
      const first = allMatches[0];
      if (first) {
        return {
          conversationId: first.conversationId,
          workspaceId: first.workspaceId
        };
      }
      return {};
    }

    const {
      persistCodexMonitoringRawEvent,
      persistOpencodeMonitoringRawEvent,
      persistOpencodeMonitoringStreamEvent,
      persistClaudeMonitoringRawEvent,
      persistClaudeMonitoringStreamEvent,
      persistAntigravityEvent
    } = createBackendMonitoringRecorder({
      store,
      workspaceId: APP_WORKSPACE_ID,
      resolveConversationInfoForBackendThread
    });
    let threadRecoveryManager: ThreadRecoveryManager | null = null;

    const handleQuestionRequest = (event: QuestionRequestEvent): void => {
      const logQuestionEvent = (eventType: string, action: string, payload: Record<string, unknown>): void => {
        try {
          store.addEventLog({workspaceId: event.workspaceId, source: "system", eventType,
            payloadJson: JSON.stringify({requestId: event.requestId, ...payload})});
          eventBus.publish({type: "logs_changed", payload: {source: "system", action}});
        } catch (error) {
          console.warn("question event log failed", {eventType,
            message: error instanceof Error ? error.message : "unknown error"});
        }
      };
      conversationProjector.onQuestionRequested({
        workspaceId: event.workspaceId, requestId: event.requestId, backendKind: event.backendKind ?? "opencode",
        threadId: event.threadId, prompts: event.prompts
      });
      const matches = backendSessionStore.listBackendSessionsBySessionId({
        workspaceId: event.workspaceId,
        backendKind: event.backendKind ?? "opencode",
        backendSessionId: event.threadId
      });
      const conversationId = matches.length === 1 ? matches[0]?.conversationId : undefined;
      const currentGoal = conversationId ? store.getCurrentNexusGoal({
        workspaceId: event.workspaceId,
        conversationId
      }) : null;
      const goalCanAutoContinue =
        currentGoal && (currentGoal.status === "active" || currentGoal.status === "waiting") && isGoalContinuationQuestion(event);
      const autoAnswer = goalCanAutoContinue ? buildGoalContinuationQuestionAnswer(event) : null;
      if (conversationId && currentGoal && autoAnswer) {
        const goalId = currentGoal.id;
        void answerGoalContinuationQuestion({
          progress: store.conversations,
          workspaceId: event.workspaceId,
          conversationId,
          requestId: event.requestId, answers: autoAnswer,
          reply: () => appServerClient.replyQuestion({
            backend: event.backendKind ?? "opencode",
            requestId: event.requestId, answers: autoAnswer
          })
        })
          .then((answered) => {
            if (!answered) return;
            logQuestionEvent("question.goal_auto_answered", "question_goal_auto_answered", {
              threadId: event.threadId,
              conversationId,
              goalId
            });
            eventBus.publish({type: "approvals_changed", payload: {action: "resolved"}});
          })
          .catch((error) => {
            logQuestionEvent("question.goal_auto_answer_failed", "question_goal_auto_answer_failed", {
              threadId: event.threadId,
              conversationId,
              goalId,
              message: error instanceof Error ? error.message : "unknown error"
            });
            eventBus.publish({ type: "approvals_changed", payload: { action: "pending" } });
          });
        return;
      }
      logQuestionEvent("question.pending", "question_pending", {threadId: event.threadId});
      eventBus.publish({ type: "approvals_changed", payload: { action: "pending" } });

    };

    const codexAppServerClient = new StdioAppServerClient({
      command: env.CODEX_COMMAND,
      args: env.CODEX_APP_SERVER_ARGS.split(/\s+/).filter((v) => v.length > 0),
      cwd: workspaceDir,
      env: codexEnv,
      resolveDefaultModel: async ():Promise<string> => {
        const configured=store.getSettings().model.trim();
        if(configured)return configured;
        const catalog=await listAllBackendModels(codexAppServerClient,"codex").catch(()=>{
          throw new Error("backend_models_unavailable");
        });
        const selected=uniqueCatalogDefault(catalog.data);
        if(!selected)throw new Error("backend_default_model_unverified");
        return selected.model;
      },
      threadStartDeveloperInstructions: APP_SERVER_DEVELOPER_INSTRUCTIONS,
      resolveThreadId: ({ workspaceId, conversationId }) => {
        return (
          backendSessionStore.getBackendSession({ workspaceId, conversationId, backendKind: "codex" })?.backendSessionId ?? null
        );
      },
      rememberThreadBinding: ({ workspaceId, conversationId, threadId }) => {
        backendSessionStore.upsertBackendSession({
          workspaceId,
          conversationId,
          backendKind: "codex",
          backendSessionId: threadId
        });
      },
      forgetThreadBinding: ({ workspaceId, conversationId }) => {
        backendSessionStore.deleteBackendSession({ workspaceId, conversationId, backendKind: "codex" });
      },
      onQuestionRequest: handleQuestionRequest,
      onStderrLine: (line) => {
        const match = line.match(ROLLOUT_MISSING_HINT_RE);
        if (!match) {
          return;
        }
        const threadId = (match[2] ?? "").trim();
        if (!threadId) {
          return;
        }
        threadRecoveryManager?.noteRolloutMissingHint({threadId});
      },
      onConversationRebound: (event) => {
        store.addEventLog({
          workspaceId: event.workspaceId,
          source: "system",
          eventType: "codex.conversation_thread_rebound",
          payloadJson: JSON.stringify(event)
        });
        eventBus.publish({ type: "logs_changed", payload: { source: "system", action: "codex_conversation_thread_rebound" } });
      },
      onApprovalRequest: (event) => {
        void registerBackendApprovalRequest({
          event,
          store,
          approvalManager,
          eventBus,
          suppressResendAfterDecline: true
        }).catch((error) => {
          store.addEventLog({
            workspaceId: event.workspaceId,
            source: "system",
            eventType: "approval.dispatch_failed",
            payloadJson: JSON.stringify({
              requestKey: event.requestKey,
              threadId: event.threadId,
              turnId: event.turnId,
              message: error instanceof Error ? error.message : "unknown error"
            })
          });
          eventBus.publish({ type: "logs_changed", payload: { source: "system", action: "approval_dispatch_failed" } });
        });
      },
      onStreamEvent: (event) => {
        persistCodexMonitoringRawEvent(event);
        const compaction = detectCodexCompactionTransition({
          method: event.method,
          payloadJson: event.payloadJson
        });
        if (compaction) {
          recordCompactionState({
            backendKind: "codex",
            threadId: compaction.threadId,
            phase: compaction.phase,
            sourceEventType: event.method
          });
        }
        projectConversationEvent({ source: "codex", method: event.method, payloadJson: event.payloadJson });
      },
      onProcessExit: (event) => {
        store.addEventLog({
          workspaceId: "default",
          source: "system",
          eventType: "app_server.exited",
          payloadJson: JSON.stringify(event)
        });
        eventBus.publish({ type: "logs_changed", payload: { source: "system", action: "app_server_exited" } });
      }
    });

    const codexClient = createCodexBackendAdapter(codexAppServerClient);
    const codexControlClient = codexAppServerClient;

    const opencodeRawClient = new OpencodeClient({
        command: env.OPENCODE_COMMAND,
        args: env.OPENCODE_SERVE_ARGS.split(/\s+/).filter((value) => value.length > 0),
        cwd: workspaceDir,
        env: opencodeEnv,
        resolveSessionBinding: ({ workspaceId, conversationId }) => {
          const binding = backendSessionStore.getBackendSession({ workspaceId, conversationId, backendKind: "opencode" });
          return binding
            ? { threadId: binding.backendSessionId, directory: binding.backendSessionDirectory ?? null }
            : null;
        },
        resolveSessionDirectory: ({ workspaceId, threadId }) =>
          backendSessionStore.listBackendSessionsBySessionId({
            workspaceId,
            backendKind: "opencode",
            backendSessionId: threadId
          })[0]?.backendSessionDirectory ?? null,
        listSessionDirectories: ({ workspaceId }) =>
          backendSessionStore
            .listBackendSessions({ workspaceId, limit: 100_000 })
            .filter((entry) => entry.backendKind === "opencode" && typeof entry.backendSessionDirectory === "string" && entry.backendSessionDirectory.trim().length > 0)
            .map((entry) => entry.backendSessionDirectory as string),
        rememberSessionBinding: ({ workspaceId, conversationId, threadId, directory }) => {
          backendSessionStore.upsertBackendSession({
            workspaceId,
            conversationId,
            backendKind: "opencode",
            backendSessionId: threadId,
            backendSessionDirectory: directory ?? null
          });
        },
        forgetSessionBinding: ({ workspaceId, conversationId }) => {
          backendSessionStore.deleteBackendSession({ workspaceId, conversationId, backendKind: "opencode" });
        },
        onApprovalRequest: (event) => {
          void registerBackendApprovalRequest({
            event,
            store,
            approvalManager,
            eventBus
          }).catch((error) => {
            store.addEventLog({
              workspaceId: event.workspaceId,
              source: "system",
              eventType: "approval.dispatch_failed",
              payloadJson: JSON.stringify({
                requestKey: event.requestKey,
                threadId: event.threadId,
                turnId: event.turnId,
                message: error instanceof Error ? error.message : "unknown error"
              })
            });
            eventBus.publish({ type: "logs_changed", payload: { source: "system", action: "approval_dispatch_failed" } });
          });
        },
        onQuestionRequest: handleQuestionRequest,
        onInteractionReceipt: receipt => {
          if(conversationProjector.onInteractionReceipt(receipt)&&receipt.kind==="approval"){
            eventBus.publish({type:"approvals_changed",payload:{action:receipt.decision==="accept"?"accepted":"declined"}});
            eventBus.publish({type:"logs_changed",payload:{source:"system",action:"approval_native_receipt"}});
          }
        },
        onLifecycleEvent: (event) => {
          if (shouldPersistLifecycleEventToEventLog(event.eventType)) {
            store.addEventLog({
              workspaceId: "default",
              source: "system",
              eventType: event.eventType,
              payloadJson: event.payloadJson
            });
          }
          persistOpencodeMonitoringRawEvent(event);
          const signals = normalizeOpencodeLifecycle(event, APP_WORKSPACE_ID);
          if (signals.modelStep) {
            const step = store.listOpencodeBackendEvents({...signals.modelStep, limit: 1})[0];
            if (step) {
              void opencodeModelWindow(signals.modelStep, step, model => opencodeRawClient.getModelContextWindow(model))
                .then(measurement => {
                  if (!measurement) return;
                  persistOpencodeMonitoringRawEvent(measurement);
                  projectConversationEvent({source:"opencode",method:measurement.eventType,payloadJson:measurement.payloadJson});
                }).catch(() => { /* Missing telemetry is not a turn failure. */ });
            }
          }
          if (signals.project) {
            projectConversationEvent({ source: "opencode", method: event.eventType, payloadJson: event.payloadJson });
          }
          if (signals.compaction) {
            recordCompactionState({backendKind:"opencode", ...signals.compaction, sourceEventType:event.eventType});
          }
          if (signals.questionChanged) {
            eventBus.publish({type:"approvals_changed", payload:{action:"pending"}});
          }
          if (shouldPersistLifecycleEventToEventLog(event.eventType)) {
            eventBus.publish({ type: "logs_changed", payload: { source: "system", action: event.eventType.replace(/\./g, "_") } });
          }
        },
        onStreamEvent: (event) => {
          persistOpencodeMonitoringStreamEvent(event);
          projectConversationEvent({ source: "opencode", method: event.method, payloadJson: event.payloadJson });
        },
        onProcessExit: (event) => {
          store.addEventLog({
            workspaceId: "default",
            source: "system",
            eventType: "opencode.exited",
            payloadJson: JSON.stringify(event)
          });
          eventBus.publish({ type: "logs_changed", payload: { source: "system", action: "opencode_exited" } });
        }
      });
    const opencodeClient = createOpencodeBackendAdapter(opencodeRawClient);

    const claudeCliClient = new ClaudeCliClient({
        command: env.CLAUDE_COMMAND,
        cwd: workspaceDir,
        env: claudeEnv,
        defaultModel: () => loadNexusConfig({ nexusHome: env.NEXUS_HOME }).config?.backends.claude.model || env.CLAUDE_MODEL_PRIMARY,
        allowedTools: parseDelimitedList(env.CLAUDE_ALLOWED_TOOLS),
        additionalDirectories: parseDelimitedList(env.CLAUDE_ADDITIONAL_DIRECTORIES),
        ...(env.CLAUDE_PERMISSION_MODE.trim() ? { permissionMode: env.CLAUDE_PERMISSION_MODE.trim() } : {}),
        ...(env.CLAUDE_APPEND_SYSTEM_PROMPT.trim() ? { appendSystemPrompt: env.CLAUDE_APPEND_SYSTEM_PROMPT.trim() } : {}),
        skipPermissions: env.CLAUDE_SKIP_PERMISSIONS,
        onApprovalRequest: (event) => {
          void registerBackendApprovalRequest({ event, store, approvalManager, eventBus }).catch((error) => {
            // An approval nobody can see cannot be answered: refuse it instead of hanging the turn.
            store.addEventLog({ workspaceId: event.workspaceId, source: "system", eventType: "approval.dispatch_failed",
              payloadJson: JSON.stringify({ requestKey: event.requestKey, message: error instanceof Error ? error.message : "unknown error" }) });
            void claudeCliClient.submitApproval({ requestKey: event.requestKey, decision: "decline" }).catch(() => {});
          });
        },
        onApprovalClosed: (requestKey) => {
          if (approvalManager.orphan(requestKey)) eventBus.publish({ type: "approvals_changed", payload: { action: "orphaned" } });
        },
        resolveSessionBinding: ({ workspaceId, conversationId }) =>
          backendSessionStore.getBackendSession({ workspaceId, conversationId, backendKind: "claude" })?.backendSessionId ?? null,
        resolveSessionDirectory: ({ workspaceId, threadId }) =>
          backendSessionStore.listBackendSessionsBySessionId({ ...(workspaceId ? { workspaceId } : {}), backendKind: "claude", backendSessionId: threadId })[0]?.backendSessionDirectory ?? null,
        rememberSessionBinding: ({ workspaceId, conversationId, threadId, directory }) => {
          backendSessionStore.upsertBackendSession({
            workspaceId,
            conversationId,
            backendKind: "claude",
            backendSessionId: threadId,
            ...(directory ? { backendSessionDirectory: directory } : {})
          });
        },
        forgetSessionBinding: ({ workspaceId, conversationId }) => {
          backendSessionStore.deleteBackendSession({ workspaceId, conversationId, backendKind: "claude" });
        },
        onLifecycleEvent: (event) => {
          store.addEventLog({
            workspaceId: "default",
            source: "system",
            eventType: event.eventType,
            payloadJson: event.payloadJson
          });
          persistClaudeMonitoringRawEvent(event);
          if (/^backend\.claude\.(?:turn_(?:started|completed|failed|interrupted)|assistant_usage|model_windows|usage|work_item|compaction_(?:started|completed|failed))$/.test(event.eventType)) {
            projectConversationEvent({ source: "claude", method: event.eventType, payloadJson: event.payloadJson });
          }
          eventBus.publish({ type: "logs_changed", payload: { source: "system", action: event.eventType.replace(/\./g, "_") } });
        },
        onStreamEvent: (event) => {
          persistClaudeMonitoringStreamEvent(event);
          projectConversationEvent({ source: "claude", method: event.method, payloadJson: event.payloadJson });
        },
        onProcessExit: (event) => {
          store.addEventLog({
            workspaceId: "default",
            source: "system",
            eventType: "claude.exited",
            payloadJson: JSON.stringify(event)
          });
          eventBus.publish({ type: "logs_changed", payload: { source: "system", action: "claude_exited" } });
        },
        onStderrLine: (line) => {
          store.addEventLog({
            workspaceId: "default",
            source: "system",
            eventType: "backend.claude.stderr",
            payloadJson: JSON.stringify({ line })
          });
        }
      });
    const claudeClient = createClaudeBackendAdapter(claudeCliClient);
    if (claudeBackendEnabled) {
      // Warm the model catalog to avoid first-request latency.
      claudeCliClient.warmModels();
    }

    if (env.AGENT_BACKEND === "antigravity" && !env.ANTIGRAVITY_ENABLED) {
      throw new Error("Antigravity must be enabled before it can be the default backend");
    }
    const antigravityPolicy = {
      approvalPolicy: env.ANTIGRAVITY_APPROVAL_POLICY ?? (loadedConfig.config ? "unconfigured" :
        envRaw.CODEX_APPROVAL_POLICY !== undefined ? env.CODEX_APPROVAL_POLICY : store.getSettings().approvalPolicy),
      terminalSandbox: env.ANTIGRAVITY_TERMINAL_SANDBOX ?? (!loadedConfig.config && env.CODEX_SANDBOX_MODE === "danger-full-access" ? false : undefined)
    };
    const antigravityClient = env.ANTIGRAVITY_ENABLED ? new AntigravityClient({
      command: env.ANTIGRAVITY_COMMAND,
      cwd: workspaceDir,
      env: antigravityEnv,
      hookScopeHome: env.NEXUS_HOME,
      settings: () => antigravityPolicy,
      sharedMcpServers: () => readPublishedAntigravityAcpMcp(path.join(nexusContextHome, "user"), env.NEXUS_HOME),
      sessions: backendSessionStore,
      onEvent: (event) => {
        try {
          persistAntigravityEvent(event);
          if (event.method === "turn/started") {
            const { workspaceId, conversationId, threadId, turnId, model, reasoningEffort } = JSON.parse(event.payloadJson);
            store.upsertMonitoringTurnDimension({
              workspaceId, conversationId, threadId, turnId, backend: "antigravity", model, reasoningEffort
            });
          }
        } catch {
          console.warn(JSON.stringify({ tag: "nexus.antigravity_event_store_failed", method: event.method }));
        }
        projectConversationEvent({ source: "antigravity", ...event });
      },
      onApprovalRequest: async (event) => {
        const result = await registerBackendApprovalRequest({ event, store, approvalManager, eventBus });
        if (result !== "pending") throw new Error("Antigravity approval could not be registered");
      },
      onApprovalClosed: (requestKey) => {
        if (approvalManager.orphan(requestKey)) eventBus.publish({ type: "approvals_changed", payload: { action: "orphaned" } });
      }
    }) : undefined;

    const appServerClient = new CompositeBackendClient({
      defaultBackend: env.AGENT_BACKEND,
      backendSessionStore,
      resolveConversationBackend: ({workspaceId,conversationId}) =>
        store.conversations.getAiOverride(workspaceId,conversationId).backendKind,
      resolveApprovalBackend: ({ requestKey }) => {
        const pending = store.getApprovalByRequestKey(requestKey);
        if (!pending) {
          return "codex";
        }
        return pending.backendKind;
      },
      backends: {
        ...(codexBackendEnabled ? { codex: codexClient } : {}),
        ...((loadedConfig.config?.backends.opencode.enabled ?? true) ? { opencode: opencodeClient } : {}),
        ...((loadedConfig.config?.backends.claude.enabled ?? true) ? { claude: claudeClient } : {}),
        ...(antigravityClient ? { antigravity: antigravityClient } : {})
      }
    });

    threadRecoveryManager = new ThreadRecoveryManager({
      workspaceId: APP_WORKSPACE_ID,
      store,
      eventBus,
      appServerClient
    });

    const STARTUP_KICK_MIN_INTERVAL_MS = 5 * 60 * 1000;

    function formatJstTimestamp(date: Date): string {
      const formatter = new Intl.DateTimeFormat("ja-JP", {
        timeZone: "Asia/Tokyo",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false
      });
      return `${formatter.format(date)} JST`;
    }

    function parseSqliteUtcTimestampMs(value: string): number | null {
      const normalized = value.trim().replace(" ", "T");
      if (!normalized) {
        return null;
      }
      const withZone = normalized.endsWith("Z") ? normalized : `${normalized}Z`;
      const ms = Date.parse(withZone);
      return Number.isFinite(ms) ? ms : null;
    }

    const resumePersistedConversationsOnStartup = async (): Promise<void> => {
      const targets = store.listConversationThreads({ workspaceId: APP_WORKSPACE_ID, limit: 100_000 });

      // Lazy-resume strategy:
      // - Do not call thread/resume for every persisted conversation during startup.
      // - Avoid touching stale Codex threads at boot; recover only on real inbound traffic.
      // - Keep startup deterministic and reduce rollout-path churn.
      store.addEventLog({
        workspaceId: APP_WORKSPACE_ID,
        source: "system",
        eventType: "codex.startup_resume_completed",
        payloadJson: JSON.stringify({
          targetCount: targets.length,
          resumedCount: 0,
          prunedCount: 0,
          failedCount: 0,
          lazyResume: true,
          note: "startup thread resume deferred; recover on inbound send"
        })
      });
      eventBus.publish({ type: "logs_changed", payload: { source: "system", action: "codex_startup_resume_completed" } });
    };

    let registeredConversationSender: RuntimeConversationSender | null = null;
    const sendRuntimeConversationMessage: RuntimeConversationSender = (input) => {
      const sender = registeredConversationSender;
      if (!sender) throw new Error("conversation_service_not_ready");
      return sender(input);
    };

    const sendStartupKickIfConfigured = async (): Promise<void> => {
      const conversationId = env.STARTUP_KICK_CONVERSATION_ID.trim();
      if (conversationId.length === 0) {
        return;
      }

      const workspaceId = env.STARTUP_KICK_WORKSPACE_ID.trim() || APP_WORKSPACE_ID;
      const latestKick = store
        .listEventLogs({ limit: 200, eventType: "codex.startup_kick_sent" })
        .find((entry) => {
          if (entry.workspaceId !== workspaceId) {
            return false;
          }
          try {
            const parsed = JSON.parse(entry.payloadJson) as { conversationId?: unknown };
            return typeof parsed.conversationId === "string" && parsed.conversationId === conversationId;
          } catch {
            return false;
          }
        });
      const latestKickMs = latestKick ? parseSqliteUtcTimestampMs(latestKick.createdAt) : null;
      if (latestKickMs !== null) {
        const elapsedMs = Date.now() - latestKickMs;
        if (elapsedMs >= 0 && elapsedMs < STARTUP_KICK_MIN_INTERVAL_MS) {
          store.addEventLog({
            workspaceId,
            source: "system",
            eventType: "codex.startup_kick_suppressed",
            payloadJson: JSON.stringify({
              conversationId,
              reason: "recent_kick",
              elapsedMs,
              minIntervalMs: STARTUP_KICK_MIN_INTERVAL_MS
            })
          });
          eventBus.publish({ type: "logs_changed", payload: { source: "system", action: "codex_startup_kick_suppressed" } });
          return;
        }
      }

      const message = `Started (${formatJstTimestamp(new Date())})`;

      try {
        const sent = await sendRuntimeConversationMessage({
          workspaceId,conversationId,message,origin:"system",requireStart:true,
          inputKey:`startup:${APP_PROCESS_STARTED_AT}`
        });
        store.addEventLog({
          workspaceId,
          source: "system",
          eventType: "codex.startup_kick_sent",
          payloadJson: JSON.stringify({
            conversationId,
            threadId: sent.threadId,
            turnId: sent.turnId,
            message
          })
        });
        eventBus.publish({ type: "logs_changed", payload: { source: "system", action: "codex_startup_kick_sent" } });
      } catch (error) {
        store.addEventLog({
          workspaceId,
          source: "system",
          eventType: "codex.startup_kick_failed",
          payloadJson: JSON.stringify({
            conversationId,
            message,
            reason: error instanceof Error ? error.message : "unknown error"
          })
        });
        eventBus.publish({ type: "logs_changed", payload: { source: "system", action: "codex_startup_kick_failed" } });
      }
    };

    let automationBackendResolver: ResolveAutomationBackend | undefined;
    const resolveAutomationBackend: ResolveAutomationBackend = (input) =>
      automationBackendResolver?.(input) ?? appServerClient.resolveBackendKind(input);
    const heartbeatRuntime = new HeartbeatRuntime({
      enabled: heartbeatSettings.enabled,
      intervalSec: heartbeatSettings.intervalHour * 3600,
      scheduleKind: heartbeatSettings.scheduleKind,
      ...(heartbeatSettings.dailyHour !== undefined ? { dailyHour: heartbeatSettings.dailyHour } : {}),
      ...(heartbeatSettings.dailyMinute !== undefined ? { dailyMinute: heartbeatSettings.dailyMinute } : {}),
      ...(heartbeatSettings.timeZone ? { timeZone: heartbeatSettings.timeZone } : {}),
      workspaceId: heartbeatSettings.workspaceId,
      conversationId: heartbeatSettings.conversationId,
      heartbeatPlanPath: path.join(env.NEXUS_HOME, "HEARTBEAT.md"),
      runOnStartup: heartbeatSettings.runOnStartup,
      appServerClient,
      sendConversationMessage: sendRuntimeConversationMessage,
      store,
      eventBus
    });
    const cronRuntime = new CronRuntime({
      enabled: automationSettings.cronEnabled,
      workspaceId: "default",
      repoRoot,
      appServerClient,
      resolveAutomationBackend,
      sendConversationMessage: sendRuntimeConversationMessage,
      store,
      eventBus,
      probeEnvironment:hostCliEnv,
      decisionModel: new DecisionModel(env.NEXUS_HOME),
      tickMs: automationSettings.cronTickSec * 1000
    });
    const cloudflareAccessAuth = createCloudflareAccessAuth(env);

    const providerCommands={codex:env.CODEX_COMMAND,claude:env.CLAUDE_COMMAND,antigravity:env.ANTIGRAVITY_COMMAND,opencode:env.OPENCODE_COMMAND};
    const providerCli=new ProviderCli({commands:providerCommands,config:loadedConfig,nexusHome:env.NEXUS_HOME,codexHome:env.CODEX_HOME,claudeHome:env.CLAUDE_HOME,opencodeHome:env.OPENCODE_HOME,sourceEnv:appServerEnv});
    const providerManagement = new ProviderManagement({
      permissions:new ProviderPermissions({env,startup:loadedConfig,codex:codexControlClient,antigravityPolicy,inspect:backend=>providerCli.inspect(backend),
        settings:store,models:async backend=>(await listAllBackendModels(appServerClient,backend)).data.map(item=>item.model)}),
      inspect:backend=>providerCli.inspect(backend),
      canInstall:backend=>providerCli.canInstall(backend),
      configurationBlocker:backend=>providerCli.configurationBlocker(backend),
      install:backend=>providerCli.install(backend),
      enable:backend=>providerCli.activate(backend),
      configured: () => appServerClient.listConfiguredBackends(),
      health: backend => ({ codex: codexClient, claude: claudeClient, antigravity: antigravityClient, opencode: opencodeClient })[backend]?.getHealth?.(),
      isRestarting: () => store.host.maintenanceActive(),
      acquire: backend => {
        if (store.host.maintenanceActive() ||
            store.conversations.hasRunningBackendTurns(APP_WORKSPACE_ID, backend) ||
            // Detached shell tasks can invoke any provider. Their command ownership is not backend-scoped.
            store.listTasksByStatus({statuses:["running"],limit:1}).length) return null;
        return appServerClient.acquireMaintenance(backend);
      },
      codex: codexDeviceLogin, claude: claudeLogin, antigravity: () => antigravityClient,
      opencode: () => appServerClient.listConfiguredBackends().includes("opencode") ? opencodeRawClient.providerAuth() : undefined,
      afterCodexLogin: () => appServerClient.restart(),
      afterClaudeLogin: () => claudeCliClient.invalidateModels(),
      update:(backend,targetVersion)=>providerCli.update(backend,targetVersion)
    });
    const nativeMcpLogin = new NativeMcpLoginService({
      readAppsEnabled: async () => {
        const features = (await codexAppServerClient.readConfig({})).config.features;
        return features && typeof features === "object" && "apps" in features && typeof features.apps === "boolean"
          ? features.apps : undefined;
      },
      appsBusy: () => codexAppServerClient.getHealth().busy,
      enableApps: async () => {
        if(!appServerClient.listConfiguredBackends().includes("codex"))throw new Error("codex_disabled");
        if (codexAppServerClient.getHealth().busy) throw new Error("codex_busy");
        await codexAppServerClient.writeConfigValue({keyPath:"features.apps",value:true,mergeStrategy:"upsert"});
      },
      listCodexApps: () => codexAppServerClient.listWorkspaceApps(),
      antigravityCommand: env.ANTIGRAVITY_COMMAND,
      nexusHome: env.NEXUS_HOME,
      userRoot: path.join(nexusContextHome, "user"),
      repoRoot,
      commandForBackend: (backend) =>
        backend === "codex"
          ? env.CODEX_COMMAND
          : backend === "claude"
            ? env.CLAUDE_COMMAND
            : env.OPENCODE_COMMAND,
    });
    const resolveMcpSecret = (name: string) => {
      try { return secretResolver.resolve(name); } catch { return undefined; }
    };
    const mcpGatewayOAuth = new McpGatewayOAuthService({
      userRoot: path.join(nexusContextHome, "user"),
      vault: new KeychainMcpOAuthVault(env.NEXUS_HOME, repoRoot),
      resolveSecret: resolveMcpSecret,
    });
    const { app, runtime } = createApp({
      pricingCatalog,
      resolveOpencodeRootSession: (sessionId) => opencodeRawClient.resolveDispatchThreadId(sessionId),
      cloudLink,
      nativeMcpLogin,
      mcpGatewayOAuth,
      resolveMcpSecret,
      hostPowerEnabled:true,
      browserMaintenanceEnabled:true,
      processStartedAt:APP_PROCESS_STARTED_AT,
      providerManagement,
      // Only the registered launchd launcher opts in. KeepAlive replaces the
      // process after normal shutdown; foreground runs must not self-terminate.
      ...(process.argv.includes("--launchd-supervised")?{restartScheduler:async({requestId,activate})=>{
        // Let the acceptance response flush before closing the HTTP listener.
        await new Promise<void>(resolve=>setTimeout(resolve,1000));
        const state=store.host.refreshRestartRuntimeState();
        if(state.requestId!==requestId||state.state!=="restarting"||state.ownerPid!==process.pid)
          throw new Error("restart_operation_no_longer_active");
        // Only an owned, verified update may change the active release pointer.
        // Existing workers and shutdown participants retain their pinned root.
        activate?.();
        shutdown(0);
      }}:{}),
      env,
      repoRoot,
      store,
      approvalManager,
      appServerClient,
      codexControlClient,
      readClaudeRuntimeSkills: (input) => claudeCliClient.listRuntimeSkills(input),
      eventBus,
      onConversationSendAccepted: (result) => conversationProjector.onAccepted(result),
      registerAutomationBackendResolver: (resolver) => { automationBackendResolver = resolver; },
      registerConversationSender: (sender) => { registeredConversationSender = sender; },
      cronRuntime,
      heartbeatRuntime,
      getAppServerHealth: () => (appServerClient.getHealth ? appServerClient.getHealth() : { processStarted: false }),
      getCodexAccountIdentity: () => codexDeviceLogin.getAccountIdentity(),
      cloudflareAccessAuth
    });
    const requestTimingByRequest = new WeakMap<
      FastifyRequest,
      {
        startedAtNs: bigint;
        url: string;
        method: string;
      }
    >();
    const eventLoopDelayMonitor = monitorEventLoopDelay({ resolution: 20 });

    app.addHook("onRequest", async (request) => {
      requestTimingByRequest.set(request, {
        startedAtNs: process.hrtime.bigint(),
        url: request.url,
        method: request.method
      });
    });

    app.addHook("onResponse", async (request, reply) => {
      const timing = requestTimingByRequest.get(request);
      if (!timing) {
        return;
      }
      requestTimingByRequest.delete(request);
      const durationMs = Number(process.hrtime.bigint() - timing.startedAtNs) / 1_000_000;
      const url = timing.url;
      const thresholdMs =
        url === "/api/channels/status"
          ? CHANNEL_STATUS_ROUTE_DEBUG_THRESHOLD_MS
          : url === "/health" || url === "/api/health"
            ? HEALTH_ROUTE_DEBUG_THRESHOLD_MS
            : SLOW_ROUTE_THRESHOLD_MS;
      if (durationMs < thresholdMs) {
        return;
      }
      console.warn(
        JSON.stringify({
          tag: "nexus.slow_route",
          method: timing.method,
          url,
          statusCode: reply.statusCode,
          durationMs: Number(durationMs.toFixed(1))
        })
      );
    });
    let logRetentionSweepInFlight: Promise<void> | undefined;
    let releaseRetentionSweepInFlight: Promise<void> | undefined;
    let startupReconciliation: Promise<void> | undefined;
    let logRetentionTimer: NodeJS.Timeout | undefined;
    let startupLogRetentionTimer: NodeJS.Timeout | undefined;
    let eventLoopDelayTimer: NodeJS.Timeout | undefined;

    let published = false;
    let shuttingDown = false;
    const usageAlerts=createUsageAlerts({outbox:store.cloudOutbox,env,agent:appServerClient,enabled:{
      codex:codexBackendEnabled,claude:loadedConfig.config?.backends.claude.enabled??true,antigravity:env.ANTIGRAVITY_ENABLED}});

    const close = async (): Promise<void> => {
      if (published) withdrawGatewayRuntime(env.NEXUS_HOME);
      clearTimeout(logRetentionTimer);
      clearTimeout(startupLogRetentionTimer);
      clearInterval(eventLoopDelayTimer);
      pricingCatalog.stop();
      eventLoopDelayMonitor.disable();
      // Fastify does not surface errors from preClose. Explicitly stop admission
      // and drain all participants before releasing the port or their database.
      const result = await Promise.allSettled([
        runtime.stop(), usageAlerts.stop(), nativeMcpLogin.close(), mcpGatewayOAuth.close(), startup, startupReconciliation, logRetentionSweepInFlight
      ]);
      await app.close();
      await appServerClient.close();
      store.close();
      runtimeOwner.close();
      const failures = result.flatMap(item => item.status === "rejected" ? [item.reason] : []);
      if (failures.length) throw new AggregateError(failures, "host_shutdown_failed");
    };

    // Use the existing retention cadence. Do not make ready/start or
    // shutdown depend on OS process observation or reclaiming disk space.
    const runReleaseRetentionSweep=()=>{
      if(shuttingDown||!runtime.accepting||releaseRetentionSweepInFlight||store.host.maintenanceActive()||store.host.activeExecution())return;
      releaseRetentionSweepInFlight=new Promise<void>(resolve=>{
        execFile(process.execPath,[path.join(repoRoot,"scripts/runtime-release.mjs"),"prune",env.NEXUS_HOME,repoRoot],
          {timeout:120000,env:safeChildEnvironment()},(error,stdout)=>{
            if(error)console.warn(JSON.stringify({tag:"nexus.release_retention_deferred"}));
            else console.info(JSON.stringify({tag:"nexus.release_retention",result:stdout.trim()}));
            resolve();
          });
      }).finally(()=>{releaseRetentionSweepInFlight=undefined;});
    };
    const runLogRetentionSweep = (phase: "startup" | "interval") => {
      if (shuttingDown || logRetentionSweepInFlight) return;
      runReleaseRetentionSweep();
      logRetentionSweepInFlight = runRetentionSweep(phase, { env, store, eventBus })
        .catch((error) => {
          store.addEventLog({
            workspaceId: "default", source: "system", eventType: "logs.retention_sweep_failed",
            payloadJson: JSON.stringify({message: error instanceof Error ? error.message : "unknown error", phase})
          });
          eventBus.publish({ type: "logs_changed", payload: { source: "system", action: "logs_retention_sweep_failed" } });
        })
        .finally(() => { logRetentionSweepInFlight = undefined; });
      return logRetentionSweepInFlight;
    };
    const scheduleNextLogRetentionSweep = (): void => {
      if (shuttingDown) return;
      logRetentionTimer = setTimeout(async () => {
        await runLogRetentionSweep("interval");
        scheduleNextLogRetentionSweep();
      }, env.LOG_RETENTION_INTERVAL_MINUTES * 60_000);
    };

    const reportEventLoopDelay = () => {
      const maxMs = eventLoopDelayMonitor.max / 1_000_000;
      const meanMs = eventLoopDelayMonitor.mean / 1_000_000;
      const p99Ms = eventLoopDelayMonitor.percentile(99) / 1_000_000;
      if (maxMs >= EVENT_LOOP_DELAY_WARN_THRESHOLD_MS) {
        console.warn(
          JSON.stringify({
            tag: "nexus.event_loop_delay",
            maxMs: Number(maxMs.toFixed(1)),
            meanMs: Number(meanMs.toFixed(1)),
            p99Ms: Number(p99Ms.toFixed(1))
          })
        );
      }
      eventLoopDelayMonitor.reset();
    };

    const shutdown = (exitCode: number): void => {
      if (shuttingDown) return;
      shuttingDown = true;
      // Bound shutdown even if a backend or external operation fails to close.
      // Durable uncertain receipts must be recovered, never replayed blindly.
      const deadline = setTimeout(() => {
        console.error("nexus shutdown deadline exceeded");
        process.exit(1);
      }, 10_000);
      deadline.unref();
      void close().then(() => process.exit(exitCode), (error) => {
        console.error("nexus shutdown failed", error);
        process.exit(1);
      });
    };
    process.on("SIGINT", () => shutdown(0));
    process.on("SIGTERM", () => shutdown(0));

    const startup = app
      .listen({ host: env.GATEWAY_HOST, port: env.GATEWAY_PORT })
      .then(async () => {
        if (shuttingDown) return;
        const startupMaintenance = recoverOwnership();
        const runningBeforeRestart = store.cloudOutbox.runningTurnKeys();
        try {
          // Publish credentials for local clients, not an admission or ready receipt.
          publishGatewayRuntime({ nexusHome: env.NEXUS_HOME, port: env.GATEWAY_PORT, token: env.GATEWAY_AUTH_TOKEN });
          published = true;
        } catch (error) {
          console.warn(JSON.stringify({ tag: "nexus.gateway_runtime_publish_failed", message: error instanceof Error ? error.message : "unknown" }));
        }
        if(shuttingDown)return;
        if (appServerClient.start) {
          try {
            await appServerClient.start();
          } catch (error) {
            const message = error instanceof Error ? error.message : "unknown error";
            console.error("app-server startup failed", { message });
            store.addEventLog({
              workspaceId: "default",
              source: "system",
              eventType: "app_server.start_failed",
              payloadJson: JSON.stringify({ message })
            });
            eventBus.publish({ type: "logs_changed", payload: { source: "system", action: "app_server_start_failed" } });
          }
        }
        if (shuttingDown) return;
        await resumePersistedConversationsOnStartup();
        if (shuttingDown) return;
        startupReconciliation = conversationProjector.reconcileRunningTurns(appServerClient)
          .then(() => store.cloudOutbox.recordLostTurns(runningBeforeRestart, Date.now())).catch((error) => {
          store.addEventLog({
            workspaceId:APP_WORKSPACE_ID,source:"system",
            eventType:"conversation.reconcile_failed",
            payloadJson:JSON.stringify({message:error instanceof Error ? error.message : "unknown"})
          });
        });
        eventLoopDelayMonitor.enable();
        eventLoopDelayTimer = setInterval(reportEventLoopDelay, 10_000);
        scheduleNextLogRetentionSweep();
        if(releaseStartup?.remote&&(!startupMaintenance?.scheduled||
          startupMaintenance.operationKind!=="update"||startupMaintenance.requestId!==releaseStartup.operationId))
          throw Error("release_update_evidence_mismatch");
        await runtime.start(startupMaintenance,releaseStartup?()=>{
          releaseCommand("confirm-startup",String(process.pid),releaseStartup.operationId);
        }:undefined);
        if (shuttingDown) return;
        usageAlerts.start();
        if (env.NEXUS_PRICING_SYNC !== "off") pricingCatalog.start();
        void (async () => {
          store.ensureUsageAnalyticsBackfilled();
          store.usageAnalytics.repairPlaceholderModels();
          await backfillAntigravityUsage(store.usageAnalytics, antigravityBrainDir(antigravityEnv), () => shuttingDown);
        })().catch(() => console.warn(JSON.stringify({ tag: "nexus.usage_backfill_failed" })));
        runReleaseRetentionSweep();
        // A startup record confirms a particular operation only when the
        // previous owner reached the scheduled restart and this host is ready.
        const outcome=startupMaintenance?startupOutcome(startupMaintenance,store.host.update()):null;
        store.addEventLog({workspaceId:"default",source:"system",eventType:"system.started",
          payloadJson:JSON.stringify(startupMaintenance?{requestId:startupMaintenance.requestId,
            operationKind:startupMaintenance.operationKind,outcome}:{})});
        await sendStartupKickIfConfigured();
        if (shuttingDown) return;
        startupLogRetentionTimer = setTimeout(() => { void runLogRetentionSweep("startup"); }, 30_000);
        // eslint-disable-next-line no-console
        console.log(`gateway listening on ${env.GATEWAY_HOST}:${env.GATEWAY_PORT}`);
      })
      .catch(async (error) => {
        // eslint-disable-next-line no-console
        if (shuttingDown) return;
        console.error(error);
        shutdown(1);
      });
}

await bootstrap();
