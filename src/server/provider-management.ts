import { randomUUID } from "node:crypto";
import type { ProviderInstallation } from "./provider-cli.js";
import { supportedProviderVersion } from "./provider-cli.js";
import { formatCodexLoginOutput, type CodexDeviceLoginRunner } from "../backends/codex/device-login.js";
import type { ClaudeLoginRunner } from "../backends/claude/login.js";
import type { AntigravityClient } from "../backends/antigravity/client.js";
import type { BackendKind } from "../backends/port.js";
import { ProviderVersions, compareVersions, parseInstalledVersion } from "./provider-versions.js";
import { createHash } from "node:crypto";
import type { OpencodeProviderAuth, OpencodeLoginOption } from "../backends/opencode/provider-auth.js";
import { setTimeout as delay } from "node:timers/promises";
import type {ProviderPermissions,PermissionUpdate,PermissionView} from "./provider-permissions.js";

const ORDER = ["codex", "claude", "antigravity", "opencode"] as const;

function logUpdateFailure(backend: BackendKind, installed: string, latest: string, after: string | null, error: unknown): void {
  const e = (error ?? {}) as { code?: unknown; signal?: unknown; killed?: unknown; stdout?: unknown; stderr?: unknown };
  const tail = (value: unknown) => typeof value === "string" ? value.slice(-500) : undefined;
  console.warn(JSON.stringify({ tag: "nexus.provider_update_failed", backend, installed, latest, after,
    code: e.code, signal: e.signal, killed: e.killed, stdout: tail(e.stdout), stderr: tail(e.stderr) }));
}
type Operation = {
  id: string; backend: BackendKind; action: "login" | "update" | "install" | "enable";
  state: "running" | "completed" | "failed" | "cancelled" | "restart_required";
  authUrl: string | null; instructions: string | null; acceptsCode: boolean; error: string | null;
};
type LoginSelection = { integrationId: string; methodId: string };
type OwnedOperation = { owner: string; value: Operation; selection?: LoginSelection; cancel?: () => Promise<unknown>; submit?: (code:string) => Promise<void>; submitting?: boolean };
type ProviderState = {
  backend: BackendKind; configured: boolean; installation: ProviderInstallation["installation"]; version: string | null; latestVersion: string | null;
  installSupported: boolean; enableSupported: boolean; versionSupported: boolean; configurationBlocker: string | null;
  runtime: "running" | "idle" | "unknown"; auth: "credential_available" | "authenticated" | "required" | "unknown";
  account: string | null; loginSupported: boolean; updateSupported: boolean; busy: boolean;
  updateState: "unknown" | "up_to_date" | "available" | "updating" | "restart_required";
  maintenanceAction: Operation["action"] | null;
  hostRestarting: boolean;
};

export class ProviderManagementError extends Error {
  constructor(readonly code: string, readonly status: number) { super(code); }
}
export class ProviderManagement {
  private operations = new Map<string, OwnedOperation>();
  private active = new Map<BackendKind, string>();
  private restartPending = new Set<BackendKind>();
  private versions = new ProviderVersions();

  private changingPermissions=false;
  get hasActiveOperations(): boolean { return this.active.size > 0||this.changingPermissions; }

  private inspect(backend:BackendKind):Promise<ProviderInstallation>{
    return this.deps.inspect(backend);
  }
  private async installedVersion(backend:BackendKind):Promise<string|null>{return (await this.inspect(backend)).version;}
  private configuring():boolean{
    return this.changingPermissions||[...this.active.values()].some(id=>{
      const action=this.operations.get(id)?.value.action;
      return action==="install"||action==="enable";
    });
  }

  private latestVersion(backend: BackendKind, installed: string | null): Promise<string | null> {
    return this.deps.latestVersion?.(backend, installed) ?? this.versions.latest(backend, installed);
  }

  private operationFor(backend: BackendKind): Operation | undefined {
    const id = this.active.get(backend);
    return id ? this.operations.get(id)?.value : undefined;
  }

