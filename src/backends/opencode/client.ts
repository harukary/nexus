import { sideQuestionPrompt } from "../side-question.js";
import type { ApprovalCapabilities, ApprovalSubmission } from "../../approval/capabilities.js";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { CheckpointClock } from "../../stream/checkpoint.js";
import { allowsToolResult, allowsToolTarget, makeToolPreview, type ToolPreview } from "../work-preview.js";
import { ApprovalContextMissingError, BackendMessageNotSentError, BackendSessionUnavailableError, BackendTurnConflictError } from "../send-error.js";
import { OpencodeProviderAuth } from "./provider-auth.js";

import { z } from "zod";

import type { ApprovalRequestEvent, QuestionRequestEvent } from "../appserver/client.js";
import type {
  BackendSessionReference,
  TaskDelegationMode,
  AgentConversationClient,
  ListModelsResponse,
  SessionTurnOverrides,
  ThreadRunState,
  BackendTurnObservation
} from "../contract.js";
import { allowsUnrestrictedExecution, matchesPermissionPattern, type OpencodePermissionRule } from "./permission-rules.js";
import { isWithinRoot } from "../../projects/workspace-reader.js";
import { skillDirectoryNames } from "../skill-paths.js";
import type {
  BackendProviderAuthMethod,
  BackendProviderCatalog,
  BackendProviderInfo,
  BackendQuestionRequest,
  BackendInteractionReceipt
} from "../port.js";

type SessionState = {
  workspaceId: string | null;
  conversationId: string | null;
  nativePermissionTurnId?: string;
  /** The turn whose agent OpenCode itself resolved as unrestricted. */
  unrestrictedTurnId?: string;
  activeTurnId: string | null;
  directory: string | null;
};

type MessageBuffer = {
  sessionId: string;
  turnId: string | null;
  textOrdinals: Map<string, string>;
  reasoningOrdinals: Map<string, string>;
  mediaUrls: Set<string>;
  tools: Map<string, {preview:ToolPreview; completed?:boolean}>;
  emitted: boolean;
  checkpoint: CheckpointClock;
};

const OPENCODE_DEFAULT_AGENT = "build";

const listeningLineRe = /(?:opencode )?server listening on (https?:\/\/\S+)/i;
const quotaFailureRe = /^(?:insufficient_quota|You exceeded your current quota|Free usage exceeded|Free limit reached)\b/i;
const fatalRetryMessageRe =
  /(insufficient balance|no resource package|please recharge|free usage exceeded|free limit reached|subscribe to go)/i;

const permissionRulesSchema = z.array(z.object({ action: z.string(), resource: z.string(), effect: z.string() }));
const sessionPermissionsSchema = z.object({ agent: z.string().nullish(), permissions: permissionRulesSchema.nullish() });
const sessionInfoSchema = sessionPermissionsSchema.extend({
  id: z.string(),
  location: z.object({ directory: z.string() }).passthrough()
});
const agentPermissionsSchema = z.array(z.object({ id: z.string(), permissions: permissionRulesSchema }));
const skillCatalogSchema = z.array(z.object({ id: z.string(), path: z.string() }));
const AGENT_LIST_ATTEMPTS = 5;
const AGENT_LIST_RETRY_MS = 1_000;

function parseSessionInfo(raw: unknown) {
  const parsed = sessionInfoSchema.parse(raw);
  return {
    id: parsed.id,
    directory: parsed.location.directory,
    agent: parsed.agent,
    permissions: parsed.permissions
  };
}

type SessionInfo = ReturnType<typeof parseSessionInfo>;

const sessionStatusSchema = z.record(
  z.string(),
  z.object({ type: z.literal("running") }).passthrough()
);

const sessionMessagesSchema = z.array(
  z
    .object({
      id: z.string(),
      type: z.string(),
      time: z.record(z.string(), z.unknown()).optional(),
      text: z.string().optional(),
      content: z.array(z.record(z.string(), z.unknown())).optional()
    })
    .passthrough()
);

const sessionMessagesResponseSchema = z.object({
  data: sessionMessagesSchema,
  cursor: z.object({ previous: z.string().nullable(), next: z.string().nullable() })
});

const v2ProviderListSchema = z.array(
  z
    .object({
      id: z.string(),
      name: z.string().optional(),
      activation: z.string().optional(),
      integrationID: z.string().optional()
    })
    .passthrough()
);

const v2ModelListSchema = z.array(
  z
    .object({
      id: z.string().optional(),
      modelID: z.string().optional(),
      providerID: z.string(),
      name: z.string().optional(),
      variants: z
        .array(z.object({ id: z.string() }).passthrough())
        .optional()
    })
    .passthrough()
);

const v2DefaultModelSchema = z.object({
  providerID: z.string().optional(),
  id: z.string().optional(),
  modelID: z.string().optional()
}).nullable();

const v2IntegrationListSchema = z.array(
  z
    .object({
      id: z.string(),
      name: z.string().optional(),
      methods: z
        .array(
          z
            .object({
              type: z.string(),
              id: z.string().optional(),
              label: z.string().optional()
            })
            .passthrough()
        )
        .default([])
    })
    .passthrough()
);

const permissionRequestSchema = z.object({
  id: z.string(),
  sessionID: z.string(),
  action: z.string(),
  resources: z.array(z.string()).default([]),
  save: z.array(z.string()).default([]),
  metadata: z.record(z.string(), z.unknown()).default({}),
  source: z
    .object({
      type: z.string(),
      messageID: z.string().optional(),
      id: z.string().optional()
    })
    .passthrough()
    .optional(),
  message: z.string().optional()
});

const formFieldSchema = z
  .object({
    key: z.string(),
    type: z.string(),
    title: z.string().optional(),
    description: z.string().optional(),
    options: z
      .array(
        z
          .object({
            value: z.string(),
            label: z.string(),
            description: z.string().optional()
          })
          .passthrough()
      )
      .optional(),
    custom: z.boolean().optional(),
    hidden: z.boolean().optional()
  })
  .passthrough();

const formInfoSchema = z.object({
  id: z.string(),
  sessionID: z.string(),
  title: z.string(),
  fields: z.array(formFieldSchema)
});

type QuestionContext = {
  sessionId: string;
  directory: string;
  attempt?: { receipt: Extract<BackendInteractionReceipt,{kind:"question"}>; nativeAnswer?: Record<string,string|string[]> };
};
type PermissionContext = {
  sessionId: string;
  directory: string;
  workspaceId: string;
  threadId: string;
  turnId: string;
  attemptedReply?: "once" | "always" | "reject";
  messageId?: string | undefined;
  /** Set when a reply Nexus sent for another request can settle this one natively. */
  cascadedReply?: "always" | "reject";
};

type SseEvent = { type: string; properties: Record<string, unknown> };

const sseEventSchema = z.object({
  type: z.string(),
  data: z.record(z.string(), z.unknown()).default({})
});

function splitModelReference(value: string): { providerId: string; modelId: string } {
  const slash = value.indexOf("/");
  if (slash <= 0 || slash === value.length - 1) {
    throw new Error(`opencode backend requires model as provider/model: ${value}`);
  }
  return {
    providerId: value.slice(0, slash),
    modelId: value.slice(slash + 1)
  };
}

function inferPermissionMethod(
  permission: string,
  metadata: Record<string, unknown>
): ApprovalRequestEvent["method"] {
  if (typeof metadata.command === "string" && metadata.command.trim().length > 0) {
    return "command";
  }
  const normalized = permission.trim().toLowerCase();
  if (normalized.includes("edit") || normalized.includes("write") || normalized.includes("patch")) {
    return "file_change";
  }
  return "permission";
}

