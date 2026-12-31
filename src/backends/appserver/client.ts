import type { ApprovalCapabilities, ApprovalSubmission } from "../../approval/capabilities.js";
import { SIDE_QUESTION_TIMEOUT_MS, sideQuestionPrompt } from "../side-question.js";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { assertSyncPathWithinRoot } from "../../context/sync-tree.js";
import { isWithinRoot } from "../../projects/workspace-reader.js";
import { skillDirectoryNames } from "../skill-paths.js";
import { CodexAssistantStream } from "../codex/assistant-stream.js";
import { codexToolPreview, type ToolPreview } from "../work-preview.js";
import { getNestedRecord, pickString } from "../../core/payload.js";
import { ApprovalContextMissingError, BackendMessageNotSentError, BackendSessionUnavailableError, BackendTurnConflictError } from "../send-error.js";
import type { BackendQuestionRequest } from "../port.js";
import {observeNativeTaskPolicy,policyForTurn,type NativeTaskPolicy} from "../codex/task-delegation.js";

import { z } from "zod";
import type {
  AgentConversationClient,
  BackendKind,
  CodexSkillInput,
  SessionMcpOverrides,
  SessionTurnOverrides,
  ThreadGoalStatus,
  ThreadRunState,
  BackendTurnObservation,
  TaskDelegationMode,
  ThreadGoal,
  AccountRateLimitsResponse,
  ListModelsResponse
} from "../contract.js";
import {
  isOpenRouterModel,
  OPENROUTER_API_KEY_ENV,
  OPENROUTER_MODELS,
  OPENROUTER_PROVIDER_ID,
  openRouterCodexConfig
} from "../codex/openrouter-model.js";
export type { ApprovalMethod } from "../../approval/types.js";
import type { ApprovalMethod } from "../../approval/types.js";

const CODEX_MCP_SERVER_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
const CODEX_RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function validateCodexDisabledMcpServers(mcp: SessionMcpOverrides | undefined): string[] {
  const servers = mcp?.disabledServers;
  if (!servers?.length) return [];
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of servers) {
    const name = raw.trim();
    if (!CODEX_MCP_SERVER_KEY_RE.test(name) || CODEX_RESERVED_KEYS.has(name)) {
      throw new BackendMessageNotSentError(`invalid codex MCP override disabledServers: ${JSON.stringify(raw)}`);
    }
    if (!seen.has(name)) {
      seen.add(name);
      normalized.push(name);
    }
  }
  return normalized;
}

const jsonRpcResponseSchema = z.object({
  jsonrpc: z.literal("2.0").optional(),
  id: z.union([z.string(), z.number()]),
  result: z.unknown().optional(),
  error: z
    .object({
      code: z.number(),
      message: z.string(),
      data: z.unknown().optional()
    })
    .optional()
}).refine((v) => v.result !== undefined || v.error !== undefined, {
  message: "response must contain result or error"
});

const codexUsageLimitStreamErrorSchema = z.object({
  threadId: z.string().trim().min(1),
  turnId: z.string().trim().min(1).optional(),
  willRetry: z.boolean().optional(),
  error: z.object({
    message: z.string().trim().min(1),
    codexErrorInfo: z.literal("usageLimitExceeded")
  })
});

const approvalRequestSchema = z.object({
  jsonrpc: z.literal("2.0").optional(),
  method: z.string(),
  id: z.union([z.string(), z.number()]).optional(),
  params: z.record(z.string(), z.unknown()).default({})
});

export interface CodexControlClient {
  getThreadModelProvider?(threadId: string): Promise<string>;

  listSkills(input: {
    cwd?: string;
    forceReload?: boolean;
  }): Promise<SkillsListEntry[]>;

  listMcpServerStatus(input: {
    cursor?: string;
    limit?: number;
  }): Promise<ListMcpServerStatusResponse>;

  reloadMcpServers(): Promise<void>;
  /** Existing committed app runtime registrations; never start/login a provider. */
  listInstalledMcpApps?(): Promise<Array<{id:string;name:string|null;enabled:boolean}>>;

  readConfig(input: {
    cwd?: string;
    includeLayers?: boolean;
  }): Promise<ReadConfigResponse>;

  writeConfigValue(input: {
    keyPath: string;
    value: unknown;
    mergeStrategy?: "replace" | "upsert";
  }): Promise<{ status?: string; version?: string }>;
}

export type AppServerClient = AgentConversationClient & CodexControlClient;

export class ExistingConversationThreadUnavailableError extends BackendSessionUnavailableError {
  constructor(
    public readonly conversationId: string,
    public readonly threadId: string,
    reason: string
  ) {
    super(`existing conversation thread is unavailable: conversationId=${conversationId} threadId=${threadId}; ${reason}`);
    this.name = "ExistingConversationThreadUnavailableError";
  }
}

/** A response received from the native RPC peer, distinct from transport exceptions. */
export class CodexRpcError extends Error {
  constructor(readonly code: number, readonly nativeMessage: string) {
    super(`JSON-RPC error ${code}: ${nativeMessage}`);
    this.name = "CodexRpcError";
  }
}

export class AppServerBusyError extends Error {
  constructor() {
    super("codex app-server is busy");
    this.name = "AppServerBusyError";
  }
}

export interface SkillErrorInfo {
  path: string;
  message: string;
}

export interface SkillMetadata {
  name: string;
  description: string;
  path: string;
  scope: string;
  origin?: "common" | "private_user" | "project" | "system" | "unmanaged";
  enabled: boolean;
}

export interface SkillsListEntry {
  cwd: string;
  skills: SkillMetadata[];
  errors: SkillErrorInfo[];
}

export interface McpServerStatus {
  name: string;
  tools: Record<string, unknown>;
  resources: unknown[];
  resourceTemplates: unknown[];
  authStatus?: unknown;
}

export interface ListMcpServerStatusResponse {
  data: McpServerStatus[];
  nextCursor: string | null;
}

export interface ReadConfigResponse {
  config: Record<string, unknown>;
  origins: Record<string, unknown>;
  layers?: unknown[];
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
  timer: NodeJS.Timeout;
}

const threadGoalStatusSchema = z.enum(["active", "paused", "blocked", "usageLimited", "budgetLimited", "complete"]);

const threadGoalSchema = z.object({
  threadId: z.string(),
  objective: z.string(),
  status: threadGoalStatusSchema,
  tokenBudget: z.number().nullable(),
  tokensUsed: z.number(),
  timeUsedSeconds: z.number(),
  createdAt: z.number(),
  updatedAt: z.number()
});

const accountRateLimitWindowSchema = z.object({
  usedPercent: z.number(),
  windowDurationMins: z.number().nullable().optional().default(null),
  resetsAt: z.number().nullable().optional().default(null)
});

const accountRateLimitSnapshotSchema = z.object({
  primary: accountRateLimitWindowSchema.nullable(),
  secondary: accountRateLimitWindowSchema.nullable(),
  limitId: z.string().nullable().optional(),
  limitName: z.string().nullable().optional(),
  planType: z.string().nullable().optional()
}).passthrough();

type StreamFailurePayload = {
  workspace_id: string;
  thread_id: string;
  turnId?: string;
  item: {
    type: "agentMessage";
    id: string;
    text: string;
    mediaUrls: string[];
  };
};

/** Legacy v1 methods use another decision vocabulary, so they keep the two universal answers. */
function codexApprovalCapabilities(method: string, params: Record<string, unknown>): ApprovalCapabilities {
  if (method === "execCommandApproval" || method === "applyPatchApproval") {
    return { actions: ["accept", "decline"], declineEffect: "unknown", message: false };
  }
  const permission = method !== "item/commandExecution/requestApproval" && method !== "item/fileChange/requestApproval";
  const offered = Array.isArray(params.availableDecisions) ? params.availableDecisions : null;
  const offers = (decision: string) => !offered || offered.includes(decision);
  const session = permission || offers("acceptForSession");
  const command = typeof params.command === "string" ? params.command : null;
  return {
    actions: ["accept", ...(session ? ["accept_always" as const] : []), "decline",
      ...(!permission && offers("cancel") ? ["interrupt" as const] : [])],
    declineEffect: "continue",
    message: false,
    ...(session ? { remember: { scope: "session" as const, targets: command ? [command] : [] } } : {})
  };
}

export interface ApprovalRequestEvent {
  requestKey: string;
  workspaceId: string;
  threadId: string;
  turnId: string;
  backendKind: BackendKind;
  method: ApprovalMethod;
  payloadJson: string;
}

export interface QuestionRequestEvent {
  backendKind?: BackendKind;
  requestId: string;
  workspaceId: string;
  threadId: string;
  prompts: Array<{
    question: string;
    header: string;
    options: Array<{ label: string; description: string }>;
    multiple?: boolean;
    custom?: boolean;
  }>;
}

export interface AppServerStreamEvent {
  method: string;
  payloadJson: string;
}

