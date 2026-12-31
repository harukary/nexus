import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { SIDE_QUESTION_TIMEOUT_MS, sideQuestionPrompt } from "../side-question.js";
import { parseJsonObject as parseJsonLine } from "../../core/payload.js";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { getNestedRecord, pickString } from "../../core/payload.js";
import { CheckpointClock } from "../../stream/checkpoint.js";
import { allowsToolResult, allowsToolTarget, makeToolPreview, type ToolPreview } from "../work-preview.js";
import { BackendMessageNotSentError, BackendTurnConflictError, ApprovalContextMissingError } from "../send-error.js";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { claudeSkillNames, personalClaudeSkillNames } from "./skill-settings.js";
import { skillDirectoryNames } from "../skill-paths.js";

import type { BackendSessionReference, TaskDelegationMode, AgentConversationClient, ListModelsResponse, SessionMcpOverrides, SessionSkillFilter, SessionTurnOverrides, ThreadRunState, BackendTurnObservation } from "../contract.js";
import type { ApprovalRequestEvent } from "../appserver/client.js";
import type { ApprovalSubmission } from "../../approval/capabilities.js";
import { claudeShellSandbox } from "./shell-sandbox.js";
import { claudeApproval, claudeControlRequestSchema, claudePermissionResult } from "./permissions.js";

// Row returned by the Agent SDK `supportedModels()` (subset used here).
export type ClaudeSupportedModel = {
  value: string;
  resolvedModel?: string;
  displayName: string;
  description: string;
  supportedEffortLevels?: string[];
};

export type ClaudeSupportedModelsReader = (input: {
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
}) => Promise<ClaudeSupportedModel[]>;

type ClaudeClientOptions = {
  command: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  isolatePersonalSkills?: boolean;
  /** A function is read on every use, so a saved default applies without a restart. */
  defaultModel?: string | (() => string | undefined);
  allowedTools?: string[];
  additionalDirectories?: string[];
  permissionMode?: string;
  appendSystemPrompt?: string;
  skipPermissions?: boolean;
  /** Present when the host can put native permission prompts in front of the user. */
  onApprovalRequest?: (event: ApprovalRequestEvent) => void;
  onApprovalClosed?: (requestKey: string) => void;
  resolveSessionBinding?: (input: { workspaceId: string; conversationId: string }) => string | null;
  rememberSessionBinding?: (input: { workspaceId: string; conversationId: string; threadId: string; directory?: string }) => void;
  resolveSessionDirectory?: (input: { workspaceId?: string; threadId: string }) => string | null;
  forgetSessionBinding?: (input: { workspaceId: string; conversationId: string }) => void;
  onLifecycleEvent?: (event: { eventType: string; payloadJson: string }) => void;
  onStreamEvent?: (event: { method: string; payloadJson: string }) => void;
  onProcessExit?: (event: { threadId: string; code: number | null; signal: NodeJS.Signals | null }) => void;
  onStderrLine?: (line: string) => void;
  readSupportedModels?: ClaudeSupportedModelsReader;
  now?: () => number;
};

type ActiveTurn = {
  turnId: string;
  threadId: string;
  workspaceId: string;
  conversationId: string;
  child: ChildProcessWithoutNullStreams;
  done: Promise<void>;
  ready: Promise<void>;
  nativePermissionObserved?: boolean;
  /** Claude reported bypassPermissions for this turn's own session, with no shell sandbox configured. */
  bypassObserved?: boolean;
  interrupted: boolean;
  overrides?: SessionTurnOverrides;
};

// Claude Code CLI model aliases accepted by `--model`; the concrete model list comes from the CLI itself.
const CLAUDE_MODEL_ALIASES = ["haiku", "sonnet", "opus", "fable"] as const;
const SUPPORTED_MODELS_TIMEOUT_MS = 30_000;
const SUPPORTED_SKILLS_TIMEOUT_MS = 30_000;
// The CLI probe takes seconds, so listModels serves the last successful list and refreshes it in the background
// once it is older than this (the same "answer from memory" shape as the resident Codex app-server).
const SUPPORTED_MODELS_TTL_MS = 30 * 60_000;
// The SDK `query()` initializes the CLI control channel; `supportedModels()` answers without sending a prompt.
const SUPPORTED_MODELS_SCRIPT = [
  "const { query } = await import(process.argv[1]);",
  "async function* idle() { await new Promise(() => {}); }",
  "const q = query({ prompt: idle(), options: { pathToClaudeCodeExecutable: process.argv[2], cwd: process.cwd() } });",
  "const models = await q.supportedModels();",
  "process.stdout.write(JSON.stringify(models));",
  "process.exit(0);"
].join(" ");

// Claude spawns a new CLI process for each turn. Probe the actual CLI skill registry,
// not the filesystem alone; this validates skills available to newly started turns.
const SUPPORTED_SKILLS_SCRIPT = [
  "const { query } = await import(process.argv[1]);",
  "async function* idle() { await new Promise(() => {}); }",
  "const q = query({ prompt: idle(), options: { pathToClaudeCodeExecutable: process.argv[2], cwd: process.cwd(), settingSources: ['user', 'project'] } });",
  "const commands = await q.supportedCommands();",
  "const skills = process.argv[3] === 'reload' ? (await q.reloadSkills()).skills : commands;",
  "process.stdout.write(JSON.stringify(skills.map(({ name, description, builtin }) => ({ name, description, builtin }))));",
  "process.exit(0);"
].join(" ");

const EFFORT_DESCRIPTIONS: Record<string, string> = {
  low: "Low reasoning effort",
  medium: "Medium reasoning effort",
  high: "High reasoning effort",
  xhigh: "Extra high reasoning effort",
  max: "Maximum reasoning effort"
};

type ClaudeRuntimeSkill = { name: string; description: string; builtin?: true };

