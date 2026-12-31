import type { ApprovalSubmission } from "../../approval/capabilities.js";
import { randomUUID } from "node:crypto";
import { CheckpointClock } from "../../stream/checkpoint.js";
import { threadCliContext } from "../thread-cli-context.js";
import { SIDE_QUESTION_TIMEOUT_MS, sideQuestionPrompt } from "../side-question.js";
import { allowsToolResult, allowsToolTarget, makeToolPreview, type ToolPreview } from "../work-preview.js";
import { getNestedRecord } from "../../core/payload.js";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { ApprovalRequestEvent } from "../appserver/client.js";
import type { TaskDelegationMode, BackendMessageInput, BackendSessionReference, BackendSteerInput, ListModelsResponse, ModelInfo, BackendTurnObservation } from "../contract.js";
import type { AgentBackendPort } from "../port.js";
import type { BackendSessionStorePort } from "../session-store-port.js";
import { AcpRpcError, AcpStdioConnection, type AcpResponder } from "./stdio.js";
import { ApprovalContextMissingError, BackendTurnConflictError } from "../send-error.js";
import { readAcpCatalog, readSelections } from "./catalog.js";
import { buildAcpPrompt, type AcpPromptBlock } from "./images.js";
import { AntigravityPolicyError, AntigravityUncertainError, antigravityAcpArgs, antigravityLaunchArgs, assertAntigravityInput } from "./policy.js";
import { antigravityBrainDir, antigravityTranscriptPath, markTranscript, readTranscriptSince, totalTranscriptTokens,
  type TranscriptMark } from "./transcript.js";
import type { readPublishedAntigravityAcpMcp } from "../../context/antigravity-context.js";

const capability = z.object({}).passthrough().nullish();
const initialized = z.object({
  protocolVersion: z.literal(1),
  authMethods: z.array(z.object({ id: z.string() })).optional(),
  agentCapabilities: z.object({
    loadSession: z.boolean().optional(),
    promptCapabilities: z.object({ image: z.boolean().optional() }).optional(),
    mcpCapabilities: z.object({ http: z.boolean().optional() }).optional(),
    sessionCapabilities: z.object({ resume: capability, close: capability }).optional()
  }).optional()
});
const sessionIdSchema = z.object({ sessionId: z.string().min(1) });
const stopReasonSchema = z.object({
  stopReason: z.enum(["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled"])
});
const updateSchema = sessionIdSchema.extend({ update: z.object({ sessionUpdate: z.string() }).passthrough() });
const usageUpdateSchema = z.object({
  used: z.number().int().nonnegative().safe(),
  size: z.number().int().positive().safe()
}).refine(({ used, size }) => used <= size);
const toolKind = z.enum(["read", "edit", "delete", "move", "search", "execute", "think", "fetch", "switch_mode", "other"]);
const toolStatus = z.enum(["pending", "in_progress", "completed", "failed"]);
const permissionSchema = sessionIdSchema.extend({
  toolCall: z.object({ toolCallId: z.string().min(1), kind: z.string().optional(), title: z.string().optional(),
    rawInput: z.unknown().optional(), locations: z.unknown().optional() }),
  options: z.array(z.object({ kind: z.string(), optionId: z.string().min(1) }))
});

type AcpProcess = { rpc: AcpStdioConnection; capabilities: z.infer<typeof initialized>["agentCapabilities"] };
type Session = {
  process: AcpProcess; threadId: string; workspaceId: string; conversationId: string;
  settings: ReturnType<typeof readSelections>;
  /** A send is preparing this session, so it must not be released yet. */
  preparing: boolean;
  lastUsed: number;
};
type PromptOutcome = z.infer<typeof stopReasonSchema> | { error: Error };
type PromptCall = {
  outcome?: PromptOutcome;
  steering?: { accept: () => void; reject: (error: Error) => void };
};
type ToolCallContent = { title?: unknown; rawInput?: unknown; locations?: unknown };

function definedContent(call: ToolCallContent): ToolCallContent {
  return Object.fromEntries(Object.entries({ title: call.title, rawInput: call.rawInput, locations: call.locations })
    .filter(([, value]) => value !== undefined && value !== null));
}

/** What the user is asked to approve, from the request itself or its earlier tool call. */
function permissionContent(call: ToolCallContent, prior: ToolCallContent | undefined): Record<string, unknown> {
  const merged = { ...prior, ...definedContent(call) };
  const args = merged.rawInput && typeof merged.rawInput === "object" ? merged.rawInput as Record<string, unknown> : {};
  const text = (...keys: string[]) => keys.map(key => args[key]).find((value): value is string => typeof value === "string" && value.trim() !== "");
  const command = text("CommandLine", "command");
  const cwd = text("Cwd", "cwd");
  const patterns = Array.isArray(merged.locations) ? merged.locations.flatMap(item =>
    item && typeof item === "object" && typeof (item as { path?: unknown }).path === "string" ? [(item as { path: string }).path] : []) : [];
  const detail = [typeof merged.title === "string" ? merged.title : null,
    !command && Object.keys(args).length ? JSON.stringify(args, null, 2) : null].filter(Boolean).join("\n").slice(0, 4000);
  return { ...(command ? { command: command.slice(0, 4000) } : {}), ...(cwd ? { cwd } : {}),
    ...(patterns.length ? { patterns } : {}), ...(detail ? { detail } : {}) };
}

