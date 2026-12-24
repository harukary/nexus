import fs from "node:fs/promises";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { acquireLoginLock } from "../login-lock.js";

const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const MAX_CAPTURED_OUTPUT_CHARS = 16_000;

export type CodexDeviceLoginResult = {
  status: "completed" | "failed" | "timed_out" | "cancelled";
  output: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  error?: string;
};

export type CodexLoginAccountIdentity =
  | { kind: "email"; value: string }
  | { kind: "account_id"; value: string };

export type CodexLoginAuditEvent = {
  phase: "started" | "completed" | "failed" | "cancelled" | "rejected";
  userId: string;
  status?: CodexDeviceLoginResult["status"];
  exitCode?: number | null;
  restartStatus?: "succeeded" | "busy" | "failed" | "skipped";
  reason?: "admin_required" | "unavailable" | "in_progress" | "app_server_busy" | "app_server_status_unavailable";
};

export interface CodexDeviceLoginRunner {
  run(input?: {
    onOutput?: (output: string) => Promise<void> | void;
  }): Promise<CodexDeviceLoginResult>;
  getAccountIdentity?(): Promise<CodexLoginAccountIdentity | null>;
  getUsageScopeIdentity?(): Promise<string | null>;
  stop?(): Promise<void>;
}

export function formatCodexLoginOutput(value: string, maxLength = 1_400): string {
  const cleaned = value
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\r/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/\bsk-[A-Za-z0-9_-]{4,}\b/g, "[redacted]")
    .replace(/\b(authorization)\s*:\s*bearer\s+\S+/gi, "$1: Bearer [redacted]")
    .replace(/\bbearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [redacted]")
    .replace(
      /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|secret|password|credential|token))\s*[:=]\s*["']?[^\s,"'}\]]+["']?/gi,
      "$1=[redacted]"
    )
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (cleaned.length <= maxLength) {
    return cleaned;
  }
  const headLength = Math.floor((maxLength - 40) / 2);
  const tailLength = maxLength - headLength - 40;
  return `${cleaned.slice(0, headLength)}\n... output truncated ...\n${cleaned.slice(-tailLength)}`;
}

