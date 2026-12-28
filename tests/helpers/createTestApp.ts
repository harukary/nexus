import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { FastifyInstance } from "fastify";

import type { CodexControlClient } from "../../src/backends/appserver/client.js";
import type { AgentBackendPort, BackendKind } from "../../src/backends/port.js";
import type { RuntimeConversationSender } from "../../src/conversations/service.js";
import type { CronRuntime } from "../../src/runtime/cron-runtime.js";
import { ApprovalManager } from "../../src/approval/manager.js";
import { loadEnv } from "../../src/config/env.js";
import type { Env } from "../../src/config/env.js";
import { EventBus } from "../../src/core/event-bus.js";
import { createApp } from "../../src/server/http/app.js";
import type { ProviderManagement } from "../../src/server/provider-management.js";
import type { DecisionModel } from "../../src/runtime/decision-model.js";
import type { SqliteStore } from "../../src/storage/sqlite.js";
import { createTestStore } from "./createTestStore.js";

export interface TestAppContext {
  app: FastifyInstance;
  store: SqliteStore;
  env: Env;
  eventBus: EventBus;
  approvalManager: ApprovalManager;
  appServerClient: AgentBackendPort;
  codexControlClient: CodexControlClient;
  close: () => Promise<void>;
}

export interface TestAppOptions {
  resolveOpencodeRootSession?: (sessionId: string) => string;
  providerManagement?:ProviderManagement;
  decisionModel?:DecisionModel;
  env?: Partial<Record<string, string>>;
  backend?: Partial<AgentBackendPort>;
  codexControl?: Partial<CodexControlClient>;
  readClaudeRuntimeSkills?: (input: { cwd: string; forceReload: boolean }) => Promise<Array<{ name: string; description: string }>>;
  repoRoot?: string;
  onConversationSendAccepted?: (input: {backend:BackendKind;threadId:string;turnId?:string})=>void;
  registerConversationSender?: (sender:RuntimeConversationSender)=>void;
  createCronRuntime?: (deps:{store:SqliteStore; eventBus:EventBus; appServerClient:AgentBackendPort})=>CronRuntime;
}

const DEFAULT_ENV: Record<string, string> = {
  GATEWAY_AUTH_TOKEN: "test-token",
};

function createBackendStub(overrides: Partial<AgentBackendPort> = {}): AgentBackendPort {
  return {
    async sendUserMessage() {
      throw new Error("Unexpected test backend sendUserMessage");
    },
    async resumeConversation() {
      throw new Error("Unexpected test backend resumeConversation");
    },
    async waitUntilThreadIdle() {
      throw new Error("Unexpected test backend waitUntilThreadIdle");
    },
    async submitApproval() {
      throw new Error("Unexpected test backend submitApproval");
    },
    async listModels() {
      return { data: [], hasMore: false, nextCursor: null };
    },
    async readAccountRateLimits() {
      return { rateLimits: { limitId: "codex", primary: {
        usedPercent: 20, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 18000
      }, secondary: null }, rateLimitsByLimitId: null };
    },
    async close() {},
    ...overrides
  };
}

function createCodexControlStub(overrides: Partial<CodexControlClient> = {}): CodexControlClient {
  return {
    async listSkills() {
      return [];
    },
    async listMcpServerStatus() {
      return { data: [], nextCursor: null };
    },
    async reloadMcpServers() {
      throw new Error("Unexpected test backend reloadMcpServers");
    },
    async readConfig() {
      return { config: {}, origins: {}, layers: [], merged: {} };
    },
    async writeConfigValue() {
      throw new Error("Unexpected test backend writeConfigValue");
    },
    ...overrides
  };
}

/** Injection has no listening socket. Treat fixture readiness as the bind boundary. */
export function createTestHttpApp(options: Parameters<typeof createApp>[0]): FastifyInstance {
  const { app, runtime } = createApp(options);
  app.addHook("onReady", () => runtime.start());
  return app;
}

export function createTestApp(options: TestAppOptions = {}): TestAppContext {
  const repoRoot = options.repoRoot ?? fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-test-repo-")));
  const shouldCleanupRepoRoot = options.repoRoot === undefined;
  fs.mkdirSync(repoRoot, { recursive: true });
  if (!fs.existsSync(path.join(repoRoot, "package.json"))) {
    fs.writeFileSync(path.join(repoRoot, "package.json"), JSON.stringify({ name: "nexus-test" }), "utf8");
  }

  const store = createTestStore();
  const env = loadEnv({
    ...DEFAULT_ENV,
    NEXUS_HOME: repoRoot,
    CODEX_WORKSPACE_PATH: path.join(repoRoot, "artifacts"),
    CODEX_HOME: path.join(repoRoot, ".codex"),
    CLAUDE_HOME: path.join(repoRoot, ".claude"),
    OPENCODE_HOME: path.join(repoRoot, ".config", "opencode"),
    NEXUS_CONTEXT_HOME: path.join(repoRoot, ".nexus"),
    SQLITE_PATH: ":memory:",
    ...options.env
  });
  fs.mkdirSync(env.CODEX_WORKSPACE_PATH, { recursive: true });
  fs.mkdirSync(env.CODEX_HOME, { recursive: true });
  fs.mkdirSync(env.OPENCODE_HOME, { recursive: true });
  fs.mkdirSync(env.NEXUS_CONTEXT_HOME, { recursive: true });

  const eventBus = new EventBus();
  const approvalManager = new ApprovalManager(store);
  const appServerClient = createBackendStub(options.backend);
  const codexControlClient = createCodexControlStub(options.codexControl);
  const cronRuntime = options.createCronRuntime?.({store,eventBus,appServerClient});
  const app = createTestHttpApp({
    ...(options.providerManagement?{providerManagement:options.providerManagement}:{}),
    ...(options.decisionModel?{decisionModel:options.decisionModel}:{}),
    ...(options.resolveOpencodeRootSession?{resolveOpencodeRootSession:options.resolveOpencodeRootSession}:{}),
    env,
    repoRoot,
    store,
    approvalManager,
    appServerClient,
    codexControlClient,
    ...(cronRuntime?{cronRuntime}:{}),
    readClaudeRuntimeSkills: options.readClaudeRuntimeSkills ?? (async () => []),
    eventBus,
    antigravityHome: path.join(repoRoot, ".antigravity-home"),
    ...(options.onConversationSendAccepted
      ? {onConversationSendAccepted:options.onConversationSendAccepted} : {}),
    ...(options.registerConversationSender
      ? {registerConversationSender:options.registerConversationSender} : {}),
  });

  return {
    app,
    store,
    env,
    eventBus,
    approvalManager,
    appServerClient,
    codexControlClient,
    close: async () => {
      await app.close();
      store.close();
      if (shouldCleanupRepoRoot) {
        fs.rmSync(repoRoot, { recursive: true, force: true });
      }
    }
  };
}