type ActiveTurn = {
  workspaceId: string; conversationId: string; threadId: string; turnId: string; process: AcpProcess;
  model: string; effort: string; started: boolean; cancelled: boolean; text: string; thought: string; segment: number;
  textCheckpoint: CheckpointClock; thoughtCheckpoint: CheckpointClock;
  nativePermissionObserved?: boolean;
  toolCalls: Map<string, ToolCallContent>;
  pendingUsage?: z.infer<typeof usageUpdateSchema>;
  transcript?: { file: string; mark: TranscriptMark };
  accept: () => void;
  reject: (error: Error) => void;
  prompts: PromptCall[];
  tools: Map<string, {kind?: z.infer<typeof toolKind>; status: z.infer<typeof toolStatus>; preview: ToolPreview}>;
};
type PendingPermission = {
  turn: ActiveTurn; allow?: string; reject?: string; respond: AcpResponder;
};
type BackendEvent = { method: string; payloadJson: string };
type Dependencies = {
  command: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Only Nexus-owned session launches receive the shared Hook routing marker. */
  nexusHome: string;
  sharedMcpServers?: (scope: { workspaceId: string; conversationId: string }) => ReturnType<typeof readPublishedAntigravityAcpMcp>;
  settings: () => { approvalPolicy: string; terminalSandbox: boolean | undefined };
  sessions: BackendSessionStorePort;
  onEvent: (event: BackendEvent) => void;
  onApprovalRequest: (event: ApprovalRequestEvent) => Promise<void>;
  onApprovalClosed?: (requestKey: string) => void;
};
const BACKEND = "antigravity" as const;
const catalogTtlMs = 60_000;
// Each open session is its own agy worker process. Closed ones are resumed by the next send.
const maxIdleSessions = 3;
const loginTimeoutMs = 10 * 60_000;
type LoginAttempt = { cancelled: boolean; rpc?: AcpStdioConnection };
export type AntigravityLoginResult = "completed" | "cancelled" | "unsupported" | "failed";
export type AntigravityLoginStart =
  | { status: "started"; completion: Promise<AntigravityLoginResult> }
  | { status: "in_progress" | "busy" | "unavailable" };

function nativeEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "LC_ALL", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"]) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  return env;
}

function sessionContext(input: { workspaceId: string; conversationId: string }): AcpPromptBlock {
  return {type:"text",text:threadCliContext("antigravity",input)};
}

async function initializeAcp(rpc: AcpStdioConnection) {
  return initialized.parse(await rpc.request("initialize", {
    protocolVersion: 1, clientInfo: { name: "nexus", title: "Nexus", version: "0.1.0" },
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }
  }));
}

function filterSharedMcpServers(
  servers: ReturnType<typeof readPublishedAntigravityAcpMcp>,
  allowedServers: readonly string[] | undefined
): ReturnType<typeof readPublishedAntigravityAcpMcp> {
  if (allowedServers === undefined) return servers;
  if (allowedServers.length === 0) return [];
  const allowed = new Set(allowedServers);
  return servers.filter((server) => allowed.has(server.name));
}

function classifyUnsent(error: unknown, fallback: "unavailable" | "resume"): AntigravityPolicyError {
  if (error instanceof AntigravityPolicyError) return error;
  return new AntigravityPolicyError(error instanceof AcpRpcError && error.code === -32000 ? "auth" : fallback);
}

/** Native ACP owns the session history and tools. Nexus owns turn serialization and delivery. */
export class AntigravityClient implements AgentBackendPort {
  readonly kind = BACKEND;
  private process: Promise<AcpProcess> | undefined;
  private connected: AcpProcess | undefined;
  private launchArgs: string[] | undefined;
  private shuttingDown = false;
  private loginAttempt: LoginAttempt | undefined;
  private authStatusCache: { expires: number; result: Promise<"authenticated" | "required" | "unknown"> } | undefined;
  private modelReaders = 0;
  private catalog: { process: AcpProcess; models: ModelInfo[]; expiresAt: number } | undefined;
  private catalogRequest: { process: AcpProcess; result: Promise<ModelInfo[]> } | undefined;
  private readonly sessions = new Map<string, Session>();
  private readonly closing = new Map<string, Promise<void>>();
  private useSequence = 0;
  private readonly starting = new Set<string>();
  private readonly turns = new Map<string, ActiveTurn>();
  private readonly permissions = new Map<string, PendingPermission>();

  constructor(private readonly deps: Dependencies) {}

  getHealth() {
    return { processStarted: Boolean(this.connected && !this.connected.rpc.closed), busy: this.turns.size > 0 };
  }

  getCapabilities() {
    return {
      turnInterrupt: true, sessionStateRead: true, perTurnPermissions: false,
      approvalKinds: ["permission" as const],
      sessionFork: false, sessionRename: false, sessionArchive: false, sessionRollback: false,
      turnSteer: true, reviewStart: false, accountAuth: false, rateLimitRead: false,
      mcpStatus: false, remoteSkills: false, configReadWrite: false, configRequirementsRead: false,
      dynamicTools: false, requestUserInput: false, threadGoal: false
    };
  }

