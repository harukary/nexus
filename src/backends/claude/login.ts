import path from "node:path";
import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { promisify } from "node:util";
import { acquireLoginLock } from "../login-lock.js";

const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const AUTH_STATUS_TIMEOUT_MS = 15_000;
const MAX_CAPTURED_OUTPUT_CHARS = 16_000;
const AUTH_URL_PATTERN = /https:\/\/\S*\/oauth\/authorize\?\S+/;
const AUTH_CODE_PATTERN = /^[A-Za-z0-9._~#+/=-]{8,512}$/;

export type ClaudeLoginResult = {
  status: "completed" | "failed" | "timed_out" | "cancelled";
  output: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  error?: string;
};

export type ClaudeAccountStatus = {
  loggedIn: boolean;
  authMethod: string | null;
  email: string | null;
  subscriptionType: string | null;
  organizationId?: string | null;
};

export type ClaudeLoginAuditEvent = {
  phase: "started" | "url_issued" | "code_submitted" | "completed" | "failed" | "cancelled" | "rejected";
  userId: string;
  status?: ClaudeLoginResult["status"];
  exitCode?: number | null;
  reason?: "admin_required" | "unavailable" | "in_progress" | "not_active" | "awaiting_url" | "code_already_submitted" | "invalid_code";
};

export interface ClaudeLoginRunner {
  run(input?: { onAuthUrl?: (url: string) => Promise<void> | void }): Promise<ClaudeLoginResult>;
  submitCode(code: string): Promise<ClaudeLoginResult>;
  getAuthUrl(): string | null;
  isActive(): boolean;
  stop(): Promise<void>;
  getAccountStatus(): Promise<ClaudeAccountStatus | null>;
}

const CLAUDE_LOGIN_ERROR_CODES = [
  "claude_login_in_progress",
  "claude_login_not_active",
  "claude_login_awaiting_url",
  "claude_login_code_already_submitted",
  "claude_login_invalid_code"
] as const;

export type ClaudeLoginErrorCode = (typeof CLAUDE_LOGIN_ERROR_CODES)[number];

export class ClaudeLoginError extends Error {
  constructor(readonly code: ClaudeLoginErrorCode) {
    super(code);
  }
}

// Matches by code instead of instanceof so callers loaded from another module instance still classify errors.
export function claudeLoginErrorCode(error: unknown): ClaudeLoginErrorCode | null {
  if (!(error instanceof Error)) {
    return null;
  }
  return (CLAUDE_LOGIN_ERROR_CODES as readonly string[]).includes(error.message) ? (error.message as ClaudeLoginErrorCode) : null;
}

// Strip terminal control sequences (including OSC 8 hyperlinks) so the URL can be extracted and shown as plain text.
export function stripTerminalControls(value: string): string {
  return value
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\r/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
}

export function extractClaudeAuthUrl(output: string): string | null {
  const match = stripTerminalControls(output).match(AUTH_URL_PATTERN);
  return match ? match[0] : null;
}

export function normalizeClaudeAuthCode(value: string): string | null {
  const code = value.trim();
  return AUTH_CODE_PATTERN.test(code) ? code : null;
}

function appendCapturedOutput(current: string, chunk: string): string {
  const next = current + chunk;
  return next.length <= MAX_CAPTURED_OUTPUT_CHARS ? next : next.slice(-MAX_CAPTURED_OUTPUT_CHARS);
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

type ActiveLogin = {
  child: ChildProcessWithoutNullStreams;
  result: Promise<ClaudeLoginResult>;
  authUrl: string | null;
  codeSubmitted: boolean;
  cancellationRequested: boolean;
};

/**
 * Runs `claude auth login --claudeai` for the shared nexus CLAUDE_HOME.
 * Claude Code has no device-code flow: it prints an authorize URL whose callback page shows a one-time code,
 * and that code must be written back to the stdin of the same process (the PKCE challenge is per process).
 */
export class ClaudeLoginService implements ClaudeLoginRunner {
  private active: ActiveLogin | null = null;
  private starting = false;
  private activeRun: Promise<ClaudeLoginResult> | null = null;
  private cancellationRequested = false;

  constructor(
    private readonly options: {
      command: string;
      cwd: string;
      claudeHome: string;
      timeoutMs?: number;
      env?: NodeJS.ProcessEnv;
    }
  ) {}

  isActive(): boolean {
    return this.activeRun !== null || this.starting || this.active !== null;
  }

  getAuthUrl(): string | null {
    return this.active?.authUrl ?? null;
  }

  async run(input: { onAuthUrl?: (url: string) => Promise<void> | void } = {}): Promise<ClaudeLoginResult> {
    if (this.isActive()) {
      throw new ClaudeLoginError("claude_login_in_progress");
    }
    this.starting = true;
    this.cancellationRequested = false;
    const run = this.execute(input);
    this.activeRun = run;
    try {
      return await run;
    } finally {
      if (this.activeRun === run) this.activeRun = null;
    }
  }

  private async execute(input: { onAuthUrl?: (url: string) => Promise<void> | void }): Promise<ClaudeLoginResult> {
    let releaseLock: (() => Promise<void>) | null = null;
    try {
      releaseLock = await this.acquireLock();
      if (this.cancellationRequested) {
        return { status: "cancelled", output: "", exitCode: null, signal: null };
      }
      const active = this.spawnLogin(input);
      this.active = active;
      this.starting = false;
      return await active.result;
    } catch (error) {
      if (error instanceof ClaudeLoginError) {
        throw error;
      }
      return {
        status: "failed",
        output: "",
        exitCode: null,
        signal: null,
        error: error instanceof Error ? error.message : "claude login failed"
      };
    } finally {
      this.starting = false;
      this.active = null;
      await releaseLock?.();
    }
  }

  // Validation errors are thrown synchronously so callers can report rejection before awaiting the login result.
  submitCode(code: string): Promise<ClaudeLoginResult> {
    const active = this.active;
    if (!active) {
      throw new ClaudeLoginError("claude_login_not_active");
    }
    if (!active.authUrl) {
      throw new ClaudeLoginError("claude_login_awaiting_url");
    }
    if (active.codeSubmitted) {
      throw new ClaudeLoginError("claude_login_code_already_submitted");
    }
    const normalized = normalizeClaudeAuthCode(code);
    if (!normalized) {
      throw new ClaudeLoginError("claude_login_invalid_code");
    }
    active.codeSubmitted = true;
    active.child.stdin.write(`${normalized}\n`);
    return active.result;
  }

  async stop(): Promise<void> {
    this.cancellationRequested = true;
    const active = this.active;
    if (!active) {
      await this.activeRun?.catch(() => undefined);
      return;
    }
    active.cancellationRequested = true;
    active.child.kill("SIGTERM");
    const forceKill = setTimeout(() => active.child.kill("SIGKILL"), 2_000);
    try {
      await active.result;
      await this.activeRun;
    } finally {
      clearTimeout(forceKill);
    }
  }

  async getAccountStatus(): Promise<ClaudeAccountStatus | null> {
    let stdout: string;
    try {
      ({ stdout } = await promisify(execFile)(this.options.command, ["auth", "status", "--json"], {
        cwd: this.options.cwd,
        env: this.childEnv(),
        timeout: AUTH_STATUS_TIMEOUT_MS,
        maxBuffer: 64 * 1024
      }));
    } catch (error) {
      // `claude auth status` exits 1 while logged out but still prints the JSON status.
      const failedStdout = error && typeof error === "object" && "stdout" in error ? (error as { stdout?: unknown }).stdout : undefined;
      if (typeof failedStdout !== "string" || !failedStdout.trim()) {
        throw error;
      }
      stdout = failedStdout;
    }
    const parsed: unknown = JSON.parse(stdout);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const record = parsed as Record<string, unknown>;
    return {
      loggedIn: record.loggedIn === true,
      authMethod: asNonEmptyString(record.authMethod),
      email: asNonEmptyString(record.email),
      subscriptionType: asNonEmptyString(record.subscriptionType),
      ...(asNonEmptyString(record.organizationId) || asNonEmptyString(record.orgId) ? { organizationId: asNonEmptyString(record.organizationId) ?? asNonEmptyString(record.orgId) } : {})
    };
  }

  // Must match ClaudeCliClient.childEnv so login and turns resolve the same credential store.
  private childEnv(): NodeJS.ProcessEnv {
    const claudeHome = path.resolve(this.options.claudeHome);
    return { ...(this.options.env ?? process.env), CLAUDE_HOME: claudeHome, CLAUDE_CONFIG_DIR: claudeHome };
  }

  private spawnLogin(input: { onAuthUrl?: (url: string) => Promise<void> | void }): ActiveLogin {
    const child = spawn(this.options.command, ["auth", "login", "--claudeai"], {
      cwd: this.options.cwd,
      env: this.childEnv(),
      stdio: ["pipe", "pipe", "pipe"]
    });
    let output = "";
    let spawnError: string | undefined;
    let timedOut = false;
    let urlDelivery = Promise.resolve();

    // `result` is assigned below once the close handlers are attached.
    const active = { child, authUrl: null, codeSubmitted: false, cancellationRequested: false } as unknown as ActiveLogin;

    const receiveOutput = (chunk: string): void => {
      output = appendCapturedOutput(output, chunk);
      if (active.authUrl) {
        return;
      }
      const authUrl = extractClaudeAuthUrl(output);
      if (!authUrl) {
        return;
      }
      active.authUrl = authUrl;
      urlDelivery = urlDelivery.then(async () => {
        try {
          await input.onAuthUrl?.(authUrl);
        } catch {
          return;
        }
      });
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", receiveOutput);
    child.stderr.on("data", receiveOutput);
    child.stdin.on("error", () => undefined);

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 2_000).unref();
    }, this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS);

    active.result = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      let settled = false;
      const settle = (value: { exitCode: number | null; signal: NodeJS.Signals | null }) => {
        if (!settled) {
          settled = true;
          resolve(value);
        }
      };
      child.once("error", (error: Error) => {
        spawnError = error.message;
        settle({ exitCode: null, signal: null });
      });
      child.once("close", (exitCode: number | null, signal: NodeJS.Signals | null) => settle({ exitCode, signal }));
    }).then(async (closed): Promise<ClaudeLoginResult> => {
      clearTimeout(timeoutTimer);
      await urlDelivery;
      const plainOutput = stripTerminalControls(output);
      if (active.cancellationRequested) return { status: "cancelled", output: plainOutput, ...closed };
      if (timedOut) return { status: "timed_out", output: plainOutput, ...closed };
      if (spawnError) return { status: "failed", output: plainOutput, ...closed, error: spawnError };
      return { status: closed.exitCode === 0 ? "completed" : "failed", output: plainOutput, ...closed };
    });
    return active;
  }

  private async acquireLock(): Promise<() => Promise<void>> {
    const lockPath = path.join(this.options.claudeHome, ".nexus-claude-login.lock");
    try {
      return await acquireLoginLock(lockPath, "claude_login_in_progress");
    } catch (error) {
      if (error instanceof Error && error.message === "claude_login_in_progress") throw new ClaudeLoginError("claude_login_in_progress");
      throw error;
    }
  }
}