interface StdioClientOptions {
  command: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  isolatedHome?: string;
  /** Host-owned selection for sends without an explicit Thread model.
   * Standalone native callers can omit it and leave selection to Codex. */
  resolveDefaultModel?: () => Promise<string> | string;
  threadStartDeveloperInstructions?: string;
  requestTimeoutMs?: number;
  threadStartTimeoutMs?: number;
  resolveThreadId?: (input: { workspaceId: string; conversationId: string }) => string | null;
  rememberThreadBinding?: (input: { workspaceId: string; conversationId: string; threadId: string }) => void;
  forgetThreadBinding?: (input: { workspaceId: string; conversationId: string }) => void;
  onApprovalRequest?: (event: ApprovalRequestEvent) => void;
  onQuestionRequest?: (event: QuestionRequestEvent) => void;
  onStreamEvent?: (event: AppServerStreamEvent) => void;
  onProcessExit?: (event: { code: number | null; signal: NodeJS.Signals | null }) => void;
  onStderrLine?: (line: string) => void;
  onConversationRebound?: (event: {
    workspaceId: string;
    conversationId: string;
    previousThreadId: string;
    nextThreadId: string;
    reason: string;
  }) => void;
}

export class StdioAppServerClient implements AppServerClient {
  private readonly requestTimeoutMs: number;
  private readonly threadStartTimeoutMs: number;
  private readonly initializeTimeoutMs: number;

  private process: ChildProcessWithoutNullStreams | null = null;
  private readonly pending = new Map<string | number, PendingRequest>();
  private readonly pendingApprovalByKey = new Map<string, string | number>();
  private readonly permissionProfilesByKey = new Map<string, Record<string, unknown>>();
  private readonly pendingQuestions = new Map<string, {
    request: BackendQuestionRequest; rpcId: string | number; questionIds: string[];
  }>();
  private readonly conversationThreadMap = new Map<string, string>();
  private readonly modelProviderByThread = new Map<string, string>();
  private readonly toolConfigByThread = new Map<string, Record<string, unknown>>();
  private readonly providerConfigLoadedByThread = new Set<string>();
  private readonly activeTurnByThread = new Map<string, string>();
  private readonly taskPolicyByThread = new Map<string,NativeTaskPolicy>();
  private readonly taskPolicyByTurn = new Map<string,{turnId:string;mode:TaskDelegationMode}>();
  private readonly assistantStream = new CodexAssistantStream();
  private readonly workPreviews = new Map<string, Map<string, ToolPreview>>();
  private readonly compactingThreads = new Set<string>();
  /** Ephemeral side-question threads. Their events never reach the conversation feed. */
  private readonly sideThreads = new Map<string, (method: string, params: Record<string, unknown>) => void>();
  private nextId = 1;
  private stdoutBuffer = "";
  private malformedStdoutLines = 0;
  private malformedStderrLines = 0;
  private readonly threadRecoveryMaxAttempts = 3;

  constructor(private readonly options: StdioClientOptions) {
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
    this.threadStartTimeoutMs = options.threadStartTimeoutMs ?? 30 * 60_000;
    this.initializeTimeoutMs = Math.max(this.requestTimeoutMs, 60_000);
  }

  async start(): Promise<void> {
    await this.ensureStarted();
  }

  getTaskDelegationMode(input:{threadId:string;turnId:string}):TaskDelegationMode {
    const observed=this.taskPolicyByTurn.get(input.threadId);
    return this.process&&observed?.turnId===input.turnId?observed.mode:"unverified";
  }

  private prepareTaskPolicy(threadId:string,overrides?:SessionTurnOverrides):NativeTaskPolicy {
    this.taskPolicyByTurn.delete(threadId);
    const policy=policyForTurn(this.taskPolicyByThread.get(threadId),overrides);
    // Overrides can persist into subsequent turns. Retain a conservative
    // classification until a new authoritative thread response arrives.
    this.taskPolicyByThread.set(threadId,policy);
    return policy;
  }

  clearConversationBinding(input: { workspaceId: string; conversationId: string }): void {
    const old=this.conversationThreadMap.get(this.conversationKey(input.workspaceId,input.conversationId));
    if(old){this.taskPolicyByThread.delete(old);this.taskPolicyByTurn.delete(old);}
    this.conversationThreadMap.delete(this.conversationKey(input.workspaceId, input.conversationId));
    this.options.forgetThreadBinding?.(input);
  }

  async sendUserMessage(input: {
    workspaceId: string;
    conversationId: string;
    message: string;
    codexSkill?: CodexSkillInput;
    overrides?: SessionTurnOverrides;
    requireStart?: boolean;
    beforeDispatch?: () => void;
  }): Promise<{ turnId: string; threadId: string }> {
    try { await this.ensureStarted(); }
    catch (error) { throw new BackendMessageNotSentError(error instanceof Error ? error.message : String(error), { cause: error }); }

    let model: string | undefined;
    const buildTurnStartInput = (threadId: string) => {
      const overrides = input.overrides;
      return {
        threadId,
        input: [
          {
            type: "text",
            text: input.message
          },
          ...(input.codexSkill ? [{ type: "skill", ...input.codexSkill }] : [])
        ],
        ...(overrides?.cwd ? { cwd: overrides.cwd } : {}),
        ...(overrides?.approvalPolicy ? { approvalPolicy: overrides.approvalPolicy } : {}),
        ...(model ? { model } : {}),
        ...(overrides?.reasoningEffort ? { effort: overrides.reasoningEffort } : {}),
        ...(overrides?.sandboxMode
          ? {
              sandboxPolicy: this.buildSandboxPolicyInput(overrides.sandboxMode)
            }
          : {})
      };
    };

    const parseTurnId = (result: unknown): string => {
      const parsed = z
        .object({
          turn: z
            .object({
              id: z.string()
            })
            .optional(),
          turn_id: z.string().optional(),
          turnId: z.string().optional()
        })
        .safeParse(result);
      const turnId = parsed.success ? parsed.data.turn?.id ?? parsed.data.turn_id ?? parsed.data.turnId : undefined;
      if (!turnId) {
        throw new Error("turn/start response does not contain turn id");
      }
      return turnId;
    };

    let threadId: string;
    try {
      const { config: sessionConfig, hasPersonalSkills } = await this.sessionToolConfig(input.overrides);
      model=input.overrides?.model ?? await this.options.resolveDefaultModel?.();
      threadId = await this.getOrCreateThread(input.workspaceId,input.conversationId,model??null,input.overrides?.cwd,sessionConfig,hasPersonalSkills);
      if (input.requireStart) {
        const state = await this.getThreadRunState({ threadId });
        if (state.running || state.compacting) throw new BackendTurnConflictError("busy");
      }
      input.beforeDispatch?.();
    } catch (error) {
      if (error instanceof BackendMessageNotSentError) throw error;
      throw new BackendMessageNotSentError(error instanceof Error ? error.message : String(error), {cause:error});
    }

    try {
      const policy=this.prepareTaskPolicy(threadId,input.overrides);
      const result = await this.request("turn/start", buildTurnStartInput(threadId));
      const turnId = parseTurnId(result);
      this.taskPolicyByTurn.set(threadId,{turnId,mode:policy.mode});
      this.activeTurnByThread.set(threadId, turnId);
      return { turnId, threadId };
    } catch (error) {
      // A transport failure can hide an accepted turn. Only explicit missing
      // thread errors prove that resubmitting this message is safe.
      if (!this.isThreadRecoverableError(error)) {
        throw this.classifyStartError(error);
      }

      let lastError: unknown = error;
      for (let attempt = 1; attempt <= this.threadRecoveryMaxAttempts; attempt += 1) {
        try {
          await this.ensureStarted();
          const resumed = await this.resumeThreadById(threadId, 1_200);
          const recoveredThreadId = resumed.threadId;
          if(recoveredThreadId!==threadId)throw new ExistingConversationThreadUnavailableError(input.conversationId,threadId,"resume returned a different native thread");
          input.beforeDispatch?.();
          const policy=this.prepareTaskPolicy(recoveredThreadId,input.overrides);
          const recovered = await this.request("turn/start", buildTurnStartInput(recoveredThreadId));
          const turnId = parseTurnId(recovered);
          this.taskPolicyByTurn.set(recoveredThreadId,{turnId,mode:policy.mode});
          threadId = recoveredThreadId;
          this.conversationThreadMap.set(this.conversationKey(input.workspaceId, input.conversationId), threadId);
          this.options.rememberThreadBinding?.({
            workspaceId: input.workspaceId,
            conversationId: input.conversationId,
            threadId
          });
          this.activeTurnByThread.set(threadId, turnId);
          return { turnId, threadId };
        } catch (retryError) {
          if (!this.isThreadRecoverableError(retryError)) throw this.classifyStartError(retryError);
          lastError = retryError;
          if (attempt >= this.threadRecoveryMaxAttempts) {
            break;
          }
          await this.delay(250 * attempt);
        }
      }

      const reason = lastError instanceof Error ? lastError.message : "unknown error";
      this.emitBackendFailure({
        workspaceId: input.workspaceId,
        threadId,
        message: `codex error: ${reason}`
      });
      throw new ExistingConversationThreadUnavailableError(input.conversationId, threadId, reason);
    }
  }

  private classifyStartError(error: unknown): unknown {
    if (error instanceof CodexRpcError && error.code === -32600 &&
        /^(?:thread already has active turn|conversation already has active turn|active turn is already running)$/i.test(error.nativeMessage.trim())) {
      return new BackendTurnConflictError("busy", {cause:error});
    }
    return error;
  }