function decodeJwtPayload(value: string): Record<string, unknown> | null {
  const parts = value.split(".");
  if (parts.length !== 3) {
    return null;
  }
  const encodedPayload = parts[1];
  if (!encodedPayload) {
    return null;
  }
  try {
    const payload = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8"));
    return payload && typeof payload === "object" && !Array.isArray(payload) ? payload as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function isEmail(value: unknown): value is string {
  return typeof value === "string" && value.length <= 320 && /^[^\s@]+@[^\s@]+$/.test(value);
}

function isAccountId(value: unknown): value is string {
  return typeof value === "string" && value.length >= 8 && value.length <= 128 && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value);
}

function appendCapturedOutput(current: string, chunk: string): string {
  const next = current + chunk;
  if (next.length <= MAX_CAPTURED_OUTPUT_CHARS) {
    return next;
  }
  const headLength = Math.floor((MAX_CAPTURED_OUTPUT_CHARS - 40) / 2);
  const tailLength = MAX_CAPTURED_OUTPUT_CHARS - headLength - 40;
  return `${next.slice(0, headLength)}\n... output truncated ...\n${next.slice(-tailLength)}`;
}

export class CodexDeviceLoginService implements CodexDeviceLoginRunner {
  private activeRun: Promise<CodexDeviceLoginResult> | null = null;
  private activeChild: ChildProcess | null = null;
  private cancellationRequested = false;

  constructor(
    private readonly options: {
      command: string;
      cwd: string;
      codexHome: string;
      timeoutMs?: number;
      env?: NodeJS.ProcessEnv;
    }
  ) {}

  run(input: { onOutput?: (output: string) => Promise<void> | void } = {}): Promise<CodexDeviceLoginResult> {
    if (this.activeRun) {
      return Promise.reject(new Error("codex_login_in_progress"));
    }

    this.cancellationRequested = false;
    const run = this.execute(input);
    this.activeRun = run;
    void run.then(
      () => {
        if (this.activeRun === run) {
          this.activeRun = null;
        }
      },
      () => {
        if (this.activeRun === run) {
          this.activeRun = null;
        }
      }
    );
    return run;
  }

  async getUsageScopeIdentity(): Promise<string | null> {
    try {
      const value=JSON.parse(await fs.readFile(path.join(this.options.codexHome,"auth.json"),"utf8")) as {tokens?:{account_id?:unknown;id_token?:unknown}};
      const tokens=value.tokens;
      if(!isAccountId(tokens?.account_id)||typeof tokens?.id_token!=="string")return null;
      const user=decodeJwtPayload(tokens.id_token);
      const subject=typeof user?.sub==="string"&&user.sub.length>0?user.sub:null;
      // Workspace/account alone is not enough: individual users can share a workspace.
      return subject?JSON.stringify([tokens.account_id,subject]):null;
    } catch { return null; }
  }

  async getAccountIdentity(): Promise<CodexLoginAccountIdentity | null> {
    let rawAuth: string;
    try {
      rawAuth = await fs.readFile(path.join(this.options.codexHome, "auth.json"), "utf8");
    } catch {
      return null;
    }

    let auth: unknown;
    try {
      auth = JSON.parse(rawAuth);
    } catch {
      return null;
    }
    if (!auth || typeof auth !== "object" || Array.isArray(auth)) {
      return null;
    }
    const tokens = (auth as { tokens?: unknown }).tokens;
    if (!tokens || typeof tokens !== "object" || Array.isArray(tokens)) {
      return null;
    }

    const idToken = (tokens as { id_token?: unknown }).id_token;
    if (typeof idToken === "string") {
      const payload = decodeJwtPayload(idToken);
      if (payload && isEmail(payload.email)) {
        return { kind: "email", value: payload.email };
      }
    }

    const accountId = (tokens as { account_id?: unknown }).account_id;
    return isAccountId(accountId) ? { kind: "account_id", value: accountId } : null;
  }

  async stop(): Promise<void> {
    const child = this.activeChild;
    const run = this.activeRun;
    if (!child) {
      if (run) {
        this.cancellationRequested = true;
      }
      await run?.catch(() => undefined);
      return;
    }

    this.cancellationRequested = true;
    await this.terminateChild(child);
    await run?.catch(() => undefined);
  }

  private async execute(input: { onOutput?: (output: string) => Promise<void> | void }): Promise<CodexDeviceLoginResult> {
    let releaseLock: (() => Promise<void>) | null = null;
    try {
      releaseLock = await this.acquireLock();
      if (this.cancellationRequested) {
        return {
          status: "cancelled",
          output: "",
          exitCode: null,
          signal: null
        };
      }
      return await this.executeLocked(input);
    } catch (error) {
      if (error instanceof Error && error.message === "codex_login_in_progress") {
        throw error;
      }
      return {
        status: "failed",
        output: "",
        exitCode: null,
        signal: null,
        error: error instanceof Error ? error.message : "codex login failed"
      };
    } finally {
      await releaseLock?.();
    }
  }

  private async executeLocked(input: { onOutput?: (output: string) => Promise<void> | void }): Promise<CodexDeviceLoginResult> {
    let child: ChildProcess;
    try {
      child = spawn(this.options.command, ["login", "--device-auth"], {
        cwd: this.options.cwd,
        env: {
          ...(this.options.env ?? process.env),
          CODEX_HOME: this.options.codexHome
        },
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"]
      });
    } catch (error) {
      return {
        status: "failed",
        output: "",
        exitCode: null,
        signal: null,
        error: error instanceof Error ? error.message : "spawn failed"
      };
    }
    this.activeChild = child;

    let output = "";
    let outputDelivery = Promise.resolve();
    let spawnError: string | undefined;
    let timedOut = false;
    let forceKillTimer: NodeJS.Timeout | null = null;
    const timeoutMs = this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

    const receiveOutput = (chunk: unknown): void => {
      const text = typeof chunk === "string" ? chunk : Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      if (!text) {
        return;
      }
      output = appendCapturedOutput(output, text);
      if (!input.onOutput) {
        return;
      }
      const snapshot = output;
      outputDelivery = outputDelivery.then(async () => {
        try {
          await input.onOutput?.(snapshot);
        } catch {
          return;
        }
      });
    };

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", receiveOutput);
    child.stderr?.on("data", receiveOutput);

    const closeResult = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      let settled = false;
      const settle = (result: { exitCode: number | null; signal: NodeJS.Signals | null }): void => {
        if (settled) {
          return;
        }
        settled = true;
        resolve(result);
      };
      child.once("error", (error: Error) => {
        spawnError = error.message;
        settle({ exitCode: null, signal: null });
      });
      child.once("close", (exitCode: number | null, signal: NodeJS.Signals | null) => {
        settle({ exitCode, signal });
      });
    });

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      this.signalProcessTree(child, "SIGTERM");
      forceKillTimer = setTimeout(() => {
        this.signalProcessTree(child, "SIGKILL");
      }, 2_000);
    }, timeoutMs);

    const result = await closeResult;
    clearTimeout(timeoutTimer);
    if (forceKillTimer) {
      clearTimeout(forceKillTimer);
    }
    await outputDelivery;
    if (this.activeChild === child) {
      this.activeChild = null;
    }

    if (this.cancellationRequested) {
      return {
        status: "cancelled",
        output,
        ...result
      };
    }
    if (timedOut) {
      return {
        status: "timed_out",
        output,
        ...result
      };
    }
    if (spawnError) {
      return {
        status: "failed",
        output,
        ...result,
        error: spawnError
      };
    }
    return {
      status: result.exitCode === 0 ? "completed" : "failed",
      output,
      ...result
    };
  }

  private async acquireLock(): Promise<() => Promise<void>> {
    const lockPath = path.join(this.options.codexHome, ".nexus-codex-device-login.lock");
    return acquireLoginLock(lockPath, "codex_login_in_progress");
  }

  private async terminateChild(child: ChildProcess): Promise<void> {
    if (this.isExited(child)) {
      return;
    }

    this.signalProcessTree(child, "SIGTERM");
    await this.waitForClose(child, 2_000);
    if (this.isExited(child)) {
      return;
    }

    this.signalProcessTree(child, "SIGKILL");
    await this.waitForClose(child, 2_000);
  }

  private signalProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
    if (process.platform !== "win32" && child.pid) {
      try {
        process.kill(-child.pid, signal);
        return;
      } catch {
        try {
          child.kill(signal);
        } catch {
          return;
        }
      }
    }
    try {
      child.kill(signal);
    } catch {
      return;
    }
  }

  private isExited(child: ChildProcess): boolean {
    return child.exitCode !== null || child.signalCode !== null;
  }

  private async waitForClose(child: ChildProcess, timeoutMs: number): Promise<void> {
    if (this.isExited(child)) {
      return;
    }
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        child.removeListener("close", finish);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      child.once("close", finish);
    });
  }
}