function maybeString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function normalizeFileUrl(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

class OpencodeHttpError extends Error {
  constructor(readonly status: number, readonly method: string, readonly pathname: string, message: string) {
    super(message);
    this.name="OpencodeHttpError";
  }
}

function isBusyPromptConflict(error: unknown): boolean {
  return error instanceof OpencodeHttpError && error.status===409 && error.method==="POST" &&
    /^\/session\/[^/]+\/prompt$/.test(error.pathname);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isTransportFailure(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const message = error.message.toLowerCase();
  return (
    message.includes("opencode request transport failed") ||
    message.includes("fetch failed") ||
    message.includes("connection refused") ||
    message.includes("socket hang up") ||
    message.includes("terminated")
  );
}

function findSseFrameBoundary(buffer: string): { index: number; length: number } | null {
  const lfIndex = buffer.indexOf("\n\n");
  const crlfIndex = buffer.indexOf("\r\n\r\n");
  if (lfIndex < 0 && crlfIndex < 0) {
    return null;
  }
  if (lfIndex < 0) {
    return { index: crlfIndex, length: 4 };
  }
  if (crlfIndex < 0) {
    return { index: lfIndex, length: 2 };
  }
  return crlfIndex < lfIndex ? { index: crlfIndex, length: 4 } : { index: lfIndex, length: 2 };
}

export class OpencodeClient implements AgentConversationClient {
  private static readonly START_RETRY_DELAY_MS = 5_000;
  private static readonly SSE_RECONNECT_MAX_RETRIES = 5;
  private static readonly SSE_RECONNECT_BASE_DELAY_MS = 1_000;
  private static readonly DEFAULT_TURN_NO_EVENT_GRACE_MS = 60_000;
  private static readonly DEFAULT_TURN_STALE_NO_EVENT_MS = 5 * 60_000;

  private child: ChildProcessWithoutNullStreams | null = null;
  private baseUrl: string | null = null;
  private serverPassword = "";
  private processReady: Promise<void> | null = null;
  private resolveReady: (() => void) | null = null;
  private rejectReady: ((error: Error) => void) | null = null;
  private readyTimer: NodeJS.Timeout | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private stdoutBuffer = "";
  private stderrBuffer = "";
  private closed = false;
  private eventLoopController: AbortController | null = null;
  private eventLoopReconnectTimer: NodeJS.Timeout | null = null;
  private eventLoopRetryAttempt = 0;
  private readonly sessionLastEventAt = new Map<string, number>();
  private readonly turnNoEventTimers = new Map<string, NodeJS.Timeout>();
  private readonly sessionState = new Map<string, SessionState>();
  private readonly sessionDirectories = new Map<string, string>();
  private readonly sessionDispatchRoots = new Map<string, string>();
  private readonly toolCommands = new Map<string, string>();
  private readonly permissionRequestContexts = new Map<string, PermissionContext>();
  private readonly questionRequestContexts = new Map<string, QuestionContext>();
  private readonly messageBuffers = new Map<string, MessageBuffer>();
  private readonly sessionErrors = new Map<string, string>();
  private readonly compactingSessions = new Set<string>();
  private readonly sessionGenerations = new Map<string, number>();
  private readonly dispatchedMessageIds = new Set<string>();
  private readonly turnNoEventGraceMs: number;
  private readonly turnStaleNoEventMs: number;
  private readonly defaultAgent: string;

  constructor(
    private readonly opts: {
      command: string;
      args: string[];
      cwd: string;
      env: NodeJS.ProcessEnv;
      isolatePersonalSkills?: boolean;
      resolveSessionBinding: (input: {
        workspaceId: string;
        conversationId: string;
      }) => { threadId: string; directory?: string | null } | null;
      resolveSessionDirectory: (input: { workspaceId: string; threadId: string }) => string | null;
      listSessionDirectories?: (input: { workspaceId: string }) => string[];
      rememberSessionBinding: (input: {
        workspaceId: string;
        conversationId: string;
        threadId: string;
        directory?: string | null;
      }) => void;
      forgetSessionBinding: (input: { workspaceId: string; conversationId: string }) => void;
      onApprovalRequest?: (event: ApprovalRequestEvent) => void;
      onQuestionRequest?: (event: QuestionRequestEvent) => void;
      onInteractionReceipt?: (receipt: BackendInteractionReceipt) => void;
      onLifecycleEvent?: (event: { eventType: string; payloadJson: string }) => void;
      onStreamEvent?: (event: { method: string; payloadJson: string }) => void;
      onProcessExit?: (event: { code: number | null; signal: NodeJS.Signals | null }) => void;
    }
  ) {
    this.turnNoEventGraceMs = this.parsePositiveIntegerEnv(
      "NEXUS_OPENCODE_TURN_NO_EVENT_GRACE_MS",
      OpencodeClient.DEFAULT_TURN_NO_EVENT_GRACE_MS
    );
    this.turnStaleNoEventMs = this.parsePositiveIntegerEnv(
      "NEXUS_OPENCODE_TURN_STALE_NO_EVENT_MS",
      OpencodeClient.DEFAULT_TURN_STALE_NO_EVENT_MS
    );
    this.defaultAgent = this.opts.env.NEXUS_OPENCODE_AGENT?.trim() || OPENCODE_DEFAULT_AGENT;
  }

  async start(): Promise<void> {
    try {
      await this.ensureStarted();
    } catch (error) {
      const startupError = error instanceof Error ? error : new Error(String(error));
      this.emitLifecycleEvent("backend.opencode.start_failed", {
        message: startupError.message,
        retryDelayMs: OpencodeClient.START_RETRY_DELAY_MS
      });
      this.scheduleBackgroundRestart();
    }
  }

  async sendUserMessage(input: {
    workspaceId: string;
    conversationId: string;
    message: string;
    overrides?: SessionTurnOverrides;
    beforeDispatch?: () => void;
  }): Promise<{ turnId: string; threadId: string }> {
    try { await this.ensureStarted(); }
    catch (error) { throw new BackendMessageNotSentError(errorMessage(error), { cause: error }); }

    try {
      const directory = input.overrides?.cwd ?? this.opts.cwd;
      this.assertSupportedOverrides(input.overrides);

      let existingBinding = this.opts.resolveSessionBinding({
        workspaceId: input.workspaceId,
        conversationId: input.conversationId
      });
      const hadExistingSession = Boolean(existingBinding?.threadId);
      let sessionId = existingBinding?.threadId ?? null;
      let generation = sessionId ? this.sessionGenerations.get(sessionId) ?? 0 : 0;

      const requestedPermissions = this.validateOpencodePermissions(input.overrides);
      let existingSession: SessionInfo | undefined;
      if (sessionId) {
        const sessionDirectory = existingBinding?.directory ?? this.getKnownSessionDirectory(input.workspaceId, sessionId) ?? directory;
        const existing = await this.getSession(sessionId);
        existingSession = existing;
        this.assertSessionGeneration(sessionId, generation);
        const resolvedDirectory = existing.directory ?? sessionDirectory;
        this.rememberSessionDirectory(sessionId, resolvedDirectory);
        if (existing.directory && input.overrides?.cwd && existing.directory !== input.overrides.cwd) {
          throw new BackendMessageNotSentError(
            `opencode backend does not support changing cwd after session creation: session=${existing.directory} requested=${input.overrides.cwd}`
          );
        }
        if ((existingBinding?.directory ?? null) !== resolvedDirectory) {
          this.opts.rememberSessionBinding({
            workspaceId: input.workspaceId,
            conversationId: input.conversationId,
            threadId: sessionId,
            directory: resolvedDirectory
          });
        }
        existingBinding = {
          threadId: sessionId,
          directory: resolvedDirectory
        };
      } else {
        const sessionPermissions = this.opts.isolatePersonalSkills
          ? await this.isolatedSkillPermissions(directory, this.defaultAgent, requestedPermissions ?? [], input.overrides?.botHome)
          : requestedPermissions;
        const created = await this.request("/session", {
          method: "POST",
          json: {
            location: { directory },
            agent: this.defaultAgent,
            ...(sessionPermissions?.length ? { permissions: sessionPermissions } : {})
          }
        });
        const parsed = parseSessionInfo(created);
        sessionId = parsed.id;
        generation = this.sessionGenerations.get(sessionId) ?? 0;
        const resolvedDirectory = parsed.directory ?? directory;
        this.rememberSessionDirectory(sessionId, resolvedDirectory);
        this.opts.rememberSessionBinding({
          workspaceId: input.workspaceId,
          conversationId: input.conversationId,
          threadId: sessionId,
          directory: resolvedDirectory
        });
        existingBinding = {
          threadId: sessionId,
          directory: resolvedDirectory
        };
      }

      const promptDirectory = existingBinding?.directory ?? directory;
      const turnId = randomUUID();
      if (hadExistingSession && existingBinding?.threadId) {
        const inheritedState = this.sessionState.get(sessionId);
        if (this.resolveDispatchThreadId(sessionId) !== sessionId && inheritedState &&
            (inheritedState.workspaceId !== input.workspaceId || inheritedState.conversationId !== input.conversationId)) {
          // An independently bound human fork owns no part of its parent's running turn.
          this.sessionDispatchRoots.set(sessionId, sessionId);
          this.sessionState.set(sessionId, {
            workspaceId: input.workspaceId, conversationId: input.conversationId,
            activeTurnId: null, directory: promptDirectory
          });
        }
        // Only the canonical Thread Queue may defer an input. Native busy is
        // a known rejection, regardless of the caller's optional start flag.
        if (this.sessionState.get(sessionId)?.activeTurnId || this.compactingSessions.has(sessionId)) {
          throw new BackendTurnConflictError("busy");
        }
        const idle = await this.isSessionIdle(sessionId).catch(error => {
          throw new BackendMessageNotSentError("backend_state_unavailable", { cause: error });
        });
        this.assertSessionGeneration(sessionId, generation);
        if (!idle || this.sessionState.get(sessionId)?.activeTurnId || this.compactingSessions.has(sessionId)) {
          throw new BackendTurnConflictError("busy");
        }
        if (this.opts.isolatePersonalSkills && existingSession) {
          const previous = existingSession.permissions ?? [];
          const rules = [
            ...previous.filter((rule) => rule.action !== "skill"),
            ...(requestedPermissions?.filter((rule) => rule.action === "skill") ?? [])
          ];
          const permissions = await this.isolatedSkillPermissions(
            promptDirectory, existingSession.agent ?? this.defaultAgent, rules, input.overrides?.botHome
          );
          this.assertSessionGeneration(sessionId, generation);
          if (!isDeepStrictEqual(permissions, previous)) {
            await this.request(`/session/${encodeURIComponent(sessionId)}`, { method: "PATCH", json: { permissions } });
            this.assertSessionGeneration(sessionId, generation);
          }
        }
      }
      return this.executePrompt({
        sessionId,
        promptDirectory,
        existingSession: hadExistingSession,
        input: {
          workspaceId: input.workspaceId,
          conversationId: input.conversationId,
          message: input.message,
          overrides: input.overrides,
          ...(input.beforeDispatch ? { beforeDispatch: input.beforeDispatch } : {})
        },
        turnId,
        generation
      });
    } catch (error) {
      // No prompt was submitted during session discovery/creation. Returning
      // executePrompt without awaiting leaves its separate acceptance boundary intact.
      if (error instanceof BackendMessageNotSentError) throw error;
      throw new BackendMessageNotSentError(errorMessage(error), {cause:error});
    }
  }

  private async switchSessionModel(sessionId: string, overrides: SessionTurnOverrides | undefined, existingSession: boolean): Promise<void> {
    if (!overrides?.model && !overrides?.reasoningEffort && !existingSession) {
      return;
    }
    let providerID: string;
    let modelId: string;
    if (overrides?.model) {
      const model = splitModelReference(overrides.model);
      providerID = model.providerId;
      modelId = model.modelId;
    } else {
      if (!overrides?.reasoningEffort) {
        const raw = await this.request(`/session/${encodeURIComponent(sessionId)}`, { method: "GET" });
        // A native session without a selection already uses the backend default.
        if (!raw || typeof raw !== "object" || !(raw as Record<string, unknown>).model) return;
      }
      const selectedDefault = v2DefaultModelSchema.parse(await this.request("/model/default", {
        method: "GET", directory: this.sessionState.get(sessionId)?.directory ?? this.opts.cwd
      }));
      const defaultId = selectedDefault?.id ?? selectedDefault?.modelID;
      if (!selectedDefault?.providerID || !defaultId) {
        throw new BackendMessageNotSentError(`opencode default model is unavailable: session=${sessionId}`);
      }
      providerID = selectedDefault.providerID;
      modelId = defaultId;
    }
    await this.request(`/session/${encodeURIComponent(sessionId)}/model`, {
      method: "POST",
      json: {
        model: {
          providerID,
          id: modelId,
          ...(overrides?.reasoningEffort !== undefined ? { variant: overrides.reasoningEffort } : {})
        }
      }
    });
  }

  private assertSessionGeneration(sessionId: string, generation: number): void {
    if ((this.sessionGenerations.get(sessionId) ?? 0) !== generation) {
      throw new BackendMessageNotSentError("opencode input was cancelled by conversation reset");
    }
  }

  private async submitPromptWithReceipt(sessionId: string, text: string, turnId: string, generation = this.sessionGenerations.get(sessionId) ?? 0, beforeDispatch?: () => void): Promise<void> {
    const messageID = `msg_${turnId.replace(/-/g, "")}`;
    const endpoint = `/session/${encodeURIComponent(sessionId)}/prompt`;
    const guard = () => {
      this.assertSessionGeneration(sessionId, generation);
      try { beforeDispatch?.(); }
      catch (error) { throw new BackendMessageNotSentError(errorMessage(error), {cause:error}); }
    };
    guard();
    try {
      await this.request(endpoint, { method: "POST", json: { id: messageID, text }, beforeDispatch: guard });
    } catch (error) {
      if (error instanceof BackendMessageNotSentError) throw error;
      if (isBusyPromptConflict(error)) throw new BackendTurnConflictError("busy", {cause:error});
      if (!isTransportFailure(error) && !(error instanceof OpencodeHttpError && error.status >= 500)) throw error;
      // A positive, exact native receipt settles the admitted attempt. A
      // missing receipt is not proof that a late native commit is impossible.
      // Never submit another prompt here; canonical recovery owns uncertainty.
      try {
        await this.ensureStarted();
        const receipt = await this.fetchOpencode(`/session/${encodeURIComponent(sessionId)}/message/${messageID}`, { method: "GET" });
        if (!receipt.ok) {
          await receipt.body?.cancel();
          throw new Error(`receipt status=${receipt.status}`);
        }
        const payload = await receipt.json() as { data?: { id?: string; type?: string } };
        if (payload.data?.id !== messageID || payload.data?.type !== "user") throw new Error("receipt does not match submitted message");
        this.emitLifecycleEvent("backend.opencode.prompt_receipt_found", { threadId: sessionId, turnId, messageID });
      } catch (cause) {
        throw new Error(`opencode prompt acceptance unknown: session=${sessionId} messageID=${messageID}`, { cause });
      }
    }
  }

  private async executePrompt(params: {
    sessionId: string;
    promptDirectory: string;
    existingSession?: boolean;
    input: { workspaceId: string; conversationId: string; message: string; overrides: SessionTurnOverrides | undefined; beforeDispatch?: () => void };
    turnId: string;
    generation?: number;
  }): Promise<{ turnId: string; threadId: string }> {
    const { sessionId, promptDirectory, input, turnId } = params;
    const generation = params.generation ?? this.sessionGenerations.get(sessionId) ?? 0;
    this.assertSessionGeneration(sessionId, generation);
    this.sessionState.set(sessionId, {
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
      activeTurnId: turnId,
      directory: promptDirectory
    });
    this.sessionDispatchRoots.set(sessionId, sessionId);
    this.sessionErrors.delete(sessionId);
    this.ensureEventLoop();
    try {
      try {
        await this.switchSessionModel(sessionId, input.overrides, params.existingSession ?? true);
        this.assertSessionGeneration(sessionId, generation);
      } catch (error) {
        if (error instanceof BackendMessageNotSentError) throw error;
        throw new BackendMessageNotSentError("opencode_model_preflight_failed", {cause:error});
      }
      await this.submitPromptWithReceipt(sessionId, input.message, turnId, generation, input.beforeDispatch);
    } catch (error) {
      // Only clear a still-owned turn; preserve evidence on ambiguous acceptance.
      if (error instanceof BackendMessageNotSentError) {
        const state = this.sessionState.get(sessionId);
        if (state?.activeTurnId === turnId) this.sessionState.set(sessionId, { ...state, activeTurnId: null });
      }
      throw error;
    }

    if ((this.sessionGenerations.get(sessionId) ?? 0) !== generation) {
      throw new Error("opencode prompt accepted after conversation reset");
    }
    this.emitLifecycleEvent("backend.opencode.turn_started", {
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
      threadId: sessionId,
      turnId
    });
    void this.observeUnrestrictedTurn(sessionId, turnId, promptDirectory);
    this.scheduleTurnNoEventWatchdog({
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
      sessionId,
      turnId,
      directory: promptDirectory,
      startedAt: Date.now(),
      recovered: false
    });

    return { turnId, threadId: sessionId };
  }

  async resumeConversation(input: {
    workspaceId: string;
    conversationId: string;
  }): Promise<{ threadId: string }> {
    await this.ensureStarted();
    const binding = this.opts.resolveSessionBinding({
      workspaceId: input.workspaceId,
      conversationId: input.conversationId
    });
    if (!binding?.threadId) {
      throw new Error(`opencode session is not found: conversationId=${input.conversationId}`);
    }
    const directory = binding.directory?.trim();
    if (!directory) {
      throw new Error(`opencode session binding is incomplete: conversationId=${input.conversationId} threadId=${binding.threadId}`);
    }
    const session = await this.getSession(binding.threadId);
    const resolvedDirectory = session.directory ?? directory;
    this.rememberSessionDirectory(binding.threadId, resolvedDirectory);
    this.ensureEventLoop();
    const existing = this.sessionState.get(binding.threadId);
    this.sessionState.set(binding.threadId, {
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
      ...(existing?.nativePermissionTurnId && existing.workspaceId === input.workspaceId &&
          existing.conversationId === input.conversationId && existing.directory === resolvedDirectory
        ? { nativePermissionTurnId: existing.nativePermissionTurnId } : {}),
      ...(existing?.unrestrictedTurnId && existing.workspaceId === input.workspaceId &&
          existing.conversationId === input.conversationId && existing.directory === resolvedDirectory
        ? { unrestrictedTurnId: existing.unrestrictedTurnId } : {}),
      activeTurnId: existing?.activeTurnId ?? null,
      directory: resolvedDirectory
    });
    if ((binding.directory ?? null) !== resolvedDirectory) {
      this.opts.rememberSessionBinding({
        workspaceId: input.workspaceId,
        conversationId: input.conversationId,
        threadId: binding.threadId,
        directory: resolvedDirectory
      });
    }
    return { threadId: binding.threadId };
  }

  async forkThread(input: { sourceThreadId: string }): Promise<{ threadId: string; directory: string }> {
    await this.ensureStarted();
    const result = await this.request(`/session/${encodeURIComponent(input.sourceThreadId)}/fork`, {
      method: "POST",
      json: {}
    });
    const parsed = parseSessionInfo(result);
    if (!parsed.directory) throw new Error("OpenCode v2 fork returned no session directory");
    this.rememberSessionDirectory(parsed.id, parsed.directory);
    return { threadId: parsed.id, directory: parsed.directory };
  }

  async waitUntilThreadIdle(input: {
    threadId: string;
    timeoutMs?: number;
    pollIntervalMs?: number;
  }): Promise<void> {
    await this.ensureStarted();
    const timeoutMs = input.timeoutMs ?? 30_000;
    const pollIntervalMs = input.pollIntervalMs ?? 500;
    const startedAt = Date.now();
    while (true) {
      if (await this.isSessionIdle(input.threadId)) {
        return;
      }
      if (Date.now() - startedAt >= timeoutMs) {
        throw new Error(`timed out waiting for opencode session to become idle: threadId=${input.threadId}`);
      }
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }
  }

  getTaskDelegationMode(input: BackendSessionReference & { turnId: string }): TaskDelegationMode {
    const state = this.sessionState.get(input.threadId);
    if (this.closed || !state?.activeTurnId || input.backend !== "opencode" || input.workspaceId !== state.workspaceId ||
        input.turnId !== state.activeTurnId || this.resolveDispatchThreadId(input.threadId) !== input.threadId) {
      return "unverified";
    }
    if (state.nativePermissionTurnId === input.turnId) return "native_controlled";
    return state.unrestrictedTurnId === input.turnId ? "direct" : "unverified";
  }

  /**
   * Ask OpenCode which permissions this turn's agent resolved to, including project configuration.
   * An unreadable or restrictive answer leaves the turn unverified and never fails it.
   */
  private async observeUnrestrictedTurn(sessionId: string, turnId: string, directory: string): Promise<void> {
    const isCurrent = () => !this.closed && this.sessionState.get(sessionId)?.activeTurnId === turnId;
    try {
      const session = sessionPermissionsSchema.parse(
        await this.request(`/session/${encodeURIComponent(sessionId)}`, { method: "GET" }));
      // A location that is still loading lists no agents yet.
      for (let attempt = 0; attempt < AGENT_LIST_ATTEMPTS && isCurrent(); attempt += 1) {
        if (attempt) await new Promise((resolve) => setTimeout(resolve, AGENT_LIST_RETRY_MS));
        const agents = agentPermissionsSchema.parse(await this.request("/agent", { method: "GET", directory }));
        if (!agents.length) continue;
        const agent = agents.find((item) => item.id === (session.agent ?? this.defaultAgent));
        const state = this.sessionState.get(sessionId);
        if (agent && state && isCurrent() && allowsUnrestrictedExecution([...agent.permissions, ...session.permissions ?? []])) {
          state.unrestrictedTurnId = turnId;
        }
        return;
      }
    } catch (error) {
      this.emitLifecycleEvent("backend.opencode.permissions_unverified", { threadId: sessionId, turnId, message: errorMessage(error) });
    }
  }

  async observeTurn(input: {threadId:string;turnId:string;workspaceId?:string}): Promise<BackendTurnObservation> {
    const state=this.sessionState.get(input.threadId);
    if (!state || state.activeTurnId!==input.turnId || (input.workspaceId && state.workspaceId!==input.workspaceId)) return "unknown";
    const native=await this.getThreadRunState(input);
    return native.running && native.turnId===input.turnId ? "running" : "unknown";
  }

  async getActiveTurn(input: { threadId: string }): Promise<{ turnId: string } | null> {
    const state = await this.getThreadRunState(input);
    return state.running && state.turnId ? { turnId: state.turnId } : null;
  }

  async askSide(input: { threadId: string; question: string }): Promise<{ answer: string }> {
    await this.ensureStarted();
    const result = await this.request(`/session/${encodeURIComponent(input.threadId)}/generate`, {
      method: "POST", json: { prompt: sideQuestionPrompt(input.question) }
    }) as { text?: unknown; data?: { text?: unknown } } | null;
    const answer = result?.data?.text ?? result?.text;
    if (typeof answer !== "string" || !answer.trim()) throw new Error("side_question_failed");
    return { answer };
  }

  async compactThread(input: { threadId: string }): Promise<void> {
    await this.ensureStarted();
    await this.request(`/session/${encodeURIComponent(input.threadId)}/compact`, { method: "POST", json: {} });
  }

  async interruptTurn(input: { threadId: string; turnId: string }): Promise<void> {
    const state = this.sessionState.get(input.threadId);
    if (state?.activeTurnId !== input.turnId) throw new Error("active turn changed before interruption");
    await this.request(`/session/${encodeURIComponent(input.threadId)}/interrupt?resume=false`, { method: "POST" });
    await this.waitUntilThreadIdle({ threadId: input.threadId, timeoutMs: 15_000 });
  }

  async getThreadRunState(input: { threadId: string }): Promise<ThreadRunState> {
    await this.ensureStarted();
    const statuses = await this.request("/session/active", { method: "GET" }).then((result) => sessionStatusSchema.parse(result));
    const status = statuses[input.threadId];
    const state = this.sessionState.get(input.threadId);
    const compacting = this.compactingSessions.has(input.threadId);
    if (compacting) {
      this.compactingSessions.add(input.threadId);
    } else {
      this.compactingSessions.delete(input.threadId);
    }
    const fatalErrorMessage = this.sessionErrors.get(input.threadId);
    if (status && fatalErrorMessage && this.isFatalRetryMessage(fatalErrorMessage)) {
      this.failSessionTurn(input.threadId, fatalErrorMessage);
      return { running: false };
    }
    if (!status) {
      if (compacting) {
        return {
          running: true,
          compacting: true,
          ...(state?.activeTurnId ? { turnId: state.activeTurnId } : {})
        };
      }
      if (this.shouldDispatchMissedCompletedMessages(input.threadId)) {
        void this.dispatchMissedCompletedMessages(input.threadId).catch(() => {});
      }
      return { running: false };
    }
    return {
      running: true,
      ...(compacting ? { compacting: true } : {}),
      ...(state?.activeTurnId ? { turnId: state.activeTurnId } : {})
    };
  }

  async submitApproval(input: ApprovalSubmission): Promise<void> {
    await this.ensureStarted();
    const match = /^opencode:permission:(.+)$/.exec(input.requestKey.trim());
    if (!match) {
      throw new ApprovalContextMissingError(input.requestKey);
    }
    await this.replyToPermissionRequest(match[1] ?? "",
      input.decision === "decline" ? "reject" : input.action === "accept_always" ? "always" : "once", input.message);
  }

  listPendingQuestions(): Promise<BackendQuestionRequest[]> {
    const directories = this.getKnownQuestionDirectories();
    return Promise.all(
      directories.map((directory) =>
        this.request("/form", { method: "GET", directory }).then((result) => ({
          directory,
          requests: z.array(formInfoSchema).parse(result)
        })).catch((error: unknown) => {
          // Historical bindings can outlive a worktree; other locations remain queryable.
          if (error instanceof Error && error.message.includes("status=404") &&
              error.message.includes('"_tag":"LocationNotFoundError"')) {
            return { directory, requests: [] };
          }
          throw error;
        })
      )
    ).then((results) => {
      const merged = new Map<string, BackendQuestionRequest>();
      for (const result of results) {
        for (const form of result.requests) {
          if (form.sessionID === "global" || !form.sessionID) {
            continue;
          }
          const prompts = form.fields
            .filter((field) => field.hidden !== true)
            .map((field) => ({
              question: field.title ?? field.key,
              header: field.key,
              options: (field.options ?? []).map((option) => ({
                label: option.label,
                description: option.description ?? ""
              })),
              ...(field.type === "multiselect" ? { multiple: true } : {}),
              ...(field.custom !== undefined ? { custom: field.custom } : {})
            }));
          const directory = this.getKnownSessionDirectory("default", form.sessionID) ?? result.directory;
          this.rememberQuestionContext(form.id, form.sessionID, directory);
          if (merged.has(form.id)) {
            continue;
          }
          merged.set(form.id, {
            id: form.id,
            threadId: this.resolveDispatchThreadId(form.sessionID),
            prompts
          });
        }
      }
      return [...merged.values()];
    });
  }

  async replyQuestion(input: { requestId: string; answers: string[][] }): Promise<boolean> {
    await this.ensureStarted();
    const context = this.questionRequestContexts.get(input.requestId);
    if (!context) {
      throw new Error(`opencode question context not found: ${input.requestId}`);
    }
    const formRaw = await this.request(`/session/${encodeURIComponent(context.sessionId)}/form/${encodeURIComponent(input.requestId)}`, {
      method: "GET"
    });
    const form = formInfoSchema.parse(formRaw);
    if(form.id!==input.requestId||form.sessionID!==context.sessionId||this.questionRequestContexts.get(input.requestId)!==context)
      throw new Error("opencode question identity changed before reply");
    const answer: Record<string, string | string[]> = Object.create(null);
    form.fields.filter((field) => field.hidden !== true).forEach((field, index) => {
      const selected = input.answers[index] ?? [];
      if (field.type === "multiselect") {
        answer[field.key] = selected.map((label) => {
          const option = (field.options ?? []).find((candidate) => candidate.label === label);
          return option?.value ?? label;
        });
        return;
      }
      const label = selected[0];
      if (label === undefined || label.length === 0) {
        return;
      }
      const option = (field.options ?? []).find((candidate) => candidate.label === label);
      answer[field.key] = option?.value ?? label;
    });
    // Save the actual encoded native payload before dispatch, not a guess
    // derived from the displayed option labels after a response is lost.
    context.attempt = {
      receipt:{kind:"question",status:"resolved",backendKind:"opencode",workspaceId:this.sessionState.get(context.sessionId)?.workspaceId??"default",
        threadId:this.resolveDispatchThreadId(context.sessionId),requestId:input.requestId,answers:structuredClone(input.answers)},
      nativeAnswer:{...answer}
    };
    await this.request(`/session/${encodeURIComponent(context.sessionId)}/form/${encodeURIComponent(input.requestId)}/reply`, {
      method: "POST",
      json: { answer },
      beforeDispatch:()=>{if(this.questionRequestContexts.get(input.requestId)!==context)throw new Error("opencode question already closed");}
    });
    this.questionRequestContexts.delete(input.requestId);
    return true;
  }

  async rejectQuestion(input: { requestId: string }): Promise<boolean> {
    await this.ensureStarted();
    const context = this.questionRequestContexts.get(input.requestId);
    if (!context) {
      throw new Error(`opencode question context not found: ${input.requestId}`);
    }
    context.attempt={receipt:{kind:"question",status:"cancelled",backendKind:"opencode",
      workspaceId:this.sessionState.get(context.sessionId)?.workspaceId??"default",
      threadId:this.resolveDispatchThreadId(context.sessionId),requestId:input.requestId,answers:[]}};
    await this.request(`/session/${encodeURIComponent(context.sessionId)}/form/${encodeURIComponent(input.requestId)}`, {
      method: "DELETE",
      beforeDispatch:()=>{if(this.questionRequestContexts.get(input.requestId)!==context)throw new Error("opencode question already closed");}
    });
    this.questionRequestContexts.delete(input.requestId);
    return true;
  }

  async getModelContextWindow(modelRef: string): Promise<number | null> {
    await this.ensureStarted();
    const models = v2ModelListSchema.parse(await this.request("/model", { method: "GET", directory: this.opts.cwd }));
    const item = models.find((model) => `${model.providerID}/${model.modelID ?? model.id}` === modelRef);
    const limit = item?.limit && typeof item.limit === "object" ? item.limit as Record<string, unknown> : null;
    const context = limit?.context;
    return typeof context === "number" && Number.isSafeInteger(context) && context > 0 ? context : null;
  }

  private readonly authCatalog=new OpencodeProviderAuth((pathname,input)=>this.request(pathname,{...input,directory:this.opts.cwd}));
  providerAuth(): OpencodeProviderAuth {
    return this.authCatalog;
  }

  async listProviderCatalog(): Promise<BackendProviderCatalog> {
    await this.ensureStarted();
    const [modelsRaw, providersRaw, integrationsRaw] = await Promise.all([
      this.request("/model", { method: "GET", directory: this.opts.cwd }),
      this.request("/provider", { method: "GET", directory: this.opts.cwd }),
      this.request("/integration", { method: "GET", directory: this.opts.cwd })
    ]);
    const models = v2ModelListSchema.parse(modelsRaw);
    const providerInfos = v2ProviderListSchema.parse(providersRaw);
    const integrations = v2IntegrationListSchema.parse(integrationsRaw);
    const integrationByProvider = new Map<string, string>();
    for (const provider of providerInfos) {
      if (provider.integrationID) {
        integrationByProvider.set(provider.id, provider.integrationID);
      }
    }
    const integrationMethods = new Map<string, z.infer<typeof v2IntegrationListSchema>[number]["methods"]>();
    for (const integration of integrations) {
      integrationMethods.set(integration.id, integration.methods);
    }
    const defaultModel = v2DefaultModelSchema.parse(
      await this.request("/model/default", { method: "GET", directory: this.opts.cwd })
    );
    const byProvider = new Map<string, z.infer<typeof v2ModelListSchema>>();
    for (const model of models) {
      const bucket = byProvider.get(model.providerID) ?? [];
      bucket.push(model);
      byProvider.set(model.providerID, bucket);
    }
    const providerIds = new Set<string>([...byProvider.keys()]);
    for (const provider of providerInfos) {
      providerIds.add(provider.id);
    }
    const authMethodsById: Record<string, { type: "oauth" | "api"; label: string }[]> = {};
    const providers: BackendProviderInfo[] = [...providerIds].map((providerId) => {
      const integrationId = integrationByProvider.get(providerId);
      const methods = (integrationId ? integrationMethods.get(integrationId) : undefined) ?? [];
      const oauthMethods: BackendProviderAuthMethod[] = methods
        .filter((method) => method.type === "oauth" || method.type === "command" || method.type === "external")
        .map((method) => ({ type: "oauth", label: method.label ?? method.id ?? "connect" }));
      const apiMethods: BackendProviderAuthMethod[] = methods
        .filter((method) => method.type === "key")
        .map((method) => ({ type: "api", label: method.label ?? "api key" }));
      authMethodsById[providerId] = [...oauthMethods, ...apiMethods];
      const providerBucket = byProvider.get(providerId) ?? [];
      const providerInfo = providerInfos.find((candidate) => candidate.id === providerId);
      const defaultModelId = defaultModel?.providerID === providerId ? defaultModel.id ?? defaultModel.modelID : undefined;
      const modelsOut = providerBucket.map((model) => {
        const modelId = model.modelID ?? model.id ?? "unknown";
        const reasoning = [...new Set((model.variants ?? []).map((variant) => variant.id))];
        const defaultReasoningEffort = reasoning.length === 1 ? reasoning[0] : null;
        return {
          id: modelId,
          name: model.name ?? modelId,
          model: `${providerId}/${modelId}`,
          isDefault: defaultModelId === modelId,
          ...(reasoning.length > 0 ? { reasoningEfforts: reasoning } : {}),
          ...(defaultReasoningEffort ? { defaultReasoningEffort } : {})
        };
      });
      return {
        id: providerId,
        name: providerInfo?.name ?? providerId,
        connected: true,
        ...(defaultModelId ? { defaultModel: `${providerId}/${defaultModelId}` } : {}),
        models: modelsOut
      };
    });
    return {
      providers,
      authMethods: authMethodsById
    };
  }

  private async listConfiguredProviders(): Promise<BackendProviderInfo[]> {
    const catalog = await this.listProviderCatalog();
    return catalog.providers;
  }

  async listModels(): Promise<ListModelsResponse> {
    // OpenCode v2 may expose an empty snapshot while native plugins settle.
    // Retry only that read-only condition; never invent or cache a model.
    const deadline = Date.now() + 6_000;
    let providers = await this.listConfiguredProviders();
    while (!providers.some(provider => provider.models.length > 0)) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("backend_models_unavailable");
      await new Promise<void>(resolve => setTimeout(resolve, Math.min(500, remaining)));
      providers = await this.listConfiguredProviders();
    }
    return {
      data: providers.flatMap((provider) =>
        provider.models.map((model) => ({
          id: `${provider.id}:${model.id}`,
          model: model.model,
          displayName: model.name,
          description: provider.name,
          isDefault: model.isDefault,
          supportedReasoningEfforts: (model.reasoningEfforts ?? []).map((effort) => ({
            reasoningEffort: effort,
            description: effort
          })),
          ...(model.defaultReasoningEffort ? { defaultReasoningEffort: model.defaultReasoningEffort } : {})
        }))
      ),
      nextCursor: null
    };
  }

  clearConversationBinding(input: { workspaceId: string; conversationId: string }): void {
    const sessionIds = new Set<string>();
    const binding = this.opts.resolveSessionBinding(input);
    if (binding) sessionIds.add(binding.threadId);
    for (const [sessionId, state] of this.sessionState) {
      if (state.workspaceId === input.workspaceId && state.conversationId === input.conversationId) sessionIds.add(sessionId);
    }
    for (const sessionId of sessionIds) {
      this.sessionGenerations.set(sessionId, (this.sessionGenerations.get(sessionId) ?? 0) + 1);
      this.sessionState.delete(sessionId);
      this.sessionDirectories.delete(sessionId);
      this.sessionDispatchRoots.delete(sessionId);
      this.sessionErrors.delete(sessionId);
      this.clearTurnNoEventTimer(sessionId);
    }
    for(const [id,context] of this.questionRequestContexts)if(sessionIds.has(context.sessionId))this.questionRequestContexts.delete(id);
    for(const [id,context] of this.permissionRequestContexts)if(sessionIds.has(context.sessionId))this.permissionRequestContexts.delete(id);
    this.opts.forgetSessionBinding(input);
  }

  getHealth(): { processStarted: boolean } {
    return {
      processStarted: this.child !== null && this.baseUrl !== null
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.flushLiveSnapshots();
    this.closed = true;
    if (this.readyTimer) {
      clearTimeout(this.readyTimer);
      this.readyTimer = null;
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.stopEventLoop();
    this.clearTurnNoEventTimers();
    for (const buffer of this.messageBuffers.values()) buffer.checkpoint.cancel();
    if (this.child && !this.child.killed) {
      this.child.kill();
    }
    this.compactingSessions.clear();
    this.dispatchedMessageIds.clear();
    this.child = null;
    this.baseUrl = null;
    this.processReady = null;
    this.resolveReady = null;
    this.rejectReady = null;
  }

  private resetProcessForRecovery(input: { reason: string; directory?: string; message?: string }): void {
    this.flushLiveSnapshots();
    this.emitLifecycleEvent("backend.opencode.process_recovering", {
      reason: input.reason,
      ...(input.directory ? { directory: input.directory } : {}),
      ...(input.message ? { message: input.message } : {}),
      baseUrl: this.baseUrl ?? null
    });
    if (this.readyTimer) {
      clearTimeout(this.readyTimer);
      this.readyTimer = null;
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.stopEventLoop();
    this.clearTurnNoEventTimers();
    for (const buffer of this.messageBuffers.values()) buffer.checkpoint.cancel();
    const rejectReady = this.rejectReady;
    this.resolveReady = null;
    this.rejectReady = null;
    this.processReady = null;
    this.baseUrl = null;
    for (const [sessionId, state] of this.sessionState.entries()) {
      this.sessionState.set(sessionId, {
        ...state,
        activeTurnId: null
      });
    }
    this.compactingSessions.clear();
    const child = this.child;
    this.child = null;
    if (child && !child.killed) {
      child.kill();
    }
    rejectReady?.(new Error(`opencode process recovery started: ${input.reason}`));
  }

  private async ensureStarted(): Promise<void> {
    if (this.closed) {
      throw new Error("opencode client is already closed");
    }
    if (this.processReady) {
      return this.processReady;
    }

    this.processReady = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
      this.readyTimer = setTimeout(() => {
        const error = new Error("timed out waiting for opencode server to start");
        this.failStartupAttempt(error, { scheduleRetry: true });
      }, 20_000);
    });

    const serverPassword = `nexus_${randomUUID().replace(/-/g, "")}`;
    this.serverPassword = serverPassword;
    const spawnEnv: NodeJS.ProcessEnv = {
      ...this.opts.env,
      ...(this.opts.isolatePersonalSkills ? { OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: "1" } : {}),
      OPENCODE_SERVER_PASSWORD: serverPassword
    };
    const child = spawn(this.opts.command, this.opts.args, {
      cwd: this.opts.cwd,
      env: spawnEnv,
      stdio: "pipe"
    });
    this.child = child;

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.handleProcessChunk("stdout", chunk));
    child.stderr.on("data", (chunk: string) => this.handleProcessChunk("stderr", chunk));
    child.once("exit", (code, signal) => {
      if (this.child !== child) {
        return;
      }
      for (const [sessionId, state] of this.sessionState.entries()) {
        if (!state.activeTurnId || this.closed) {
          continue;
        }
        this.opts.onStreamEvent?.({
          method: "item/completed",
          payloadJson: JSON.stringify({
            workspace_id: state.workspaceId ?? "default",
            thread_id: sessionId,
            item: {
              text: `opencode error: opencode server exited (code=${String(code)}, signal=${String(signal)})`,
              mediaUrls: []
            }
          })
        });
      }
      this.baseUrl = null;
      this.stopEventLoop();
      this.clearTurnNoEventTimers();
      for (const buffer of this.messageBuffers.values()) buffer.checkpoint.cancel();
      for (const [sessionId, state] of this.sessionState.entries()) {
        this.sessionState.set(sessionId, {
          ...state,
          activeTurnId: null
        });
      }
      this.compactingSessions.clear();
      this.child = null;
      this.processReady = null;
      const error = new Error(`opencode server exited: code=${code ?? "null"} signal=${signal ?? "null"}`);
      this.rejectReady?.(error);
      this.resolveReady = null;
      this.rejectReady = null;
      this.opts.onProcessExit?.({ code, signal });
    });

    return this.processReady;
  }

  private failStartupAttempt(error: Error, input?: { scheduleRetry?: boolean }): void {
    if (this.readyTimer) {
      clearTimeout(this.readyTimer);
      this.readyTimer = null;
    }
    const rejectReady = this.rejectReady;
    this.resolveReady = null;
    this.rejectReady = null;
    this.processReady = null;
    this.baseUrl = null;
    if (this.child && !this.child.killed) {
      this.child.kill();
    }
    rejectReady?.(error);
    if (input?.scheduleRetry) {
      this.scheduleBackgroundRestart();
    }
  }

  private scheduleBackgroundRestart(): void {
    if (this.closed || this.retryTimer || this.baseUrl || this.processReady) {
      return;
    }
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.ensureStarted().catch((error) => {
        const retryError = error instanceof Error ? error : new Error(String(error));
        this.emitLifecycleEvent("backend.opencode.start_retry_failed", {
          message: retryError.message,
          retryDelayMs: OpencodeClient.START_RETRY_DELAY_MS
        });
        this.scheduleBackgroundRestart();
      });
    }, OpencodeClient.START_RETRY_DELAY_MS);
  }

  private handleProcessChunk(source: "stdout" | "stderr", chunk: string): void {
    const next = `${source === "stdout" ? this.stdoutBuffer : this.stderrBuffer}${chunk}`;
    const lines = next.split(/\r?\n/);
    const rest = lines.pop() ?? "";
    if (source === "stdout") {
      this.stdoutBuffer = rest;
    } else {
      this.stderrBuffer = rest;
    }
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) {
        continue;
      }
      this.emitLifecycleEvent("backend.opencode.process_output", { source, line });
      const match = line.match(listeningLineRe);
      if (!match || !match[1]) {
        continue;
      }
      this.baseUrl = match[1];
      if (this.readyTimer) {
        clearTimeout(this.readyTimer);
        this.readyTimer = null;
      }
      if (this.retryTimer) {
        clearTimeout(this.retryTimer);
        this.retryTimer = null;
      }
      this.resolveReady?.();
      this.resolveReady = null;
      this.rejectReady = null;
      this.ensureEventLoop();
    }
  }

  private stopEventLoop(): void {
    const controller = this.eventLoopController;
    this.eventLoopController = null;
    controller?.abort();
    if (this.eventLoopReconnectTimer) clearTimeout(this.eventLoopReconnectTimer);
    this.eventLoopReconnectTimer = null;
    this.eventLoopRetryAttempt = 0;
  }

  private ensureEventLoop(): void {
    if (this.closed || !this.baseUrl || this.eventLoopController || this.eventLoopReconnectTimer) return;
    const controller = new AbortController();
    this.eventLoopController = controller;
    void this.runEventLoop(controller.signal).catch((error) => {
      // An old subscription must not remove the replacement created by a restart.
      if (this.eventLoopController !== controller) return;
      this.eventLoopController = null;
      if (controller.signal.aborted || this.closed) return;
      this.emitLifecycleEvent("backend.opencode.event_loop_failed", { message: errorMessage(error) });
      this.scheduleEventLoopReconnect();
    });
  }

  private scheduleEventLoopReconnect(): void {
    if (this.closed || !this.baseUrl || this.eventLoopReconnectTimer) return;
    const attempt = ++this.eventLoopRetryAttempt;
    if (attempt > OpencodeClient.SSE_RECONNECT_MAX_RETRIES) {
      this.emitLifecycleEvent("backend.opencode.event_loop_reconnect_exhausted", {});
      this.resetProcessForRecovery({ reason: "event_loop_reconnect_exhausted" });
      this.scheduleBackgroundRestart();
      return;
    }
    const delayMs = OpencodeClient.SSE_RECONNECT_BASE_DELAY_MS * 2 ** (attempt - 1);
    this.emitLifecycleEvent("backend.opencode.event_loop_reconnect_scheduled", { attempt, delayMs });
    this.eventLoopReconnectTimer = setTimeout(() => {
      this.eventLoopReconnectTimer = null;
      this.ensureEventLoop();
    }, delayMs);
  }

  private restartEventLoop(reason: string): void {
    if (this.closed || !this.baseUrl) return;
    this.stopEventLoop();
    this.emitLifecycleEvent("backend.opencode.event_loop_restarting", { reason });
    this.ensureEventLoop();
  }

  private async runEventLoop(signal: AbortSignal): Promise<void> {
    if (!this.baseUrl) {
      return;
    }
    const response = await this.fetchOpencode("/event", {
      method: "GET",
      signal
    });
    if (!response.ok || !response.body) {
      throw new Error(`failed to subscribe opencode event stream: ${response.status}`);
    }
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, { stream: true });
      while (true) {
        const boundary = findSseFrameBoundary(buffer);
        if (!boundary) {
          break;
        }
        const frame = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary.length);
        this.handleSseFrame(frame);
      }
    }
    if (!signal.aborted && !this.closed) throw new Error("opencode event stream ended unexpectedly");
  }

  private handleSseFrame(frame: string): void {
    if (this.closed) return;
    const dataLines = frame
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim());
    if (dataLines.length === 0) {
      return;
    }
    const raw = dataLines.join("\n");
    let decoded: unknown;
    try {
      decoded = JSON.parse(raw);
    } catch (error) {
      this.emitLifecycleEvent("backend.opencode.event_invalid", {
        raw,
        message: error instanceof Error ? error.message : "unknown error"
      });
      return;
    }
    const parsed = sseEventSchema.safeParse(decoded);
    if (!parsed.success) {
      this.emitLifecycleEvent("backend.opencode.event_invalid", { raw });
      return;
    }
    const event: SseEvent = { type: parsed.data.type, properties: parsed.data.data };
    this.markEventObserved(event);
    try {
      this.emitLifecycleEvent("backend.opencode.event", event);
      if (event.type === "session.step.started" || event.type === "session.step.ended") {
        const props = event.properties;
        const sessionID = typeof props.sessionID === "string" ? props.sessionID : "";
        const turn = this.sessionState.get(sessionID);
        if (turn?.activeTurnId && typeof props.assistantMessageID === "string" && props.assistantMessageID.trim()) {
          if (event.type === "session.step.started") this.getOrCreateBuffer(sessionID,props.assistantMessageID);
          const buffer = this.messageBuffers.get(props.assistantMessageID);
          if (!buffer || buffer.sessionId !== sessionID || buffer.turnId !== turn.activeTurnId) return;
          this.emitLifecycleEvent(event.type === "session.step.started" ? "backend.opencode.step_started" : "backend.opencode.step_ended", {
            workspaceId: turn.workspaceId ?? "default", conversationId: turn.conversationId,
            threadId: sessionID, turnId: turn.activeTurnId,
            assistantMessageID: props.assistantMessageID,
            ...(event.type === "session.step.started" ? { model: props.model } : { tokens: props.tokens })
          });
        }
        return;
      }
      if (event.type === "permission.asked") {
        this.handlePermissionAsked(event.properties);
        return;
      }
      if (event.type === "permission.replied" || event.type === "form.replied" || event.type === "form.cancelled") {
        this.handleInteractionReceipt(event);
        return;
      }
      if (event.type === "session.created") {
        this.handleSessionInfo(event.properties);
        return;
      }
      if (event.type === "form.created") {
        this.handleQuestionAsked(event.properties.form);
        return;
      }
      if (event.type === "session.text.delta" || event.type === "session.text.started" || event.type === "session.text.ended") {
        this.handleStreamPartEvent("text", event.type, event.properties);
        return;
      }
      if (
        event.type === "session.reasoning.delta" ||
        event.type === "session.reasoning.started" ||
        event.type === "session.reasoning.ended"
      ) {
        this.handleStreamPartEvent("reasoning", event.type, event.properties);
        return;
      }
      if (event.type === "session.tool.input.started" || event.type === "session.tool.called" ||
          event.type === "session.tool.success" || event.type === "session.tool.failed") {
        this.handleToolEvent(event.properties, event.type);
        return;
      }
      if (event.type === "session.usage.updated") {
        this.handleUsageUpdated(event.properties);
        return;
      }
      if (event.type === "session.compaction.started") {
        this.handleSessionCompacting(event.properties);
        return;
      }
      if (event.type === "session.compaction.ended" || event.type === "session.compaction.failed") {
        this.handleSessionCompacted(event.properties, event.type === "session.compaction.failed");
        return;
      }
      if (
        event.type === "session.execution.succeeded" ||
        event.type === "session.execution.failed" ||
        event.type === "session.execution.interrupted"
      ) {
        this.handleSessionExecutionEnded(event.type, event.properties);
        return;
      }
    } catch (error) {
      this.emitLifecycleEvent("backend.opencode.event_invalid", {
        raw,
        message: error instanceof Error ? error.message : "unknown error"
      });
    }
  }

  private handleSessionInfo(properties: Record<string, unknown>): void {
    const parsed = z
      .object({
        sessionID: z.string(),
        parentID: z.string().optional(),
        location: z
          .object({
            directory: z.string()
          })
          .passthrough()
          .optional()
      })
      .passthrough()
      .parse(properties) as { sessionID: string; parentID?: string; location?: { directory: string } };

    if (parsed.location?.directory) {
      this.rememberSessionDirectory(parsed.sessionID, parsed.location.directory);
    }
    const state = this.sessionState.get(parsed.sessionID);
    const ownBinding = state?.workspaceId && state.conversationId
      ? this.opts.resolveSessionBinding({ workspaceId: state.workspaceId, conversationId: state.conversationId })
      : null;
    if (!parsed.parentID || ownBinding?.threadId === parsed.sessionID) {
      this.sessionDispatchRoots.set(parsed.sessionID, parsed.sessionID);
      return;
    }

    const parentState = this.sessionState.get(parsed.parentID);
    const parentDispatchRoot = this.resolveDispatchThreadId(parsed.parentID);
    this.sessionDispatchRoots.set(parsed.sessionID, parentDispatchRoot);
    this.sessionState.set(parsed.sessionID, {
      workspaceId: parentState?.workspaceId ?? null,
      conversationId: parentState?.conversationId ?? null,
      activeTurnId: parentState?.activeTurnId ?? null,
      directory:
        parsed.location?.directory ??
        parentState?.directory ??
        this.getKnownSessionDirectory(parentState?.workspaceId ?? "default", parsed.parentID) ??
        null
    });
  }

  private rememberQuestionContext(id:string,sessionId:string,directory:string):void {
    const existing=this.questionRequestContexts.get(id);
    // Pending-list refreshes must not erase a still-observable reply attempt.
    if(existing){
      if(existing.sessionId!==sessionId)throw new Error("conflicting opencode question identity");
      existing.directory=directory;return;
    }
    this.questionRequestContexts.set(id,{sessionId,directory});
  }

  private handleInteractionReceipt(event:SseEvent):void {
    const props=event.properties;
    if(event.type==="form.cancelled"){
      const parsed=z.object({id:z.string(),sessionID:z.string()}).safeParse(props);
      if(!parsed.success)return;
      const {id,sessionID}=parsed.data;
      const context=this.questionRequestContexts.get(id);
      if(context?.sessionId!==sessionID||context.attempt?.receipt.status!=="cancelled")return;
      this.opts.onInteractionReceipt?.(context.attempt.receipt);
      this.questionRequestContexts.delete(id);
      return;
    }
    if(event.type==="form.replied"){
      const parsed=z.object({id:z.string(),sessionID:z.string(),answer:z.record(z.string(), z.union([z.string(),z.array(z.string())]))}).safeParse(props);
      if(!parsed.success)return;
      const {id,sessionID,answer}=parsed.data;
      const context=this.questionRequestContexts.get(id);
      if(context?.attempt?.receipt.status!=="resolved"||context.sessionId!==sessionID||!isDeepStrictEqual(context.attempt.nativeAnswer,answer))return;
      this.opts.onInteractionReceipt?.(context.attempt.receipt);
      this.questionRequestContexts.delete(id);
      return;
    }
    const parsed=z.object({requestID:z.string(),sessionID:z.string(),reply:z.enum(["once","always","reject"])}).safeParse(props);
    if(!parsed.success)return;
    const {requestID,sessionID,reply}=parsed.data;
    const context=this.permissionRequestContexts.get(requestID);
    if(!context||context.sessionId!==sessionID||(context.attemptedReply??context.cascadedReply)!==reply)return;
    this.opts.onInteractionReceipt?.({kind:"approval",backendKind:"opencode",workspaceId:context.workspaceId,
      threadId:context.threadId,turnId:context.turnId,requestId:`opencode:permission:${requestID}`,
      decision:reply==="reject"?"decline":"accept",...(context.attemptedReply?{}:{observed:true as const})});
    this.permissionRequestContexts.delete(requestID);
  }

  private handleQuestionAsked(properties: unknown): void {
    const parsed = formInfoSchema.parse(properties);
    if (parsed.sessionID === "global" || parsed.sessionID.length === 0) {
      return;
    }
    const state = this.sessionState.get(parsed.sessionID);
    const directory =
      this.getKnownSessionDirectory(state?.workspaceId ?? "default", parsed.sessionID) ?? this.opts.cwd;
    this.rememberQuestionContext(parsed.id, parsed.sessionID, directory);
    this.opts.onQuestionRequest?.({
      requestId: parsed.id,
      workspaceId: state?.workspaceId ?? "default",
      threadId: this.resolveDispatchThreadId(parsed.sessionID),
      prompts: parsed.fields
        .filter((field) => field.hidden !== true)
        .map((field) => ({
          question: field.title ?? field.key,
          header: field.key,
          options: (field.options ?? []).map((option) => ({ label: option.label, description: option.description ?? "" })),
          ...(field.type === "multiselect" ? { multiple: true } : {}),
          ...(field.custom !== undefined ? { custom: field.custom } : {})
        }))
    });
  }

  private handlePermissionAsked(properties: Record<string, unknown>): void {
    const request = permissionRequestSchema.parse(properties);
    const state = this.sessionState.get(request.sessionID);
    const directory = state?.directory ?? this.getKnownSessionDirectory(state?.workspaceId ?? "default", request.sessionID) ?? this.opts.cwd;
    const owner={workspaceId:state?.workspaceId??"default",threadId:this.resolveDispatchThreadId(request.sessionID),
      turnId:state?.activeTurnId??`opencode-turn:${request.sessionID}`};
    const existing=this.permissionRequestContexts.get(request.id);
    // A duplicate native request does not replace its original execution owner.
    if(existing){
      if(existing.sessionId!==request.sessionID)return;
    } else {
      this.permissionRequestContexts.set(request.id, { sessionId: request.sessionID, directory, ...owner, messageId: request.source?.messageID });
      // Keep the exact turn restricted after a one-time answer. Neither a
      // child agent's request nor a duplicate belongs to a new root turn.
      if (state?.activeTurnId && request.sessionID === owner.threadId) {
        state.nativePermissionTurnId = state.activeTurnId;
      }
    }
    const method = inferPermissionMethod(request.action, request.metadata);
    // Permission requests name only patterns; the gated tool call holds the command.
    const command = maybeString(request.metadata.command) ??
      this.toolCommands.get(`${request.sessionID}:${request.source?.id ?? ""}`);
    const filepath = maybeString(request.metadata.filepath);
    const parentDir = maybeString(request.metadata.parentDir);
    const payloadJson = JSON.stringify({
      permission: request.action,
      patterns: request.resources,
      metadata: request.metadata,
      itemId: request.source?.type === "tool" ? request.source.id ?? request.id : request.id,
      reason: request.message ?? request.action,
      capabilities: {
        actions: ["accept", ...(request.save.length ? ["accept_always" as const] : []), "decline"],
        // A rejection without instructions halts the turn; with them it continues.
        declineEffect: "interrupt",
        message: true,
        ...(request.save.length ? { remember: { scope: "project", targets: request.save } } : {}),
        ...(request.source?.messageID ? { group: `${request.sessionID}:${request.source.messageID}` } : {})
      } satisfies ApprovalCapabilities,
      ...(filepath ? { filepath } : {}),
      ...(parentDir ? { parentDir } : {}),
      ...(command ? { command } : {}),
      ...(maybeString(request.metadata.cwd) ? { cwd: maybeString(request.metadata.cwd) } : {}),
      ...(!maybeString(request.metadata.cwd) && state?.directory ? { cwd: state.directory } : {})
    });
    this.opts.onApprovalRequest?.({
      requestKey: `opencode:permission:${request.id}`,
      ...(existing?{workspaceId:existing.workspaceId,threadId:existing.threadId,turnId:existing.turnId}:owner),
      backendKind: "opencode",
      method,
      payloadJson
    });
  }

  private async replyToPermissionRequest(requestId: string, reply: "once" | "always" | "reject", message?: string): Promise<void> {
    const context = this.permissionRequestContexts.get(requestId);
    if (!context) {
      throw new ApprovalContextMissingError(`opencode:permission:${requestId}`);
    }
    context.attemptedReply=reply;
    if (reply !== "once") {
      // A rejection covers the same assistant message; a remembered grant covers whatever it now matches.
      for (const other of this.permissionRequestContexts.values()) {
        if (other !== context && other.sessionId === context.sessionId &&
            (reply === "always" || other.messageId === context.messageId)) other.cascadedReply = reply;
      }
    }
    try {
      await this.request(
        `/session/${encodeURIComponent(context.sessionId)}/permission/${encodeURIComponent(requestId)}/reply`,
        {
          method: "POST",
          json: { decision: reply, ...(message ? { message } : {}) }
        }
      );
    } catch (error) {
      // The provider no longer has the request, so this reply reached nothing.
      if (error instanceof OpencodeHttpError && error.status === 404) {
        throw new ApprovalContextMissingError(`opencode:permission:${requestId}`);
      }
      throw error;
    }
    this.permissionRequestContexts.delete(requestId);
  }

  private getOrCreateBuffer(sessionId: string, assistantMessageId: string): MessageBuffer {
    const buffer = this.messageBuffers.get(assistantMessageId) ?? {
      sessionId,
      turnId: this.sessionState.get(sessionId)?.activeTurnId ?? null,
      textOrdinals: new Map<string, string>(),
      reasoningOrdinals: new Map<string, string>(),
      mediaUrls: new Set<string>(),
      tools: new Map(),
      emitted: false,
      checkpoint: new CheckpointClock()
    };
    this.messageBuffers.set(assistantMessageId, buffer);
    return buffer;
  }

  private handleStreamPartEvent(
    kind: "text" | "reasoning",
    eventType: string,
    properties: Record<string, unknown>
  ): void {
    const parsed = z
      .object({
        sessionID: z.string(),
        assistantMessageID: z.string(),
        ordinal: z.number().optional(),
        delta: z.unknown().optional(),
        text: z.unknown().optional()
      })
      .passthrough()
      .parse(properties);
    const phase = eventType.split(".")[2] ?? "";
    const buffer = this.getOrCreateBuffer(parsed.sessionID, parsed.assistantMessageID);
    if (buffer.sessionId !== parsed.sessionID || buffer.turnId !== (this.sessionState.get(parsed.sessionID)?.activeTurnId ?? null)) return;
    const ordinalKey = String(parsed.ordinal ?? 0);
    const map = kind === "text" ? buffer.textOrdinals : buffer.reasoningOrdinals;
    if (buffer.emitted) return;
    if (phase === "started") {
      if (!map.has(ordinalKey)) map.set(ordinalKey, "");
      return;
    }
    if (phase === "delta") {
      const delta = typeof parsed.delta === "string" ? parsed.delta : "";
      map.set(ordinalKey, (map.get(ordinalKey) ?? "") + delta);
      if (kind === "text" && delta.trim() && buffer.turnId) {
        const emitSnapshot = () => {
          if (this.closed || buffer.emitted || this.messageBuffers.get(parsed.assistantMessageID) !== buffer) return;
          this.emitMessageSnapshot(parsed.sessionID,parsed.assistantMessageID,buffer);
        };
        if (buffer.checkpoint.take(undefined, emitSnapshot)) emitSnapshot();
      }
      return;
    }
    if (phase === "ended") {
      if (typeof parsed.text === "string") {
        map.set(ordinalKey, parsed.text);
      }
    }
  }

  private handleToolEvent(properties: Record<string, unknown>, eventType: string): void {
    const parsed = z
      .object({
        sessionID: z.string(),
        assistantMessageID: z.string(),
        id: z.string(),
        content: z.unknown().optional()
      })
      .passthrough()
      .parse(properties);
    const toolKey = `${parsed.sessionID}:${parsed.id}`;
    const command = parsed.input && typeof parsed.input === "object" ? (parsed.input as Record<string, unknown>).command : undefined;
    if (eventType === "session.tool.success" || eventType === "session.tool.failed") this.toolCommands.delete(toolKey);
    else if (typeof command === "string" && command.trim()) {
      this.toolCommands.set(toolKey, command.slice(0, 4000));
      if (this.toolCommands.size > 200) this.toolCommands.delete(this.toolCommands.keys().next().value!);
    }
    const buffer = this.getOrCreateBuffer(parsed.sessionID, parsed.assistantMessageID);
    const state = this.sessionState.get(parsed.sessionID);
    if (buffer.sessionId !== parsed.sessionID || buffer.turnId !== (state?.activeTurnId ?? null)) return;
    const content = Array.isArray(parsed.content) ? parsed.content : [];
    const root = this.resolveDispatchThreadId(parsed.sessionID);
    const owner = this.sessionState.get(root);
    // Do not reattribute an already observed message to a newer native turn.
    if (parsed.id.trim() && parsed.id.length <= 512 && buffer.sessionId === parsed.sessionID && buffer.turnId &&
        state?.activeTurnId === buffer.turnId && owner?.activeTurnId === buffer.turnId) {
      const prior = buffer.tools.get(parsed.id);
      if (prior?.completed) return;
      const terminal = eventType === "session.tool.success" || eventType === "session.tool.failed";
      const toolName = parsed.name ?? prior?.preview.name;
      const metadata = parsed.metadata && typeof parsed.metadata === "object" ? parsed.metadata as Record<string, unknown> : undefined;
      const preview = makeToolPreview({name:toolName, args:allowsToolTarget(undefined, toolName) ? parsed.input : undefined, prior:prior?.preview,
        content:terminal ? (parsed.content ?? (typeof parsed.error === "object" && parsed.error !== null && "message" in parsed.error ? parsed.error.message : undefined)) : undefined,
        exitCode:terminal ? metadata?.exit : undefined, allowResult:allowsToolResult(undefined, toolName)});
      buffer.tools.set(parsed.id, {preview, completed:terminal});
      // input.started has the name but not yet complete arguments. Publish when called.
      if (eventType === "session.tool.input.started") return;
      this.emitLifecycleEvent("backend.opencode.work_item", {
        workspaceId:owner.workspaceId ?? "default",conversationId:owner.conversationId,
        threadId:root,turnId:buffer.turnId,
        item:{id:JSON.stringify([parsed.sessionID,parsed.assistantMessageID,parsed.id]),kind:toolName === "subagent" ? "subagent" : "tool",
          status:terminal ? eventType === "session.tool.failed" ? "failed" : "completed" : "in_progress",preview}
      });
    }
    for (const item of content) {
      if (item && typeof item === "object" && (item as Record<string, unknown>).type === "file") {
        const url = normalizeFileUrl((item as Record<string, unknown>).uri);
        if (url) {
          buffer.mediaUrls.add(url);
        }
      }
    }
  }

  private handleUsageUpdated(properties: Record<string, unknown>): void {
    const parsed = z
      .object({
        sessionID: z.string(),
        tokens: z.record(z.string(), z.unknown()).optional()
      })
      .passthrough()
      .parse(properties);
    if (!parsed.tokens) {
      return;
    }
    const usageState = this.sessionState.get(parsed.sessionID);
    this.emitLifecycleEvent("backend.opencode.usage", {
      workspaceId: usageState?.workspaceId ?? "default",
      conversationId: usageState?.conversationId ?? null,
      threadId: parsed.sessionID,
      turnId: usageState?.activeTurnId ?? null,
      messageId: null,
      tokens: parsed.tokens
    });
  }

  /** Preserve uncommitted text before the active execution binding is discarded. */
  private flushLiveSnapshots(): void {
    for (const [id,buffer] of this.messageBuffers) {
      buffer.checkpoint.cancel();
      if (!buffer.emitted) this.emitMessageSnapshot(buffer.sessionId,id,buffer);
    }
  }

  private emitMessageSnapshot(sessionId: string, assistantMessageId: string, buffer: MessageBuffer): void {
    const text = [...buffer.textOrdinals.entries()].sort(([a],[b]) => Number(a)-Number(b)).map(([,value]) => value).join("");
    if (!text.trim()) return;
    const root = this.resolveDispatchThreadId(sessionId);
    const state = this.sessionState.get(root);
    if (!buffer.turnId || state?.activeTurnId !== buffer.turnId) return;
    this.opts.onStreamEvent?.({method:"item/updated",payloadJson:JSON.stringify({
      workspace_id:state.workspaceId ?? "default",thread_id:root,turnId:buffer.turnId,
      item:{type:"agentMessage",id:assistantMessageId,text}
    })});
  }

  private finalizeMessageBuffer(sessionId: string, assistantMessageId: string, partial = false): boolean {
    const buffer = this.messageBuffers.get(assistantMessageId);
    if (!buffer || buffer.emitted || buffer.sessionId !== sessionId ||
        buffer.turnId !== (this.sessionState.get(sessionId)?.activeTurnId ?? null)) {
      return false;
    }
    const text = [...buffer.textOrdinals.entries()].sort(([a],[b]) => Number(a)-Number(b)).map(([,value]) => value)
      .join("");
    const reasoningText = [...buffer.reasoningOrdinals.entries()].sort(([a],[b]) => Number(a)-Number(b)).map(([,value]) => value)
      .join("\n\n")
      .trim();
    if (text.trim().length === 0 && reasoningText.length === 0 && buffer.mediaUrls.size === 0) {
      return false;
    }
    buffer.emitted = true;
    buffer.checkpoint.cancel();
    if (!partial) this.dispatchedMessageIds.add(assistantMessageId);
    const state = this.sessionState.get(sessionId);
    if (text.trim().length === 0 && buffer.mediaUrls.size === 0) {
      this.opts.onStreamEvent?.({
        method: "item/completed",
        payloadJson: JSON.stringify({
          workspaceId: state?.workspaceId ?? "default",
          threadId: this.resolveDispatchThreadId(sessionId),
          item: { type: "reasoning", text: reasoningText }
        })
      });
      return true;
    }
    this.opts.onStreamEvent?.({
      method: "item/completed",
      payloadJson: JSON.stringify({
        workspace_id: state?.workspaceId ?? "default",
        thread_id: this.resolveDispatchThreadId(sessionId),
        turnId: buffer.turnId,
        item: {
          id: assistantMessageId,
          type: "agentMessage",
          text,
          ...(partial ? {phase:"partial"} : {}),
          mediaUrls: [...buffer.mediaUrls],
          ...(reasoningText.length > 0
            ? {
                parts: [
                  { kind: "reasoning", text: reasoningText },
                  { kind: "assistant", text, ...(buffer.mediaUrls.size > 0 ? { mediaUrls: [...buffer.mediaUrls] } : {}) }
                ]
              }
            : {})
        }
      })
    });
    return true;
  }

  private dispatchPendingBuffers(sessionId: string, partial = false): void {
    for (const [assistantMessageId, buffer] of this.messageBuffers.entries()) {
      if (buffer.sessionId !== sessionId || buffer.emitted) {
        continue;
      }
      this.finalizeMessageBuffer(sessionId, assistantMessageId, partial);
    }
  }

  private readonly completingIdleSessions = new Set<string>();

  private handleSessionIdle(properties: Record<string, unknown>, interrupted = false): void {
    const parsed = z
      .object({
        sessionID: z.string()
      })
      .parse(properties);
    this.dispatchPendingBuffers(parsed.sessionID, interrupted || this.sessionErrors.has(parsed.sessionID));
    if (this.completingIdleSessions.has(parsed.sessionID)) return;
    this.completingIdleSessions.add(parsed.sessionID);
    const turnId = this.sessionState.get(parsed.sessionID)?.activeTurnId ?? null;
    void this.dispatchMissedCompletedMessages(parsed.sessionID).catch(() => {}).then(() => {
      if (this.closed) return;
      const state = this.sessionState.get(parsed.sessionID);
      if (state && state.activeTurnId !== turnId) return;
      const errorMessage = this.sessionErrors.get(parsed.sessionID);
      if (state?.activeTurnId && errorMessage) {
        this.opts.onStreamEvent?.({
          method: "item/completed",
          payloadJson: JSON.stringify({
            workspace_id: state.workspaceId ?? "default",
            thread_id: parsed.sessionID,
            turnId,
            item: { type: "agentMessage", id: "failure", text: `opencode error: ${errorMessage}`, mediaUrls: [] }
          })
        });
        this.sessionErrors.delete(parsed.sessionID);
      }
      if (state?.activeTurnId) {
        this.emitLifecycleEvent(interrupted ? "backend.opencode.turn_interrupted" : errorMessage ? "backend.opencode.turn_failed" : "backend.opencode.turn_completed", {
          workspaceId: state.workspaceId ?? "default",
          conversationId: state.conversationId ?? null,
          threadId: parsed.sessionID,
          turnId: state.activeTurnId,
          ...(!interrupted && errorMessage && quotaFailureRe.test(errorMessage) ? { quotaExceeded: true } : {})
        });
      }
      if (state) this.sessionState.set(parsed.sessionID, { ...state, activeTurnId: null });
      this.clearTurnNoEventTimer(parsed.sessionID);
      this.compactingSessions.delete(parsed.sessionID);
    }).finally(() => this.completingIdleSessions.delete(parsed.sessionID));
  }

  private handleSessionExecutionEnded(eventType: string, properties: Record<string, unknown>): void {
    const sessionId = this.pickSessionId(properties);
    if (!sessionId) {
      return;
    }
    if (eventType === "session.execution.failed") {
      const error = properties.error;
      const message =
        error && typeof error === "object" ? maybeString((error as Record<string, unknown>).message) : undefined;
      if (message && this.isFatalRetryMessage(message)) {
        this.failSessionTurn(sessionId, message);
        return;
      }
      if (message) {
        this.sessionErrors.set(sessionId, message);
      }
    }
    this.handleSessionIdle(properties, eventType === "session.execution.interrupted");
  }

  private handleSessionCompacting(properties: Record<string, unknown>): void {
    const sessionId = this.pickSessionId(properties);
    if (!sessionId || this.compactingSessions.has(sessionId)) {
      return;
    }
    this.compactingSessions.add(sessionId);
    const state = this.sessionState.get(sessionId);
    this.emitLifecycleEvent("backend.opencode.compaction_started", {
      workspaceId: state?.workspaceId ?? "default",
      conversationId: state?.conversationId ?? null,
      threadId: sessionId,
      turnId: state?.activeTurnId ?? null
    });
  }

  private handleSessionCompacted(properties: Record<string, unknown>, failed: boolean): void {
    const sessionId = this.pickSessionId(properties);
    if (!sessionId || !this.compactingSessions.has(sessionId)) {
      return;
    }
    this.compactingSessions.delete(sessionId);
    const state = this.sessionState.get(sessionId);
    this.emitLifecycleEvent(failed ? "backend.opencode.compaction_failed" : "backend.opencode.compaction_completed", {
      workspaceId: state?.workspaceId ?? "default",
      conversationId: state?.conversationId ?? null,
      threadId: sessionId,
      turnId: state?.activeTurnId ?? null
    });
  }

  private async getSession(sessionId: string): Promise<SessionInfo> {
    try {
      return parseSessionInfo(await this.request(`/session/${encodeURIComponent(sessionId)}`,{method:"GET"}));
    } catch(error){
      if(error instanceof Error && /^opencode request failed: GET \/session\/\S+ status=404(?: |$)/.test(error.message))
        throw new BackendSessionUnavailableError("OpenCode native session not found",{cause:error});
      throw error;
    }
  }

  /** Skills a session in this directory can load. Rejects while the native catalog is not ready. */
  async listRuntimeSkills(input: { directory: string; botHome?: string }): Promise<Array<{ name: string; path: string; enabled: boolean }>> {
    const [rules, catalog] = [
      await this.isolatedSkillPermissions(input.directory, this.defaultAgent, [], input.botHome),
      skillCatalogSchema.parse(await this.request("/skill", { method: "GET", directory: input.directory }))
    ];
    if (!catalog.length) throw new Error("opencode skill catalog unavailable");
    const personal = this.personalSkillRoots();
    const allowed = new Set(rules.filter((rule) => rule.action === "skill" && rule.effect !== "deny").map((rule) => rule.resource));
    return catalog
      .filter((skill) => !(this.opts.isolatePersonalSkills && path.isAbsolute(skill.path) && personal.some((root) => isWithinRoot(root, skill.path))))
      .map((skill) => ({ name: skill.id, path: skill.path, enabled: allowed.has(skill.id) }));
  }

  private personalSkillRoots(): string[] {
    const home = path.resolve(this.opts.env.HOME || os.homedir());
    return [...new Set([home, fs.realpathSync.native(home)])].flatMap((root) => [
      path.join(root, ".agents", "skills"),
      path.join(root, ".claude", "skills"),
      path.join(root, ".claude", "commands")
    ]);
  }

  private async isolatedSkillPermissions(
    directory: string, agentId: string, rules: OpencodePermissionRule[], botHome?: string
  ): Promise<OpencodePermissionRule[]> {
    // The resident server can return empty catalogs while it initializes this cwd.
    const own = botHome && path.join(botHome, ".agents", "skills");
    const ownNames = own ? skillDirectoryNames(own) : [];
    const personal = this.personalSkillRoots();
    for (let attempt = 0; attempt < AGENT_LIST_ATTEMPTS; attempt += 1) {
      if (attempt) await new Promise((resolve) => setTimeout(resolve, AGENT_LIST_RETRY_MS));
      const agents = agentPermissionsSchema.parse(await this.request("/agent", { method: "GET", directory }));
      if (!agents.length) continue;
      const agent = agents.find((item) => item.id === agentId);
      if (!agent) break;
      const skills = skillCatalogSchema.parse(await this.request("/skill", { method: "GET", directory }));
      // Give the native watcher time to register a Skill written by the last Home turn.
      if (attempt + 1 < AGENT_LIST_ATTEMPTS && ownNames.some((name) => !skills.some((skill) => skill.id === name))) continue;
      const nativeRules = [...agent.permissions, ...rules.filter((rule) => rule.action !== "skill")].reverse();
      const narrowedRules = [...agent.permissions, ...rules].reverse();
      const skillRules: OpencodePermissionRule[] = [{ action: "skill", resource: "*", effect: "deny" }];
      for (const skill of skills) {
        const fileSkill = path.isAbsolute(skill.path);
        if (/[*?]/.test(skill.id) || (fileSkill && personal.some((root) => isWithinRoot(root, skill.path)))) continue;
        const ownSkill = own && fileSkill && isWithinRoot(own, skill.path);
        const effective = (ownSkill ? nativeRules : narrowedRules).find((rule) =>
          matchesPermissionPattern(rule.action, "skill") && matchesPermissionPattern(rule.resource, skill.id)
        )?.effect ?? "ask";
        if (effective !== "deny") skillRules.push({ action: "skill", resource: skill.id, effect: effective });
      }
      return [...rules.filter((rule) => rule.action !== "skill"), ...skillRules];
    }
    throw new BackendMessageNotSentError("opencode skill permissions unavailable");
  }

  private async dispatchMissedCompletedMessages(sessionId: string): Promise<void> {
    const state = this.sessionState.get(sessionId);
    const turnId = state?.activeTurnId;
    if (!turnId || this.closed) return;
    const generation = this.sessionGenerations.get(sessionId) ?? 0;
    const stillOwned = () => !this.closed &&
      (this.sessionGenerations.get(sessionId) ?? 0) === generation &&
      this.sessionState.get(sessionId)?.activeTurnId === turnId;
    const inputId = `msg_${turnId.replace(/-/g, "")}`;
    let cursor: string | null = null;
    const seenCursors = new Set<string>();
    let chronological: z.infer<typeof sessionMessagesSchema> = [];
    // Read newest first, retaining only the range before the next user input.
    // Nothing is dispatched until the exact submitted input proves ownership.
    while (true) {
      const query = cursor === null ? "limit=20&order=desc" : `limit=20&cursor=${encodeURIComponent(cursor)}`;
      const raw = await this.request(`/session/${encodeURIComponent(sessionId)}/message?${query}`, {
        method: "GET", responseEnvelope: true
      });
      if (!stillOwned()) return;
      const page = sessionMessagesResponseSchema.parse(raw);
      let foundInput = false;
      for (const entry of page.data) {
        if (entry.type === "user") {
          if (entry.id === inputId) {
            foundInput = true;
            break;
          }
          chronological = [];
        } else {
          chronological.push(entry);
        }
      }
      if (foundInput) break;
      cursor = page.cursor.next;
      if (!cursor || seenCursors.has(cursor)) return;
      seenCursors.add(cursor);
    }
    chronological.reverse();
    for (const entry of chronological) {
      if (!stillOwned()) return;
      if (entry.type !== "assistant") {
        continue;
      }
      const id = entry.id;
      if (this.dispatchedMessageIds.has(id)) {
        continue;
      }
      const time = entry.time && typeof entry.time === "object" ? (entry.time as Record<string, unknown>) : null;
      if (!time || time.completed === undefined) {
        continue;
      }
      const content = entry.content ?? [];
      const textOrdinals: string[] = [];
      const reasoningOrdinals: string[] = [];
      const mediaUrls: string[] = [];
      for (const item of content) {
        const itemType = item.type;
        if (itemType === "text" && typeof item.text === "string") {
          textOrdinals.push(item.text);
        }
        if (itemType === "reasoning" && typeof item.text === "string" && item.text.trim().length > 0) {
          reasoningOrdinals.push(item.text);
        }
        const state = item.state;
        if (
          (itemType === "tool" || itemType === undefined) &&
          state &&
          typeof state === "object" &&
          Array.isArray((state as Record<string, unknown>).content)
        ) {
          for (const toolContent of (state as Record<string, unknown>).content as unknown[]) {
            if (
              toolContent &&
              typeof toolContent === "object" &&
              (toolContent as Record<string, unknown>).type === "file" &&
              typeof (toolContent as Record<string, unknown>).uri === "string"
            ) {
              const url = normalizeFileUrl((toolContent as Record<string, unknown>).uri);
              if (url) {
                mediaUrls.push(url);
              }
            }
          }
        }
      }
      const text = textOrdinals.join("");
      const reasoningText = reasoningOrdinals.join("\n\n").trim();
      this.dispatchedMessageIds.add(id);
      if (text.trim().length === 0 && reasoningText.length > 0 && mediaUrls.length === 0) {
        this.opts.onStreamEvent?.({
          method: "item/completed",
          payloadJson: JSON.stringify({
            workspaceId: state?.workspaceId ?? "default",
            threadId: this.resolveDispatchThreadId(sessionId),
            item: { type: "reasoning", text: reasoningText }
          })
        });
      }
      if (text.trim().length === 0 && mediaUrls.length === 0) {
        continue;
      }
      this.opts.onStreamEvent?.({
        method: "item/completed",
        payloadJson: JSON.stringify({
          workspace_id: state?.workspaceId ?? "default",
          thread_id: this.resolveDispatchThreadId(sessionId),
          turnId,
          item: {
            id,
            type: "agentMessage",
            text,
            mediaUrls,
            ...(reasoningText.length > 0
              ? {
                  parts: [
                    { kind: "reasoning", text: reasoningText },
                    { kind: "assistant", text, ...(mediaUrls.length > 0 ? { mediaUrls } : {}) }
                  ]
                }
              : {})
          }
        })
      });
    }
  }

  private async isSessionIdle(sessionId: string): Promise<boolean> {
    const statuses = sessionStatusSchema.parse(
      await this.request("/session/active", { method: "GET" })
    );
    const status = statuses[sessionId];
    const fatalErrorMessage = this.sessionErrors.get(sessionId);
    if (fatalErrorMessage && this.isFatalRetryMessage(fatalErrorMessage)) {
      return true;
    }
    if (status) {
      return false;
    }
    if (this.shouldDispatchMissedCompletedMessages(sessionId)) {
      await this.dispatchMissedCompletedMessages(sessionId);
    }
    this.clearTurnNoEventTimer(sessionId);
    return true;
  }

  private shouldDispatchMissedCompletedMessages(sessionId: string): boolean {
    const state = this.sessionState.get(sessionId);
    return typeof state?.activeTurnId === "string" && state.activeTurnId.length > 0;
  }

  private pickSessionId(properties: Record<string, unknown>): string | null {
    const candidates = [
      properties.sessionID,
      properties.sessionId,
      properties.id
    ];
    for (const value of candidates) {
      if (typeof value === "string" && value.trim().length > 0) {
        return value.trim();
      }
    }
    return null;
  }

  private pickEventSessionId(event: { properties: Record<string, unknown> }): string | null {
    const direct = this.pickSessionId(event.properties);
    if (direct) {
      return direct;
    }
    for (const key of ["part", "info"]) {
      const value = event.properties[key];
      if (value && typeof value === "object" && !Array.isArray(value)) {
        const nested = this.pickSessionId(value as Record<string, unknown>);
        if (nested) {
          return nested;
        }
      }
    }
    return null;
  }

  private markEventObserved(event: { type: string; properties: Record<string, unknown> }): void {
    this.eventLoopRetryAttempt = 0;
    const sessionId = this.pickEventSessionId(event);
    if (sessionId) this.sessionLastEventAt.set(sessionId, Date.now());
  }

  /** Child sessions have no binding of their own; their root owns the Thread. */
  resolveDispatchThreadId(sessionId: string): string {
    return this.sessionDispatchRoots.get(sessionId) ?? sessionId;
  }

  private validateOpencodePermissions(overrides?: SessionTurnOverrides): Array<{ action: string; resource: string; effect: "allow" | "deny" | "ask" }> | undefined {
    const rules = overrides?.opencodePermissions;
    if (!rules?.length) return undefined;
    return rules.map((rule) => {
      const action = rule.action.trim();
      const resource = rule.resource.trim();
      if (!action || !resource || (rule.effect !== "allow" && rule.effect !== "deny" && rule.effect !== "ask")) {
        throw new BackendMessageNotSentError("invalid opencode session permission override");
      }
      return { action, resource, effect: rule.effect };
    });
  }

  private assertSupportedOverrides(overrides?: SessionTurnOverrides): void {
    if (!overrides) {
      return;
    }
    const unsupported: string[] = [];
    if (overrides.approvalPolicy) {
      unsupported.push("approvalPolicy");
    }
    if (overrides.sandboxMode) {
      unsupported.push("sandboxMode");
    }
    if (unsupported.length > 0) {
      throw new BackendMessageNotSentError(`opencode backend does not support per-turn overrides: ${unsupported.join(", ")}`);
    }
    this.validateOpencodePermissions(overrides);
  }

  private async request(
    pathname: string,
    input: {
      method: string;
      directory?: string | null;
      json?: unknown;
      beforeDispatch?: () => void;
      responseEnvelope?: true;
    }
  ): Promise<unknown> {
    await this.ensureStarted();
    input.beforeDispatch?.();
    let response: Response;
    try {
      response = await this.fetchOpencode(pathname, input);
    } catch (error) {
      if (input.method !== "GET" || !isTransportFailure(error)) throw error;
      this.emitLifecycleEvent("backend.opencode.transport_retrying", { method: input.method, pathname, message: errorMessage(error) });
      await this.ensureStarted();
      response = await this.fetchOpencode(pathname, input);
    }
    if (!response.ok) {
      let detail = "";
      try {
        const body = await response.json();
        if (body && typeof body === "object") {
          detail = JSON.stringify(body);
        }
      } catch {
        detail = "";
      }
      throw new OpencodeHttpError(response.status,input.method,pathname,
        `opencode request failed: ${input.method} ${pathname} status=${response.status}${detail ? ` body=${detail}` : ""} baseUrl=${this.baseUrl ?? "unset"}`
      );
    }
    if (response.status === 204) {
      return true;
    }
    const text = await response.text();
    if (!text) {
      return true;
    }
    if (response.headers.get("content-type")?.includes("text/html")) {
      throw new Error(`opencode API returned HTML instead of JSON: ${input.method} ${pathname}; check installed backend API compatibility`);
    }
    const parsed: unknown = JSON.parse(text);
    if (input.responseEnvelope) return parsed;
    if (parsed && typeof parsed === "object" && "data" in (parsed as Record<string, unknown>)) {
      return (parsed as Record<string, unknown>).data;
    }
    return parsed;
  }

  private async fetchOpencode(
    pathname: string,
    input: {
      method: string;
      directory?: string | null;
      signal?: AbortSignal;
      json?: unknown;
    }
  ): Promise<Response> {
    const init: RequestInit = {
      method: input.method
    };
    init.signal = input.signal ?? AbortSignal.timeout(30_000);
    const headers: Record<string, string> = {};
    if (this.serverPassword) {
      headers.authorization = `Basic ${Buffer.from(`opencode:${this.serverPassword}`).toString("base64")}`;
    }
    if (input.json !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(input.json);
    }
    init.headers = headers;
    try {
      return await fetch(this.buildUrl(pathname, input.directory ?? null), init);
    } catch (error) {
      throw new Error(
        `opencode request transport failed: ${input.method} ${pathname} baseUrl=${this.baseUrl ?? "unset"} directory=${input.directory} cause=${errorMessage(error)}`,
        { cause: error }
      );
    }
  }

  private buildUrl(pathname: string, directory: string | null): string {
    if (!this.baseUrl) {
      throw new Error("opencode server baseUrl is not ready");
    }
    const url = new URL(pathname, this.baseUrl);
    if (!url.pathname.startsWith("/api/") && url.pathname !== "/api") {
      url.pathname = `/api${url.pathname}`;
    }
    if (directory) {
      url.searchParams.set("location[directory]", directory);
    }
    return url.toString();
  }

  private parsePositiveIntegerEnv(name: string, fallback: number): number {
    const raw = this.opts.env[name];
    if (!raw) {
      return fallback;
    }
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  }

  private emitLifecycleEvent(eventType: string, payload: unknown): void {
    this.opts.onLifecycleEvent?.({
      eventType,
      payloadJson: JSON.stringify(payload)
    });
  }

  private rememberSessionDirectory(sessionId: string, directory: string | null | undefined): void {
    if (!directory) {
      return;
    }
    this.sessionDirectories.set(sessionId, directory);
  }

  private isFatalRetryMessage(message: string): boolean {
    return fatalRetryMessageRe.test(message);
  }

  private failSessionTurn(sessionId: string, errorMessage: string): void {
    this.sessionErrors.set(sessionId, errorMessage);
    const state = this.sessionState.get(sessionId);
    if (!state?.activeTurnId) {
      return;
    }
    this.dispatchPendingBuffers(sessionId, true);
    this.opts.onStreamEvent?.({
      method: "item/completed",
      payloadJson: JSON.stringify({
        workspace_id: state.workspaceId ?? "default",
        thread_id: sessionId,
        turnId: state.activeTurnId,
        item: {
          type: "agentMessage",
          id: "failure",
          text: `opencode error: ${errorMessage}`,
          mediaUrls: []
        }
      })
    });
    this.sessionErrors.delete(sessionId);
    this.emitLifecycleEvent("backend.opencode.turn_failed", {
      workspaceId: state.workspaceId ?? "default",
      conversationId: state.conversationId ?? null,
      threadId: sessionId,
      turnId: state.activeTurnId,
      ...(quotaFailureRe.test(errorMessage) ? { quotaExceeded: true } : {})
    });
    this.sessionState.set(sessionId, {
      ...state,
      activeTurnId: null
    });
    this.clearTurnNoEventTimer(sessionId);
    this.compactingSessions.delete(sessionId);
  }

  private scheduleTurnNoEventWatchdog(input: {
    workspaceId: string;
    conversationId: string;
    sessionId: string;
    turnId: string;
    directory: string;
    startedAt: number;
    recovered: boolean;
  }): void {
    this.clearTurnNoEventTimer(input.sessionId);
    const delayMs = input.recovered
      ? Math.max(1_000, this.turnStaleNoEventMs - (Date.now() - input.startedAt))
      : this.turnNoEventGraceMs;
    const timer = setTimeout(() => {
      void this.checkTurnNoEventWatchdog(input);
    }, delayMs);
    timer.unref?.();
    this.turnNoEventTimers.set(input.sessionId, timer);
  }

  private async checkTurnNoEventWatchdog(input: {
    workspaceId: string;
    conversationId: string;
    sessionId: string;
    turnId: string;
    directory: string;
    startedAt: number;
    recovered: boolean;
  }): Promise<void> {
    const state = this.sessionState.get(input.sessionId);
    if (!state || state.activeTurnId !== input.turnId) {
      this.clearTurnNoEventTimer(input.sessionId);
      return;
    }
    const lastEventAt = this.sessionLastEventAt.get(input.sessionId) ?? 0;
    if (lastEventAt >= input.startedAt) {
      this.clearTurnNoEventTimer(input.sessionId);
      return;
    }
    const ageMs = Date.now() - input.startedAt;
    if (!input.recovered) {
      this.emitLifecycleEvent("backend.opencode.turn_no_events", {
        workspaceId: input.workspaceId,
        conversationId: input.conversationId,
        threadId: input.sessionId,
        turnId: input.turnId,
        directory: input.directory,
        ageMs
      });
      this.restartEventLoop("turn_no_events");
      await this.dispatchMissedCompletedMessages(input.sessionId).catch((error) => {
        this.emitLifecycleEvent("backend.opencode.turn_no_events_dispatch_failed", {
          workspaceId: input.workspaceId,
          conversationId: input.conversationId,
          threadId: input.sessionId,
          turnId: input.turnId,
          message: errorMessage(error)
        });
      });
      this.scheduleTurnNoEventWatchdog({ ...input, recovered: true });
      return;
    }
    if (ageMs < this.turnStaleNoEventMs) {
      this.scheduleTurnNoEventWatchdog(input);
      return;
    }
    const message = `opencode turn produced no events for ${Math.round(ageMs / 1000)}s after prompt`;
    this.emitLifecycleEvent("backend.opencode.turn_stale_no_events", {
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
      threadId: input.sessionId,
      turnId: input.turnId,
      directory: input.directory,
      ageMs
    });
    this.failSessionTurn(input.sessionId, message);
    this.resetProcessForRecovery({
      reason: "turn_stale_no_events",
      directory: input.directory,
      message
    });
    this.scheduleBackgroundRestart();
  }

  private clearTurnNoEventTimer(sessionId: string): void {
    const timer = this.turnNoEventTimers.get(sessionId);
    if (!timer) {
      return;
    }
    clearTimeout(timer);
    this.turnNoEventTimers.delete(sessionId);
  }

  private clearTurnNoEventTimers(): void {
    for (const timer of this.turnNoEventTimers.values()) {
      clearTimeout(timer);
    }
    this.turnNoEventTimers.clear();
  }

  private getKnownSessionDirectory(workspaceId: string, sessionId: string): string | null {
    return (
      this.sessionState.get(sessionId)?.directory ??
      this.sessionDirectories.get(sessionId) ??
      this.opts.resolveSessionDirectory({ workspaceId, threadId: sessionId })
    );
  }

  private getKnownQuestionDirectories(): string[] {
    const candidates = [
      this.opts.cwd,
      ...[...this.questionRequestContexts.values()].map((context) => context.directory),
      ...[...this.sessionState.values()].map((state) => state.directory).filter((value): value is string => Boolean(value)),
      ...this.sessionDirectories.values(),
      ...(this.opts.listSessionDirectories?.({ workspaceId: "default" }) ?? [])
    ];
    return [...new Set(candidates.map((value) => path.resolve(value)))];
  }

}