  private updateState(backend: BackendKind, installed: string | null, latest: string | null): ProviderState["updateState"] {
    if (this.operationFor(backend)?.action === "update") return "updating";
    if (this.restartPending.has(backend)) return "restart_required";
    const current = parseInstalledVersion(installed);
    if (!current || !latest) return "unknown";
    return compareVersions(latest, current) > 0 ? "available" : "up_to_date";
  }
  constructor(private readonly deps: {
    configured: () => BackendKind[];
    permissions?: ProviderPermissions;
    health: (backend: BackendKind) => { processStarted: boolean; busy?: boolean } | undefined;
    acquire: (backend: BackendKind) => (() => void) | null;
    isRestarting?: () => boolean;
    inspect: (backend: BackendKind) => Promise<ProviderInstallation>;
    canInstall?: (backend: BackendKind) => boolean;
    configurationBlocker?: (backend: BackendKind) => string | null;
    install?: (backend: BackendKind) => Promise<void>;
    enable?: (backend: BackendKind) => Promise<void>;
    latestVersion?: (backend: BackendKind, installed: string|null) => Promise<string|null>;
    codex: CodexDeviceLoginRunner; claude: ClaudeLoginRunner;
    antigravity: () => Pick<AntigravityClient, "startLogin" | "cancelLogin" | "getAuthStatus"> | undefined;
    afterCodexLogin: () => Promise<unknown>; afterClaudeLogin: () => void;
    opencode?: () => OpencodeProviderAuth | undefined;
    update: (backend: BackendKind, targetVersion?: string) => Promise<void>;
  }) {}

  async permissions(backend:BackendKind):Promise<PermissionView>{
    if(!this.deps.permissions)throw new ProviderManagementError("provider_permissions_unavailable",501);
    const view=await this.deps.permissions.read(backend);
    return {...view,restartRequired:view.restartRequired||this.restartPending.has(backend)};
  }

  async updatePermissions(backend:BackendKind,input:PermissionUpdate):Promise<PermissionView>{
    if(!this.deps.permissions)throw new ProviderManagementError("provider_permissions_unavailable",501);
    if(this.hasActiveOperations||this.deps.isRestarting?.())throw new ProviderManagementError("provider_maintenance_busy",409);
    const release=this.deps.acquire(backend);
    if(!release)throw new ProviderManagementError("provider_maintenance_busy",409);
    this.changingPermissions=true;
    try{
      const view=await this.deps.permissions.update(backend,input);
      if(view.restartRequired)this.restartPending.add(backend);
      return {...view,restartRequired:view.restartRequired||this.restartPending.has(backend)};
    }finally{this.changingPermissions=false;release();}
  }

  async status(): Promise<ProviderState[]> {
    const configured = this.deps.configured();
    return Promise.all(ORDER.map(async backend => {
      const enabled = configured.includes(backend);
      const health = enabled ? this.deps.health(backend) : undefined;
      const observed=await this.inspect(backend);
      const supported=observed.installation==="installed"&&supportedProviderVersion(backend,observed.version);
      const configurationBlocker=(!enabled||observed.installation==="missing")?(this.deps.configurationBlocker?.(backend)??null):null;
      const result: ProviderState = {
        backend, configured: enabled, installation:observed.installation,version:observed.version, latestVersion: null,
        installSupported:observed.installation==="missing"&&!configurationBlocker&&Boolean(this.deps.install&&this.deps.canInstall?.(backend)),
        enableSupported:!enabled&&supported&&!configurationBlocker&&Boolean(this.deps.enable),versionSupported:supported,configurationBlocker,
        runtime: health ? health.processStarted ? "running" : "idle" : "unknown",
        auth: "unknown", account: null, loginSupported: enabled&&supported&&(backend !== "opencode" || Boolean(this.deps.opencode?.())),
        updateSupported: enabled&&supported, busy: health?.busy === true,
        updateState: "unknown", maintenanceAction: this.operationFor(backend)?.action??null, hostRestarting: this.deps.isRestarting?.()??false
      };
      result.busy=this.active.has(backend)||this.configuring()||result.hostRestarting||health?.busy===true;
      result.updateState=this.updateState(backend,result.version,null);
      if(!enabled||!supported)return result;
      result.latestVersion = await this.latestVersion(backend,result.version);
      try {
        if (backend === "codex") {
          const identity = await this.deps.codex.getAccountIdentity?.();
          if (identity) { result.account = identity.value; result.auth = "credential_available"; }
        } else if (backend === "claude") {
          const account = await this.deps.claude.getAccountStatus();
          if (account) { result.auth = account.loggedIn ? "authenticated" : "required"; result.account = account.email; }
        } else if (backend === "antigravity") {
          result.auth = await this.deps.antigravity()?.getAuthStatus() ?? "unknown";
        }
      } catch { /* Auth status cannot be inferred from a failed probe. */ }
      result.maintenanceAction = this.operationFor(backend)?.action ?? null;
      result.hostRestarting = this.deps.isRestarting?.() ?? false;
      result.busy = this.active.has(backend) || this.configuring() || result.hostRestarting || this.deps.health(backend)?.busy === true;
      result.updateState = this.updateState(backend, result.version, result.latestVersion);
      return result;
    }));
  }