export async function readClaudeRuntimeSkills(input: {
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  forceReload: boolean;
}): Promise<ClaudeRuntimeSkill[]> {
  const { stdout } = await promisify(execFile)(process.execPath,
    ["--input-type=module", "-e", SUPPORTED_SKILLS_SCRIPT, import.meta.resolve("@anthropic-ai/claude-agent-sdk"), input.command, input.forceReload ? "reload" : "list"],
    { cwd: input.cwd, env: input.env, timeout: SUPPORTED_SKILLS_TIMEOUT_MS, maxBuffer: 1024 * 1024 });
  const parsed: unknown = JSON.parse(stdout);
  if (!Array.isArray(parsed)) throw new Error("Claude SDK skill list was not an array");
  return parsed.map((row) => {
    if (!row || typeof row !== "object" || typeof row.name !== "string") {
      throw new Error("Claude SDK skill list contained an invalid entry");
    }
    return {
      name: row.name,
      description: typeof row.description === "string" ? row.description : "",
      ...(row.builtin === true ? { builtin: true as const } : {})
    };
  });
}

export const readClaudeSupportedModels: ClaudeSupportedModelsReader = async (input) => {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ["--input-type=module", "-e", SUPPORTED_MODELS_SCRIPT, import.meta.resolve("@anthropic-ai/claude-agent-sdk"), input.command],
    { cwd: input.cwd, env: input.env, timeout: SUPPORTED_MODELS_TIMEOUT_MS, maxBuffer: 1024 * 1024 }
  );
  const parsed: unknown = JSON.parse(stdout);
  if (!Array.isArray(parsed)) {
    throw new Error("claude supportedModels returned a non-array response");
  }
  return parsed.map((row): ClaudeSupportedModel => {
    const record = row as Record<string, unknown>;
    const value = asString(record.value);
    if (!value) {
      throw new Error("claude supportedModels returned a row without value");
    }
    const resolvedModel = asString(record.resolvedModel);
    return {
      value,
      ...(resolvedModel ? { resolvedModel } : {}),
      displayName: asString(record.displayName) ?? value,
      description: asString(record.description) ?? "",
      ...(Array.isArray(record.supportedEffortLevels)
        ? { supportedEffortLevels: record.supportedEffortLevels.filter((level): level is string => typeof level === "string") }
        : {})
    };
  });
};

function normalizeClaudeMcpValues(values: readonly string[] | undefined, field: string): string[] | undefined {
  if (!values?.length) return undefined;
  return values.map((raw) => {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("-")) {
      throw new BackendMessageNotSentError(`invalid claude MCP override ${field}: ${JSON.stringify(raw)}`);
    }
    return trimmed;
  });
}

function validateClaudeMcpOverrides(mcp: SessionMcpOverrides | undefined): {
  strictConfig?: boolean;
  configPaths?: string[];
  disallowedTools?: string[];
} | undefined {
  if (!mcp) return undefined;
  const configPaths = normalizeClaudeMcpValues(mcp.configPaths, "configPaths");
  const disallowedTools = normalizeClaudeMcpValues(mcp.disallowedTools, "disallowedTools");
  if (!mcp.strictConfig && !configPaths && !disallowedTools) return undefined;
  return {
    ...(mcp.strictConfig ? { strictConfig: true } : {}),
    ...(configPaths ? { configPaths } : {}),
    ...(disallowedTools ? { disallowedTools } : {})
  };
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}


function extractTextContent(value: unknown): { assistant: string; reasoning: string } {
  if (!Array.isArray(value)) {
    return { assistant: "", reasoning: "" };
  }
  const assistant: string[] = [];
  const reasoning: string[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      continue;
    }
    const record = item as Record<string, unknown>;
    const type = asString(record.type) ?? "";
    const text = asString(record.text) ?? asString(record.thinking) ?? "";
    if (!text) {
      continue;
    }
    if (type === "thinking" || type === "reasoning") {
      reasoning.push(text);
    } else if (type === "text") {
      assistant.push(text);
    }
  }
  return { assistant: assistant.join(""), reasoning: reasoning.join("") };
}

// Returns null when no model is configured: nexus then omits `--model` so Claude Code applies its own
// recommended default (the same ownership as Codex, whose default comes from the Codex config).
function normalizeClaudeModel(value: string | undefined): string | null {
  const model = (value ?? "").trim();
  if (!model) {
    return null;
  }
  if (!CLAUDE_MODEL_ALIASES.some((alias) => alias === model) && !model.startsWith("claude-")) {
    throw new Error(`unsupported claude model: model=${model}`);
  }
  return model;
}

// Maps the CLI's model rows to the backend model list: one entry per concrete model ID, newest CLI order kept.
export function toClaudeModelList(rows: ClaudeSupportedModel[], configuredDefault: string | null): ListModelsResponse {
  // Without a configured model, the default is whatever the CLI's "default" row resolves to.
  const defaultModel = configuredDefault ?? rows.find((row) => row.value === "default")?.resolvedModel ?? null;
  const seen = new Set<string>();
  const data: ListModelsResponse["data"] = [];
  for (const row of rows) {
    // "default" is the CLI's recommended-model alias; its concrete model is listed by its own row.
    if (row.value === "default") continue;
    const model = row.resolvedModel ?? row.value;
    if (seen.has(model)) continue;
    seen.add(model);
    const efforts = row.supportedEffortLevels ?? [];
    data.push({
      id: model,
      model,
      displayName: row.displayName.startsWith("Claude ") ? row.displayName : `Claude ${row.displayName}`,
      description: row.description,
      isDefault: defaultModel !== null && (defaultModel === model || defaultModel === row.value),
      supportedReasoningEfforts: efforts.map((effort) => ({
        reasoningEffort: effort,
        description: EFFORT_DESCRIPTIONS[effort] ?? effort
      })),
      ...(efforts.includes("medium") ? { defaultReasoningEffort: "medium" } : {})
    });
  }
  return { data, nextCursor: null };
}

export class ClaudeCliClient implements AgentConversationClient {
  private closed = false;
  private readonly permissions = new Map<string, {active: ActiveTurn; requestId: string} & Parameters<typeof claudePermissionResult>[1]>();
  private readonly activeByThreadId = new Map<string, ActiveTurn>();
  private readonly skillRegistry = new Map<string, { skills: ClaudeRuntimeSkill[]; expiresAt: number }>();
  private readonly steeringByThreadId = new Map<string, Promise<{ turnId: string }>>();
  private supportedModels: { rows: ClaudeSupportedModel[]; fetchedAt: number } | null = null;
  private supportedModelsRefresh: Promise<ClaudeSupportedModel[]> | null = null;
  // Bumped by invalidateModels so a probe started before a login cannot overwrite the post-login list.
  private supportedModelsGeneration = 0;