  private async connect(): Promise<AcpProcess> {
    if (this.shuttingDown) throw new AntigravityPolicyError("unavailable");
    if (this.loginAttempt) throw new AntigravityPolicyError("login_in_progress");
    const { approvalPolicy, terminalSandbox } = this.deps.settings();
    const args = antigravityLaunchArgs(this.deps.nexusHome, approvalPolicy, terminalSandbox);
    if (this.process) {
      const pending = this.process;
      const current = await pending;
      if (this.process !== pending) return this.connect();
      if (!current.rpc.closed && args.join(" ") === this.launchArgs?.join(" ")) return current;
      if (!current.rpc.closed && (this.turns.size || this.starting.size > 1)) throw new AntigravityPolicyError("busy");
      current.rpc.close();
    }
    this.sessions.clear();
    this.catalog = undefined;
    this.launchArgs = args;
    const rpc: AcpStdioConnection = new AcpStdioConnection({
      command: this.deps.command, args, cwd: this.deps.cwd,
      env: {...(this.deps.env ?? nativeEnvironment()),NEXUS_NATIVE_HOOK_SCOPE:path.resolve(this.deps.nexusHome)},
      onNotification: (method, params) => {
        if (method === "session/update") this.onUpdate(rpc, params);
      },
      onRequest: async (method, params, respond) => {
        if (method === "session/request_permission") return this.requestPermission(rpc, params, respond);
        throw new Error("Unsupported ACP request");
      }
    });
    const connection = (async () => {
      try {
        const response = await initializeAcp(rpc);
        const connected = { rpc, capabilities: response.agentCapabilities };
        this.connected = connected;
        return connected;
      } catch (error) {
        rpc.close();
        throw classifyUnsent(error, "unavailable");
      }
    })();
    this.process = connection;
    try {
      return await connection;
    } catch (error) {
      if (this.process === connection) this.process = undefined;
      throw error;
    }
  }

  async getAuthStatus(): Promise<"authenticated" | "required" | "unknown"> {
    if (this.shuttingDown || this.loginAttempt) return "unknown";
    if (this.authStatusCache && this.authStatusCache.expires > Date.now()) return this.authStatusCache.result;
    const result = this.probeAuthStatus();
    this.authStatusCache = { expires: Date.now() + 60_000, result };
    return result;
  }

  private async probeAuthStatus(): Promise<"authenticated" | "required" | "unknown"> {
    const rpc = new AcpStdioConnection({
      command: this.deps.command, args: antigravityAcpArgs(this.deps.nexusHome), cwd: this.deps.cwd, env: this.deps.env ?? nativeEnvironment(),
      onNotification: () => {},
      onRequest: async () => { throw new Error("Unsupported authentication request"); }
    });
    try {
      const response = await initializeAcp(rpc);
      if (!response.agentCapabilities?.sessionCapabilities?.close) return "unknown";
      const { sessionId } = sessionIdSchema.parse(await rpc.request("session/new", { cwd: this.deps.cwd, mcpServers: [] }));
      await rpc.request("session/close", { sessionId }, 5000);
      return "authenticated";
    } catch (error) {
      return error instanceof AcpRpcError && error.code === -32000 ? "required" : "unknown";
    } finally {
      rpc.close();
    }
  }

  /**
   * The native ACP agent owns browser authentication and credential storage.
   * Never extract URLs, authorization codes or tokens from its output.
   */
  startLogin(): AntigravityLoginStart {
    if (this.shuttingDown) return { status: "unavailable" };
    if (this.loginAttempt) return { status: "in_progress" };
    if (this.starting.size || this.turns.size || this.modelReaders) return { status: "busy" };

    const attempt: LoginAttempt = { cancelled: false };
    this.loginAttempt = attempt;
    this.authStatusCache = undefined;
    // Existing sessions remain durably bound. Drop only the idle process and its account-specific caches.
    this.connected?.rpc.close();
    this.process = undefined;
    this.connected = undefined;
    this.sessions.clear();
    this.catalog = undefined;
    this.catalogRequest = undefined;
    this.launchArgs = undefined;
    return { status: "started", completion: this.runLogin(attempt) };
  }

  cancelLogin(): boolean {
    const attempt = this.loginAttempt;
    if (!attempt || attempt.cancelled) return false;
    attempt.cancelled = true;
    attempt.rpc?.close();
    return true;
  }

  private async runLogin(attempt: LoginAttempt): Promise<AntigravityLoginResult> {
    const open = () => {
      const rpc = new AcpStdioConnection({
        command: this.deps.command, args: antigravityAcpArgs(this.deps.nexusHome), cwd: this.deps.cwd, env: this.deps.env ?? nativeEnvironment(),
        onNotification: () => {},
        onRequest: async () => { throw new Error("Unsupported authentication request"); }
      });
      attempt.rpc = rpc;
      return rpc;
    };
    try {
      const login = open();
      const response = await initializeAcp(login);
      if (attempt.cancelled) return "cancelled";
      if (!response.authMethods?.some(({ id }) => id === "oauth-personal")) return "unsupported";
      await login.request("authenticate", { methodId: "oauth-personal" }, loginTimeoutMs);
      login.close();
      if (attempt.cancelled) return "cancelled";

      // A fresh native process must be able to use the saved authentication.
      // This is a session metadata request, never a model prompt.
      const verification = open();
      const verified = await initializeAcp(verification);
      if (attempt.cancelled) return "cancelled";
      if (!verified.agentCapabilities?.sessionCapabilities?.close) return "failed";
      const { sessionId } = sessionIdSchema.parse(await verification.request("session/new", {
        cwd: this.deps.cwd, mcpServers: []
      }));
      await verification.request("session/close", { sessionId }, 5000);
      return attempt.cancelled ? "cancelled" : "completed";
    } catch {
      return attempt.cancelled ? "cancelled" : "failed";
    } finally {
      attempt.rpc?.close();
      if (this.loginAttempt === attempt) this.loginAttempt = undefined;
    }
  }

  async listModels(_input: Parameters<AgentBackendPort["listModels"]>[0]): Promise<ListModelsResponse> {
    this.modelReaders += 1;
    try {
      const process = await this.connect();
      return { data: await this.getCatalog(process), nextCursor: null };
    } catch (error) {
      throw classifyUnsent(error, "unavailable");
    } finally {
      this.modelReaders -= 1;
    }
  }

