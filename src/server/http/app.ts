import {createContextPublication} from "../../context/publication.js";
import {createContextScope} from "../../context/scope.js";
import type { ResolveAutomationBackend } from "../../backends/antigravity/policy.js";
import { readPublishedAntigravityAcpMcp, resolveAntigravityPluginPath } from "../../context/antigravity-context.js";
import { resolveAntigravityHome } from "../../config/paths.js";
import { localHostCliEnvironment } from "../../config/child-env.js";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { registerResponseCompression } from "./compression.js";
import { timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { APP_WORKSPACE_ID as WORKSPACE_ID } from "../../config/workspace.js";

import type { Env } from "../../config/env.js";
import { defaultCodexHome, resolvePathLike } from "../../config/paths.js";
import type { CodexControlClient } from "../../backends/appserver/client.js";
import {createConversationInteractions} from "../../conversations/interactions.js";
import {createConversationBackendPolicy} from "../../conversations/backend-policy.js";
import type {
  AgentBackendPort,
  BackendCapabilities,
  BackendKind
} from "../../backends/port.js";
import { ApprovalManager } from "../../approval/manager.js";
import { PromptsStore } from "../../codex/prompts-store.js";
import { ProjectContextSync } from "../../context/project-context-sync.js";
import { SharedContextSync } from "../../context/shared-context-sync.js";
import { DEFAULT_PROJECT_REMOTE_HOSTS, loadNexusConfig, resolveDeviceProjectRoots, resolveFeatureEnabled } from "../../config/product-config.js";
import type {SqliteStore} from "../../storage/sqlite.js";
import { createTaskReconciler, createTaskNotifier } from "../../runtime/task-reconciler.js";
import { BrowserMaintenance } from "../../runtime/browser-maintenance.js";
import {TaskExecutionService} from "../../runtime/task-execution.js";
import {HostPowerController} from "../../runtime/host-power.js";
import {createHostRestart} from "../../runtime/host-restart.js";
import { EventBus } from "../../core/event-bus.js";
import { ConversationService, type RuntimeConversationSender } from "../../conversations/service.js";
import {ConversationForkService} from "../../conversations/fork-service.js";
import { InvocationCatalog } from "../../context/invocation-catalog.js";
import { registerConversationRoutes } from "./routes/conversation-routes.js";
import { registerBotRoutes } from "./routes/bot-routes.js";
import { BotService } from "../../bots/service.js";
import { resolveBotHomeToolOverrides } from "../../bots/home-tool-profile.js";
import { describeBotHomeContents } from "../../bots/home-contents.js";
import { ensureClaudeBotSkillsLink, resolveBotHomeCwd } from "../../bots/paths.js";
import { BotAgentService } from "../../bots/agent-service.js";
import { BotWakeRuntime } from "../../bots/wake-runtime.js";
import { resolveNexusContextHome } from "../../context/shared-context-policy.js";
import { registerProviderManagementRoutes } from "./routes/provider-management-routes.js";
import type { ProviderManagement } from "../provider-management.js";
import { registerPublicDeviceRoutes, registerSecuredDeviceRoutes } from "./routes/device-routes.js";
import { registerCloudHostRoutes } from "./routes/cloud-host-routes.js";
import type {CloudHostLink} from "../../runtime/cloud-host-link.js";
import { registerProjectCreationRoutes } from "./routes/project-creation-routes.js";
import { registerWorkspaceFilesRoutes } from "./routes/workspace-files-routes.js";
import { registerProjectRootsRoutes } from "./routes/project-roots-routes.js";
import { registerProjectDetailRoutes } from "./routes/project-detail-routes.js";
import { cleanupExpiredUnreferencedArtifacts, registerArtifactRoutes } from "./routes/artifact-routes.js";
import {
  actorIdFromRequest,
  DeviceStreamRegistry,
  getRequestActor,
  isMobileOperatorRouteAllowed,
  setRequestActor
} from "./device-auth.js";
import type { CronRuntime } from "../../runtime/cron-runtime.js";
import type { HeartbeatRuntime } from "../../runtime/heartbeat-runtime.js";
import {registerAutomationRoutes} from "./routes/automation-routes.js";
import {registerDecisionModelRoutes} from "./routes/decision-model-routes.js";
import {DecisionModel} from "../../runtime/decision-model.js";
import { registerCoreSettingsRoutes } from "./routes/core-settings-routes.js";
import { registerMonitoringRoutes } from "./routes/monitoring-routes.js";
import { registerUsageAnalyticsRoutes } from "./routes/usage-analytics-routes.js";
import { registerLogRoutes } from "./routes/log-routes.js";
import { registerUsageRoutes } from "./routes/usage-routes.js";
import type { PricingCatalogSync } from "../../runtime/pricing-catalog-sync.js";
import { createBackendUsageService } from "../../backends/usage-service.js";
import { registerPromptRoutes } from "./routes/codex-prompt-routes.js";
import {SubagentStore} from "../../context/subagent-definitions.js";
import {SubagentDispatcher} from "../../runtime/subagent-dispatch.js";
import {InputQueue} from "../../conversations/input-queue.js";
import {registerSubagentDefinitionRoutes} from "./routes/subagent-definition-routes.js";
import { registerTaskRoutes } from "./routes/task-routes.js";
import {createTaskLauncher} from "../../runtime/task-launcher.js";
import {taskDelegationMode} from "../../runtime/task-delegation.js";
import { registerCodexControlRoutes } from "./routes/codex-control-routes.js";
import { registerSystemRestartRoutes } from "./routes/system-restart-routes.js";
import { registerSystemActivityRoutes } from "./routes/system-activity-routes.js";
import { loadSharedSkillCatalog, registerSharedContextManagementRoutes } from "./routes/shared-context-management-routes.js";
import type { NativeMcpLoginService } from "../../context/native-mcp-login.js";
import type { McpGatewayOAuthService } from "../../context/mcp-gateway-oauth.js";
import { registerMcpGatewayRelayRoute } from "./routes/mcp-gateway-relay.js";
import { registerHookPackageRoutes } from "./routes/hook-package-routes.js";
import { registerContextRoutes } from "./routes/context-routes.js";
import type { CloudflareAccessAuth } from "./cloudflare-access.js";
import type { CodexLoginAccountIdentity } from "../../backends/codex/device-login.js";
import { createNexusGoalService } from "../../goals/service.js";
import {createGoalContinuation} from "../../goals/continuation.js";
import { registerGoalRoutes } from "./routes/goal-routes.js";
import { createBackendConversationForwarder } from "../../conversations/backend-forwarder.js";

import { HostRuntime } from "../host-runtime.js";

const APP_PROCESS_STARTED_AT = new Date().toISOString();
interface AppDeps {
  pricingCatalog?: PricingCatalogSync;
  cloudLink?:CloudHostLink;
  nativeMcpLogin?: NativeMcpLoginService;
  mcpGatewayOAuth?: McpGatewayOAuthService;
  resolveMcpSecret?: (name: string) => string | undefined;
  hostPowerEnabled?:boolean;
  browserMaintenanceEnabled?:boolean;
  env: Env;
  repoRoot: string;
  store: SqliteStore;
  approvalManager: ApprovalManager;
  appServerClient: AgentBackendPort;
  codexControlClient: CodexControlClient;
  readClaudeRuntimeSkills?: (input: { cwd: string; forceReload: boolean }) => Promise<Array<{ name: string; description: string; builtin?: true }>>;
  readOpencodeRuntimeSkills?: (input: { directory: string; botHome?: string }) => Promise<Array<{ name: string; path: string; enabled: boolean }>>;
  eventBus: EventBus;
  antigravityHome?: string;
  onConversationSendAccepted?: (input: {backend: BackendKind; threadId: string; turnId?: string}) => void;
  registerAutomationBackendResolver?: (resolver: ResolveAutomationBackend) => void;
  registerConversationSender?: (sender: RuntimeConversationSender) => void;
  cronRuntime?: CronRuntime;
  heartbeatRuntime?: HeartbeatRuntime;
  processStartedAt?:string;
  getAppServerHealth?: () => { processStarted: boolean; busy?: boolean };
  getCodexAccountIdentity?: () => Promise<CodexLoginAccountIdentity | null>;
  decisionModel?: DecisionModel;
  providerManagement?: ProviderManagement;
  resolveOpencodeRootSession?: ((sessionId: string) => string) | undefined;
  cloudflareAccessAuth?: CloudflareAccessAuth;
  restartScheduler?: Parameters<typeof createHostRestart>[0]["restartScheduler"];
}

function parseBearerToken(value?: string): string | null {
  if (!value) {
    return null;
  }
  const matched = value.match(/^Bearer\s+(.+)$/i);
  if (!matched?.[1]) {
    return null;
  }
  return matched[1];
}


async function authGuard(
  request: FastifyRequest,
  reply: FastifyReply,
  auth: {
    expectedToken: string;
    cloudflareAccess?: CloudflareAccessAuth;
  }
): Promise<boolean> {
  const authHeader = request.headers.authorization;
  const agentTokenHeader = request.headers["x-agent-token"];
  const bearer = parseBearerToken(authHeader);
  const token = bearer ?? (typeof agentTokenHeader === "string" ? agentTokenHeader : null);

  if (typeof token === "string") {
    const actual = Buffer.from(token);
    const expected = Buffer.from(auth.expectedToken);
    if (actual.length === expected.length && timingSafeEqual(actual, expected)) {
      return true;
    }
  }

  const accessJwt = request.headers["cf-access-jwt-assertion"];
  if (typeof accessJwt === "string" && auth.cloudflareAccess?.enabled) {
    const identity = await auth.cloudflareAccess.verifyJwt(accessJwt);
    if (identity) {
      return true;
    }
  }

  reply.code(401).send({ error: "unauthorized" });
  return false;
}

export function createApp(deps: AppDeps): {app: FastifyInstance; runtime: HostRuntime} {
  const antigravityHome = deps.antigravityHome ?? resolveAntigravityHome(deps.env.NEXUS_HOME);
  // A restart must not wait indefinitely for long-lived SSE sockets. The
  // restart controller drains native work before requesting normal shutdown.
  const app = Fastify({ logger: false, bodyLimit: 36 * 1024 * 1024, forceCloseConnections: true });
  registerResponseCompression(app);
  const hostPower=new HostPowerController(deps.store.host);
  const deviceStreamRegistry = new DeviceStreamRegistry();
  const uploadsRoot = path.join(deps.env.NEXUS_HOME, "data", "uploads");
  const loadProjectSecurity = () => loadNexusConfig({ nexusHome: deps.env.NEXUS_HOME }).config;
  const deviceProjectRoots = () => resolveDeviceProjectRoots(loadProjectSecurity());
  const featureEnabled = (id: Parameters<typeof resolveFeatureEnabled>[1]): boolean =>
    resolveFeatureEnabled(loadNexusConfig({ nexusHome: deps.env.NEXUS_HOME }).config, id);
  const resolvedCodexHome =
    deps.env.CODEX_HOME.trim().length > 0
      ? resolvePathLike(deps.env.CODEX_HOME)
      : defaultCodexHome(resolvePathLike(deps.env.NEXUS_HOME || deps.repoRoot));
  const listClaudeRuntimeSkills = deps.readClaudeRuntimeSkills;
  const commonContextRoot = path.join(deps.repoRoot, "global");
  const promptsStore = new PromptsStore({
    codexHome: resolvedCodexHome,
    nexusContextHome: deps.env.NEXUS_CONTEXT_HOME,
    commonContextRoot
  });
  const subagentStore=new SubagentStore({nexusContextHome:deps.env.NEXUS_CONTEXT_HOME,commonContextRoot});
  const nexusHome = deps.env.NEXUS_HOME.trim().length > 0 ? resolvePathLike(deps.env.NEXUS_HOME) : deps.repoRoot;
  const tasksRoot = path.join(nexusHome, "tasks");
  const taskLogsRoot = path.join(tasksRoot, "logs");
  const taskRunsRoot = path.join(tasksRoot, "runs");
  fs.mkdirSync(taskLogsRoot, { recursive: true });
  fs.mkdirSync(taskRunsRoot, { recursive: true });
  const taskExecution=new TaskExecutionService({store:deps.store,workspaceId:WORKSPACE_ID,logsRoot:taskLogsRoot,runsRoot:taskRunsRoot});
  const logSystemEvent = (eventType: string, action: string, payload: Record<string, unknown>): void => {
    deps.store.addEventLog({
      workspaceId: WORKSPACE_ID,
      source: "system",
      eventType,
      payloadJson: JSON.stringify(payload)
    });
    deps.eventBus.publish({ type: "logs_changed", payload: { source: "system", action } });
  };
  const processStartedAt=deps.processStartedAt??APP_PROCESS_STARTED_AT;
  const {hostMaintenance,serverVersion,requestRestart,requestUpdate,directDrain,buildHealthPayload,buildPublicHealthPayload}=createHostRestart({
    store:deps.store,env:deps.env,repoRoot:deps.repoRoot,processStartedAt,
    appServerClient:deps.appServerClient,providerMaintenanceActive:()=>deps.providerManagement?.hasActiveOperations??false,
    ...(deps.restartScheduler?{restartScheduler:deps.restartScheduler}:{}),
    ...(deps.getAppServerHealth?{getAppServerHealth:deps.getAppServerHealth}:{}),
    ...(deps.cronRuntime?{cronRuntime:deps.cronRuntime}:{}),
    ...(deps.heartbeatRuntime?{heartbeatRuntime:deps.heartbeatRuntime}:{}),logSystemEvent
  });
  const sharedContextSync = new SharedContextSync({
    commonContextRoot: path.join(deps.repoRoot, "global"),
    nexusContextHome: deps.env.NEXUS_CONTEXT_HOME,
    configHome: deps.env.NEXUS_HOME,
    codexHome: resolvedCodexHome,
    opencodeConfigHome: deps.env.OPENCODE_HOME,
    claudeHome: deps.env.CLAUDE_HOME,
    antigravityHome,
    enforceCleanCommon: true
  });
  const projectContextSync = new ProjectContextSync();
  const backendPolicy=createConversationBackendPolicy({
      store:deps.store,appServerClient:deps.appServerClient,codexControlClient:deps.codexControlClient,
      defaultBackend:deps.env.AGENT_BACKEND,
      resolveSessionDefaultCwd:id=>conversationService.resolveConversationWorkTarget(id)?.workingDir,
      logSystemEvent
    });
  const {resolveBackendForConversation,resolveBackendKind,isCapabilitySupported,
    getExistingBackendSessionForConversation,getPreferredBackendSessionForConversation,
    hasCompleteBackendSessionBinding,isRecoverableBackendSessionError,
    resolveSessionSendOverrides,resolveEffectiveTurnExecution,scheduleMonitoringTurnExecution}=backendPolicy;
  const {runSharedContextSync,logSharedContextSyncFailed,reloadContext,reloadSkillCatalogs,reloadMcpCatalogs,listMcpServers}=createContextPublication({
    env:deps.env,repoRoot:deps.repoRoot,resolvedCodexHome,antigravityHome,
    sharedContextSync,projectContextSync,codexControlClient:deps.codexControlClient,
    ...(listClaudeRuntimeSkills?{readClaudeRuntimeSkills:listClaudeRuntimeSkills}:{}),
    resolveBackendKind:()=>resolveBackendKind(),isCapabilitySupported,logSystemEvent
  });
  const buildNotSupportedBody = (input: {
    capability: keyof BackendCapabilities;
    apiPath: string;
    conversationId?: string;
    backend?: BackendKind;

  }): {
    error: "not_supported";
    backend: BackendKind;
    capability: string;
    message: string;
  } => {
    const backend = resolveBackendKind({
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      ...(input.backend ? { backend: input.backend } : {}),

    });
    logSystemEvent(
      `backend.${backend}.not_supported`,
      "backend_not_supported",
      { capability: input.capability, apiPath: input.apiPath, conversationId: input.conversationId ?? null, workspaceId: WORKSPACE_ID }
    );
    return {
      error: "not_supported",
      backend,
      capability: input.capability,
      message: `backend '${backend}' does not support capability '${input.capability}'`
    };
  };
  const ensureCodexControlCapability = (
    reply: FastifyReply,
    input: {
      capability: keyof BackendCapabilities;
      apiPath: string;
    }
  ): boolean => {
    if (isCapabilitySupported(input.capability,{backend:"codex"})) {
      return true;
    }
    reply.code(501).send(
      buildNotSupportedBody({
        capability: input.capability,
        apiPath: input.apiPath,
        backend: "codex"
      })
    );
    return false;
  };

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof z.ZodError) {
      logSystemEvent(
        "http.validation_failed",
        "http_validation_failed",
        { method: request.method, url: request.url, issues: error.issues }
      );
      return reply.code(400).send({ error: error.issues });
    }

    logSystemEvent(
      "http.unhandled_error",
      "http_unhandled_error",
      { method: request.method, url: request.url, message: error instanceof Error ? error.message : String(error) }
    );
    return reply.code(500).send({ error: "internal_error" });
  });
  deps.registerAutomationBackendResolver?.(({ workspaceId, conversationId }) => {
    if (workspaceId !== WORKSPACE_ID) throw new Error("conversation_workspace_mismatch");
    return resolveBackendForConversation({ conversationId });
  });
  const resolveCwdPolicy = (): "restricted" | "unrestricted" => deps.store.getSettings().cwdPolicy;
  const resolveContextCwd=createContextScope({
    repoRoot:deps.repoRoot,workspaceRoot:deps.env.CODEX_WORKSPACE_PATH,getCwdPolicy:resolveCwdPolicy,
    resolveSessionDefaultCwd:id=>conversationService.resolveConversationWorkTarget(id)?.workingDir
  });

  const botContextHome=resolveNexusContextHome(deps.env.NEXUS_CONTEXT_HOME,deps.env.NEXUS_HOME);
  const forwardMessageWithSteer = createBackendConversationForwarder({
    store: deps.store,
    appServerClient: deps.appServerClient,
    resolveBackendForConversation,
    getExistingBackendSessionForConversation,
    hasCompleteBackendSessionBinding,
    isRecoverableBackendSessionError,
    resolveBotHomeToolOverrides: ({ botId, backend }) => {
      const bot = deps.store.bots.getBot(WORKSPACE_ID, botId);
      if (!bot || bot.status === "deleted") return undefined;
      const overrides = resolveBotHomeToolOverrides({
        bot,
        backend,
        nexusHome,
        homes: {
          codex: resolvedCodexHome,
          claude: deps.env.CLAUDE_HOME,
          opencode: deps.env.OPENCODE_HOME
        },
        ...(backend === "antigravity" ? { antigravity: {
          botHome: resolveBotHomeCwd(botContextHome, bot.slug),
          home: antigravityHome,
          userRoot: sharedContextSync.userSourceRoot
        } } : {}),
        antigravitySharedMcpServers: () =>
          readPublishedAntigravityAcpMcp(sharedContextSync.userSourceRoot, nexusHome, antigravityHome)
      });
      if (backend === "antigravity") return overrides;
      const botHome = resolveBotHomeCwd(botContextHome, bot.slug);
      if (backend === "claude") ensureClaudeBotSkillsLink(botHome);
      return { ...overrides, botHome };
    },
    scheduleMonitoringTurnExecution,
    logSystemEvent
  });

  const conversationService:ConversationService = new ConversationService({
    store: deps.store,
    workspaceId: WORKSPACE_ID,
    contextHome: botContextHome,
    forward: forwardMessageWithSteer,
    uploadsRoot,
    generatedRoot:path.join(resolvePathLike(deps.env.CODEX_WORKSPACE_PATH),"generated"),
    unassignedRoots:deviceProjectRoots,
    unassignedPrivateRoots:[deps.env.NEXUS_HOME,deps.env.NEXUS_CONTEXT_HOME,resolvedCodexHome,deps.env.CLAUDE_HOME,
      deps.env.OPENCODE_HOME,antigravityHome].filter(Boolean).map(resolvePathLike),
    invocationCatalog:new InvocationCatalog({nexusHome,commonRoot:commonContextRoot,userRoot:sharedContextSync.userSourceRoot,
      codexHome:resolvedCodexHome,promptsStore}),
    subagents:()=>subagentDispatcher,
    resolveBackend:id=>resolveBackendForConversation({conversationId:id}),
    onAccepted: (result) => {
      deps.onConversationSendAccepted?.(result);
      deps.eventBus.publish({type:"sessions_changed",payload:{provider:"ui"}});
    }
  });
  const forkService=new ConversationForkService({
    store:deps.store,service:conversationService,workspaceId:WORKSPACE_ID,agent:deps.appServerClient,
    resolveBackend:id=>resolveBackendForConversation({conversationId:id}),resolveOverrides:resolveSessionSendOverrides
  });
  deps.cronRuntime?.setForkService(forkService);
  const browserMaintenance=new BrowserMaintenance({
    store:deps.store,workspaceId:WORKSPACE_ID,service:conversationService,agent:deps.appServerClient,
    nexusHome,repoRoot:deps.repoRoot,
    enabled:()=>Boolean(deps.browserMaintenanceEnabled)&&featureEnabled("browser")&&
      !deps.store.host.executionBlocked()&&!deps.providerManagement?.hasActiveOperations,
    onFailure:count=>logSystemEvent("browser.maintenance_incomplete","browser_maintenance_incomplete",{count})
  });
  const subagentDispatcher=new SubagentDispatcher({
    store:deps.store,service:conversationService,definitions:subagentStore,agent:deps.appServerClient,env:deps.env,
    repoRoot:deps.repoRoot,nexusHome,resolveBackend:id=>resolveBackendForConversation({conversationId:id}),
    providerMaintenanceActive:()=>deps.providerManagement?.hasActiveOperations??false
  });
  const inputQueue:InputQueue=new InputQueue({
    store:deps.store,service:conversationService,workspaceId:WORKSPACE_ID,agent:deps.appServerClient,
    effectiveSettings:id=>backendPolicy.effectiveSettings(id).effective,
    canDispatch:():boolean=>runtime.accepting&&!deps.providerManagement?.hasActiveOperations&&!deps.store.host.executionBlocked(),
    notifyChanged:()=>deps.eventBus.publish({type:"sessions_changed",payload:{provider:"ui"}})
  });
  const sendRuntimeInput=conversationService.sendRuntimeInput.bind(conversationService);
  deps.registerConversationSender?.(async input=>{
    if(input.workspaceId!==WORKSPACE_ID)throw new Error("conversation_workspace_mismatch");
    const {workspaceId:_workspaceId,...send}=input;
    return sendRuntimeInput(send);
  });
  const goalContinuation=createGoalContinuation({
    store:deps.store,agent:deps.appServerClient,antigravityCommand:deps.env.ANTIGRAVITY_COMMAND,nexusHome:deps.env.NEXUS_HOME,
    resolveBackendForConversation,getExistingBackendSessionForConversation,hasCompleteBackendSessionBinding,
    isRecoverableBackendSessionError,resolveSessionSendOverrides,resolveEffectiveTurnExecution,sendRuntimeInput,logSystemEvent
  });
  const {performNexusGoalAction,performNexusAgentGoalAction}=createNexusGoalService({
    store:deps.store,resolveBackendForConversation,resolveBackendKind,
    sendPendingGoalContinuation:goalContinuation.sendPendingGoalContinuation,
    maybeSendGoalTaskContinuation:goalContinuation.maybeSendGoalTaskContinuation
  });
  const {reconcileTask,pollTasks}=createTaskReconciler({
    store:deps.store,workspaceId:WORKSPACE_ID,
    notifyTask:createTaskNotifier({store:deps.store,sendRuntimeInput,resolveSessionSendOverrides,
      maybeSendGoalTaskContinuation:goalContinuation.maybeSendGoalTaskContinuation}),
    retryGoalContinuations:goalContinuation.retryPendingGoalContinuations,
    onFailure:goalContinuation.handleTaskPollFailure
  });

  const botService=new BotService({
    store:deps.store,workspaceId:WORKSPACE_ID,contextHome:botContextHome,conversations:conversationService,
    resolveHomeBackend:id=>resolveBackendForConversation({conversationId:id}),
    work:{agent:deps.appServerClient,pauseQueue:id=>inputQueue.pauseForAbort(id),
      cancelTask:id=>{taskExecution.requestCancellation(id);}},
    log:logSystemEvent
  });
  const botWakes:BotWakeRuntime=new BotWakeRuntime({
    store:deps.store,workspaceId:WORKSPACE_ID,conversations:conversationService,
    beforeWake:botId=>botService.autoResetHome(botId),
    canDispatch:():boolean=>runtime.accepting&&!deps.providerManagement?.hasActiveOperations&&!deps.store.host.executionBlocked(),
    resolveBackend:id=>resolveBackendForConversation({conversationId:id}),resolveOverrides:resolveSessionSendOverrides,
    notifyChanged:()=>deps.eventBus.publish({type:"sessions_changed",payload:{provider:"ui"}}),
    onFailure:error=>logSystemEvent("bot.wake_failed","bot_wake_failed",{message:error instanceof Error?error.message:"unknown error"})
  });

  deps.cronRuntime?.setBotWakeKick(()=>botWakes.kick());

  const runtime:HostRuntime = new HostRuntime({
    maintenance: hostMaintenance, queue: inputQueue, browser: browserMaintenance, pollTasks, bots: botWakes,
    ...(deps.hostPowerEnabled ? { power: hostPower } : {}),
    ...(deps.cloudLink ? { cloud: deps.cloudLink } : {}),
    ...(deps.cronRuntime ? { cron: deps.cronRuntime } : {}),
    ...(deps.heartbeatRuntime ? { heartbeat: deps.heartbeatRuntime } : {})
  });
  app.addHook("onRequest", async (_request, reply) => {
    if (!runtime.accepting) return reply.code(503).send({ error: "host_not_ready" });
  });
  app.addHook("preClose", () => runtime.stop());

  const interactions=createConversationInteractions({
    store:deps.store,workspaceId:WORKSPACE_ID,agent:deps.appServerClient,
    approvalManager:deps.approvalManager,eventBus:deps.eventBus,logSystemEvent,
    notifyChanged:()=>deps.eventBus.publish({type:"sessions_changed",payload:{provider:"ui"}})
  });

  app.get("/health", async () => buildPublicHealthPayload());
  app.get("/api/worker/health", async () => buildPublicHealthPayload());
  registerPublicDeviceRoutes(app, { store: deps.store });
  if (deps.mcpGatewayOAuth) {
    // Dedicated loopback-only MCP relay for agent sessions (never accepts admin tokens).
    registerMcpGatewayRelayRoute(app, {
      nexusHome: deps.env.NEXUS_HOME,
      userRoot: sharedContextSync.userSourceRoot,
      isBackendEnabled: backend =>
        (deps.appServerClient.listConfiguredBackends?.() ?? [deps.env.AGENT_BACKEND]).includes(backend) &&
        (loadNexusConfig({ nexusHome: deps.env.NEXUS_HOME }).config?.backends[backend].enabled ?? true),
      oauth: deps.mcpGatewayOAuth,
      ...(deps.resolveMcpSecret ? { resolveSecret: deps.resolveMcpSecret } : {}),
    });
  }

  app.register(async (secured) => {
    secured.addHook("preHandler", async (request, reply) => {
      const pathname = request.url.split("?", 1)[0] ?? "";
      // Check paired mobile device Bearer token before falling back to admin authGuard.
      const bearer = parseBearerToken(request.headers.authorization);
      if (bearer && bearer.startsWith("nx_dev_")) {
        const device = deps.store.devices.verifyDeviceToken(bearer);
        if (!device) {
          return reply.code(401).send({ error: "device_token_revoked_or_invalid" });
        }
        if (!isMobileOperatorRouteAllowed(request.method, pathname)) {
          return reply.code(403).send({ error: "device_scope_forbidden" });
        }
        setRequestActor(request, {
          kind: "device",
          deviceId: device.id,
          deviceName: device.name,
          scope: device.scope
        });
        return;
      }

      const ok = await authGuard(request, reply, {
        expectedToken: deps.env.GATEWAY_AUTH_TOKEN,
        ...(deps.cloudflareAccessAuth ? { cloudflareAccess: deps.cloudflareAccessAuth } : {})
      });
      if (!ok) {
        return reply;
      }
      setRequestActor(request, { kind: "admin" });
    });


    registerConversationRoutes(secured, {
      store: deps.store,
      service: conversationService,
      forkService,
      queue:inputQueue,
      workspaceId: WORKSPACE_ID,
      agent: deps.appServerClient,
      defaultBackend: deps.env.AGENT_BACKEND,
      resolveBackend: (id) => resolveBackendForConversation({conversationId:id}),
      resolveOverrides: resolveSessionSendOverrides,
      backendPolicy,
      notifyChanged: () => deps.eventBus.publish({type:"sessions_changed",payload:{provider:"ui"}}),
      interactions,
      resolveOpencodeRootSession: deps.resolveOpencodeRootSession,
      resolveActorId: actorIdFromRequest,
      registerDeviceStream: (request, close) => {
        const actor = getRequestActor(request);
        if (actor?.kind === "device") {
          return deviceStreamRegistry.register(actor.deviceId, close);
        }
        return () => undefined;
      },
      resolveGoalSummary: (conversationId) => {
        const goal = deps.store.getCurrentNexusGoal({ workspaceId: WORKSPACE_ID, conversationId });
        return goal
          ? {
              id: goal.id,
              status: goal.status,
              objective: goal.objective,
              stopReason: goal.blockedReason ?? null,
              createdAt: goal.createdAt,
              updatedAt: goal.updatedAt
            }
          : null;
      }
    });
    const backendUsage = createBackendUsageService({
      env: deps.env,
      appServerClient: deps.appServerClient,
      ...(deps.providerManagement ? { usageAccountScope: backend => deps.providerManagement!.usageAccountScope(backend) } : {}),
      onUsageRead: usage => deps.store.usageAnalytics.recordQuotaObservation(usage)
    });
    registerBotRoutes(secured, {
      service: botService,
      describeHome: botId => {
        const {bot,backend} = botService.homeBackend(botId);
        const readOpencode = deps.readOpencodeRuntimeSkills;
        return describeBotHomeContents({
          bot, backend,
          botHome: resolveBotHomeCwd(botContextHome, bot.slug),
          homes: { codex: resolvedCodexHome, claude: deps.env.CLAUDE_HOME, opencode: deps.env.OPENCODE_HOME, antigravity: antigravityHome },
          userRoot: sharedContextSync.userSourceRoot,
          operatorHome: process.env.HOME || os.homedir(),
          ...(backend === "codex" ? { runtimeSkills: async cwd =>
            (await deps.codexControlClient.listSkills({ cwd, forceReload: true })).flatMap(entry => entry.skills) } : {}),
          ...(backend === "claude" && listClaudeRuntimeSkills ? { runtimeSkills: cwd =>
            listClaudeRuntimeSkills({ cwd, forceReload: true }) } : {}),
          ...(backend === "opencode" && readOpencode ? { runtimeSkills: cwd =>
            readOpencode({ directory: cwd, botHome: cwd }) } : {})
        });
      },
      agent: new BotAgentService({
        store:deps.store,workspaceId:WORKSPACE_ID,bots:botService,conversations:conversationService,contextHome:botContextHome,
        resolveBackend:id=>resolveBackendForConversation({conversationId:id}),resolveOverrides:resolveSessionSendOverrides,
        workDefaults: () => {
          const backend = deps.env.AGENT_BACKEND;
          const model = backend === "claude"
            ? loadNexusConfig({ nexusHome: deps.env.NEXUS_HOME }).config?.backends.claude.model || deps.env.CLAUDE_MODEL_PRIMARY
            : backend === "codex" ? deps.store.getSettings().model : null;
          return { backend, model: model || null, configuredBackends: deps.appServerClient.listConfiguredBackends?.() ?? [backend] };
        },
        backendLimits: () => backendUsage.limits(),
        ...(deps.cronRuntime?{automations:deps.cronRuntime}:{})
      }),
      kickWakes:()=>botWakes.kick(),
      cronEnabled:()=>deps.cronRuntime?.schedulingEnabled??false,
      notifyChanged: () => deps.eventBus.publish({type:"sessions_changed",payload:{provider:"ui"}})
    });
    if(deps.cloudLink)registerCloudHostRoutes(secured,deps.cloudLink);
    registerSecuredDeviceRoutes(secured, {
      store: deps.store,
      streamRegistry: deviceStreamRegistry,
      defaultBackend: deps.env.AGENT_BACKEND,
      listConfiguredBackends: () => deps.appServerClient.listConfiguredBackends?.() ?? [deps.env.AGENT_BACKEND],
      serverVersion,
      enabledFeatures: () => ({
        browser: featureEnabled("browser"),
        computer: featureEnabled("computer"),
        mobile: featureEnabled("mobile")
      })
    });
    registerProjectDetailRoutes(secured, {store:deps.store,workspaceId:WORKSPACE_ID,service:conversationService,notifyChanged:()=>deps.eventBus.publish({type:"sessions_changed",payload:{provider:"ui"}})});
    registerWorkspaceFilesRoutes(secured, { store: deps.store, workspaceId: WORKSPACE_ID, deviceProjectRoots,
      resolveUnassignedFileRoot:id=>conversationService.resolveUnassignedFileRoot(id) });
    registerProjectRootsRoutes(secured, { nexusHome: deps.env.NEXUS_HOME });
    registerProjectCreationRoutes(secured, {
      store: deps.store,
      workspaceId: WORKSPACE_ID,
      roots: deviceProjectRoots,
      remoteHosts: () => loadProjectSecurity()?.security.projectRemoteHosts ?? DEFAULT_PROJECT_REMOTE_HOSTS
    });
    registerArtifactRoutes(secured, {
      store: deps.store,
      workspaceId: WORKSPACE_ID,
      uploadsRoot
    });
    const cleanupUploads = () => {
      try {
        cleanupExpiredUnreferencedArtifacts(deps.store, uploadsRoot, 24 * 60 * 60_000);
      } catch {
        // A failed sweep can be retried in the next interval.
      }
    };
    cleanupUploads();
    const uploadCleanupTimer = setInterval(cleanupUploads, 60 * 60_000);
    uploadCleanupTimer.unref();
    secured.addHook("onClose", async () => clearInterval(uploadCleanupTimer));
    registerCoreSettingsRoutes(secured, {
      env: deps.env,
      repoRoot: deps.repoRoot,
      store: deps.store,
      eventBus: deps.eventBus,
      codexControlClient: deps.codexControlClient,
      ...(deps.cronRuntime ? { cronRuntime: deps.cronRuntime } : {}),
      ...(deps.heartbeatRuntime ? { heartbeatRuntime: deps.heartbeatRuntime } : {}),
      buildHealthPayload,
      reloadContext,
    });

    registerLogRoutes(secured, { store: deps.store });

    registerGoalRoutes(secured, { performNexusGoalAction, performNexusAgentGoalAction });

    const launchTask=createTaskLauncher({
      store:deps.store,
      workspaceId:WORKSPACE_ID,
      taskRunsRoot,
      taskLogsRoot,
      runnerEnvironment:()=>{
        const address=app.server.address();
        return localHostCliEnvironment({nexusHome,contextHome:sharedContextSync.runtimeRoot,
          repoRoot:deps.repoRoot,workspaceDir:path.resolve(deps.env.CODEX_WORKSPACE_PATH),
          gatewayPort:address&&typeof address==="object"?address.port:deps.env.GATEWAY_PORT});
      },
      attachTaskToCurrentGoal: (input) => {
        deps.store.attachTaskToCurrentNexusGoal(input);
      },
      reconcileTask
    });
    deps.cronRuntime?.setTaskLauncher(launchTask);
    registerTaskRoutes(secured,{store:deps.store,repoRoot:deps.repoRoot,resolveThreadCwd:id=>conversationService.resolveConversationWorkTarget(id)?.workingDir,launchTask,
      reconcileTask,taskExecution,agentTaskMode:id=>taskDelegationMode(deps.store,deps.appServerClient,id,true),subagents:subagentDispatcher});

    registerSystemActivityRoutes(secured, {
      store:deps.store,
      startedAt:processStartedAt,
      serverVersion,
      taskExecution,
      host:{
        power:hostPower,maintenance:hostMaintenance,
        requestUpdate
      },
      providerMaintenanceActive:()=>deps.providerManagement?.hasActiveOperations??false,
      ...(deps.cronRuntime ? {cronRuntime:deps.cronRuntime} : {}),
      requestRestart
    });

    registerSystemRestartRoutes(secured,{directDrain});

    registerMonitoringRoutes(secured, {
      store: deps.store
    });

    registerUsageAnalyticsRoutes(secured, {
      store: deps.store,
      ...(deps.pricingCatalog ? { pricingCatalog: deps.pricingCatalog } : {}),
      loadSkillCatalog: () => loadSharedSkillCatalog({
        nexusHome: deps.env.NEXUS_HOME,
        commonRoot: path.join(deps.repoRoot, "global"),
        userRoot: sharedContextSync.userSourceRoot,
        codexHome: resolvedCodexHome
      })
    });

    registerContextRoutes(secured, {
      store: deps.store,
      eventBus: deps.eventBus,
      codexHome: deps.env.CODEX_HOME,
      repoRoot: deps.repoRoot,
      promptsStore,
      codexControlClient: deps.codexControlClient,
      ...(deps.cronRuntime ? { cronRuntime: deps.cronRuntime } : {}),
      resolveAgentsCwd: ({requestedCwd})=>resolveContextCwd({requestedCwd,fallback:"repo"}),
      resolveSnapshotCwd: ({requestedCwd,conversationId})=>resolveContextCwd({requestedCwd,conversationId,fallback:"repo"}),
      resolveReloadCwd: ({requestedCwd})=>resolveContextCwd({requestedCwd,fallback:"workspace"}),
      getCwdPolicy: resolveCwdPolicy,
      getPreferredBackendSessionForConversation,

      runSharedContextSync,
      logSharedContextSyncFailed,
      resolveBackendKind: () => resolveBackendKind(),
      backendHomes: { codex: resolvedCodexHome, opencode: deps.env.OPENCODE_HOME, claude: deps.env.CLAUDE_HOME, antigravity: resolveAntigravityPluginPath(antigravityHome) },
      ...(listClaudeRuntimeSkills ? { readClaudeRuntimeSkills: listClaudeRuntimeSkills } : {}),
      listConfiguredBackends: () => deps.appServerClient.listConfiguredBackends?.() ?? [resolveBackendKind()],
      isCapabilitySupported
    });

    registerSharedContextManagementRoutes(secured, {
      nexusHome: deps.env.NEXUS_HOME,
      commonRoot: path.join(deps.repoRoot, "global"),
      userRoot: sharedContextSync.userSourceRoot,
      homes: { codex: resolvedCodexHome, claude: deps.env.CLAUDE_HOME, opencode: deps.env.OPENCODE_HOME },
      antigravityHome,
      store: deps.store,
      eventBus: deps.eventBus,
      listConfiguredBackends: () => deps.appServerClient.listConfiguredBackends?.() ?? [resolveBackendKind()],
      ...(deps.codexControlClient.listInstalledMcpApps?{listInstalledMcpApps:()=>deps.codexControlClient.listInstalledMcpApps!()}:{}),
      codexConfig:{
        readConfig:()=>deps.codexControlClient.readConfig({}),
        writeConfigValue:input=>deps.codexControlClient.writeConfigValue(input),
      },
      publish: ({ trigger, skillName }) => runSharedContextSync({ trigger, ...(skillName ? { skillName } : {}) }),
      reloadSkillCatalogs,
      reloadMcpCatalogs,
      ...(deps.nativeMcpLogin ? { nativeMcpLogin: deps.nativeMcpLogin } : {}),
      ...(deps.mcpGatewayOAuth ? { mcpGatewayOAuth: deps.mcpGatewayOAuth } : {}),
    });

    registerHookPackageRoutes(secured, {
      nexusHome: deps.env.NEXUS_HOME,
      commonRoot: path.join(deps.repoRoot, "global"),
      userRoot: sharedContextSync.userSourceRoot,
      store: deps.store,
      publication:{
        sqlitePath:deps.env.SQLITE_PATH,
        homes:{codex:resolvedCodexHome,claude:deps.env.CLAUDE_HOME,opencode:deps.env.OPENCODE_HOME},
        antigravityHome,
        configuredBackends:()=>deps.appServerClient.listConfiguredBackends?.()??[resolveBackendKind()],
      },
    });

    registerCodexControlRoutes(secured, {
      store: deps.store,
      eventBus: deps.eventBus,
      codexControlClient: deps.codexControlClient,
      ensureCodexControlCapability
    });

    registerSubagentDefinitionRoutes(secured,{
      store:deps.store,repoRoot:deps.repoRoot,eventBus:deps.eventBus,agent:deps.appServerClient,
      definitions:subagentStore
    });
    registerPromptRoutes(secured, {
      store: deps.store,
      eventBus: deps.eventBus,
      promptsStore,
      projectContextSync,
      codexHome: resolvedCodexHome,
      repoRoot: deps.repoRoot,
      runSharedContextSync,
      logSharedContextSyncFailed
    });

    // The Cron feature controls automatic dispatch, not access to saved
    // definitions or explicit operator actions.
    registerAutomationRoutes(secured,{store:deps.store,agent:deps.appServerClient,
      ...(deps.cronRuntime?{runtime:deps.cronRuntime}:{})});

    registerUsageRoutes(secured, { env: deps.env, usage: backendUsage });
    registerProviderManagementRoutes(secured, deps.providerManagement);
    registerDecisionModelRoutes(secured, deps.decisionModel ?? new DecisionModel(nexusHome));

    secured.get("/api/mcp/connections", async (request, reply) => {
      reply.header("Cache-Control","private, no-store");
      try {
        return await listMcpServers((request.query as {check?:string}|undefined)?.check==="true");
      } catch {
        return reply.code(503).send({ error: "shared_mcp_configuration_unavailable" });
      }
    });

  });

  return { app, runtime };
}