  private async resumeThreadById(threadId: string, timeoutMs?: number, toolConfig = this.toolConfigByThread.get(threadId)): Promise<{ threadId: string }> {
    const developerInstructions = this.getDeveloperInstructions();
    const provider = this.options.env?.[OPENROUTER_API_KEY_ENV]?.trim()
      ? this.modelProviderByThread.get(threadId) ?? await this.readThreadModelProvider(threadId)
      : null;
    const config = {
      ...(provider === OPENROUTER_PROVIDER_ID ? openRouterCodexConfig() : {}),
      ...toolConfig
    };
    const threadResumeParams = {
      threadId,
      ...(developerInstructions.length > 0 ? { developerInstructions } : {}),
      ...(provider === OPENROUTER_PROVIDER_ID ? { modelProvider: OPENROUTER_PROVIDER_ID } : {}),
      ...(Object.keys(config).length > 0 ? { config } : {})
    };

    const result = await this.request("thread/resume", threadResumeParams, timeoutMs ?? this.threadStartTimeoutMs);
    if (provider === OPENROUTER_PROVIDER_ID) {
      this.modelProviderByThread.set(threadId, provider);
      this.providerConfigLoadedByThread.add(threadId);
    }
    const resumedId=this.parseThreadId(result,"thread/resume");
    this.taskPolicyByThread.delete(threadId);
    this.taskPolicyByTurn.delete(threadId);
    if(resumedId===threadId)this.taskPolicyByThread.set(threadId,observeNativeTaskPolicy(result));
    return {threadId:resumedId};
  }

  private buildSandboxPolicyInput(mode: SessionTurnOverrides["sandboxMode"]): { type: string } {
    if (mode === "read-only") {
      return { type: "readOnly" };
    }
    if (mode === "danger-full-access") {
      return { type: "dangerFullAccess" };
    }
    return { type: "workspaceWrite" };
  }

  async resumeConversation(input: {
    workspaceId: string;
    conversationId: string;
    overrides?: SessionTurnOverrides;
  }): Promise<{ threadId: string }> {
    await this.ensureStarted();

    const threadId = this.getExistingThreadId(input.workspaceId, input.conversationId);
    if (!threadId) {
      throw new Error(`conversation thread not found for conversationId: ${input.conversationId}`);
    }
    const { config } = await this.sessionToolConfig(input.overrides);
    this.rememberToolConfig(threadId, config);

    let lastError: unknown = null;
    for (let attempt = 1; attempt <= this.threadRecoveryMaxAttempts; attempt += 1) {
      try {
        await this.ensureStarted();
        const { threadId: resumedThreadId } = await this.resumeThreadById(threadId, this.threadStartTimeoutMs);
        if(resumedThreadId!==threadId)throw new ExistingConversationThreadUnavailableError(input.conversationId,threadId,"resume returned a different native thread");
        this.conversationThreadMap.set(this.conversationKey(input.workspaceId, input.conversationId), resumedThreadId);
        this.options.rememberThreadBinding?.({
          workspaceId: input.workspaceId,
          conversationId: input.conversationId,
          threadId: resumedThreadId
        });
        return { threadId: resumedThreadId };
      } catch (error) {
        lastError = error;
        if (!this.isThreadRecoveryRetryableError(error) || attempt >= this.threadRecoveryMaxAttempts) {
          break;
        }
        await this.delay(250 * attempt);
      }
    }
    throw lastError instanceof Error ? lastError : new Error("thread/resume failed");
  }

  async forkThread(input: {
    sourceThreadId: string;
    persistExtendedHistory?: boolean;
  }): Promise<{ threadId: string }> {
    await this.ensureStarted();
    const result = await this.request(
      "thread/fork",
      {
        threadId: input.sourceThreadId,
        ...(input.persistExtendedHistory !== undefined ? { persistExtendedHistory: input.persistExtendedHistory } : {})
      },
      this.threadStartTimeoutMs
    );
    return { threadId: this.parseThreadId(result, "thread/fork") };
  }

  async askSide(input: { threadId: string; question: string; model?: string }): Promise<{ answer: string }> {
    await this.ensureStarted();
    const forked = await this.request("thread/fork", {
      threadId: input.threadId, ephemeral: true, excludeTurns: true, sandbox: "read-only", approvalPolicy: "never",
      ...(input.model ? { model: input.model } : {})
    }, this.threadStartTimeoutMs);
    const sideId = this.parseThreadId(forked, "thread/fork");
    let answer = "";
    let timer: NodeJS.Timeout | undefined;
    try {
      const done = new Promise<void>((resolve, reject) => {
        timer = setTimeout(() => reject(new Error("side_question_timeout")), SIDE_QUESTION_TIMEOUT_MS);
        this.sideThreads.set(sideId, (method, params) => {
          const item = getNestedRecord(params, "item");
          if (method === "item/completed" && pickString(item, ["type"]) === "agentMessage") answer = pickString(item, ["text"]) ?? answer;
          if (method === "turn/completed" || method === "turn/failed") {
            const status = pickString(getNestedRecord(params, "turn"), ["status"]);
            if (method === "turn/failed" || status === "failed" || status === "interrupted") reject(new Error("side_question_failed"));
            else resolve();
          }
        });
      });
      done.catch(() => {});
      await this.request("turn/start", { threadId: sideId, input: [{ type: "text", text: sideQuestionPrompt(input.question) }] });
      await done;
    } finally {
      clearTimeout(timer);
      // Unsubscribing unloads the ephemeral thread; late events are no longer routed anywhere.
      await this.request("thread/unsubscribe", { threadId: sideId }).catch(() => {});
      this.sideThreads.delete(sideId);
    }
    if (!answer.trim()) throw new Error("side_question_failed");
    return { answer };
  }

  async compactThread(input: { threadId: string }): Promise<void> {
    await this.ensureStarted();
    // A restarted app-server does not have the thread loaded until it is resumed.
    await this.resumeThreadById(input.threadId);
    await this.request("thread/compact/start", { threadId: input.threadId });
  }