  private getCatalog(process: AcpProcess): Promise<ModelInfo[]> {
    if (this.catalog?.process === process && this.catalog.expiresAt > Date.now()) return Promise.resolve(this.catalog.models);
    if (this.catalogRequest?.process === process) return this.catalogRequest.result;
    if (!process.capabilities?.sessionCapabilities?.close) return Promise.reject(new AntigravityPolicyError("unavailable"));
    const result = (async () => {
      const result = await process.rpc.request("session/new", { cwd: this.deps.cwd, mcpServers: [] });
      const { sessionId } = sessionIdSchema.parse(result);
      try {
        const models = readAcpCatalog(result);
        if (!models.length) throw new AntigravityPolicyError("model");
        this.catalog = { process, models, expiresAt: Date.now() + catalogTtlMs };
        return models;
      } finally {
        await this.closeSession(process, sessionId);
      }
    })().finally(() => { if (this.catalogRequest?.result === result) this.catalogRequest = undefined; });
    this.catalogRequest = { process, result };
    return result;
  }

  private async closeSession(process: AcpProcess, sessionId: string): Promise<void> {
    if (process.capabilities?.sessionCapabilities?.close && !process.rpc.closed) {
      await process.rpc.request("session/close", { sessionId }, 5000).catch(() => undefined);
    }
  }

  /** Closing stops a session's background commands, so recently used sessions stay open. */
  private releaseIdleSessions(): void {
    const idle = [...this.sessions.values()]
      .filter((session) => !session.preparing && !this.turns.has(session.threadId))
      .filter(({ process: { capabilities } }) => capabilities?.sessionCapabilities?.close &&
        (capabilities.sessionCapabilities.resume || capabilities.loadSession))
      .sort((a, b) => b.lastUsed - a.lastUsed);
    for (const session of idle.slice(maxIdleSessions)) {
      this.sessions.delete(session.threadId);
      const closed = this.closeSession(session.process, session.threadId)
        .finally(() => this.closing.delete(session.threadId));
      this.closing.set(session.threadId, closed);
    }
  }

  async sendUserMessage(input: BackendMessageInput): Promise<{ threadId: string; turnId: string }> {
    const verified = assertAntigravityInput(input);
    if (this.loginAttempt) throw new AntigravityPolicyError("login_in_progress");
    const binding = this.deps.sessions.getBackendSession({ ...input, backendKind: BACKEND });
    const key = binding ? "thread:" + binding.backendSessionId : JSON.stringify([input.workspaceId, input.conversationId]);
    if (this.starting.has(key) || (binding && this.turns.has(binding.backendSessionId))) {
      throw new AntigravityPolicyError("busy");
    }
    const cwd = path.resolve(input.overrides?.cwd ?? binding?.backendSessionDirectory ?? this.deps.cwd);
    if (binding && binding.backendSessionDirectory !== cwd) throw new AntigravityPolicyError("cwd");
    this.starting.add(key);
    let accepted: Promise<void>;
    let turn: ActiveTurn;
    let unbound: { process: AcpProcess; threadId: string } | undefined;
    let session: Session | undefined;
    try {
      const connection = await this.connect();
      if (verified.attachments.length && !connection.capabilities?.promptCapabilities?.image) {
        throw new AntigravityPolicyError("image_unsupported");
      }
      const prompt = [...(verified.message === "/compact" ? [] : [sessionContext(verified)]), ...await buildAcpPrompt(verified.message, verified.attachments)];
      if (binding) await this.closing.get(binding.backendSessionId);
      session = binding ? this.sessions.get(binding.backendSessionId) : undefined;
      if (session) session.preparing = true;
      let freshModels: ModelInfo[] | undefined;
      if (!session) {
        const mcpServers = connection.capabilities?.mcpCapabilities?.http
          ? filterSharedMcpServers(
              this.deps.sharedMcpServers?.({ workspaceId: input.workspaceId, conversationId: input.conversationId }) ?? [],
              input.overrides?.mcp?.allowedServers
            )
          : [];
        const params = { cwd, mcpServers };
        let result: unknown;
        let threadId: string;
        if (binding) {
          threadId = binding.backendSessionId;
          const method = connection.capabilities?.sessionCapabilities?.resume ? "session/resume"
            : connection.capabilities?.loadSession ? "session/load" : null;
          if (!method) throw new AntigravityPolicyError("resume");
          try {
            result = await connection.rpc.request(method, { ...params, sessionId: threadId });
          } catch (error) {
            throw classifyUnsent(error, "resume");
          }
        } else {
          result = await connection.rpc.request("session/new", params);
          threadId = sessionIdSchema.parse(result).sessionId;
          unbound = { process: connection, threadId };
          freshModels = readAcpCatalog(result);
          if (freshModels.length) this.catalog = { process: connection, models: freshModels, expiresAt: Date.now() + catalogTtlMs };
        }
        session = {
          process: connection, threadId, workspaceId: input.workspaceId, conversationId: input.conversationId,
          settings: readSelections(result), preparing: true, lastUsed: 0
        };
        this.sessions.set(threadId, session);
      }
      const models = freshModels ?? await this.getCatalog(connection);
      const model = input.overrides?.model
        ? models.find((entry) => entry.model === input.overrides?.model)
        : models.find((entry) => entry.isDefault);
      if (!model) throw new AntigravityPolicyError("model");
      const explicitEffort = input.overrides?.reasoningEffort;
      const supported = (value: string | undefined) =>
        model.supportedReasoningEfforts?.some(({ reasoningEffort }) => reasoningEffort === value);
      if (explicitEffort && !supported(explicitEffort)) throw new AntigravityPolicyError("model");
      if (session.settings.model?.currentValue !== model.model) {
        await this.setConfig(session, "model", model.model);
      }
      const effort = explicitEffort ?? model.defaultReasoningEffort ?? session.settings.effort?.currentValue;
      if (!effort || !supported(effort)) throw new AntigravityPolicyError("model");
      if (session.settings.effort?.currentValue !== effort) await this.setConfig(session, "thought_level", effort);
      if (session.settings.model?.currentValue !== model.model ||
          session.settings.effort?.currentValue !== effort) throw new AntigravityPolicyError("model");

      let accept!: () => void;
      let reject!: (error: Error) => void;
      accepted = new Promise<void>((resolve, fail) => { accept = resolve; reject = fail; });
      turn = {
        workspaceId: input.workspaceId, conversationId: input.conversationId, threadId: session.threadId,
        turnId: randomUUID(), process: connection, model: model.model, effort, started: false, cancelled: false,
        text: "", thought: "", segment: 0, textCheckpoint: new CheckpointClock(), thoughtCheckpoint: new CheckpointClock(), accept, reject, prompts: [], tools: new Map(), toolCalls: new Map()
      };
      input.beforeDispatch?.();
      const currentPolicy = this.deps.settings();
      if (antigravityLaunchArgs(this.deps.nexusHome, currentPolicy.approvalPolicy, currentPolicy.terminalSandbox).join(" ") !== this.launchArgs?.join(" ") ||
          connection.rpc.closed) throw new AntigravityPolicyError("unavailable");
      if (this.turns.has(turn.threadId)) throw new AntigravityPolicyError("busy");
      assertAntigravityInput(input);
      if (!binding) {
        this.deps.sessions.upsertBackendSession({
          workspaceId: input.workspaceId, conversationId: input.conversationId, backendKind: BACKEND,
          backendSessionId: turn.threadId, backendSessionDirectory: cwd
        });
      }
      session.lastUsed = ++this.useSequence;
      this.turns.set(turn.threadId, turn);
      const file = antigravityTranscriptPath(antigravityBrainDir(this.deps.nexusHome), turn.threadId);
      if (file) turn.transcript = { file, mark: markTranscript(file) };
      this.dispatchPrompt(turn, prompt);
    } catch (error) {
      if (unbound) {
        this.sessions.delete(unbound.threadId);
        await this.closeSession(unbound.process, unbound.threadId);
      }
      throw classifyUnsent(error, "unavailable");
    } finally {
      this.starting.delete(key);
      if (session) session.preparing = false;
      this.releaseIdleSessions();
    }
    await accepted;
    return { threadId: turn.threadId, turnId: turn.turnId };
  }

