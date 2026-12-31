import { antigravityCliArgs } from "../config/paths.js";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  isMcpEnabled,
  readSharedMcpRegistry,
  sharedMcpRevision,
  type McpBackend,
} from "./shared-mcp.js";
import { NATIVE_MCP_LOGIN_BACKENDS, type NativeMcpLoginBackend } from "./mcp-presets.js";
import { safeChildEnvironment } from "../config/secret-resolver.mjs";

export type NativeMcpLoginMode = "host_browser" | "relay";
export type NativeMcpLoginState =
  | "running"
  | "awaiting_callback"
  | "completing"
  | "completed"
  | "failed";

export type NativeMcpLoginView = {
  id: string;
  connectionId: string;
  backend: NativeMcpLoginBackend;
  nativeName: string;
  mode: NativeMcpLoginMode;
  state: NativeMcpLoginState;
  startedAt: number;
  updatedAt: number;
  authorizationUrl?: string;
  exitCode?: number | null;
  error?: string;
};

export type NativeMcpServerStatus = {
  id: string;
  name: string;
  status: "connected" | "needs_authentication" | "failed" | "not_reported" | "unknown";
  reason?: "cli_catalog_empty" | "cli_server_not_listed";
};

type Workspace = import("./workspace-connectors.js").WorkspaceConnector[];
export type NativeMcpBackendStatus = {
  appsEnabled?: boolean;
  appsSetup?: "waiting" | "applying" | "failed" | "expired" | "idle";
  workspace?: Workspace;
  backend: McpBackend;
  statusScope: "native_cli" | "plugin_registration" | "unavailable";
  servers: NativeMcpServerStatus[];
  registered?: boolean;
  exitCode?: number | null;
};

export class NativeMcpLoginError extends Error {
  constructor(readonly code: string, readonly status = 409) {
    super(code);
  }
}

type RunnerSpec = {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  mode: NativeMcpLoginMode;
  backend: McpBackend;
};

export type NativeMcpLoginOptions = {
  nexusHome: string;
  userRoot: string;
  repoRoot: string;
  commandForBackend?: (backend: NativeMcpLoginBackend) => string;
  spawnProcess?: (spec: RunnerSpec) => ChildProcess;
  readAppsEnabled?: () => Promise<boolean | undefined>;
  appsBusy?: () => boolean;
  enableApps?: () => Promise<void>;
  listCodexApps?: () => Promise<Workspace>;
  antigravityCommand?: string;
  timeoutMs?: number;
};

const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
const STATUS_TIMEOUT_MS = 30 * 1000;
const MAX_RETAINED_JOBS = 64;
const MAX_OUTPUT_BUFFER = 64 * 1024;
const RELAY_BACKENDS = new Set<NativeMcpLoginBackend>(["codex", "claude"]);

// Minimal PTY bridge so `claude mcp login --no-browser` sees an interactive TTY
// and accepts the pasted loopback redirect URL without spawning a Host browser.
const PYTHON_PTY_BRIDGE = [
  "import os, pty, select, signal, subprocess, sys",
  "cmd = sys.argv[1:]",
  "master, slave = pty.openpty()",
  "proc = subprocess.Popen(cmd, stdin=slave, stdout=slave, stderr=slave, close_fds=True)",
  "os.close(slave)",
  "def _forward(sig, _frame):",
  "    try: proc.send_signal(sig)",
  "    except ProcessLookupError: pass",
  "signal.signal(signal.SIGTERM, _forward)",
  "signal.signal(signal.SIGINT, _forward)",
  "stdin_open = True",
  "try:",
  "    while True:",
  "        rfds = [master] + ([0] if stdin_open else [])",
  "        r, _, _ = select.select(rfds, [], [], 0.2)",
  "        if master in r:",
  "            try: data = os.read(master, 4096)",
  "            except OSError: break",
  "            if not data: break",
  "            os.write(1, data)",
  "        if 0 in r:",
  "            data = os.read(0, 4096)",
  "            if not data: stdin_open = False",
  "            else: os.write(master, data)",
  "        if proc.poll() is not None:",
  "            while True:",
  "                r2, _, _ = select.select([master], [], [], 0.05)",
  "                if not r2: break",
  "                try: data = os.read(master, 4096)",
  "                except OSError: break",
  "                if not data: break",
  "                os.write(1, data)",
  "            break",
  "finally:",
  "    try: os.close(master)",
  "    except OSError: pass",
  "sys.exit(proc.wait() or 0)",
].join("\n");