  async waitUntilThreadIdle(input: {
    threadId: string;
    timeoutMs?: number;
    pollIntervalMs?: number;
  }): Promise<void> {
    await this.ensureStarted();

    const timeoutMs = Math.max(1_000, input.timeoutMs ?? this.threadStartTimeoutMs);
    const pollIntervalMs = Math.max(200, input.pollIntervalMs ?? 1_000);
    const deadline = Date.now() + timeoutMs;

    while (true) {
      const snapshot = await this.readThreadSnapshot(input.threadId);
      if (snapshot.turnId) {
        this.activeTurnByThread.set(input.threadId, snapshot.turnId);
      } else {
        this.activeTurnByThread.delete(input.threadId);
      }
      if (!snapshot.running && !this.compactingThreads.has(input.threadId)) {
        return;
      }

      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new Error(`waitUntilThreadIdle timed out for threadId: ${input.threadId}`);
      }

      await this.delay(Math.min(pollIntervalMs, remainingMs));
    }
  }

  async interruptTurn(input: { threadId: string; turnId: string }): Promise<void> {
    await this.ensureStarted();
    try {
      await this.request("turn/interrupt", { threadId: input.threadId, turnId: input.turnId });
    } catch (error) {
      if (!(error instanceof Error) || !/no active turn to interrupt/i.test(error.message)) throw error;
      const state = await this.readThreadSnapshot(input.threadId);
      if (state.running || this.compactingThreads.has(input.threadId)) throw error;
      this.activeTurnByThread.delete(input.threadId);
    }
  }

  async getActiveTurn(input: {
    threadId: string;
  }): Promise<{ turnId: string } | null> {
    await this.ensureStarted();

    const cachedTurnId = this.activeTurnByThread.get(input.threadId);
    if (cachedTurnId) {
      return { turnId: cachedTurnId };
    }

    try {
      const snapshot = await this.readThreadSnapshot(input.threadId);
      if (snapshot.turnId) {
        this.activeTurnByThread.set(input.threadId, snapshot.turnId);
        return { turnId: snapshot.turnId };
      }
      if (!snapshot.running) {
        this.activeTurnByThread.delete(input.threadId);
        return null;
      }
      // Running but turn id unknown: avoid includeTurns=true probe that forces rollout read.
      return null;
    } catch (error) {
      if (this.isThreadRecoverableError(error)) {
        return null;
      }
      throw error;
    }
  }

  async getThreadRunState(input: {
    threadId: string;
  }): Promise<ThreadRunState> {
    await this.ensureStarted();

    const cachedTurnId = this.activeTurnByThread.get(input.threadId);
    if (cachedTurnId) {
      return {
        running: true,
        turnId: cachedTurnId,
        ...(this.compactingThreads.has(input.threadId) ? { compacting: true } : {})
      };
    }

    const snapshot = await this.readThreadSnapshot(input.threadId);
    if (snapshot.turnId) {
      this.activeTurnByThread.set(input.threadId, snapshot.turnId);
      return {
        running: true,
        turnId: snapshot.turnId,
        ...(this.compactingThreads.has(input.threadId) ? { compacting: true } : {})
      };
    }
    if (snapshot.running) {
      return {
        running: true,
        ...(this.compactingThreads.has(input.threadId) ? { compacting: true } : {})
      };
    }
    if (this.compactingThreads.has(input.threadId)) {
      return { running: true, compacting: true };
    }
    this.activeTurnByThread.delete(input.threadId);
    return { running: false };
  }

  async observeTurn(input: { threadId: string; turnId: string }): Promise<BackendTurnObservation> {
    await this.ensureStarted();
    // Query the native transcript only during explicit reconciliation. The ordinary
    // live-state path deliberately avoids reading complete turn histories.
    let result: unknown;
    try {
      result = await this.request("thread/read", {threadId: input.threadId, includeTurns: true});
    } catch (error) {
      if (this.isThreadRecoverableError(error)) return "unknown";
      throw error;
    }
    const parsed = z.object({thread:z.object({
      id:z.string(), turns:z.array(z.object({id:z.string(),status:z.string()}))
    })}).safeParse(result);
    if (!parsed.success || parsed.data.thread.id !== input.threadId) return "unknown";
    const matches=parsed.data.thread.turns.filter(turn=>turn.id===input.turnId);
    if (matches.length!==1) return "unknown";
    switch (matches[0]!.status) {
      case "inProgress": return "running";
      case "completed": return "completed";
      case "failed": return "failed";
      case "interrupted": return "interrupted";
      default: return "unknown";
    }
  }

  async steerTurn(input: {
    threadId: string;
    turnId: string;
    message: string;
    codexSkill?: CodexSkillInput;
    beforeDispatch?: () => void;
  }): Promise<{ turnId: string }> {
    try {
      await this.ensureStarted();
      input.beforeDispatch?.();
    } catch (error) {
      if (error instanceof BackendMessageNotSentError) throw error;
      throw new BackendMessageNotSentError(error instanceof Error ? error.message : String(error), {cause:error});
    }
    let result: unknown;
    const buildParams = (expectedTurnId: string) => ({
      threadId: input.threadId,
      expectedTurnId,
      input: [
        {
          type: "text",
          text: input.message
        },
        ...(input.codexSkill ? [{ type: "skill", ...input.codexSkill }] : [])
      ]
    });
    try {
      result = await this.request("turn/steer", buildParams(input.turnId));
    } catch (error) {
      if (error instanceof CodexRpcError && error.code === -32600) {
        const actualTurnId = this.parseActiveTurnMismatch(error, input.turnId);
        if (actualTurnId) {
          this.activeTurnByThread.set(input.threadId, actualTurnId);
          // A rejected input must not be silently redirected to another execution.
          throw new BackendTurnConflictError("changed", {cause:error});
        }
        if (/^no active turn to steer(?:: [^\r\n]+)?$/i.test(error.nativeMessage.trim())) {
          if (this.activeTurnByThread.get(input.threadId) === input.turnId) this.activeTurnByThread.delete(input.threadId);
          throw new BackendTurnConflictError("inactive", {cause:error});
        }
      }
      throw error;
    }
    const parsed = z
      .object({
        turnId: z.string().optional(),
        turn_id: z.string().optional()
      })
      .safeParse(result);
    if (!parsed.success) {
      throw new Error("turn/steer response schema mismatch");
    }
    const turnId = parsed.data.turnId ?? parsed.data.turn_id;
    if (!turnId) {
      throw new Error("turn/steer response does not contain turn id");
    }
    if (turnId !== input.turnId) throw new Error("turn/steer accepted an unexpected turn identity");
    this.activeTurnByThread.set(input.threadId, turnId);
    return { turnId };
  }

  private parseActiveTurnMismatch(error: unknown, expectedTurnId: string): string | null {
    if (!(error instanceof CodexRpcError)) return null;
    const match = error.nativeMessage.trim().match(/^expected active turn id `([^`]+)` but found `([^`]+)`$/i);
    if (!match || match[1] !== expectedTurnId) {
      return null;
    }
    return match[2] ?? null;
  }

  async getThreadGoal(input: { threadId: string }): Promise<{ goal: ThreadGoal | null }> {
    await this.ensureStarted();
    const result = await this.request("thread/goal/get", {
      threadId: input.threadId
    });
    const parsed = z
      .object({
        goal: threadGoalSchema.nullable()
      })
      .safeParse(result);
    if (!parsed.success) {
      throw new Error("thread/goal/get response schema mismatch");
    }
    return parsed.data;
  }

  async setThreadGoal(input: {
    threadId: string;
    objective?: string;
    status?: ThreadGoalStatus;
    tokenBudget?: number | null;
  }): Promise<{ goal: ThreadGoal }> {
    await this.ensureStarted();
    const result = await this.request("thread/goal/set", {
      threadId: input.threadId,
      ...(input.objective !== undefined ? { objective: input.objective } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.tokenBudget !== undefined ? { tokenBudget: input.tokenBudget } : {})
    });
    const parsed = z
      .object({
        goal: threadGoalSchema
      })
      .safeParse(result);
    if (!parsed.success) {
      throw new Error("thread/goal/set response schema mismatch");
    }
    return parsed.data;
  }

  async clearThreadGoal(input: { threadId: string }): Promise<{ cleared: boolean }> {
    await this.ensureStarted();
    const result = await this.request("thread/goal/clear", {
      threadId: input.threadId
    });
    const parsed = z
      .object({
        cleared: z.boolean()
      })
      .safeParse(result);
    if (!parsed.success) {
      throw new Error("thread/goal/clear response schema mismatch");
    }
    return parsed.data;
  }

  async readAccountRateLimits(): Promise<AccountRateLimitsResponse> {
    await this.ensureStarted();
    const result = await this.request("account/rateLimits/read", {});
    const parsed = z.object({
      rateLimits: accountRateLimitSnapshotSchema,
      rateLimitsByLimitId: z.record(z.string(), accountRateLimitSnapshotSchema).nullable().optional().default(null)
    }).safeParse(result);
    if (!parsed.success) {
      throw new Error("account/rateLimits/read response schema mismatch");
    }
    return parsed.data;
  }

  async submitApproval(input: ApprovalSubmission): Promise<void> {
    await this.ensureStarted();

    const id = this.pendingApprovalByKey.get(input.requestKey);
    if (id === undefined) {
      throw new ApprovalContextMissingError(input.requestKey);
    }

    const result=this.permissionProfilesByKey.has(input.requestKey)
      ? { permissions: input.decision === "accept" ? this.permissionProfilesByKey.get(input.requestKey) : {},
          scope: input.action === "accept_always" ? "session" : "turn" }
      : { decision: input.action === "accept_always" ? "acceptForSession" : input.action === "interrupt" ? "cancel" : input.decision };
    // Claim before writing. A failed write may have reached the native process;
    // the caller records uncertainty rather than reusing this local context.
    this.pendingApprovalByKey.delete(input.requestKey);
    this.permissionProfilesByKey.delete(input.requestKey);
    await this.writeResponse({id,result});
  }

  async listPendingQuestions(): Promise<BackendQuestionRequest[]> {
    return [...this.pendingQuestions.values()].map(({ request }) => structuredClone(request));
  }

  async replyQuestion(input: { requestId: string; answers: string[][] }): Promise<boolean> {
    const pending = this.pendingQuestions.get(input.requestId);
    if (!pending) return false;
    if (input.answers.length !== pending.request.prompts.length || input.answers.some((answers, index) => {
      const prompt = pending.request.prompts[index]!;
      return answers.length !== 1 || answers.some((answer) => !answer.trim() ||
        (!prompt.custom && !prompt.options.some((option) => option.label === answer)));
    })) throw new Error("question_answers_invalid");
    this.pendingQuestions.delete(input.requestId);
    await this.writeResponse({ id: pending.rpcId, result: { answers: Object.fromEntries(
      pending.questionIds.map((id, index) => [id, { answers: input.answers[index] }])
    ) } });
    return true;
  }

  async rejectQuestion(input: { requestId: string }): Promise<boolean> {
    const pending = this.pendingQuestions.get(input.requestId);
    if (!pending) return false;
    // The native protocol represents unanswered questions by omitted answer keys.
    this.pendingQuestions.delete(input.requestId);
    await this.writeResponse({ id: pending.rpcId, result: { answers: {} } });
    return true;
  }

  async listSkills(input: {
    cwd?: string;
    forceReload?: boolean;
  }): Promise<SkillsListEntry[]> {
    await this.ensureStarted();

    const result = await this.request("skills/list", {
      ...(input.cwd ? { cwds: [input.cwd] } : {}),
      ...(input.forceReload ? { forceReload: true } : {})
    });

    const parsed = z
      .object({
        data: z.array(
          z.object({
            cwd: z.string(),
            skills: z.array(
              z.object({
                name: z.string(),
                description: z.string(),
                path: z.string(),
                scope: z.string(),
                enabled: z.boolean()
              })
            ),
            errors: z.array(
              z.object({
                path: z.string(),
                message: z.string()
              })
            )
          })
        )
      })
      .safeParse(result);

    if (!parsed.success) {
      throw new Error("skills/list response schema mismatch");
    }
    return parsed.data.data;
  }

  async listWorkspaceApps() {
    const { discoverWorkspaceApps } = await import("../../context/workspace-connectors.js");
    return discoverWorkspaceApps((cursor, timeout) => {
      if (!this.getHealth().processStarted) throw new Error("App inventory unavailable");
      return this.request("app/list", { cursor, limit: 500, forceRefetch: false }, timeout);
    });
  }

  async listMcpServerStatus(input: {
    cursor?: string;
    limit?: number;
  }): Promise<ListMcpServerStatusResponse> {
    await this.ensureStarted();

    const result = await this.request("mcpServerStatus/list", {
      ...(input.cursor ? { cursor: input.cursor } : {}),
      ...(input.limit ? { limit: input.limit } : {})
    });

    const parsed = z
      .object({
        data: z.array(
          z.object({
            name: z.string(),
            tools: z.record(z.string(), z.unknown()),
            resources: z.array(z.unknown()),
            resourceTemplates: z.array(z.unknown()),
            authStatus: z.unknown()
          })
        ),
        nextCursor: z.string().nullable().optional()
      })
      .safeParse(result);

    if (!parsed.success) {
      throw new Error("mcpServerStatus/list response schema mismatch");
    }

    return {
      data: parsed.data.data.map((item) => ({
        name: item.name,
        tools: item.tools,
        resources: item.resources,
        resourceTemplates: item.resourceTemplates,
        ...(item.authStatus !== undefined ? { authStatus: item.authStatus } : {})
      })),
      nextCursor: parsed.data.nextCursor ?? null
    };
  }

  async listInstalledMcpApps(): Promise<Array<{id:string;name:string|null;enabled:boolean}>> {
    if (!this.getHealth().processStarted || this.getHealth().busy) throw new Error("Native app snapshot unavailable");
    const result=await this.request("app/installed",{forceRefresh:false},5000);
    const parsed=z.object({apps:z.array(z.object({id:z.string().min(1).max(256),runtimeName:z.string().max(256).nullable(),enabled:z.boolean()})).max(500)}).safeParse(result);
    if(!parsed.success)throw new Error("Native app snapshot unavailable");
    return parsed.data.apps.map(app=>({id:app.id,name:app.runtimeName,enabled:app.enabled}));
  }

  async reloadMcpServers(): Promise<void> {
    await this.ensureStarted();
    await this.request("config/mcpServer/reload", undefined);
  }

  async listModels(input: {
    cursor?: string;
    limit?: number;
    backend?: BackendKind;
  }): Promise<ListModelsResponse> {
    await this.ensureStarted();

    const result = await this.request("model/list", {
      ...(input.cursor ? { cursor: input.cursor } : {}),
      ...(input.limit ? { limit: input.limit } : {})
    });

    const parsed = z
      .object({
        data: z.array(
          z.object({
            id: z.string(),
            model: z.string(),
            displayName: z.string(),
            description: z.string(),
            isDefault: z.boolean(),
            upgrade: z.string().nullable().optional(),
            supportsPersonality: z.boolean().optional(),
            supportedReasoningEfforts: z
              .array(
                z.object({
                  reasoningEffort: z.string(),
                  description: z.string()
                })
              )
              .optional(),
            defaultReasoningEffort: z.string().optional()
          })
        ),
        nextCursor: z.string().nullable().optional()
      })
      .safeParse(result);

    if (!parsed.success) {
      throw new Error("model/list response schema mismatch");
    }

    const data: ListModelsResponse["data"] = parsed.data.data.map((item) => ({
        id: item.id,
        model: item.model,
        displayName: item.displayName,
        description: item.description,
        isDefault: item.isDefault,
        ...(item.upgrade !== undefined ? { upgrade: item.upgrade } : {}),
        ...(item.supportsPersonality !== undefined ? { supportsPersonality: item.supportsPersonality } : {}),
        ...(item.supportedReasoningEfforts !== undefined ? { supportedReasoningEfforts: item.supportedReasoningEfforts } : {}),
        ...(item.defaultReasoningEffort !== undefined ? { defaultReasoningEffort: item.defaultReasoningEffort } : {})
      }));
    if (!input.cursor && this.options.env?.[OPENROUTER_API_KEY_ENV]?.trim()) {
      for (const entry of OPENROUTER_MODELS) {
        if (data.some((item) => item.model === entry.model)) continue;
        data.push({
          id: `${OPENROUTER_PROVIDER_ID}:${entry.model}`,
          model: entry.model,
          displayName: entry.displayName,
          description: "OpenRouter via Codex",
          isDefault: false,
          supportedReasoningEfforts: []
        });
      }
    }
    return {
      data,
      nextCursor: parsed.data.nextCursor ?? null
    };
  }

  async readConfig(input: {
    cwd?: string;
    includeLayers?: boolean;
  }): Promise<ReadConfigResponse> {
    await this.ensureStarted();

    const result = await this.request("config/read", {
      ...(input.cwd ? { cwd: input.cwd } : {}),
      ...(input.includeLayers ? { includeLayers: true } : {})
    });

    const parsed = z
      .object({
        config: z.record(z.string(), z.unknown()),
        origins: z.record(z.string(), z.unknown()),
        layers: z.array(z.unknown()).optional()
      })
      .safeParse(result);
    if (!parsed.success) {
      throw new Error("config/read response schema mismatch");
    }

    return {
      config: parsed.data.config,
      origins: parsed.data.origins,
      ...(parsed.data.layers !== undefined ? { layers: parsed.data.layers } : {})
    };
  }

  async writeConfigValue(input: {
    keyPath: string;
    value: unknown;
    mergeStrategy?: "replace" | "upsert";
  }): Promise<{ status?: string; version?: string }> {
    await this.ensureStarted();

    this.taskPolicyByThread.clear();
    this.taskPolicyByTurn.clear();
    const result = await this.request("config/value/write", {
      keyPath: input.keyPath,
      value: input.value,
      mergeStrategy: input.mergeStrategy === "replace" ? "replace" : "upsert"
    });

    const parsed = z
      .object({
        status: z.string().optional(),
        version: z.string().optional()
      })
      .safeParse(result);
    if (!parsed.success) {
      throw new Error("config/value/write response schema mismatch");
    }
    return {
      ...(parsed.data.status !== undefined ? { status: parsed.data.status } : {}),
      ...(parsed.data.version !== undefined ? { version: parsed.data.version } : {})
    };
  }

  async close(): Promise<void> {
    if (!this.process) {
      return;
    }

    this.assistantStream.flush((method,payload) => this.emitStreamEvent(method,payload));
    this.process.kill("SIGTERM");
    this.process = null;

    for (const [id, pending] of this.pending.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`request ${String(id)} canceled because app-server client closed`));
    }
    this.pending.clear();
    this.pendingApprovalByKey.clear();
    this.permissionProfilesByKey.clear();
    this.pendingQuestions.clear();
    this.conversationThreadMap.clear();
    this.modelProviderByThread.clear();
    this.providerConfigLoadedByThread.clear();
    this.activeTurnByThread.clear();
    this.taskPolicyByThread.clear();
    this.taskPolicyByTurn.clear();
    this.workPreviews.clear();
    this.compactingThreads.clear();
  }

  async restart(): Promise<{ processStarted: boolean; busy?: boolean }> {
    if (this.getHealth().busy) {
      throw new AppServerBusyError();
    }
    const previous = this.process;
    await this.close();
    if (previous && previous.exitCode === null && previous.signalCode === null) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          previous.removeListener("exit", onExit);
          resolve();
        }, 5_000);
        const onExit = () => {
          clearTimeout(timer);
          resolve();
        };
        previous.once("exit", onExit);
      });
    }
    await this.ensureStarted();
    return this.getHealth();
  }

  getHealth(): { processStarted: boolean; busy: boolean } {
    return {
      processStarted: this.process !== null,
      busy:
        this.pending.size > 0 ||
        this.pendingApprovalByKey.size > 0 ||
        this.pendingQuestions.size > 0 ||
        this.activeTurnByThread.size > 0 ||
        this.compactingThreads.size > 0
    };
  }

  private async ensureStarted(): Promise<void> {
    if (this.process) {
      return;
    }

    let args = this.options.args;
    let env = this.options.env;
    const isolatedHome = this.options.isolatedHome;
    if (isolatedHome) {
      assertSyncPathWithinRoot(path.dirname(path.dirname(isolatedHome)), isolatedHome);
      fs.mkdirSync(isolatedHome, { recursive: true, mode: 0o700 });
      const home = env?.HOME || os.homedir();
      args = ["-c", `shell_environment_policy.set.HOME=${JSON.stringify(home)}`, ...args];
      env = { ...(env ?? process.env), HOME: isolatedHome };
    }
    const child = spawn(this.options.command, args, {
      cwd: this.options.cwd,
      env,
      stdio: "pipe"
    });

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.onStdout(child, chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => this.onStderr(child, chunk));
    child.stdin.on("error", (error) => {
      if (this.process !== child) return;
      this.failAllPending(new Error("app-server stdin write failed", {cause:error}));
      child.kill("SIGTERM");
    });
    const onExit = (code: number | null, signal: NodeJS.Signals | null, startupError?: Error) => {
      if (this.process !== child) {
        return;
      }
      this.assistantStream.flush((method,payload) => this.emitStreamEvent(method,payload));
      for (const [threadId, turnId] of this.activeTurnByThread.entries()) {
        if (!turnId) {
          continue;
        }
        this.emitBackendFailure({
          workspaceId: "default",
          threadId,
          message: `codex error: app-server process exited (code=${String(code)}, signal=${String(signal)})`
        });
      }
      this.failAllPending(startupError ? new Error("app-server process could not start", { cause: startupError })
        : new Error(`app-server process exited (code=${String(code)}, signal=${String(signal)})`));
      this.pendingApprovalByKey.clear();
      this.permissionProfilesByKey.clear();
      this.pendingQuestions.clear();
      this.conversationThreadMap.clear();
      this.modelProviderByThread.clear();
      this.providerConfigLoadedByThread.clear();
      this.activeTurnByThread.clear();
      this.taskPolicyByThread.clear();
      this.taskPolicyByTurn.clear();
      this.workPreviews.clear();
      this.compactingThreads.clear();
      this.process = null;
      this.options.onProcessExit?.({ code, signal });
    };
    child.once("exit", (code, signal) => onExit(code, signal));
    // A missing or non-executable CLI emits error rather than exit. Do not let
    // an unavailable provider terminate the entire gateway process.
    child.on("error", error => onExit(null, null, error));

    this.process = child;

    try {
      await this.request(
        "initialize",
        {
          clientInfo: {
            name: "nexus",
            version: "0.1.0"
          }
        },
        this.initializeTimeoutMs
      );
      this.notify("initialized", {});
    } catch (error) {
      if (this.process === child) {
        this.failAllPending(error instanceof Error ? error : new Error("app-server initialize failed"));
        this.pendingApprovalByKey.clear();
        this.permissionProfilesByKey.clear();
        this.pendingQuestions.clear();
        this.conversationThreadMap.clear();
        this.modelProviderByThread.clear();
        this.providerConfigLoadedByThread.clear();
        this.activeTurnByThread.clear();
        this.taskPolicyByThread.clear();
        this.taskPolicyByTurn.clear();
        this.workPreviews.clear();
        this.compactingThreads.clear();
        this.process = null;
        if (!child.killed) {
          child.kill();
        }
      }
      throw error;
    }
  }

  private onStdout(child: ChildProcessWithoutNullStreams, chunk: string): void {
    if (this.process !== child) {
      return;
    }
    this.stdoutBuffer += chunk;

    while (true) {
      const idx = this.stdoutBuffer.indexOf("\n");
      if (idx < 0) {
        break;
      }

      const line = this.stdoutBuffer.slice(0, idx).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(idx + 1);

      if (!line) {
        continue;
      }

      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch (error) {
        // codex app-server is expected to speak JSON-RPC on stdout. If it emits a non-JSON line,
        // keep it visible without spamming logs.
        this.malformedStdoutLines += 1;
        if (this.malformedStdoutLines <= 3) {
          console.warn("app-server stdout is not valid JSON", {
            line: line.slice(0, 500),
            error: error instanceof Error ? error.message : "unknown error"
          });
        }
        continue;
      }

      this.handleIncomingMessage(message);
    }
  }

  private onStderr(child: ChildProcessWithoutNullStreams, chunk: string): void {
    if (this.process !== child) {
      return;
    }
    for (const raw of chunk.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) {
        continue;
      }
      this.options.onStderrLine?.(line);
      this.malformedStderrLines += 1;
      if (this.malformedStderrLines <= 100) {
        console.error("app-server stderr", {
          line: line.slice(0, 1000)
        });
      }
    }
  }

  private handleIncomingMessage(message: unknown): void {
    const response = jsonRpcResponseSchema.safeParse(message);
    if (response.success) {
      this.handleResponse(response.data);
      return;
    }

    const request = approvalRequestSchema.safeParse(message);
    if (request.success) {
      if (request.data.method === "item/tool/requestUserInput") {
        this.handleQuestionRequest(request.data);
        return;
      }
      if (this.isPotentialApprovalMethod(request.data.method)) {
        this.handlePotentialApprovalRequest(request.data);
        return;
      }
    }

    const notification = z
      .object({
        jsonrpc: z.literal("2.0").optional(),
        method: z.string(),
        params: z.unknown().optional()
      })
      .safeParse(message);
    if (notification.success) {
      this.handleStreamEvent(notification.data.method, notification.data.params);
      return;
    }

    console.warn("app-server unknown message shape", {
      payload: JSON.stringify(message).slice(0, 1000)
    });
  }

  private handleStreamEvent(method: string, params: unknown): void {
    if (this.sideThreads.size && params && typeof params === "object") {
      const payload = params as Record<string, unknown>;
      const side = this.sideThreads.get(pickString(payload, ["threadId", "thread_id"]) ?? pickString(getNestedRecord(payload, "thread"), ["id"]) ?? "");
      if (side) { side(method, payload); return; }
    }
    this.assistantStream.observe(method,params,(event,payload) => this.emitStreamEvent(event,payload));
    this.updateTurnStateFromStream(method, params);
    // The canonical feed consumes cumulative snapshots, not raw token fragments.
    if (method !== "item/agentMessage/delta") this.emitStreamEvent(method,this.normalizeWorkEvent(method, params));
    this.emitUserVisibleCodexStreamFailure(method, params);
  }

  private normalizeWorkEvent(method: string, params: unknown): unknown {
    if (!params || typeof params !== "object" || Array.isArray(params)) return params;
    const payload = params as Record<string, unknown>;
    const threadId = pickString(payload, ["threadId", "thread_id"]);
    const turnId = pickString(payload, ["turnId", "turn_id"]) ?? pickString(getNestedRecord(payload, "turn"), ["id"]);
    if (!threadId || !turnId) return params;
    const key = JSON.stringify([threadId,turnId]);
    if (["turn/completed","turn/failed","codex/event/task_complete","codex/event/turn_aborted"].includes(method)) this.workPreviews.delete(key);
    if (!["item/started","item/completed","item/failed"].includes(method)) return params;
    const item = getNestedRecord(payload, "item");
    const type = pickString(item, ["type"]);
    const id = pickString(item, ["id"]);
    if (!type || !id || !["commandExecution","fileChange","mcpToolCall","dynamicToolCall","webSearch","collabAgentToolCall"].includes(type)) return params;
    const previews = this.workPreviews.get(key) ?? new Map<string,ToolPreview>();
    const preview = codexToolPreview(item, previews.get(id));
    if (method === "item/started") {
      previews.set(id,preview);
      this.workPreviews.set(key,previews);
    } else {
      previews.delete(id);
      if (!previews.size) this.workPreviews.delete(key);
    }
    return {...payload,item:{id,type,status:item?.status,preview}};
  }

  private emitStreamEvent(method: string, params: unknown): void {
    try {
      this.options.onStreamEvent?.({method,payloadJson:JSON.stringify(params ?? null)});
    } catch (error) {
      console.warn("app-server stream event handler error", {
        method,
        message: error instanceof Error ? error.message : "unknown"
      });
    }
  }

  private emitUserVisibleCodexStreamFailure(method: string, params: unknown): void {
    if (method !== "error") {
      return;
    }
    const parsed = codexUsageLimitStreamErrorSchema.safeParse(params);
    if (!parsed.success || parsed.data.willRetry === true) {
      return;
    }
    this.emitBackendFailure({
      workspaceId: "default",
      threadId: parsed.data.threadId,
      ...(parsed.data.turnId ? { turnId: parsed.data.turnId } : {}),
      message: `codex error: ${parsed.data.error.message}`
    });
  }

  private emitBackendFailure(input: { workspaceId: string; threadId: string; turnId?: string; message: string }): void {
    const turnId = input.turnId ?? this.activeTurnByThread.get(input.threadId);
    this.options.onStreamEvent?.({
      method: "item/completed",
      payloadJson: JSON.stringify({
        workspace_id: input.workspaceId,
        thread_id: input.threadId,
        ...(turnId ? { turnId } : {}),
        item: {
          type: "agentMessage",
          id: "failure",
          text: input.message,
          mediaUrls: []
        }
      } satisfies StreamFailurePayload)
    });
  }

  private handleResponse(message: z.infer<typeof jsonRpcResponseSchema>): void {
    const pending = this.pending.get(message.id);
    if (!pending) {
      return;
    }

    clearTimeout(pending.timer);
    this.pending.delete(message.id);

    if (message.error) {
      pending.reject(new CodexRpcError(message.error.code, message.error.message));
      return;
    }

    pending.resolve(message.result);
  }

  private handlePotentialApprovalRequest(message: z.infer<typeof approvalRequestSchema>): void {
    const method = message.method;
    const isV2Command = method === "item/commandExecution/requestApproval";
    const isV2File = method === "item/fileChange/requestApproval";
    const isV2Permission = method === "item/permissions/requestApproval" || /request[_/]?permissions?/i.test(method);
    const isV1Command = method === "execCommandApproval";
    const isV1File = method === "applyPatchApproval";
    const isCommand = isV2Command || isV1Command;
    const isFile = isV2File || isV1File;
    const isPermission = isV2Permission;

    if (!isCommand && !isFile && !isPermission) {
      return;
    }

    const requestId = this.resolveApprovalRequestId(message);
    const workspaceId = this.pickString(message.params, ["workspaceId", "workspace_id"]) ?? "default";
    let threadId =
      this.pickString(message.params, ["threadId", "thread_id", "conversationId", "conversation_id"]) ??
      this.pickNestedString(message.params, [["thread", "id"], ["conversation", "id"]]);
    let turnId =
      this.pickString(message.params, ["turnId", "turn_id", "callId", "call_id"]) ??
      this.pickNestedString(message.params, [["turn", "id"]]);

    if (!threadId && turnId) {
      const matched = Array.from(this.activeTurnByThread.entries()).find(([, activeTurnId]) => activeTurnId === turnId);
      if (matched) {
        threadId = matched[0];
      }
    }
    if (!threadId && this.activeTurnByThread.size === 1) {
      threadId = Array.from(this.activeTurnByThread.keys())[0] ?? null;
    }
    if (!turnId && threadId) {
      turnId = this.activeTurnByThread.get(threadId) ?? null;
    }

    if (!workspaceId || !threadId || !turnId) {
      this.emitProtocolWarning("approval request missing required context", {
        method,
        hasWorkspaceId: !!workspaceId,
        hasThreadId: !!threadId,
        hasTurnId: !!turnId,
        params: message.params
      });
      return;
    }

    if (requestId === undefined) {
      this.emitProtocolWarning("approval request missing response id", {
        method,
        threadId,
        turnId,
        params: message.params
      });
      return;
    }

    // RPC identifiers are reusable across native processes; history identifiers are not.
    const requestKey=[...this.pendingApprovalByKey].find(([,id])=>id===requestId)?.[0]??"codex-approval:"+randomUUID();
    this.pendingApprovalByKey.set(requestKey,requestId);
    if (method === "item/permissions/requestApproval") {
      const permissions = z.object({
        network: z.record(z.string(), z.unknown()).nullable().optional(),
        fileSystem: z.record(z.string(), z.unknown()).nullable().optional()
      }).safeParse(message.params.permissions);
      if (!permissions.success) {
        this.pendingApprovalByKey.delete(requestKey);
        this.writeJson({ id: requestId, error: { code: -32602, message: "invalid permission request" } });
        return;
      }
      this.permissionProfilesByKey.set(requestKey, Object.fromEntries(
        Object.entries(permissions.data).filter(([, value]) => value !== null && value !== undefined)
      ));
    }

    if (!this.options.onApprovalRequest) {
      return;
    }

    this.options.onApprovalRequest({
      requestKey,
      workspaceId,
      threadId,
      turnId,
      backendKind: "codex",
      method: isCommand ? "command" : isFile ? "file_change" : "permission",
      payloadJson: JSON.stringify({ ...message.params, capabilities: codexApprovalCapabilities(method, message.params) })
    });
  }

  private handleQuestionRequest(message: z.infer<typeof approvalRequestSchema>): void {
    const params = z.object({
      threadId: z.string().min(1),
      questions: z.array(z.object({
        id: z.string().min(1), header: z.string(), question: z.string(),
        isOther: z.boolean().optional(),
        options: z.array(z.object({ label: z.string(), description: z.string() })).nullable().optional()
      })).min(1)
    }).safeParse(message.params);
    if (message.id === undefined) return;
    if (!params.success || new Set(params.data.questions.map((question) => question.id)).size !== params.data.questions.length) {
      this.writeJson({ id: message.id, error: { code: -32602, message: "invalid user input request" } });
      return;
    }
    const existing = [...this.pendingQuestions.values()].find((pending) => pending.rpcId === message.id);
    // Public IDs survive in durable interaction progress. Keep them
    // independent of native RPC IDs, which are reused after a process restart.
    const requestId = existing?.request.id ?? `codex-${randomUUID()}`;
    const request: BackendQuestionRequest = {
      id: requestId, threadId: params.data.threadId,
      prompts: params.data.questions.map((question) => ({
        question: question.question, header: question.header, options: question.options ?? [],
        multiple: false, custom: question.isOther === true || !question.options?.length
      }))
    };
    this.pendingQuestions.set(requestId, { request, rpcId: message.id,
      questionIds: params.data.questions.map((question) => question.id) });
    try {
      this.options.onQuestionRequest?.({ backendKind: "codex", workspaceId: "default",
        requestId, threadId: request.threadId, prompts: request.prompts });
    } catch (error) {
      console.warn("app-server question event handler error", {
        requestId, message: error instanceof Error ? error.message : "unknown"
      });
    }
  }

  /** Codex does not persist per-thread config, so every reload must send it again. */
  private rememberToolConfig(threadId: string, config: Record<string, unknown>): void {
    if (Object.keys(config).length > 0) this.toolConfigByThread.set(threadId, config);
    else this.toolConfigByThread.delete(threadId);
  }

  private async sessionToolConfig(overrides?: SessionTurnOverrides): Promise<{ config: Record<string, unknown>; hasPersonalSkills: boolean }> {
    const servers = validateCodexDisabledMcpServers(overrides?.mcp);
    const config: Record<string, unknown> = servers.length > 0
      ? { mcp_servers: Object.fromEntries(servers.map((name) => [name, { enabled: false }])) }
      : {};
    const filter = overrides?.skills;
    const ownSkills = overrides?.botHome && path.join(overrides.botHome, ".agents", "skills");
    const cwd = overrides?.cwd ?? this.options.cwd;
    const personalSkills = this.personalProjectSkills(cwd);
    const listed = (filter || ownSkills || personalSkills)
      ? (await this.listSkills({
        ...(cwd ? { cwd } : {}),
        ...(ownSkills || personalSkills ? { forceReload: true } : {})
      })).flatMap((entry) => entry.skills)
      : [];
    // Codex reports the resolved SKILL.md path for linked personal Skills.
    const personalFiles = new Set(personalSkills ? skillDirectoryNames(personalSkills)
      .map((name) => fs.realpathSync.native(path.join(personalSkills, name, "SKILL.md"))) : []);
    const personal = new Set(listed.filter((skill) => personalSkills && (
      isWithinRoot(personalSkills, skill.path) || personalFiles.has(skill.path)
    )).map((skill) => skill.path));
    if (filter || personal.size) {
      // This array replaces the configured one, so Skills already disabled there stay listed.
      config.skills = { config: listed
        .filter((skill) => !skill.enabled || personal.has(skill.path) || (filter && (
          !(ownSkills && skill.scope === "repo" && isWithinRoot(ownSkills, skill.path))
          && (filter.deny?.includes(skill.name) || (filter.allow && !filter.allow.includes(skill.name)))
        )))
        .map((skill) => ({ path: skill.path, enabled: false })) };
    }
    return { config, hasPersonalSkills: personal.size > 0 };
  }

  /** HOME can also be the cwd or a repository root, in which case Codex sees its Skills as project Skills. */
  private personalProjectSkills(cwd?: string): string | undefined {
    if (!this.options.isolatedHome || !cwd) return;
    const home = fs.realpathSync.native(this.options.env?.HOME || os.homedir());
    const directory = fs.realpathSync.native(cwd);
    if (directory === home || (isWithinRoot(home, directory) && fs.existsSync(path.join(home, ".git")))) {
      return path.join(home, ".agents", "skills");
    }
  }

  private async getOrCreateThread(
    workspaceId: string,
    conversationId: string,
    model: string | null,
    cwd?: string,
    toolConfig: Record<string, unknown> = {},
    hasPersonalSkills = false
  ): Promise<string> {
    const wantsOpenRouter = isOpenRouterModel(model);
    if (wantsOpenRouter && !this.options.env?.[OPENROUTER_API_KEY_ENV]?.trim()) {
      throw new Error(`${OPENROUTER_API_KEY_ENV} is required for ${model}`);
    }
    const existing = this.getExistingThreadId(workspaceId, conversationId);
    if (existing) {
      const reloadSkills = hasPersonalSkills && !isDeepStrictEqual(this.toolConfigByThread.get(existing), toolConfig);
      if (reloadSkills) {
        const state = await this.getThreadRunState({ threadId: existing });
        if (state.running || state.compacting) throw new BackendTurnConflictError("busy");
        await this.request("thread/unsubscribe", { threadId: existing });
      }
      if (!reloadSkills) this.rememberToolConfig(existing, toolConfig);
      if (wantsOpenRouter || this.options.env?.[OPENROUTER_API_KEY_ENV]?.trim()) {
        const provider = this.modelProviderByThread.get(existing) ?? await this.readThreadModelProvider(existing);
        this.modelProviderByThread.set(existing, provider);
        if ((provider === OPENROUTER_PROVIDER_ID) !== wantsOpenRouter) {
          throw new Error(`codex model provider changed for conversation ${conversationId}; start a new conversation`);
        }
        if (!reloadSkills && provider === OPENROUTER_PROVIDER_ID && !this.providerConfigLoadedByThread.has(existing)) {
          await this.resumeThreadById(existing, this.threadStartTimeoutMs);
        }
      }
      if (reloadSkills) {
        const resumed = await this.resumeThreadById(existing, this.threadStartTimeoutMs, toolConfig);
        if (resumed.threadId !== existing) {
          throw new ExistingConversationThreadUnavailableError(conversationId, existing, "resume returned a different native thread");
        }
        this.rememberToolConfig(existing, toolConfig);
      }
      return existing;
    }

    const developerInstructions = this.getDeveloperInstructions();
    const config: Record<string, unknown> = {
      ...(wantsOpenRouter ? openRouterCodexConfig() : {}),
      ...toolConfig
    };
    const threadStartParams = {
      ...(cwd?{cwd}:{}),
      ...(developerInstructions.length > 0 ? { developerInstructions } : {}),
      ...(model ? { model } : {}),
      ...(wantsOpenRouter ? { modelProvider: OPENROUTER_PROVIDER_ID } : {}),
      ...(Object.keys(config).length > 0 ? { config } : {})
    };

    const result = await this.request("thread/start", threadStartParams, this.threadStartTimeoutMs);

    const threadId = this.parseThreadId(result, "thread/start");
    this.rememberToolConfig(threadId, toolConfig);
    this.taskPolicyByThread.set(threadId,observeNativeTaskPolicy(result));
    if (wantsOpenRouter) {
      this.modelProviderByThread.set(threadId, OPENROUTER_PROVIDER_ID);
      this.providerConfigLoadedByThread.add(threadId);
    }

    this.conversationThreadMap.set(this.conversationKey(workspaceId, conversationId), threadId);
    this.options.rememberThreadBinding?.({ workspaceId, conversationId, threadId });
    return threadId;
  }

  private async readThreadModelProvider(threadId: string): Promise<string> {
    const result = await this.request("thread/read", { threadId, includeTurns: false });
    const parsed = z.object({ thread: z.object({ modelProvider: z.string().min(1) }) }).safeParse(result);
    if (!parsed.success) {
      throw new Error(`thread/read did not provide modelProvider for ${threadId}`);
    }
    return parsed.data.thread.modelProvider;
  }

  async getThreadModelProvider(threadId: string): Promise<string> {
    await this.ensureStarted();
    return this.readThreadModelProvider(threadId);
  }

  private getDeveloperInstructions(): string {
    return this.options.threadStartDeveloperInstructions?.trim() ?? "";
  }

  private getExistingThreadId(workspaceId: string, conversationId: string): string | null {
    const key = this.conversationKey(workspaceId, conversationId);
    const existing = this.conversationThreadMap.get(key);
    if (existing) {
      return existing;
    }

    const persisted = this.options.resolveThreadId?.({ workspaceId, conversationId }) ?? null;
    if (!persisted) {
      return null;
    }

    this.conversationThreadMap.set(key, persisted);
    return persisted;
  }

  private conversationKey(workspaceId: string, conversationId: string): string {
    // Use a delimiter that won't appear in ids to avoid accidental collisions.
    return `${workspaceId}\u001f${conversationId}`;
  }

  private parseThreadId(result: unknown, methodName: string): string {
    const parsed = z
      .object({
        thread: z
          .object({
            id: z.string()
          })
          .optional(),
        thread_id: z.string().optional(),
        threadId: z.string().optional(),
        id: z.string().optional()
      })
      .safeParse(result);

    const threadId = parsed.success
      ? parsed.data.thread?.id ?? parsed.data.thread_id ?? parsed.data.threadId ?? parsed.data.id
      : undefined;
    if (!threadId) {
      throw new Error(`${methodName} response does not contain thread id`);
    }
    return threadId;
  }

  private async request(method: string, params: unknown, timeoutMs = this.requestTimeoutMs): Promise<unknown> {
    if (!this.process) {
      await this.ensureStarted();
    }
    if (!this.process) {
      throw new Error("app-server process is not started");
    }

    const id = this.nextId++;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`request timed out: ${method}`));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });
      const failed = (error: Error) => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        reject(error);
      };
      try {
        this.writeJson({id,method,params},(error)=>{if(error)failed(error);});
      } catch(error) {
        failed(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private notify(method: string, params: unknown): void {
    this.writeJson({
      method,
      params
    });
  }

  private writeJson(value: unknown, callback?: (error?: Error | null) => void): void {
    if (!this.process) {
      throw new Error("app-server process is not started");
    }
    this.process.stdin.write(`${JSON.stringify(value)}\n`,callback);
  }

  /** Confirms local stream delivery only; JSON-RPC responses have no peer acknowledgement. */
  private writeResponse(value: unknown): Promise<void> {
    return new Promise((resolve,reject)=>{
      this.writeJson(value,error=>error?reject(error):resolve());
    });
  }

  private failAllPending(error: Error): void {
    for (const [id, pending] of this.pending.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`${error.message}; pending id=${String(id)}`));
    }
    this.pending.clear();
  }

  private pickString(record: Record<string, unknown>, keys: string[]): string | undefined {
    for (const key of keys) {
      const value = record[key];
      if (typeof value === "string" && value.length > 0) {
        return value;
      }
    }
    return undefined;
  }

  private parseThreadStatus(value: unknown): "active" | "inactive" | "unknown" {
    if (typeof value === "string") {
      const normalized = value.toLowerCase();
      if (normalized === "active" || normalized === "inprogress") {
        return "active";
      }
      return "inactive";
    }

    if (!value || typeof value !== "object") {
      return "unknown";
    }

    const type = (value as { type?: unknown }).type;
    if (typeof type !== "string") {
      return "unknown";
    }
    if (type === "active") {
      return "active";
    }
    if (type === "idle" || type === "inactive" || type === "notLoaded" || type === "systemError") {
      return "inactive";
    }
    return "unknown";
  }

  private isPotentialApprovalMethod(method: string): boolean {
    return (
      method === "item/commandExecution/requestApproval" ||
      method === "item/fileChange/requestApproval" ||
      method === "item/permissions/requestApproval" ||
      method === "execCommandApproval" ||
      method === "applyPatchApproval" ||
      /request[_/]?permissions?/i.test(method)
    );
  }

  private async readThreadSnapshot(threadId: string): Promise<{ running: boolean; turnId: string | null }> {
    const result = await this.request("thread/read", {
      threadId,
      includeTurns: false
    });

    const parsed = z
      .object({
        thread: z.object({
          status: z.unknown().optional(),
          turns: z
            .array(
              z.object({
                id: z.string().optional(),
                status: z.string().optional()
              })
            )
            .optional()
        })
      })
      .safeParse(result);
    if (!parsed.success) {
      throw new Error("thread/read response schema mismatch");
    }

    const turns = parsed.data.thread.turns ?? [];
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      const turn = turns[i];
      if (turn?.status === "inProgress") {
        return { running: true, turnId: turn.id && turn.id.length > 0 ? turn.id : null };
      }
    }

    const status = this.parseThreadStatus(parsed.data.thread.status ?? null);
    if (status === "active") {
      return { running: true, turnId: null };
    }
    return { running: false, turnId: null };
  }

  private updateTurnStateFromStream(method: string, params: unknown): void {
    if (!params || typeof params !== "object") {
      return;
    }
    const payload = params as Record<string, unknown>;

    const pick = (record: Record<string, unknown>, keys: string[]): string | null => {
      for (const key of keys) {
        const value = record[key];
        if (typeof value === "string" && value.trim().length > 0) {
          return value.trim();
        }
      }
      return null;
    };

    const threadId = pick(payload, ["threadId", "thread_id"]);
    const turnObj = payload.turn && typeof payload.turn === "object" ? (payload.turn as Record<string, unknown>) : null;
    const turnId = pick(payload, ["turnId", "turn_id"]) ?? (turnObj ? pick(turnObj, ["id"]) : null);
    const turnStatus = turnObj ? pick(turnObj, ["status"]) : null;
    const item = payload.item && typeof payload.item === "object" ? (payload.item as Record<string, unknown>) : null;
    const itemType = item ? pick(item, ["type"]) : null;

    if (threadId && method === "item/started" && itemType === "contextCompaction") {
      this.compactingThreads.add(threadId);
      return;
    }

    if (
      threadId &&
      (((method === "item/completed" || method === "item/failed") && itemType === "contextCompaction") ||
        method === "thread/compacted")
    ) {
      this.compactingThreads.delete(threadId);
      return;
    }

    if (method === "turn/started" || method === "codex/event/task_started") {
      if (threadId && turnId) {
        this.activeTurnByThread.set(threadId, turnId);
      }
      return;
    }

    if (method === "turn/completed" || method === "turn/failed" || method === "codex/event/task_complete" || method === "codex/event/turn_aborted") {
      if (!threadId) {
        return;
      }
      if (method === "turn/failed" || method === "codex/event/turn_aborted" ||
          (method === "turn/completed" && ["failed", "interrupted", "cancelled"].includes(turnStatus ?? ""))) {
        this.compactingThreads.delete(threadId);
      }
      const current = this.activeTurnByThread.get(threadId);
      if (!current) {
        return;
      }
      if (turnId === current) this.activeTurnByThread.delete(threadId);
      return;
    }

    if ((method === "thread/status_changed" || method === "thread/status/changed") && threadId) {
      const status = this.parseThreadStatus(payload.status);
      if (status === "inactive") {
        this.activeTurnByThread.delete(threadId);
        this.compactingThreads.delete(threadId);
      }
    }
  }

  private isThreadRecoverableError(error: unknown): boolean {
    return error instanceof CodexRpcError && error.code === -32600 &&
      /^(?:thread not found(?:: [^\r\n]+)?|no rollout found for thread id [A-Za-z0-9-]+)$/i.test(error.nativeMessage.trim());
  }

  private isThreadRecoveryRetryableError(error: unknown): boolean {
    if (this.isThreadRecoverableError(error)) {
      return true;
    }
    return (
      error instanceof Error &&
      /(app-server process exited|app-server process is not started|request timed out: (thread\/resume|turn\/start))/i.test(
        error.message
      )
    );
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private resolveApprovalRequestId(message: z.infer<typeof approvalRequestSchema>): string | number | undefined {
    if (message.id !== undefined) {
      return message.id;
    }

    const candidates = [
      "requestId",
      "request_id",
      "approvalId",
      "approval_id",
      "callId",
      "call_id",
      "id"
    ] as const;

    for (const key of candidates) {
      const value = message.params[key];
      if ((typeof value === "string" && value.trim().length > 0) || typeof value === "number") {
        return value;
      }
    }

    return undefined;
  }

  private pickNestedString(obj: Record<string, unknown>, paths: string[][]): string | null {
    for (const path of paths) {
      let current: unknown = obj;
      let valid = true;
      for (const key of path) {
        if (!current || typeof current !== "object" || !(key in current)) {
          valid = false;
          break;
        }
        current = (current as Record<string, unknown>)[key];
      }
      if (valid && typeof current === "string" && current.trim().length > 0) {
        return current.trim();
      }
    }
    return null;
  }

  private emitProtocolWarning(message: string, details: Record<string, unknown>): void {
    console.warn(message, details);
    this.options.onStreamEvent?.({
      method: "nexus/protocol_warning",
      payloadJson: JSON.stringify({
        message,
        ...details
      })
    });
  }

}