  /** A throwaway session on its own connection, so the running turn and its events are untouched.
   * ACP has no forked or unsaved session: `question` carries the history, like a fork handoff. */
  async askSide(input: { conversationId: string; workspaceId?: string; question: string; model?: string }): Promise<{ answer: string }> {
    if (this.shuttingDown) throw new AntigravityPolicyError("unavailable");
    if (this.loginAttempt) throw new AntigravityPolicyError("login_in_progress");
    const binding = this.deps.sessions.getBackendSession({ workspaceId: input.workspaceId ?? "default", conversationId: input.conversationId, backendKind: BACKEND });
    const cwd = path.resolve(binding?.backendSessionDirectory ?? this.deps.cwd);
    let sessionId: string | undefined;
    let answer = "";
    const rpc: AcpStdioConnection = new AcpStdioConnection({
      // Sandboxed and asking for every permission, whatever the Host policy; every request is declined.
      command: this.deps.command, args: antigravityLaunchArgs(this.deps.nexusHome, "on-request", true), cwd,
      env: {...(this.deps.env ?? nativeEnvironment()),NEXUS_NATIVE_HOOK_SCOPE:path.resolve(this.deps.nexusHome)},
      onNotification: (method, params) => {
        const result = method === "session/update" ? updateSchema.safeParse(params) : null;
        if (!result?.success || result.data.sessionId !== sessionId || result.data.update.sessionUpdate !== "agent_message_chunk") return;
        const content = z.object({ type: z.literal("text"), text: z.string() }).safeParse(result.data.update.content);
        if (content.success) answer += content.data.text;
      },
      onRequest: async (method, _params, respond) => {
        if (method === "session/request_permission") return respond({ outcome: { outcome: "cancelled" } });
        throw new Error("Unsupported ACP request");
      }
    });
    try {
      await initializeAcp(rpc);
      const created = await rpc.request("session/new", { cwd, mcpServers: [] });
      sessionId = sessionIdSchema.parse(created).sessionId;
      if (input.model && readSelections(created).model?.currentValue !== input.model) {
        await rpc.request("session/set_config_option", { sessionId, configId: "model", value: input.model });
      }
      const stopped = await rpc.request("session/prompt",
        { sessionId, prompt: [{ type: "text", text: sideQuestionPrompt(input.question) }] }, SIDE_QUESTION_TIMEOUT_MS);
      stopReasonSchema.parse(stopped);
    } finally {
      rpc.close();
    }
    if (!answer.trim()) throw new Error("side_question_failed");
    return { answer };
  }

  private async setConfig(session: Session, configId: string, value: string): Promise<void> {
    const result = await session.process.rpc.request("session/set_config_option", { sessionId: session.threadId, configId, value });
    const selections = readSelections(result);
    if ((configId === "model" ? selections.model : selections.effort)?.currentValue !== value) {
      throw new AntigravityPolicyError("model");
    }
    session.settings = selections;
  }