  /** Only use an identity that identifies the same account AND quota owner across hosts. */
  async usageAccountScope(backend: BackendKind): Promise<string|null> {
    try {
      let identity: string|null = null;
      if(backend==="codex") identity=await this.deps.codex.getUsageScopeIdentity?.()??null;
      if(backend==="claude"){
        const a=await this.deps.claude.getAccountStatus();
        if(a?.loggedIn&&a.email&&a.organizationId&&a.subscriptionType)identity=JSON.stringify([a.email.toLowerCase(),a.organizationId,a.subscriptionType]);
      }
      return identity?createHash("sha256").update(JSON.stringify([backend,identity])).digest("hex"):null;
    } catch { return null; }
  }

  async opencodeLoginOptions():Promise<OpencodeLoginOption[]>{
    const oauth=this.deps.opencode?.();
    if(!oauth||!this.deps.configured().includes("opencode"))throw new ProviderManagementError("opencode_login_not_supported",501);
    return oauth.list();
  }

  start(owner: string, backend: BackendKind, action: Operation["action"], selection?: LoginSelection, apiKey?: string): Operation {
    if(apiKey!==undefined&&(backend!=="opencode"||action!=="login"||!selection||selection.methodId!=="key"||!apiKey.trim()||apiKey.length>4096||/[\r\n\0]/.test(apiKey)))
      throw new ProviderManagementError("invalid_provider_operation",400);
    if(backend==="opencode"&&action==="login"&&selection?.methodId==="key"&&apiKey===undefined)
      throw new ProviderManagementError("opencode_api_key_required",400);
    const configure=action==="install"||action==="enable";
    if(!configure&&!this.deps.configured().includes(backend))throw new ProviderManagementError("provider_not_configured",409);
    if(configure){
      const blocker=this.deps.configurationBlocker?.(backend);
      if(blocker)throw new ProviderManagementError(blocker,409);
    }
    if(action==="install"&&(!this.deps.install||!this.deps.canInstall?.(backend)))throw new ProviderManagementError("provider_install_not_supported",409);
    if(action==="enable"&&!this.deps.enable)throw new ProviderManagementError("provider_enable_not_supported",409);
    if(this.configuring()||(configure&&this.active.size))throw new ProviderManagementError("provider_maintenance_busy",409);
    if (action === "login" && backend === "opencode") {
      if(!this.deps.opencode?.())throw new ProviderManagementError("opencode_login_not_supported",501);
      if(!selection)throw new ProviderManagementError("opencode_login_method_required",400);
    }
    if (this.restartPending.has(backend)) throw new ProviderManagementError("provider_restart_required", 409);
    if (this.active.has(backend) || this.deps.isRestarting?.() || (action === "login" && backend === "claude" && this.deps.claude.isActive())) throw new ProviderManagementError("provider_maintenance_busy", 409);
    const release = this.deps.acquire(backend);
    if (!release) throw new ProviderManagementError("provider_maintenance_busy", 409);
    // Keep recent terminal results so their initiating clients can still reconcile completion.
    for (const [id, op] of this.operations) {
      if (this.operations.size < 20) break;
      if (op.value.state !== "running") this.operations.delete(id);
    }
    const value: Operation = { id: randomUUID(), backend, action, state: "running", authUrl: null, instructions: null, acceptsCode: false, error: null };
    const op: OwnedOperation = { owner, value, ...(selection?{selection}:{}) };
    this.operations.set(value.id, op);
    this.active.set(backend, value.id);
    // The key is only passed to the running call, never stored in OwnedOperation.
    void this.run(op,apiKey).catch(error => {
      value.state = "failed";
      value.error = error instanceof ProviderManagementError ? error.code : "provider_operation_failed";
    }).finally(() => {
      value.authUrl = null; value.instructions = null; value.acceptsCode = false;
      this.active.delete(backend);
      release();
    });
    return { ...value };
  }