function defaultBackendCli(backend: NativeMcpLoginBackend): string {
  return backend;
}

function isLoginBackend(backend: McpBackend): backend is NativeMcpLoginBackend {
  return (NATIVE_MCP_LOGIN_BACKENDS as readonly string[]).includes(backend);
}

export function extractAuthorizationUrl(rawOutput: string): string | null {
  const cleaned = rawOutput.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
  const matches = cleaned.match(/https?:\/\/[^\s"'<>]+/g);
  if (!matches) return null;
  for (const candidate of matches) {
    const trimmed = candidate.replace(/[).,;]+$/, "");
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "https:") return parsed.toString();
      if (
        parsed.protocol === "http:" &&
        (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")
      ) {
        return parsed.toString();
      }
    } catch {
      continue;
    }
  }
  return null;
}

export function validateLoopbackCallbackUrl(rawUrl: string): string {
  if (typeof rawUrl !== "string") {
    throw new NativeMcpLoginError("invalid_callback_url", 400);
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 4096 || /[\r\n\0]/.test(trimmed)) {
    throw new NativeMcpLoginError("invalid_callback_url", 400);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new NativeMcpLoginError("invalid_callback_url", 400);
  }
  if (parsed.protocol !== "http:") {
    throw new NativeMcpLoginError("invalid_callback_url", 400);
  }
  const host = parsed.hostname;
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "[::1]") {
    throw new NativeMcpLoginError("invalid_callback_url", 400);
  }
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new NativeMcpLoginError("invalid_callback_url", 400);
  }
  return parsed.toString();
}

function isActiveState(state: NativeMcpLoginState): boolean {
  return state === "running" || state === "awaiting_callback" || state === "completing";
}

function publicJobView(job: NativeMcpLoginView): NativeMcpLoginView {
  const copy: NativeMcpLoginView = { ...job };
  if (copy.state !== "awaiting_callback") {
    delete copy.authorizationUrl;
  }
  return copy;
}

/**
 * Thin Host-side orchestrator around existing `scripts/mcp-native-command.ts`.
 * Never reads, persists, or logs native OAuth tokens or callback/auth URLs.
 * In `relay` mode (`codex` and `claude` only via official `--no-browser`), the
 * transient authorization URL is kept strictly in memory until the callback is
 * submitted once or the job ends.
 */
export class NativeMcpLoginService {
  private readonly jobs = new Map<string, NativeMcpLoginView>();
  private readonly processes = new Map<string, ChildProcess>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private closed = false;

  constructor(private readonly options: NativeMcpLoginOptions) {}

  private scriptPath(): string {
    const compiled = path.join(this.options.repoRoot, "dist", "scripts", "mcp-native-command.js");
    if (fs.existsSync(compiled)) return compiled;
    return path.join(this.options.repoRoot, "scripts", "mcp-native-command.ts");
  }

  private runnerSpec(
    backend: McpBackend,
    cliArgs: string[],
    mode: NativeMcpLoginMode = "host_browser",
  ): RunnerSpec {
    const cli =
      backend === "antigravity"
        ? (this.options.antigravityCommand ?? "agy")
        : (this.options.commandForBackend?.(backend) ?? defaultBackendCli(backend));
    const script = this.scriptPath();
    const useCompiled = script.endsWith(".js");
    const env = {
      ...safeChildEnvironment(process.env),
      NEXUS_HOME: this.options.nexusHome,
    };
    const nodeArgs = useCompiled
      ? [script, backend, cli, ...cliArgs]
      : ["--import", "tsx", script, backend, cli, ...cliArgs];
    if (mode === "relay" && backend === "claude") {
      return {
        command: "/usr/bin/python3",
        args: ["-u", "-c", PYTHON_PTY_BRIDGE, process.execPath, ...nodeArgs],
        env,
        mode,
        backend,
      };
    }
    return {
      command: process.execPath,
      args: nodeArgs,
      env,
      mode,
      backend,
    };
  }

  private pruneOldJobs(): void {
    if (this.jobs.size < MAX_RETAINED_JOBS) return;
    for (const [id, job] of this.jobs) {
      if (!isActiveState(job.state)) {
        this.jobs.delete(id);
        if (this.jobs.size < MAX_RETAINED_JOBS) return;
      }
    }
  }