  async steerTurn(input: BackendSteerInput): Promise<{ turnId: string }> {
    const turn = this.turns.get(input.threadId);
    if (!turn || turn.turnId !== input.turnId || (input.workspaceId && input.workspaceId !== turn.workspaceId)) {
      throw new BackendTurnConflictError(turn ? "changed" : "inactive");
    }
    const verified = assertAntigravityInput({ ...input, workspaceId: turn.workspaceId, conversationId: turn.conversationId });
    if (verified.attachments.length && !turn.process.capabilities?.promptCapabilities?.image) {
      throw new AntigravityPolicyError("image_unsupported");
    }
    const prompt = [...(verified.message === "/compact" ? [] : [sessionContext(verified)]), ...await buildAcpPrompt(verified.message, verified.attachments)];
    if (this.turns.get(input.threadId) !== turn) throw new BackendTurnConflictError(this.turns.has(input.threadId) ? "changed" : "inactive");
    if (turn.cancelled || turn.prompts.length !== 1 || turn.prompts[0]?.steering) {
      throw new AntigravityPolicyError("busy");
    }
    const policy = this.deps.settings();
    if (turn.process.rpc.closed || antigravityLaunchArgs(this.deps.nexusHome, policy.approvalPolicy, policy.terminalSandbox).join(" ") !== this.launchArgs?.join(" ")) {
      throw new AntigravityPolicyError("unavailable");
    }
    input.beforeDispatch?.();
    await new Promise<void>((accept, reject) => this.dispatchPrompt(turn, prompt, { accept, reject }));
    return { turnId: turn.turnId };
  }

  private dispatchPrompt(turn: ActiveTurn, prompt: AcpPromptBlock[], steering?: PromptCall["steering"]): void {
    const call: PromptCall = { ...(steering ? { steering } : {}) };
    turn.prompts.push(call);
    // agy accepts a second prompt while the first is active. Keep the Nexus turn
    // and its permission/tool ownership until the final native prompt settles.
    void turn.process.rpc.request("session/prompt", { sessionId: turn.threadId, prompt }, null, (response) => {
      if ("error" in response) {
        this.settlePrompt(turn, call, { error: response.error });
      } else {
        const parsed = stopReasonSchema.safeParse(response.result);
        this.settlePrompt(turn, call, parsed.success ? parsed.data : { error: new AntigravityUncertainError() });
      }
    }).catch(() => undefined); // All RPC outcomes are handled in wire order above.
  }

  private promptError(error: Error): Error {
    return error instanceof AcpRpcError && error.code === -32000
      ? new AntigravityPolicyError("auth") : new AntigravityUncertainError();
  }

  private settlePrompt(turn: ActiveTurn, call: PromptCall, outcome: PromptOutcome): void {
    call.outcome = outcome;
    if (turn.prompts[0] !== call && "error" in outcome) {
      // A rejected overlapping prompt does not end the still-running predecessor.
      turn.prompts.pop();
      call.steering?.reject(this.promptError(outcome.error));
      return;
    }
    while (turn.prompts[0]?.outcome) {
      const current = turn.prompts.shift()!;
      const result = current.outcome!;
      const next = turn.prompts[0];
      if (current.steering) {
        if ("error" in result) current.steering.reject(this.promptError(result.error));
        else if (result.stopReason === "cancelled") current.steering.reject(new AntigravityUncertainError());
        else current.steering.accept();
        delete current.steering;
      }
      if (next) {
        // The predecessor yielding end_turn is the native handoff acknowledgement.
        // If the successor already completed out of order, settle both together.
        if (!turn.cancelled && !next.outcome && "stopReason" in result && result.stopReason === "end_turn") {
          this.flushOutput(turn, false);
          next.steering?.accept();
          delete next.steering;
        }
        continue;
      }
      this.finishTurn(turn, result);
    }
  }

  private finishTurn(turn: ActiveTurn, outcome: PromptOutcome): void {
    try {
      if ("error" in outcome) {
        const error = this.promptError(outcome.error);
        if (!turn.started) turn.reject(error);
        else {
          this.flushOutput(turn, false, true);
          this.emitTokenUsage(turn);
          this.emit(turn, "turn/failed", { errorMessage: error.message });
        }
        return;
      }
      const { stopReason } = outcome;
      if (stopReason !== "cancelled" || turn.started) this.startTurn(turn);
      else turn.accept();
      const status = stopReason === "cancelled" ? "interrupted"
        : stopReason === "max_tokens" || stopReason === "max_turn_requests" ? "failed" : "completed";
      this.flushOutput(turn, status === "completed", status !== "completed");
      if (turn.started) this.emitTokenUsage(turn);
      this.emit(turn, "turn/completed", {
        stopReason, turn: { id: turn.turnId, status },
        ...(status === "failed" ? { errorMessage: "Antigravity reached its execution limit." } : {})
      });
    } finally {
      turn.textCheckpoint.cancel();
      turn.thoughtCheckpoint.cancel();
      this.turns.delete(turn.threadId);
      this.cancelPermissions(turn);
      this.releaseIdleSessions();
    }
  }

  private emit(turn: ActiveTurn, method: string, data: Record<string, unknown>): void {
    const { threadId, turnId, workspaceId, conversationId } = turn;
    const payloadJson = JSON.stringify({ threadId, turnId, workspaceId, conversationId, ...data });
    // Let durable send acceptance and channel binding finish before outbound projection.
    setImmediate(() => this.deps.onEvent({ method, payloadJson }));
  }

  /** Counts only; see transcript.ts. A missing transcript leaves the turn context-only. */
  private emitTokenUsage(turn: ActiveTurn): void {
    if (!turn.transcript) return;
    try {
      const totals = totalTranscriptTokens(readTranscriptSince(turn.transcript.file, turn.transcript.mark));
      if (totals) this.emit(turn, "backend.antigravity.token_usage", { ...totals });
    } catch {
      // Usage accounting never changes the outcome of a turn.
    }
  }