  private async run(op: OwnedOperation,apiKey?:string): Promise<void> {
    const v = op.value;
    if(v.action==="install"||v.action==="enable"){
      const observed=await this.inspect(v.backend);
      if(v.action==="install"){
        if(observed.installation!=="missing")throw new ProviderManagementError("provider_already_present",409);
        try{await this.deps.install!(v.backend);}
        catch{throw new ProviderManagementError("provider_install_failed",409);}
        const after=await this.inspect(v.backend);
        if(after.installation!=="installed"||!supportedProviderVersion(v.backend,after.version))throw new ProviderManagementError("provider_installation_unverified",409);
      }else{
        if(observed.installation!=="installed"||!supportedProviderVersion(v.backend,observed.version))throw new ProviderManagementError("provider_installation_unverified",409);
        if(this.deps.configured().includes(v.backend)){v.state="completed";return;}
        try{await this.deps.enable!(v.backend);}
        catch{throw new ProviderManagementError("provider_enable_failed",409);}
      }
      this.restartPending.add(v.backend);
      v.state="restart_required";
      return;
    }
    if (v.action === "update") {
      const installed = parseInstalledVersion(await this.installedVersion(v.backend));
      const latest = await this.latestVersion(v.backend,installed);
      if (!installed || !latest || !supportedProviderVersion(v.backend,installed)) throw new ProviderManagementError("provider_version_unknown",409);
      if (compareVersions(latest, installed) <= 0) { v.state="completed"; return; }
      let updateError = false;
      let failure: unknown;
      try { await this.deps.update(v.backend, v.backend === "opencode" ? latest : undefined); }
      catch (error) { updateError = true; failure = error; }
      const after = parseInstalledVersion(await this.installedVersion(v.backend));
      // Operations are in memory only; keep the reason across the following restart.
      if (updateError || !after || after === installed || compareVersions(after,latest)<0) logUpdateFailure(v.backend, installed, latest, after, failure);
      // The updater may have changed the installation before failing. Preserve the
      // restart requirement even in that case, until a fresh daemon is started.
      if (after && after !== installed) {
        this.restartPending.add(v.backend);
        v.state = "restart_required";
        if (updateError || compareVersions(after,latest)<0) v.error = "provider_update_incomplete";
        return;
      }
      if (!after) {
        this.restartPending.add(v.backend);
        v.state = "restart_required";
        v.error = "provider_updated_version_unverified";
        return;
      }
      throw new ProviderManagementError(updateError ? "provider_update_failed" : "provider_version_unchanged",409);
    }
    if (v.backend === "codex") {
      op.cancel = async () => this.deps.codex.stop?.();
      const result = await this.deps.codex.run({ onOutput: output => {
        if (v.state !== "running") return;
        const progress = formatCodexLoginOutput(output);
        const url = progress.match(/https:\/\/auth\.openai\.com\/[^\s<>"']+/)?.[0];
        if (url) { v.authUrl = url; v.instructions = progress; }
      } });
      if (result.status === "completed") {
        try { await this.deps.afterCodexLogin(); v.state = "completed"; }
        catch { this.restartPending.add(v.backend); v.state = "restart_required"; }
      } else v.state = result.status === "cancelled" ? "cancelled" : "failed";
      return;
    }
    if (v.backend === "claude") {
      op.cancel = () => this.deps.claude.stop();
      const result = await this.deps.claude.run({ onAuthUrl: url => {
        if (url.startsWith("https://")) { v.authUrl = url; v.acceptsCode = true; }
      } });
      if (result.status === "completed") { this.deps.afterClaudeLogin(); v.state = "completed"; }
      else v.state = result.status === "cancelled" ? "cancelled" : "failed";
      return;
    }
    if(v.backend==="opencode"){
      const oauth=this.deps.opencode?.(), selection=op.selection;
      if(!oauth||!selection)throw new Error("opencode_login_unavailable");
      if(apiKey!==undefined){
        try{await oauth.connectKey(selection,apiKey);}
        catch{throw new ProviderManagementError("opencode_key_connection_failed",400);}
        v.state="completed";
        return;
      }
      const attempt=await oauth.start(selection);
      const abort=new AbortController();
      const {integrationId}=selection, attemptId=attempt.attemptID;
      const expires=attempt.time.expires;
      v.authUrl=attempt.url;v.instructions=attempt.instructions;v.acceptsCode=attempt.mode==="code"||attempt.paste===true;
      op.submit=code=>oauth.submit(integrationId,attemptId,code);
      op.cancel=async()=>{
        await oauth.cancel(integrationId,attemptId);
        v.state="cancelled";abort.abort();
      };
      try{
        while(v.state==="running"){
          const state=await oauth.status(integrationId,attemptId);
          if(v.state!=="running")break;
          if(state!=="pending"){v.state=state==="complete"?"completed":"failed";if(state!=="complete")v.error=state==="expired"?"opencode_login_expired":"opencode_login_failed";break;}
          if(Date.now()>=expires){await oauth.cancel(integrationId,attemptId).catch(()=>undefined);v.state="failed";v.error="opencode_login_expired";break;}
          await delay(1500,undefined,{signal:abort.signal}).catch(()=>undefined);
        }
      }catch(error){if(v.state==="running"){await oauth.cancel(integrationId,attemptId).catch(()=>undefined);throw error;}}
      return;
    }
    const login = this.deps.antigravity();
    if (!login) throw new Error("provider_unavailable");
    const started = login.startLogin();
    if (started.status !== "started") throw new Error("provider_maintenance_busy");
    v.instructions = "Complete authentication in the browser on the Nexus host.";
    op.cancel = async () => login.cancelLogin();
    const result = await started.completion;
    v.state = result === "completed" ? "completed" : result === "cancelled" ? "cancelled" : "failed";
  }
  list(owner: string): Array<Pick<Operation,"id"|"backend"|"action"|"state">> {
    return [...this.operations.values()].filter(op=>op.owner===owner).map(({value:v})=>({id:v.id,backend:v.backend,action:v.action,state:v.state}));
  }
  get(owner: string, id: string): Operation {
    const op = this.operations.get(id);
    if (!op || op.owner !== owner) throw new ProviderManagementError("provider_operation_not_found", 404);
    return { ...op.value };
  }
  async submit(owner: string, id: string, code: string): Promise<Operation> {
    const value = this.get(owner, id);
    const owned=this.operations.get(id)!;
    if(value.state!=="running"||!value.acceptsCode||owned.submitting)throw new ProviderManagementError("provider_code_not_expected",409);
    if(value.backend==="opencode"&&owned.submit){
      owned.submitting=true;
      try{await owned.submit(code);owned.value.acceptsCode=false;}
      catch{throw new ProviderManagementError("provider_code_rejected",400);}
      finally{owned.submitting=false;}
      return this.get(owner,id);
    }
    if (value.backend !== "claude") throw new ProviderManagementError("provider_code_not_expected", 409);
    try {
      const result = this.deps.claude.submitCode(code);
      const op = this.operations.get(id)!;
      op.value.acceptsCode = false;
      void result.catch(() => undefined);
    } catch { throw new ProviderManagementError("provider_code_rejected", 400); }
    return this.get(owner, id);
  }
  async cancel(owner: string, id: string): Promise<Operation> {
    const value = this.get(owner, id);
    const op = this.operations.get(id)!;
    if (value.state !== "running" || !op.cancel || op.submitting) throw new ProviderManagementError("provider_cancel_not_available", 409);
    await op.cancel();
    return this.get(owner, id);
  }
}