  constructor(private readonly options: ClaudeClientOptions) {
    this.configuredModel();
  }

  private configuredModel(): string | null {
    const value = this.options.defaultModel;
    return normalizeClaudeModel(typeof value === "function" ? value() : value);
  }

  async sendUserMessage(input: {
    workspaceId: string;
    conversationId: string;
    message: string;
    overrides?: SessionTurnOverrides;
    requireStart?: boolean;
    beforeDispatch?: () => void;
  }): Promise<{ turnId: string; threadId: string }> {
    if (input.overrides?.sandboxMode || input.overrides?.approvalPolicy) {
      throw new BackendMessageNotSentError("claude backend does not support per-turn overrides: sandboxMode/approvalPolicy; configure the backend permission mode explicitly");
    }
    validateClaudeMcpOverrides(input.overrides?.mcp);
    const existing = this.options.resolveSessionBinding?.({
      workspaceId: input.workspaceId,
      conversationId: input.conversationId
    });
    const threadId = existing ?? randomUUID();
    const running = this.activeByThreadId.get(threadId);
    if (running) {
      if (input.requireStart) throw new BackendTurnConflictError("busy");
      const steered = await this.steerTurn({ threadId, turnId: running.turnId, message: input.message, ...(input.beforeDispatch?{beforeDispatch:input.beforeDispatch}:{}) });
      return { ...steered, threadId };
    }
    const steering = this.steeringByThreadId.get(threadId);
    if (steering) {
      if (input.requireStart) throw new BackendTurnConflictError("busy");
      await steering;
      return this.sendUserMessage(input);
    }
    return this.startUserMessage(input, threadId, Boolean(existing));
  }

  private async startUserMessage(input: { workspaceId: string; conversationId: string; message: string; overrides?: SessionTurnOverrides; beforeDispatch?: () => void }, threadId: string, resume: boolean): Promise<{ turnId: string; threadId: string }> {
    if (this.closed) throw new BackendMessageNotSentError("claude client is already closed");
    const turnId = randomUUID();
    const model = input.overrides?.model !== undefined ? normalizeClaudeModel(input.overrides.model) : this.configuredModel();
    const cwd = input.overrides?.cwd ? path.resolve(input.overrides.cwd)
      : this.options.resolveSessionDirectory?.({ workspaceId: input.workspaceId, threadId }) ?? this.options.cwd;
    const effort = input.overrides?.reasoningEffort;
    if (effort && !["low", "medium", "high", "xhigh", "max"].includes(effort)) {
      throw new BackendMessageNotSentError(`unsupported claude reasoning effort: ${effort}`);
    }
    const mcp = validateClaudeMcpOverrides(input.overrides?.mcp);
    const disabledSkills = input.overrides?.skills
      ? await this.disabledSkills(input.overrides.skills, cwd, input.overrides.botHome) : [];
    const personal = this.personalSettings(cwd);
    const args = this.buildArgs({ model, threadId, resume, ...(effort ? { effort } : {}), ...(mcp ? { mcp } : {}),
      ...(personal ? { claudeMdExcludes: personal.claudeMdExcludes } : {}),
      disabledSkills: [...new Set([...disabledSkills, ...(personal?.disabledSkills ?? [])])] });
    try { input.beforeDispatch?.(); }
    catch (error) {
      if (error instanceof BackendMessageNotSentError) throw error;
      throw new BackendMessageNotSentError(error instanceof Error ? error.message : String(error), {cause:error});
    }
    const active = this.spawnTurn({
      args,
      cwd,
      inputText: input.message,
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
      threadId,
      turnId
    });
    if (input.overrides) active.overrides = input.overrides;
    this.activeByThreadId.set(threadId, active);
    void active.done.catch(() => {});
    this.options.rememberSessionBinding?.({
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
      threadId,
      directory: cwd
    });
    this.emitLifecycle("backend.claude.turn_started", {
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
      threadId,
      turnId,
      model: model ?? this.cliDefaultModel(),
      modelSource: model ? "nexus" : "claude_code_default",
      effort: effort ?? null
    });
    await active.ready;
    return { turnId, threadId };
  }

  async resumeConversation(input: {
    workspaceId: string;
    conversationId: string;
  }): Promise<{ threadId: string }> {
    const threadId = this.options.resolveSessionBinding?.({
      workspaceId: input.workspaceId,
      conversationId: input.conversationId
    });
    if (!threadId) {
      throw new Error(`claude conversation session is not bound: conversationId=${input.conversationId}`);
    }
    return { threadId };
  }