  listLogins(): NativeMcpLoginView[] {
    return [...this.jobs.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map(publicJobView);
  }

  getLogin(id: string): NativeMcpLoginView {
    const job = this.jobs.get(id);
    if (!job) throw new NativeMcpLoginError("native_login_not_found", 404);
    return publicJobView(job);
  }

  startLogin(input: {
    connectionId: string;
    backend: McpBackend;
    expectedRevision: string;
    mode?: NativeMcpLoginMode;
  }): NativeMcpLoginView {
    if (this.closed) throw new NativeMcpLoginError("native_login_unavailable", 503);
    if (!isLoginBackend(input.backend)) {
      throw new NativeMcpLoginError("native_login_unsupported", 400);
    }
    const mode: NativeMcpLoginMode = input.mode ?? "host_browser";
    if (mode === "relay" && !RELAY_BACKENDS.has(input.backend)) {
      throw new NativeMcpLoginError("native_relay_unsupported", 400);
    }
    const registry = readSharedMcpRegistry(this.options.userRoot);
    const currentRevision = sharedMcpRevision(registry);
    if (currentRevision !== input.expectedRevision) {
      throw new NativeMcpLoginError("shared_context_revision_conflict", 409);
    }
    const connection = registry.connections[input.connectionId];
    if (!connection) throw new NativeMcpLoginError("shared_mcp_connection_not_found", 404);
    if (connection.target.kind !== "http" || connection.target.auth.kind !== "native") {
      throw new NativeMcpLoginError("shared_mcp_native_oauth_not_applicable", 409);
    }
    if (!isMcpEnabled(registry, connection, input.backend)) {
      throw new NativeMcpLoginError("shared_mcp_server_disabled", 409);
    }
    const nativeName = connection.bindings[input.backend]?.nativeName;
    if (!nativeName) throw new NativeMcpLoginError("shared_mcp_binding_not_found", 404);

    for (const existing of this.jobs.values()) {
      if (
        isActiveState(existing.state) &&
        existing.backend === input.backend &&
        existing.nativeName === nativeName
      ) {
        throw new NativeMcpLoginError("native_login_active", 409);
      }
    }

    this.pruneOldJobs();
    const id = randomUUID();
    const now = Date.now();
    const cliArgs =
      mode === "relay"
        ? ["mcp", "login", "--no-browser", nativeName]
        : ["mcp", input.backend === "opencode" ? "auth" : "login", nativeName];
    const job: NativeMcpLoginView = {
      id,
      connectionId: input.connectionId,
      backend: input.backend,
      nativeName,
      mode,
      state: "running",
      startedAt: now,
      updatedAt: now,
    };
    this.jobs.set(id, job);

    const spec = this.runnerSpec(input.backend, cliArgs, mode);
    const launch =
      this.options.spawnProcess ??
      ((s: RunnerSpec) =>
        spawn(s.command, s.args, {
          env: s.env,
          stdio:
            s.mode === "relay"
              ? ["pipe", "pipe", "pipe"]
              : ["ignore", "ignore", "ignore"],
        }));
    let child: ChildProcess;
    try {
      child = launch(spec);
    } catch {
      job.state = "failed";
      job.error = "native_login_spawn_failed";
      job.updatedAt = Date.now();
      return publicJobView(job);
    }
    this.processes.set(id, child);
    const timeoutMs = this.options.timeoutMs ?? LOGIN_TIMEOUT_MS;
    const timer = setTimeout(() => {
      if (!isActiveState(job.state)) return;
      delete job.authorizationUrl;
      job.state = "failed";
      job.error = "native_login_timeout";
      job.updatedAt = Date.now();
      try { child.kill("SIGTERM"); } catch {}
    }, timeoutMs);
    timer.unref();
    this.timers.set(id, timer);

    if (mode === "relay") {
      let buffer = "";
      const onChunk = (chunk: Buffer | string) => {
        if (job.state !== "running") return;
        if (buffer.length < MAX_OUTPUT_BUFFER) {
          buffer += chunk.toString("utf8");
        }
        const url = extractAuthorizationUrl(buffer);
        if (url) {
          buffer = "";
          job.authorizationUrl = url;
          job.state = "awaiting_callback";
          job.updatedAt = Date.now();
        }
      };
      child.stdout?.on("data", onChunk);
      child.stderr?.on("data", onChunk);
    }

    const finish = (code: number | null, error?: string) => {
      const existingTimer = this.timers.get(id);
      if (existingTimer) { clearTimeout(existingTimer); this.timers.delete(id); }
      this.processes.delete(id);
      delete job.authorizationUrl;
      if (!isActiveState(job.state)) return;
      job.exitCode = code;
      job.updatedAt = Date.now();
      if (code === 0 && !error) {
        job.state = "completed";
      } else {
        job.state = "failed";
        job.error = error ?? "native_login_failed";
      }
    };

    child.once("error", () => finish(null, "native_login_spawn_failed"));
    child.once("close", (code) => finish(code));

    return publicJobView(job);
  }

  submitCallback(id: string, callbackUrl: string): NativeMcpLoginView {
    const job = this.jobs.get(id);
    if (!job) throw new NativeMcpLoginError("native_login_not_found", 404);
    if (job.mode !== "relay") throw new NativeMcpLoginError("native_relay_not_applicable", 400);
    if (job.state !== "awaiting_callback") {
      throw new NativeMcpLoginError("native_callback_not_expected", 409);
    }
    const validated = validateLoopbackCallbackUrl(callbackUrl);
    const child = this.processes.get(id);
    if (!child || !child.stdin || child.stdin.destroyed) {
      delete job.authorizationUrl;
      job.state = "failed";
      job.error = "native_login_stdin_closed";
      job.updatedAt = Date.now();
      throw new NativeMcpLoginError("native_login_stdin_closed", 409);
    }
    delete job.authorizationUrl;
    job.state = "completing";
    job.updatedAt = Date.now();
    try {
      child.stdin.write(validated + "\n");
    } catch {
      job.state = "failed";
      job.error = "native_callback_write_failed";
      job.updatedAt = Date.now();
      try { child.kill("SIGTERM"); } catch {}
      throw new NativeMcpLoginError("native_callback_write_failed", 500);
    }
    return publicJobView(job);
  }

  cancelLogin(id: string): NativeMcpLoginView {
    const job = this.jobs.get(id);
    if (!job) throw new NativeMcpLoginError("native_login_not_found", 404);
    if (!isActiveState(job.state)) return publicJobView(job);
    const timer = this.timers.get(id);
    if (timer) { clearTimeout(timer); this.timers.delete(id); }
    const child = this.processes.get(id);
    this.processes.delete(id);
    delete job.authorizationUrl;
    job.state = "failed";
    job.error = "native_login_cancelled";
    job.updatedAt = Date.now();
    if (child) {
      try { child.kill("SIGTERM"); } catch {}
    }
    return publicJobView(job);
  }

  private settingUp = false;

  private appsSetup: NonNullable<NativeMcpBackendStatus["appsSetup"]> = "idle";
  private appsTimer?: ReturnType<typeof setTimeout>;
  private appsDeadline = 0;

  cancelAppsSetup() {
    if(this.appsSetup!=="waiting")throw new NativeMcpLoginError("refresh_required");
    clearTimeout(this.appsTimer);
    this.appsSetup="idle";
  }

  private waitForIdle() {
    this.appsSetup="waiting";
    this.appsTimer=setTimeout(()=>{
      if(this.closed || this.appsSetup!=="waiting")return;
      if(Date.now()>=this.appsDeadline){this.appsSetup="expired";return;}
      if(this.settingUp || this.options.appsBusy?.()){this.waitForIdle();return;}
      void this.applyWorkspace("codex",true,true).catch(()=>{ /* failure recorded for clients */ });
    },3000);
    this.appsTimer.unref();
    return {verified:false,queued:true} as const;
  }

  async setupWorkspace(backend: "codex" | "antigravity", defer=false) {
    return this.applyWorkspace(backend,defer,false);
  }

  private async applyWorkspace(backend:"codex"|"antigravity",defer:boolean,resume:boolean) {
    if(this.closed)throw new NativeMcpLoginError("setup_unavailable");
    if(backend==="codex" && this.appsSetup==="waiting" && !resume){
      if(defer)return {verified:false,queued:true} as const;
      throw new NativeMcpLoginError("setup_unavailable");
    }
    if (this.settingUp) throw new NativeMcpLoginError("setup_unavailable");
    this.settingUp = true;
    try {
      if (backend === "codex") {
        this.appsSetup="applying";
        const enabled=await this.options.readAppsEnabled?.();
        if(resume&&Date.now()>=this.appsDeadline)throw new NativeMcpLoginError("setup_expired");
        if(enabled===true && resume){this.appsSetup="idle";return {verified:true} as const;}
        if(this.closed || !this.options.enableApps || enabled!==false)
          throw new NativeMcpLoginError("refresh_required");
        if(defer && this.options.appsBusy?.()){
          if(!resume)this.appsDeadline=Date.now()+30*60_000;
          return this.waitForIdle();
        }
        await this.options.enableApps();
        if (await this.options.readAppsEnabled?.() !== true) throw new NativeMcpLoginError("apps_unconfirmed");
      } else {
        const gmail = async () => {
          const [status] = await this.checkStatus(["antigravity"]);
          if (!status?.workspace) throw new NativeMcpLoginError("inventory_unavailable");
          return status.workspace.find(row => row.service === "gmail");
        };
        if (await gmail()) throw new NativeMcpLoginError("refresh_required");
        await new Promise<void>((resolve,reject)=>{
          const child=spawn(this.options.antigravityCommand ?? "agy",
            antigravityCliArgs(this.options.nexusHome, ["plugin","install","gmail@antigravity-plugins-official"]),
            {cwd:this.options.nexusHome,env:safeChildEnvironment(process.env),stdio:"ignore",timeout:60000});
          child.once("error",reject);
          child.once("close",code=>code===0?resolve():reject(new NativeMcpLoginError("plugin_install_failed")));
        });
        if ((await gmail())?.state !== "enabled") throw new NativeMcpLoginError("plugin_unconfirmed");
      }
      if(backend==="codex")this.appsSetup="idle";
      return {verified:true} as const;
    } catch(error){
      if(backend==="codex")this.appsSetup=resume&&Date.now()>=this.appsDeadline?"expired":"failed";
      throw error;
    } finally { this.settingUp = false; }
  }

  async checkStatus(backends: readonly McpBackend[]): Promise<NativeMcpBackendStatus[]> {
    const setupAtStart=this.appsSetup;
    const enabled = backends.includes("codex") ? await this.options.readAppsEnabled?.().catch(()=>undefined) : undefined;
    const apps = enabled !== false && backends.includes("codex") ? this.options.listCodexApps?.().catch(() => undefined) : undefined;
    const results = await Promise.all(
      backends.map(async (backend): Promise<NativeMcpBackendStatus> => {
        const args = backend === "antigravity" ? ["plugin", "list"] : backend === "opencode" ? ["mcp", "list", "--standalone"] : ["mcp", "list"];
        const spec = this.runnerSpec(backend, args);
        return await new Promise<NativeMcpBackendStatus>((resolve) => {
          let stdout = "";
          let settled = false;
          const done = (value: NativeMcpBackendStatus) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(value);
          };
          let child: ChildProcess;
          try {
            child = spawn(spec.command, spec.args, { env: spec.env, stdio: ["ignore", "pipe", "ignore"] });
          } catch {
            done({ backend, statusScope: "unavailable", servers: [] });
            return;
          }
          const timer = setTimeout(() => {
            try { child.kill("SIGTERM"); } catch {}
            done({ backend, statusScope: "unavailable", servers: [] });
          }, STATUS_TIMEOUT_MS);
          timer.unref();
          child.stdout?.on("data", (chunk: Buffer) => {
            if (stdout.length < 128 * 1024) stdout += chunk.toString("utf8");
          });
          child.once("error", () => done({ backend, statusScope: "unavailable", servers: [] }));
          child.once("close", (code) => {
            try {
              const parsed = JSON.parse(stdout.trim()) as {
                workspace?: Workspace;
                registered?: boolean;
                servers?: NativeMcpServerStatus[];
                exitCode?: number | null;
              };
              done({
                backend,
                statusScope: backend === "antigravity" ? "plugin_registration" : "native_cli",
                ...(parsed.workspace ? { workspace: parsed.workspace } : {}),
                ...(typeof parsed.registered === "boolean" ? { registered: parsed.registered } : {}),
                servers: Array.isArray(parsed.servers) ? parsed.servers : [],
                exitCode: parsed.exitCode ?? code,
              });
            } catch {
              done({ backend, statusScope: "unavailable", servers: [], exitCode: code });
            }
          });
        });
      }),
    );
    const codex = results.find(row => row.backend === "codex");
    const workspace = await apps;
    if(codex){
      // Keep a pending snapshot pollable when activation finished during CLI probes.
      // A second app/list here would exceed the client's status timeout.
      codex.appsSetup=enabled===false&&this.appsSetup==="idle"&&setupAtStart!=="idle"
        ? setupAtStart : this.appsSetup;
      if(enabled!==undefined)codex.appsEnabled=enabled;
    }
    if (codex && workspace) codex.workspace = workspace;
    return results;
  }

  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.appsTimer);
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    for (const job of this.jobs.values()) {
      delete job.authorizationUrl;
    }
    for (const child of this.processes.values()) {
      try { child.kill("SIGTERM"); } catch {}
    }
    this.processes.clear();
  }
}