  private startTurn(turn: ActiveTurn): void {
    if (turn.started) return;
    turn.started = true;
    turn.accept();
    this.emit(turn, "turn/started", { model: turn.model, reasoningEffort: turn.effort });
    if (turn.pendingUsage) {
      this.emit(turn, "backend.antigravity.usage_update", turn.pendingUsage);
      delete turn.pendingUsage;
    }
  }

  private flushOutput(turn: ActiveTurn, final: boolean, partial = false): void {
    for (const [type, text] of [["reasoning", turn.thought], ["agentMessage", turn.text]]) {
      if (text) this.emit(turn, "item/completed", {
        item: { id: turn.turnId + ":" + type + ":" + turn.segment, type, text, ...(type === "agentMessage" ? partial ? {phase:"partial"} : final ? { phase: "final_answer" } : {} : {}) }
      });
    }
    if (turn.text || turn.thought) turn.segment++;
    turn.text = "";
    turn.thought = "";
    turn.textCheckpoint.cancel();
    turn.thoughtCheckpoint.cancel();
    turn.textCheckpoint = new CheckpointClock();
    turn.thoughtCheckpoint = new CheckpointClock();
  }

  private onUpdate(rpc: AcpStdioConnection, params: unknown): void {
    const result = updateSchema.safeParse(params);
    if (!result.success) return;
    const { sessionId, update } = result.data;
    const type = update.sessionUpdate;
    const session = this.sessions.get(sessionId);
    if (type === "config_option_update" && session?.process.rpc === rpc) session.settings = readSelections(update);
    const turn = this.turns.get(sessionId);
    if (!turn || turn.process.rpc !== rpc) return; // Ignore session/load replay.
    if (type === "usage_update") {
      const usage = usageUpdateSchema.safeParse(update);
      if (!usage.success) return;
      // Usage may arrive before prompt acceptance. It is not evidence that a turn has started.
      if (turn.started) this.emit(turn, "backend.antigravity.usage_update", usage.data);
      else turn.pendingUsage = usage.data;
    } else if (type === "agent_message_chunk" || type === "agent_thought_chunk") {
      const content = z.object({ type: z.literal("text"), text: z.string() }).safeParse(update.content);
      if (!content.success || !content.data.text) return;
      this.startTurn(turn);
      const thought = type === "agent_thought_chunk";
      const itemType = thought ? "reasoning" : "agentMessage";
      if (thought) turn.thought += content.data.text;
      else turn.text += content.data.text;
      const clock = thought ? turn.thoughtCheckpoint : turn.textCheckpoint;
      const segment = turn.segment;
      const emitChunk = () => {
        if (turn.cancelled || turn.segment !== segment || this.turns.get(turn.threadId) !== turn) return;
        const currentText = thought ? turn.thought : turn.text;
        if (!currentText) return;
        this.emit(turn, "item/updated", {
          item: { id: turn.turnId + ":" + itemType + ":" + segment, type: itemType,
            text: currentText }
        });
      };
      if (clock.take(undefined, emitChunk)) emitChunk();
    } else if (type === "tool_call" || type === "tool_call_update") {
      if (typeof update.toolCallId !== "string" || !update.toolCallId.trim() || update.toolCallId.length > 512) return;
      this.startTurn(turn);
      if (type === "tool_call") this.flushOutput(turn, false);
      const id = update.toolCallId;
      // Kept for a later permission request, which may name only the call id.
      turn.toolCalls.set(id, { ...turn.toolCalls.get(id), ...definedContent(update as ToolCallContent) });
      const prior = turn.tools.get(id);
      if (prior?.status === "completed" || prior?.status === "failed") return;
      const kind = toolKind.safeParse(update.kind).data ?? prior?.kind;
      const status = toolStatus.safeParse(update.status).data ?? prior?.status ?? "pending";
      const name = update.name ?? prior?.preview.name;
      const rawOutput = getNestedRecord(update, "rawOutput");
      const preview = makeToolPreview({name, title:update.title,
        args:allowsToolTarget(kind, name) ? update.rawInput : undefined,
        locations:update.locations, content:update.content ?? rawOutput?.output,
        exitCode:rawOutput?.exit_code, prior:prior?.preview, allowResult:allowsToolResult(kind, name)});
      const item = { ...(kind ? {kind} : {}), status, preview };
      turn.tools.set(id, item);
      this.emit(turn, "backend.antigravity." + type, {item:{id, ...item}});
    } else if (type === "plan") {
      const entries = z.array(z.object({
        priority: z.enum(["high", "medium", "low"]), status: z.enum(["pending", "in_progress", "completed"])
      })).safeParse(update.entries);
      if (!entries.success) return;
      this.startTurn(turn);
      this.emit(turn, "backend.antigravity.plan", { entries: entries.data });
    } else if (type === "config_option_update") {
      this.emit(turn, "backend.antigravity.config_option_update", {});
    }
  }