  async forkThread(input: { sourceThreadId: string; workspaceId?: string }): Promise<{ threadId: string; directory: string }> {
    // The SDK session utility copies the transcript without starting an LLM turn.
    // A subprocess keeps its config directory isolated from the daemon's environment.
    const cwd = this.options.resolveSessionDirectory?.({ threadId: input.sourceThreadId, ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}) }) ?? this.options.cwd;
    const { stdout } = await promisify(execFile)(process.execPath, [
      "--input-type=module", "-e",
      'const { forkSession } = await import(process.argv[1]); const result = await forkSession(process.argv[2], { dir: process.cwd() }); process.stdout.write(JSON.stringify(result));',
      import.meta.resolve("@anthropic-ai/claude-agent-sdk"), input.sourceThreadId
    ], { cwd, env: this.childEnv(), timeout: 30_000, maxBuffer: 64 * 1024 });
    const result = JSON.parse(stdout) as { sessionId?: string };
    if (!result.sessionId) throw new Error("Claude fork returned no session ID");
    return { threadId: result.sessionId, directory: cwd };
  }

  async steerTurn(input: { threadId: string; turnId: string; message: string; beforeDispatch?: () => void }): Promise<{ turnId: string }> {
    const previous = this.steeringByThreadId.get(input.threadId);
    const operation = (async () => {
      if (previous) await previous;
      const active = this.activeByThreadId.get(input.threadId);
      if (!active) throw new BackendTurnConflictError("inactive");
      if (active.turnId !== input.turnId) throw new BackendTurnConflictError("changed");
      try {
        await active.ready;
        input.beforeDispatch?.();
      } catch (error) {
        if (error instanceof BackendMessageNotSentError) throw error;
        throw new BackendMessageNotSentError(error instanceof Error ? error.message : String(error), {cause:error});
      }
      if (this.activeByThreadId.get(input.threadId) !== active) throw new BackendTurnConflictError(this.activeByThreadId.has(input.threadId)?"changed":"inactive");
      active.interrupted = true;
      active.child.kill("SIGINT");
      const forceStop = setTimeout(() => active.child.kill("SIGKILL"), 5_000);
      try { await active.done; } finally { clearTimeout(forceStop); }
      const sent = await this.startUserMessage({
        workspaceId: active.workspaceId, conversationId: active.conversationId, message: input.message,
        ...(active.overrides ? { overrides: active.overrides } : {}),
        ...(input.beforeDispatch ? {beforeDispatch:input.beforeDispatch} : {})
      }, input.threadId, true);
      return { turnId: sent.turnId };
    })();
    this.steeringByThreadId.set(input.threadId, operation);
    try { return await operation; }
    finally { if (this.steeringByThreadId.get(input.threadId) === operation) this.steeringByThreadId.delete(input.threadId); }
  }

  async interruptTurn(input: { threadId: string; turnId: string }): Promise<void> {
    const active = this.activeByThreadId.get(input.threadId);
    if (!active) return;
    if (active.turnId !== input.turnId) throw new Error("active turn changed before interruption");
    await active.ready;
    active.interrupted = true;
    active.child.kill("SIGINT");
    const forceStop = setTimeout(() => active.child.kill("SIGKILL"), 5_000);
    try { await active.done; } finally { clearTimeout(forceStop); }
  }

  async listRuntimeSkills(input: { cwd: string; forceReload: boolean }): Promise<ClaudeRuntimeSkill[]> {
    return readClaudeRuntimeSkills({
      ...input,
      command: this.options.command,
      env: this.childEnv()
    });
  }

  /** An allowlist needs the CLI's Skill registry; the command list omits model-only bundled Skills. */
  private async disabledSkills(filter: SessionSkillFilter, cwd: string, botHome?: string): Promise<string[]> {
    if (!filter.allow && !botHome) return [...(filter.deny ?? [])].sort();
    let available: ClaudeRuntimeSkill[];
    try {
      const cached = this.skillRegistry.get(cwd);
      available = cached && cached.expiresAt > Date.now()
        ? cached.skills : await this.listRuntimeSkills({ cwd, forceReload: true });
      if (available !== cached?.skills) this.skillRegistry.set(cwd, { skills: available, expiresAt: Date.now() + 60_000 });
    } catch (error) {
      // Running with every Skill would silently ignore the Bot's setting.
      throw new BackendMessageNotSentError("claude skill list unavailable", { cause: error });
    }
    const shared = botHome ? new Set(claudeSkillNames(this.childEnv().CLAUDE_CONFIG_DIR!)) : new Set<string>();
    const own = new Set(botHome ? skillDirectoryNames(path.join(botHome, ".agents", "skills")) : []);
    for (const skill of available) if (skill.builtin) shared.add(skill.name);
    return [...new Set([...(filter.allow ? available.map((skill) => skill.name) : []), ...(filter.deny ?? [])])]
      .filter((name) => !(own.has(name) && !shared.has(name)))
      .filter((name) => filter.deny?.includes(name) || (filter.allow && !filter.allow.includes(name))).sort();
  }

  private personalSettings(cwd: string): { claudeMdExcludes: string[]; disabledSkills: string[] } | undefined {
    if (!this.options.isolatePersonalSkills) return;
    const env = this.childEnv();
    const configuredHome = path.resolve(env.HOME || os.homedir());
    const home = fs.realpathSync.native(configuredHome);
    return {
      claudeMdExcludes: [...new Set([configuredHome, home])].map((root) => path.join(root, ".claude", "CLAUDE.md")),
      disabledSkills: personalClaudeSkillNames(home, env.CLAUDE_CONFIG_DIR!, [cwd, ...(this.options.additionalDirectories ?? [])])
    };
  }

  private childEnv(): NodeJS.ProcessEnv {
    const env = this.options.env ?? process.env;
    const configDir = env.CLAUDE_HOME || env.CLAUDE_CONFIG_DIR || path.join(env.HOME ?? "", ".claude");
    return { ...env, CLAUDE_HOME: configDir, CLAUDE_CONFIG_DIR: configDir };
  }

  async askSide(input: { threadId: string; workspaceId?: string; question: string; model?: string }): Promise<{ answer: string }> {
    const cwd = this.options.resolveSessionDirectory?.({ threadId: input.threadId, ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}) }) ?? this.options.cwd;
    const model = input.model ? normalizeClaudeModel(input.model) : this.configuredModel();
    const personal = this.personalSettings(cwd);
    // A forked, unsaved session with no tools: the running turn and its transcript are untouched.
    const running = promisify(execFile)(this.options.command, [
      "-p", "--resume", input.threadId, "--fork-session", "--no-session-persistence",
      "--tools", "", "--strict-mcp-config", "--output-format", "json",
      ...(personal ? this.skillSettingsArgs(personal) : []), ...(model ? ["--model", model] : [])
    ], { cwd, env: this.childEnv(), timeout: SIDE_QUESTION_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 });
    running.child.stdin?.end(sideQuestionPrompt(input.question));
    const result = JSON.parse((await running).stdout) as { result?: unknown; is_error?: boolean };
    if (result.is_error || typeof result.result !== "string") throw new Error("side_question_failed");
    return { answer: result.result };
  }

  async waitUntilThreadIdle(input: { threadId: string; timeoutMs?: number }): Promise<void> {
    const active = this.activeByThreadId.get(input.threadId);
    if (!active) {
      return;
    }
    if (input.timeoutMs === undefined) {
      await active.done;
      return;
    }
    await Promise.race([
      active.done,
      new Promise<void>((_, reject) => {
        const timer = setTimeout(() => reject(new Error(`timed out waiting for claude thread idle: ${input.threadId}`)), input.timeoutMs);
        active.done.finally(() => clearTimeout(timer)).catch(() => clearTimeout(timer));
      })
    ]);
  }

  async getThreadRunState(input: { threadId: string }): Promise<ThreadRunState> {
    const active = this.activeByThreadId.get(input.threadId);
    return active ? { running: true, turnId: active.turnId } : { running: false };
  }

  getTaskDelegationMode(input: BackendSessionReference & { turnId: string }): TaskDelegationMode {
    const active = this.activeByThreadId.get(input.threadId);
    if (!active || this.closed || active.interrupted || active.child.killed || active.child.exitCode !== null ||
        input.backend !== "claude" || input.workspaceId !== active.workspaceId || input.turnId !== active.turnId) {
      return "unverified";
    }
    if (active.nativePermissionObserved) return "native_controlled";
    return active.bypassObserved ? "direct" : "unverified";
  }

  async observeTurn(input: { threadId: string; turnId: string; workspaceId?: string }): Promise<BackendTurnObservation> {
    const active = this.activeByThreadId.get(input.threadId);
    return active?.turnId === input.turnId && (!input.workspaceId || input.workspaceId===active.workspaceId) ? "running" : "unknown";
  }

  async getActiveTurn(input: { threadId: string }): Promise<{ turnId: string } | null> {
    const active = this.activeByThreadId.get(input.threadId);
    return active ? { turnId: active.turnId } : null;
  }

  async submitApproval(input: ApprovalSubmission): Promise<void> {
    const pending = this.permissions.get(input.requestKey);
    if (!pending || pending.active.child.stdin.destroyed) throw new ApprovalContextMissingError(input.requestKey);
    // Claim before writing: a failed write may still have reached the process.
    this.permissions.delete(input.requestKey);
    // Claude reports a turn the user stopped here as an error result; it is an interruption, not a failure.
    if (input.action === "interrupt") pending.active.interrupted = true;
    await this.writeControl(pending.active, {subtype: "success", request_id: pending.requestId,
      response: claudePermissionResult(input, pending)});
  }

  /** Bypassed sessions never prompt, so their invocation stays untouched. */
  private promptsForPermission(): boolean {
    return Boolean(this.options.onApprovalRequest) && !this.options.skipPermissions &&
      this.options.permissionMode !== "bypassPermissions";
  }

  private writeControl(active: ActiveTurn, response: Record<string, unknown>): Promise<void> {
    return new Promise((resolve, reject) => active.child.stdin.write(
      JSON.stringify({type: "control_response", response}) + "\n", error => error ? reject(error) : resolve()));
  }

  private handleControl(active: ActiveTurn, cwd: string, parsed: Record<string, unknown>): void {
    if (parsed.type === "control_cancel_request") {
      const key = "claude:permission:" + String(parsed.request_id);
      if (this.permissions.delete(key)) this.options.onApprovalClosed?.(key);
      return;
    }
    const control = claudeControlRequestSchema.safeParse(parsed);
    if (!control.success) return;
    const {request_id: requestId, request} = control.data;
    const refuse = (response: Record<string, unknown>) => void this.writeControl(active, response).catch(() => {});
    if (request.subtype !== "can_use_tool") {
      return refuse({subtype: "error", request_id: requestId, error: "Unsupported control request"});
    }
    if (request.tool_name === "AskUserQuestion") {
      return refuse({subtype: "success", request_id: requestId,
        response: {behavior: "deny", message: "Questions are not available here. Ask in your reply instead."}});
    }
    const approval = claudeApproval(request, cwd);
    const requestKey = "claude:permission:" + requestId;
    this.permissions.set(requestKey, {active, requestId, input: request.input ?? {}, remember: approval.remember});
    active.nativePermissionObserved = true;
    this.options.onApprovalRequest?.({
      requestKey, workspaceId: active.workspaceId, threadId: active.threadId, turnId: active.turnId,
      backendKind: "claude", method: approval.method, payloadJson: JSON.stringify(approval.payload)
    });
  }

  clearConversationBinding(input: { workspaceId: string; conversationId: string }): void {
    this.options.forgetSessionBinding?.(input);
  }

  async listModels(): Promise<ListModelsResponse> {
    const defaultModel = this.configuredModel();
    const cached = this.supportedModels;
    if (cached) {
      if (this.now() - cached.fetchedAt >= SUPPORTED_MODELS_TTL_MS) this.warmModels();
      return toClaudeModelList(cached.rows, defaultModel);
    }
    // No successful read yet: the caller waits for the probe and sees its error if it fails.
    return toClaudeModelList(await this.refreshSupportedModels(), defaultModel);
  }

  /** Starts a background model probe; failures are reported as lifecycle events, never swallowed. */
  warmModels(): void {
    void this.refreshSupportedModels().catch((error: unknown) => {
      this.emitLifecycle("backend.claude.models_refresh_failed", {
        message: error instanceof Error ? error.message : String(error),
        servingCachedList: this.supportedModels !== null
      });
    });
  }

  /** Drops the cached list (e.g. after the Claude account changed) and probes again. */
  invalidateModels(): void {
    this.supportedModelsGeneration += 1;
    this.supportedModels = null;
    this.supportedModelsRefresh = null;
    this.warmModels();
  }

  // The concrete model behind Claude Code's default, when a model list has been read; "default" otherwise.
  private cliDefaultModel(): string {
    return this.supportedModels?.rows.find((row) => row.value === "default")?.resolvedModel ?? "default";
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private refreshSupportedModels(): Promise<ClaudeSupportedModel[]> {
    if (this.supportedModelsRefresh) return this.supportedModelsRefresh;
    const generation = this.supportedModelsGeneration;
    const reader = this.options.readSupportedModels ?? readClaudeSupportedModels;
    const pending = reader({ command: this.options.command, cwd: this.options.cwd, env: this.childEnv() })
      .then((rows) => {
        if (generation === this.supportedModelsGeneration) {
          this.supportedModels = { rows, fetchedAt: this.now() };
        }
        return rows;
      })
      .finally(() => {
        if (this.supportedModelsRefresh === pending) this.supportedModelsRefresh = null;
      });
    this.supportedModelsRefresh = pending;
    return pending;
  }

  getHealth(): { processStarted: boolean } {
    return { processStarted: !this.closed };
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const active of this.activeByThreadId.values()) {
      active.child.kill("SIGTERM");
      const timer = setTimeout(() => active.child.kill("SIGKILL"), 5_000);
      void active.done.finally(() => clearTimeout(timer)).catch(() => {});
    }
    await Promise.allSettled([...this.activeByThreadId.values()].map((active) => active.done));
    this.activeByThreadId.clear();
  }

  private buildArgs(input: {
    model: string | null;
    threadId: string;
    resume: boolean;
    effort?: string;
    mcp?: { strictConfig?: boolean; configPaths?: string[]; disallowedTools?: string[] };
    disabledSkills?: string[];
    claudeMdExcludes?: string[];
  }): string[] {
    const prompts = this.promptsForPermission();
    const args = [
      "-p",
      "--input-format",
      prompts ? "stream-json" : "text",
      "--output-format",
      "stream-json",
      "--include-partial-messages",
      "--verbose",
      ...(prompts ? ["--permission-prompt-tool", "stdio"] : [])
    ];
    if (input.model) args.push("--model", input.model);
    if (input.resume) {
      args.push("--resume", input.threadId);
    } else {
      args.push("--session-id", input.threadId);
    }
    if (input.effort) args.push("--effort", input.effort);
    for (const tool of this.options.allowedTools ?? []) {
      args.push("--allowedTools", tool);
    }
    if (input.mcp?.strictConfig) {
      args.push("--strict-mcp-config");
    }
    for (const configPath of input.mcp?.configPaths ?? []) {
      args.push("--mcp-config", configPath);
    }
    for (const tool of input.mcp?.disallowedTools ?? []) {
      args.push("--disallowedTools", tool);
    }
    args.push(...this.skillSettingsArgs(input));
    for (const dir of this.options.additionalDirectories ?? []) {
      args.push("--add-dir", dir);
    }
    if (this.options.permissionMode) {
      args.push("--permission-mode", this.options.permissionMode);
    }
    if (this.options.appendSystemPrompt) {
      args.push("--append-system-prompt", this.options.appendSystemPrompt);
    }
    if (this.options.skipPermissions) {
      args.push("--dangerously-skip-permissions");
    }
    return args;
  }

  private skillSettingsArgs(input: { disabledSkills?: string[]; claudeMdExcludes?: string[] }): string[] {
    if (!input.disabledSkills?.length && !input.claudeMdExcludes?.length) return [];
    return ["--settings", JSON.stringify({
      ...(input.claudeMdExcludes ? { claudeMdExcludes: input.claudeMdExcludes } : {}),
      ...(input.disabledSkills?.length ? {
        skillOverrides: Object.fromEntries(input.disabledSkills.map((name) => [name, "off"]))
      } : {})
    })];
  }

  private spawnTurn(input: {
    args: string[];
    cwd: string;
    inputText: string;
    workspaceId: string;
    conversationId: string;
    threadId: string;
    turnId: string;
  }): ActiveTurn {
    const childEnv = this.childEnv();
    const shellSandbox = claudeShellSandbox(childEnv.CLAUDE_CONFIG_DIR!, input.cwd);
    const child = spawn(this.options.command, input.args, {
      cwd: input.cwd,
      env: {
        ...childEnv,
        NEXUS_CONVERSATION_ID: input.conversationId,
        NEXUS_WORKSPACE_ID: input.workspaceId,
        NEXUS_BACKEND_KIND: "claude",
        NEXUS_THREAD_ID: input.threadId,
        CODEX_THREAD_ID: undefined,
        OPENCODE_SESSION_ID: undefined,
        OPENCODE_THREAD_ID: undefined
      },
      stdio: ["pipe", "pipe", "pipe"]
    });
    let stdoutBuffer = "";
    let stderrBuffer = "";
    let lastStderrLine = "";
    const usageSegmentId = randomUUID();
    let resultIndex = 0;
    let latestAssistant = "";
    let latestCompletedAssistant = "";
    let reportedError: string | undefined;
    let latestReasoning = "";
    let settled = false;
    let primaryError: Error | undefined;
    const prompts = this.promptsForPermission();
    let forceStop: ReturnType<typeof setTimeout> | undefined;
    let markReady!: () => void;
    let failReady!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => { markReady = resolve; failReady = reject; });
    void ready.catch(() => {});
    const completedMessages = new Set<string>();
    type Draft = {blocks: Map<number,string>; clock: CheckpointClock; published: string};
    const drafts = new Map<string,Draft>();
    let currentDraftId: string | undefined;
    const draftText = (draft: Draft) => [...draft.blocks.entries()].sort(([a],[b])=>a-b).map(([,text])=>text).join("");
    const publishDraft = (id: string, draft: Draft) => {
      const text = draftText(draft);
      if (!text.trim() || text === draft.published) return;
      this.emitStream("item/updated",input,{type:"agentMessage",id:"assistant:"+id,text});
      draft.published = text;
    };
    const flushDrafts = () => {
      for (const [id,draft] of drafts) {
        draft.clock.cancel();
        publishDraft(id,draft);
      }
      drafts.clear();
      currentDraftId = undefined;
    };
    const observeStream = (parsed: Record<string,unknown>) => {
      if (parsed.type !== "stream_event" || parsed.parent_tool_use_id) return;
      const event = getNestedRecord(parsed,"event");
      if (!event) return;
      if (event.type === "message_start") {
        const id = pickString(getNestedRecord(event,"message"),["id"]);
        if (currentDraftId) {
          const prior = drafts.get(currentDraftId);
          if (prior) {
            prior.clock.cancel();
            publishDraft(currentDraftId,prior);
          }
        }
        currentDraftId = id && !completedMessages.has(id) ? id : undefined;
        if (currentDraftId && !drafts.has(currentDraftId)) drafts.set(currentDraftId,{blocks:new Map(),clock:new CheckpointClock(),published:""});
        return;
      }
      const id = currentDraftId;
      const draft = id ? drafts.get(id) : undefined;
      if (!id || !draft) return;
      if (event.type === "message_stop") {
        draft.clock.cancel();
        publishDraft(id,draft);
        currentDraftId = undefined;
        return;
      }
      if (typeof event.index !== "number" || !Number.isSafeInteger(event.index) || event.index < 0) return;
      const block = getNestedRecord(event,"content_block");
      const delta = getNestedRecord(event,"delta");
      if (event.type === "content_block_start" && block?.type === "text" && typeof block.text === "string") {
        if (!draft.blocks.has(event.index)) draft.blocks.set(event.index,block.text);
      } else if (event.type === "content_block_delta" && delta?.type === "text_delta" &&
                 typeof delta.text === "string" && draft.blocks.has(event.index)) {
        draft.blocks.set(event.index,(draft.blocks.get(event.index) ?? "")+delta.text);
      } else return;
      if (draft.blocks.get(event.index)?.trim() && draft.clock.take(undefined, () => {
        if (!settled && drafts.get(id) === draft) publishDraft(id,draft);
      })) publishDraft(id,draft);
    };
    const tools = new Map<string, {kind:"tool" | "subagent"; preview:ToolPreview; completed?:boolean}>();
    const emitWork = (id: string, kind: "tool" | "subagent", status: "in_progress" | "completed" | "failed", preview: ToolPreview) => {
      this.emitLifecycle("backend.claude.work_item", {
        workspaceId: input.workspaceId, conversationId: input.conversationId,
        threadId: input.threadId, turnId: input.turnId, item: {id,kind,status,preview}
      });
    };
    let active!: ActiveTurn;

    const done = new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        for (const [key, pending] of this.permissions) {
          if (pending.active !== active) continue;
          this.permissions.delete(key);
          this.options.onApprovalClosed?.(key);
        }
        flushDrafts();
        if (this.activeByThreadId.get(input.threadId) === active) this.activeByThreadId.delete(input.threadId);
        failReady(error ?? new Error("Claude exited before session initialization"));
        if (active?.interrupted) {
          this.emitLifecycle("backend.claude.turn_interrupted", {
            workspaceId: input.workspaceId, conversationId: input.conversationId, threadId: input.threadId, turnId: input.turnId
          });
          resolve();
        } else if (error) {
          this.emitFailure(input, error.message, reportedError === error.message);
          reject(error);
        } else {
          this.emitLifecycle("backend.claude.turn_completed", {
            workspaceId: input.workspaceId,
            conversationId: input.conversationId,
            threadId: input.threadId,
            turnId: input.turnId
          });
          resolve();
        }
      };

      const stopWithError = (error: Error) => {
        primaryError ??= error;
        child.kill("SIGTERM");
        forceStop ??= setTimeout(() => child.kill("SIGKILL"), 5_000);
      };
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdoutBuffer += chunk;
        let index = stdoutBuffer.indexOf("\n");
        while (index >= 0) {
          const line = stdoutBuffer.slice(0, index).trim();
          stdoutBuffer = stdoutBuffer.slice(index + 1);
          if (line) {
            const parsed = parseJsonLine(line);
            if (parsed) {
              if (prompts && (parsed.type === "control_request" || parsed.type === "control_cancel_request")) {
                this.handleControl(active, input.cwd, parsed);
              }
              // The prompt channel stays open for answers until the turn reports its result.
              if (prompts && parsed.type === "result") child.stdin.end();
              const sessionId = asString(parsed.session_id);
              // Launch options are requests, not effective grants, so only the mode Claude reports
              // counts. Never transfer a child agent's mode.
              if (sessionId === input.threadId && parsed.type === "system" && !parsed.parent_tool_use_id &&
                  (parsed.subtype === "init" || parsed.subtype === "status") &&
                  typeof parsed.permissionMode === "string") {
                if (parsed.permissionMode === "bypassPermissions") active.bypassObserved = shellSandbox === "off";
                else if (["default", "acceptEdits", "plan", "dontAsk", "auto"].includes(parsed.permissionMode)) {
                  active.nativePermissionObserved = true;
                }
              }
              if (sessionId) markReady();
              if (sessionId && sessionId !== input.threadId) {
                this.options.rememberSessionBinding?.({
                  workspaceId: input.workspaceId,
                  conversationId: input.conversationId,
                  threadId: sessionId,
                  directory: input.cwd
                });
              }
              if (parsed.type === "system" && parsed.subtype === "compact_boundary" && !parsed.parent_tool_use_id) {
                this.emitLifecycle("backend.claude.compaction_completed", {
                  workspaceId: input.workspaceId, conversationId: input.conversationId,
                  threadId: input.threadId, turnId: input.turnId
                });
              }
              if (!active.interrupted) observeStream(parsed);
              const message = parsed.message;
              if (message && typeof message === "object" && !Array.isArray(message)) {
                const messageRecord = message as Record<string, unknown>;
                if (parsed.type === "assistant" && !parsed.parent_tool_use_id && !active.interrupted &&
                    typeof messageRecord.model === "string" && messageRecord.usage && typeof messageRecord.usage === "object") {
                  this.emitLifecycle("backend.claude.assistant_usage", {
                    workspaceId: input.workspaceId, conversationId: input.conversationId,
                    threadId: input.threadId, turnId: input.turnId,
                    model: messageRecord.model, usage: messageRecord.usage
                  });
                }
                if (!parsed.parent_tool_use_id && !active.interrupted && Array.isArray(messageRecord.content)) {
                  for (const block of messageRecord.content) {
                    if (!block || typeof block !== "object" || Array.isArray(block)) continue;
                    const part = block as Record<string, unknown>;
                    if (parsed.type === "assistant" && part.type === "tool_use") {
                      const id = asString(part.id);
                      if (!id || id.length > 512 || tools.has(id)) continue;
                      const kind = part.name === "Agent" || part.name === "Task" ? "subagent" : "tool";
                      const preview = makeToolPreview({name:part.name, args:kind === "tool" && allowsToolTarget(undefined, part.name) ? part.input : undefined});
                      tools.set(id,{kind,preview});
                      emitWork(id,kind,"in_progress",preview);
                    } else if (parsed.type === "user" && part.type === "tool_result") {
                      const id = asString(part.tool_use_id);
                      const tool = id ? tools.get(id) : undefined;
                      if (id && tool && !tool.completed) {
                        tool.completed = true;
                        const preview = makeToolPreview({prior:tool.preview, content:part.content,
                          allowResult:tool.kind === "tool" && allowsToolResult(undefined, tool.preview.name)});
                        emitWork(id,tool.kind,part.is_error === true ? "failed" : "completed",preview);
                      }
                    }
                  }
                }
                const content = parsed.type === "assistant" && !parsed.parent_tool_use_id
                  ? extractTextContent(messageRecord.content) : {assistant:"",reasoning:""};
                if (content.assistant && !active.interrupted) {
                  latestAssistant = content.assistant;
                  const nativeId = asString(messageRecord.id);
                  const messageKey = nativeId ?? asString(parsed.uuid) ?? content.assistant;
                  if (!completedMessages.has(messageKey)) {
                    completedMessages.add(messageKey);
                    if (nativeId) {
                      drafts.get(nativeId)?.clock.cancel();
                      drafts.delete(nativeId);
                      if (currentDraftId === nativeId) currentDraftId = undefined;
                    }
                    latestCompletedAssistant = content.assistant;
                    this.emitStream("item/completed", input, {
                      type:"agentMessage", id:"assistant:"+(nativeId ?? completedMessages.size), text:content.assistant
                    });
                  }
                }
                if (content.reasoning && content.reasoning !== latestReasoning) {
                  latestReasoning = content.reasoning;
                  this.emitStream("item/updated", input, {
                    type: "reasoning",
                    text: latestReasoning
                  });
                }
              }
              const result = asString(parsed.result);
              if (parsed.type === "result" && parsed.modelUsage && typeof parsed.modelUsage === "object") {
                const modelWindows: Record<string, number> = {};
                for (const [model, raw] of Object.entries(parsed.modelUsage as Record<string, unknown>)) {
                  const window = raw && typeof raw === "object" ? (raw as Record<string, unknown>).contextWindow : null;
                  if (typeof window === "number" && Number.isSafeInteger(window) && window > 0) modelWindows[model] = window;
                }
                this.emitLifecycle("backend.claude.model_windows", {
                  workspaceId: input.workspaceId, conversationId: input.conversationId,
                  threadId: input.threadId, turnId: input.turnId, modelWindows
                });
              }
              if (parsed.type === "result" && parsed.usage && typeof parsed.usage === "object") {
                this.emitLifecycle("backend.claude.usage", {
                  workspaceId: input.workspaceId, conversationId: input.conversationId,
                  threadId: input.threadId, turnId: input.turnId, usage: parsed.usage,
                  segmentId: usageSegmentId, resultIndex: ++resultIndex,
                  resultId: asString(parsed.uuid) ?? null
                });
              }
              if (result && result !== latestAssistant) {
                latestAssistant = result;
              }
              if (parsed.is_error === true && !active.interrupted) {
                const message = asString(parsed.error) ?? result ?? (lastStderrLine || "claude returned an error result");
                // A native error result may repeat an assistant error already delivered.
                if (latestCompletedAssistant.trim() === message.trim()) reportedError = message;
                stopWithError(new Error(message));
              }
            }
          }
          index = stdoutBuffer.indexOf("\n");
        }
      });

      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        stderrBuffer += chunk;
        let index = stderrBuffer.indexOf("\n");
        while (index >= 0) {
          const line = stderrBuffer.slice(0, index).trim();
          stderrBuffer = stderrBuffer.slice(index + 1);
          if (line) {
            lastStderrLine = line;
            this.options.onStderrLine?.(line);
          }
          index = stderrBuffer.indexOf("\n");
        }
      });

      child.on("error", (error) => {
        primaryError ??= error;
      });
      child.on("close", (code, signal) => {
        if (forceStop) clearTimeout(forceStop);
        this.options.onProcessExit?.({ threadId: input.threadId, code, signal });
        if (primaryError) {
          finish(primaryError);
        } else if (code === 0) {
          if (latestAssistant && completedMessages.size === 0 && !active.interrupted) {
            // A result can confirm the only unfinished stream when its text agrees.
            const candidate = drafts.size === 1 ? [...drafts.entries()][0] : undefined;
            const matching = candidate && draftText(candidate[1]) === latestAssistant ? candidate[0] : undefined;
            if (matching) {
              drafts.get(matching)?.clock.cancel();
              drafts.delete(matching);
            }
            this.emitStream("item/completed", input, {
              type: "agentMessage", id: "assistant:"+(matching ?? "1"), text: latestAssistant
            });
          }
          if (latestReasoning && !active.interrupted) {
            this.emitStream("item/agentMessage/completed", input, {
              type: "reasoning",
              text: latestReasoning
            });
          }
          finish();
        } else {
          finish(new Error(lastStderrLine || `claude exited with code=${code} signal=${signal ?? "none"}`));
        }
      });
    });

    if (prompts) {
      child.stdin.on("error", () => {});
      child.stdin.write(JSON.stringify({type: "user", message: {role: "user", content: input.inputText}}) + "\n");
    } else child.stdin.end(input.inputText);
    active = {
      turnId: input.turnId,
      threadId: input.threadId,
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
      child,
      done,
      ready,
      ...(shellSandbox === "on" ? { nativePermissionObserved: true } : {}),
      interrupted: false
    };
    return active;
  }

  private emitStream(method: string, input: { workspaceId: string; conversationId: string; threadId: string; turnId: string }, item: Record<string, unknown>): void {
    this.options.onStreamEvent?.({
      method,
      payloadJson: JSON.stringify({
        workspace_id: input.workspaceId,
        conversationId: input.conversationId,
        threadId: input.threadId,
        turnId: input.turnId,
        item
      })
    });
  }

  private emitFailure(input: { workspaceId: string; conversationId: string; threadId: string; turnId: string }, message: string, alreadyReported = false): void {
    // Terminal presentation must follow the last error message, never precede it.
    if (!alreadyReported) this.emitStream("item/completed", input, {
      type: "agentMessage", id: "failure",
      text: `claude error: ${message}`
    });
    this.emitLifecycle("backend.claude.turn_failed", {
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
      threadId: input.threadId,
      turnId: input.turnId,
      message
    });
  }

  private emitLifecycle(eventType: string, payload: Record<string, unknown>): void {
    this.options.onLifecycleEvent?.({
      eventType,
      payloadJson: JSON.stringify(payload)
    });
  }
}