  private async requestPermission(rpc: AcpStdioConnection, params: unknown, respond: AcpResponder): Promise<void> {
    const cancelled = { outcome: { outcome: "cancelled" } };
    const result = permissionSchema.safeParse(params);
    if (!result.success) return respond(cancelled);
    const { sessionId, toolCall, options } = result.data;
    const turn = this.turns.get(sessionId);
    if (!turn || turn.cancelled || turn.process.rpc !== rpc) return respond(cancelled);
    turn.nativePermissionObserved = true;
    this.startTurn(turn);
    const allow = options.find((option) => option.kind === "allow_once")?.optionId;
    const reject = options.find((option) => option.kind === "reject_once")?.optionId;
    const requestKey = "agy:" + randomUUID();
    this.permissions.set(requestKey, { turn, ...(allow ? { allow } : {}), ...(reject ? { reject } : {}), respond });
    setImmediate(() => {
      if (!this.permissions.has(requestKey)) return;
      void this.deps.onApprovalRequest({
        requestKey, workspaceId: turn.workspaceId, threadId: sessionId, turnId: turn.turnId, backendKind: BACKEND,
        method: "permission",
        payloadJson: JSON.stringify({
          itemId: toolCall.toolCallId,
          reason: `Antigravity ${toolKind.safeParse(toolCall.kind).data ?? "tool"} · ${allow ? "One-time permission requested" : "No one-time permission offered"}.`,
          ...permissionContent(toolCall, turn.toolCalls.get(toolCall.toolCallId)),
          capabilities: { actions: allow ? ["accept", "decline"] : ["decline"], declineEffect: "unknown", message: false },
          ...(allow ? { permission: `Antigravity ${toolKind.safeParse(toolCall.kind).data ?? "tool"} (this time only)` } : {})
        })
      }).catch(async () => {
        await this.submitApproval({ requestKey, decision: "decline" }).catch(() => undefined);
        this.deps.onApprovalClosed?.(requestKey);
      });
    });
  }

  async submitApproval(input: ApprovalSubmission): Promise<void> {
    const permission = this.permissions.get(input.requestKey);
    if (!permission) throw new ApprovalContextMissingError(input.requestKey);
    if (input.decision === "accept" && !permission.allow) throw new Error("Antigravity did not offer a one-time approval");
    this.permissions.delete(input.requestKey);
    const optionId = input.decision === "accept" ? permission.allow : permission.reject;
    // Claim once before writing. A transport error after dispatch is ambiguous,
    // not evidence that the agent rejected the operator's decision.
    await permission.respond(optionId
      ? { outcome: { outcome: "selected", optionId } }
      : { outcome: { outcome: "cancelled" } });
  }

  async resumeConversation(input: { workspaceId: string; conversationId: string }): Promise<{ threadId: string }> {
    const binding = this.deps.sessions.getBackendSession({ ...input, backendKind: BACKEND });
    if (!binding) throw new AntigravityPolicyError("resume");
    return { threadId: binding.backendSessionId };
  }

  async getActiveTurn(input: BackendSessionReference): Promise<{ turnId: string } | null> {
    const turn = this.turns.get(input.threadId);
    return turn && (!input.workspaceId || turn.workspaceId === input.workspaceId) ? { turnId: turn.turnId } : null;
  }

  getTaskDelegationMode(input: BackendSessionReference & { turnId: string }): TaskDelegationMode {
    const turn = this.turns.get(input.threadId);
    if (!turn?.started || turn.cancelled || this.shuttingDown || this.connected !== turn.process || turn.process.rpc.closed ||
        input.backend !== BACKEND || input.workspaceId !== turn.workspaceId || input.turnId !== turn.turnId) {
      return "unverified";
    }
    // Only the live ACP process and its own prompts count, never the saved policy.
    if (turn.nativePermissionObserved || this.launchArgs?.includes("--sandbox")) return "native_controlled";
    return this.launchArgs?.includes("--dangerously-skip-permissions") ? "direct" : "unverified";
  }

  async observeTurn(input: BackendSessionReference & {turnId:string}): Promise<BackendTurnObservation> {
    const active = await this.getActiveTurn(input);
    return active?.turnId === input.turnId ? "running" : "unknown";
  }

  async getThreadRunState(input: BackendSessionReference) {
    const turn = await this.getActiveTurn(input);
    return turn ? { running: true, turnId: turn.turnId } : { running: false };
  }

  async waitUntilThreadIdle(input: BackendSessionReference & { timeoutMs?: number; pollIntervalMs?: number }): Promise<void> {
    const deadline = Date.now() + (input.timeoutMs ?? 15_000);
    while (await this.getActiveTurn(input)) {
      if (Date.now() >= deadline) throw new AntigravityPolicyError("busy");
      await delay(input.pollIntervalMs ?? 100);
    }
  }

  async interruptTurn(input: BackendSessionReference & { turnId: string }): Promise<void> {
    const turn = this.turns.get(input.threadId);
    if (!turn || turn.turnId !== input.turnId || (input.workspaceId && input.workspaceId !== turn.workspaceId)) {
      throw new Error("Antigravity turn is no longer active");
    }
    if (turn.cancelled) return;
    turn.process.rpc.notify("session/cancel", { sessionId: turn.threadId });
    turn.cancelled = true;
    this.cancelPermissions(turn);
  }

  private cancelPermissions(turn: ActiveTurn): void {
    for (const [key, permission] of this.permissions) {
      if (permission.turn === turn) {
        this.permissions.delete(key);
        void permission.respond({ outcome: { outcome: "cancelled" } }).catch(() => undefined);
        setImmediate(() => this.deps.onApprovalClosed?.(key));
      }
    }
  }

  clearConversationBinding(input: { workspaceId: string; conversationId: string }): void {
    for (const [threadId, session] of this.sessions) {
      if (session.workspaceId !== input.workspaceId || session.conversationId !== input.conversationId) continue;
      this.sessions.delete(threadId);
      const turn = this.turns.get(threadId);
      if (turn) void this.interruptTurn(turn).catch(() => undefined);
      void this.closeSession(session.process, threadId);
    }
  }

  async close(): Promise<void> {
    this.shuttingDown = true;
    this.cancelLogin();
    const process = await this.process?.catch(() => undefined);
    if (!process) return;
    for (const turn of this.turns.values()) await this.interruptTurn(turn).catch(() => undefined);
    await Promise.all([...this.sessions.values()].filter(({ threadId }) => !this.turns.has(threadId))
      .map((session) => this.closeSession(process, session.threadId)));
    process.rpc.close();
    this.sessions.clear();
  }
}
