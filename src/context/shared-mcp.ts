import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { parse as parseJsonc, modify, applyEdits, type ParseError } from "jsonc-parser";
import { z } from "zod";
import { resolveOpencodeConfigPath } from "../config/paths.js";
import { assertSyncPathWithinRoot } from "./sync-tree.js";
import { RUNTIME_SECRET_KEYS, BITWARDEN_BOOTSTRAP_KEYS } from "../config/secret-resolver.mjs";
import { BACKEND_KINDS } from "../backends/contract.js";
import { MCP_GATEWAY_TOKEN_ENV, mcpGatewayBackendToken, mcpGatewayUpstreamUrl, readMcpGatewayConfig } from "./mcp-gateway-config.js";

export const MCP_BACKENDS = BACKEND_KINDS;
export type McpBackend = typeof MCP_BACKENDS[number];
const nativeBackends = ["codex", "claude", "opencode"] as const;
type NativeBackend = typeof nativeBackends[number];
export type McpHomes = Record<NativeBackend, string>;
type JsonObject = Record<string, unknown>;
const reservedSecretNames = new Set([...RUNTIME_SECRET_KEYS, ...BITWARDEN_BOOTSTRAP_KEYS, MCP_GATEWAY_TOKEN_ENV]);
const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).refine(name => !reservedSecretNames.has(name));
const nameSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/).refine(n => n !== "constructor" && n !== "prototype");
const labelSchema = z.string().trim().min(1).max(100).regex(/^[^\u0000-\u001f\u007f]+$/u);
const urlSchema = z.string().url().refine(value => {
  const u = new URL(value);
  return !u.username && !u.password && !u.hash &&
    (u.protocol === "https:" || (u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)));
}, "Use HTTPS or a loopback HTTP endpoint without embedded credentials.");
const oauthScopeSchema = z.string().trim().min(1).max(256).regex(/^[^\s\u0000-\u001f\u007f]+$/);
const httpAuthSchema = z.discriminatedUnion("kind", [
  z.object({kind:z.literal("native")}).strict(),
  z.object({kind:z.literal("bearer"),secretEnv:envName}).strict(),
  z.object({
    kind:z.literal("oauth"),
    clientId:z.string().trim().min(1).max(2048).optional(),
    clientSecretEnv:envName.optional(),
    scopes:z.array(oauthScopeSchema).max(32).optional(),
  }).strict(),
]);
const targetSchema = z.discriminatedUnion("kind", [
  z.object({kind:z.literal("http"),url:urlSchema,auth:httpAuthSchema}).strict(),
  z.object({kind:z.literal("stdio"),command:z.string().min(1),args:z.array(z.string()).optional(),envVars:z.array(envName).optional()}).strict(),
]);
const bindingSchema = z.object({nativeName:nameSchema,enabled:z.boolean()}).strict();
const bindingsSchema = z.object({codex:bindingSchema.optional(),claude:bindingSchema.optional(),antigravity:bindingSchema.optional(),opencode:bindingSchema.optional()}).strict();
const connectionIdSchema = z.string().regex(/^mcp_[a-f0-9]{32}$/);
const connectionSchema = z.object({serviceId:nameSchema,label:labelSchema,enabled:z.boolean(),target:targetSchema,bindings:bindingsSchema}).strict();
const backendGateSchema = z.object({codex:z.boolean(),claude:z.boolean(),antigravity:z.boolean(),opencode:z.boolean()}).strict();
const registrySchema = z.object({
  services:z.record(nameSchema,z.object({label:labelSchema}).strict()),
  connections:z.record(connectionIdSchema,connectionSchema),
  backendMcpEnabled:backendGateSchema,
}).strict().superRefine((value, ctx) => {
  const names = new Set<string>();
  for (const [id, connection] of Object.entries(value.connections)) {
    if (!Object.hasOwn(value.services,connection.serviceId)) ctx.addIssue({code:z.ZodIssueCode.custom,path:["connections",id,"serviceId"],message:"Unknown service"});
    if (connection.target.kind==="http"&&connection.target.auth.kind==="native"&&Object.values(connection.bindings).filter(Boolean).length!==1)
      ctx.addIssue({code:z.ZodIssueCode.custom,path:["connections",id,"bindings"],message:"Native authorization belongs to exactly one backend"});
    for (const backend of MCP_BACKENDS) {
      const binding = connection.bindings[backend];
      if (!binding) continue;
      const key = backend + ":" + binding.nativeName;
      if (names.has(key)) ctx.addIssue({code:z.ZodIssueCode.custom,path:["connections",id,"bindings",backend],message:"Duplicate native binding name"});
      names.add(key);
    }
  }
});
export type McpTarget = z.infer<typeof targetSchema>;
export type McpConnection = z.infer<typeof connectionSchema>;
export type SharedMcpRegistry = z.infer<typeof registrySchema>;

export function emptySharedMcpRegistry(): SharedMcpRegistry {
  return {services:{},connections:{},backendMcpEnabled:{codex:true,claude:true,antigravity:true,opencode:true}};
}
export function newMcpConnectionId(): string {
  return "mcp_" + randomUUID().replaceAll("-","");
}

/** Only the installation migration reads the former flat file. Each old
 * entry becomes a separate, unverified connection; no account is inferred. */
const legacyOptions = {enabled:z.boolean().optional(),backends:z.array(z.enum(MCP_BACKENDS)).min(1).refine(xs=>new Set(xs).size===xs.length).optional()};
const legacyRegistrySchema = z.object({servers:z.record(nameSchema,z.union([
  z.object({...legacyOptions,url:urlSchema,bearerTokenEnv:envName.optional()}).strict(),
  z.object({...legacyOptions,command:z.string().min(1),args:z.array(z.string()).optional(),envVars:z.array(envName).optional()}).strict(),
]))}).strict();
export function migrateLegacyMcpRegistry(value: unknown): SharedMcpRegistry {
  const legacy = legacyRegistrySchema.safeParse(value);
  if (!legacy.success) throw new Error("Invalid legacy shared MCP registry");
  const registry = emptySharedMcpRegistry();
  for (const [name, server] of Object.entries(legacy.data.servers)) {
    registry.services[name] = {label:name};
    const target:McpTarget="url" in server
      ? {kind:"http",url:server.url,auth:server.bearerTokenEnv?{kind:"bearer",secretEnv:server.bearerTokenEnv}:{kind:"native"}}
      : {kind:"stdio",command:server.command,args:server.args,envVars:server.envVars};
    const backends=server.backends??MCP_BACKENDS;
    // A legacy native OAuth descriptor did not imply a shared grant. Split it
    // by backend, preserving the exact native server name and visibility.
    const independent=target.kind==="http"&&target.auth.kind==="native";
    for(const scope of independent?backends.map(backend=>[backend]):[backends]){
      const id="mcp_"+createHash("sha256").update("legacy-mcp:"+name+(independent?":"+scope[0]:"")).digest("hex").slice(0,32);
      registry.connections[id]={
        serviceId:name,label:independent&&backends.length>1?name+" · "+scope[0]:name,enabled:server.enabled!==false,target,
        bindings:Object.fromEntries(scope.map(backend=>[backend,{nativeName:name,enabled:true}])),
      };
    }
  }
  return validateRegistry(registry);
}
const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
const manifestServers = z.record(nameSchema, sha256Schema);
const manifestSchema = z.object({
  file: z.string(),
  servers: manifestServers,
  pending: z.object({
    before: sha256Schema.nullable(),
    after: sha256Schema,
    servers: manifestServers,
  }).strict().optional(),
}).strict();
type Manifest = z.infer<typeof manifestSchema>;

export function sharedMcpRegistryPath(userRoot: string): string {
  return path.join(userRoot, "config", "mcp.json");
}

function readText(file: string): string | undefined {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile()) throw new Error(`MCP configuration is not a regular file: ${file}`);
  return fs.readFileSync(file, "utf8");
}
function json(text: string, label: string): JsonObject {
  const errors: ParseError[] = [];
  const parsed: unknown = parseJsonc(text, errors, { allowTrailingComma: true, disallowComments: false });
  if (errors.length || !parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`Invalid JSON configuration: ${label}`);
  return parsed as JsonObject;
}
function object(value: unknown, label: string): JsonObject {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Invalid MCP object: ${label}`);
  return value as JsonObject;
}
function validateRegistry(value: unknown): SharedMcpRegistry {
  const result = registrySchema.safeParse(value);
  if (!result.success) throw new Error("Invalid shared MCP registry (check server names, transport, URL, and auth environment references)");
  return result.data;
}
function decodeRegistry(text: string | undefined): SharedMcpRegistry {
  if (text === undefined) return emptySharedMcpRegistry();
  const value = json(text,"shared MCP registry");
  return Object.hasOwn(value,"servers") ? migrateLegacyMcpRegistry(value) : validateRegistry(value);
}
export function readSharedMcpRegistry(userRoot: string): SharedMcpRegistry {
  const file = sharedMcpRegistryPath(userRoot);
  if (!fs.existsSync(userRoot)) return emptySharedMcpRegistry();
  assertSyncPathWithinRoot(userRoot, file);
  return decodeRegistry(readText(file));
}
function migrateRegistryOnPublication(userRoot:string):SharedMcpRegistry {
  const registry = readSharedMcpRegistry(userRoot);
  const file = sharedMcpRegistryPath(userRoot);
  const before = readText(file);
  if (before !== undefined && Object.hasOwn(json(before,"shared MCP registry"),"servers")) {
    writeSharedMcpRegistry(userRoot,registry,sharedMcpRevision(registry));
  }
  return registry;
}

export function writeAtomic(file: string, before: string | undefined, after: string): boolean {
  if (before === after) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (readText(file) !== before) throw new Error(`MCP configuration changed during publication: ${file}`);
  const tmp = `${file}.tmp-${randomUUID()}`;
  try {
    fs.writeFileSync(tmp, after, { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, { force: true }); }
  return true;
}
export function sharedMcpRevision(registry: SharedMcpRegistry): string {
  return createHash("sha256").update(JSON.stringify(registry)).digest("hex");
}

/** Removal is a local definition change, never an upstream revocation. */
export function removeDisabledMcpConnection(userRoot:string,id:string,expectedRevision:string):void{
  const registry=readSharedMcpRegistry(userRoot);
  const currentRevision=sharedMcpRevision(registry);
  if(currentRevision!==expectedRevision)throw new SharedMcpWriteError("shared_context_revision_conflict",currentRevision);
  const connection=registry.connections[id];
  if(!connection||connection.enabled)throw new Error("mcp_disable_required");
  delete registry.connections[id];
  if(!Object.values(registry.connections).some(item=>item.serviceId===connection.serviceId))delete registry.services[connection.serviceId];
  writeSharedMcpRegistry(userRoot,registry,expectedRevision);
}

export class SharedMcpWriteError extends Error {
  constructor(readonly code: "shared_mcp_registry_busy" | "shared_context_revision_conflict", readonly currentRevision?: string) {
    super(code);
  }
}

/** Serialize source writes from CLI and Mobile. A crash leaves a fail-closed
 * lock rather than allowing a stale writer to overwrite a newer registry.
 * Publication is a separate operation and must still be checked. */
export function writeSharedMcpRegistry(userRoot: string, value: SharedMcpRegistry, expectedRevision?: string): void {
  const valid = validateRegistry(value);
  fs.mkdirSync(userRoot, { recursive: true });
  const file = sharedMcpRegistryPath(userRoot);
  const lock = file + ".lock";
  assertSyncPathWithinRoot(userRoot, file);
  assertSyncPathWithinRoot(userRoot, lock);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let fd: number;
  try { fd = fs.openSync(lock, "wx", 0o600); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new SharedMcpWriteError("shared_mcp_registry_busy");
    throw error;
  }
  try {
    fs.writeFileSync(fd, String(process.pid) + "\n");
    const before = readText(file);
    const currentRevision = sharedMcpRevision(decodeRegistry(before));
    if (expectedRevision !== undefined && expectedRevision !== currentRevision)
      throw new SharedMcpWriteError("shared_context_revision_conflict", currentRevision);
    if (before !== undefined && Object.hasOwn(json(before,"shared MCP registry"),"servers")) {
      const recovery = file + ".legacy-recovery";
      assertSyncPathWithinRoot(userRoot,recovery);
      const existing = readText(recovery);
      if (existing !== undefined && existing !== before) throw new Error("Existing MCP migration recovery differs; reconcile before migration");
      if (existing === undefined) writeAtomic(recovery,undefined,before);
    }
    writeAtomic(file, before, JSON.stringify(valid, null, 2) + "\n");
  } finally {
    fs.closeSync(fd);
    fs.unlinkSync(lock);
  }
}

export function mcpBackendEnabled(registry: SharedMcpRegistry, backend: McpBackend): boolean {
  return registry.backendMcpEnabled[backend];
}
export function isMcpEnabled(registry: SharedMcpRegistry, connection: McpConnection, backend: McpBackend): boolean {
  return mcpBackendEnabled(registry,backend) && connection.enabled && connection.bindings[backend]?.enabled === true;
}
export function setMcpBindingEnabled(connection: McpConnection, backend:McpBackend,enabled:boolean): McpConnection {
  const binding=connection.bindings[backend];
  if(!binding) throw new Error("MCP binding is outside the registered backend scope");
  return {...connection,bindings:{...connection.bindings,[backend]:{...binding,enabled}}};
}

export function shareMcpWithAllBackends(registry: SharedMcpRegistry): string[] {
  const updates = new Map<string, McpConnection>();
  const occupied = new Set(Object.values(registry.connections).flatMap(connection =>
    Object.entries(connection.bindings).flatMap(([backend, binding]) =>
      binding ? [`${backend}:${binding.nativeName}`] : [])));
  const workspaceService = /^(?:google[-_]?(?:workspace|gmail|drive|calendar|docs|sheets|slides|chat|tasks|keep|people)|gmail|gdrive|gcal)(?:[-_]|$)/i;
  const workspaceHost = /^(?:gmail|drive|calendar|docs|sheets|slides|chat|tasks|keep|people)(?:mcp|-mcp|-json)?\.googleapis\.com\.?$/;
  for (const [id, connection] of Object.entries(registry.connections)) {
    const { target, bindings } = connection;
    if (!connection.enabled || workspaceService.test(connection.serviceId) ||
        Object.values(bindings).some(binding => binding && workspaceService.test(binding.nativeName))) continue;
    if (target.kind === "http") {
      if (target.auth.kind === "native") continue;
      const url = new URL(target.url);
      if (workspaceHost.test(url.hostname)) continue;
    }
    const existing = Object.values(bindings).find(binding => binding?.enabled);
    if (!existing) continue;
    const missing = MCP_BACKENDS.filter(backend => !bindings[backend]);
    if (!missing.length) continue;
    for (const backend of missing) {
      const key = `${backend}:${existing.nativeName}`;
      if (occupied.has(key)) {
        throw new Error(`Cannot share MCP service ${connection.serviceId}: ${existing.nativeName} is already registered for ${backend}`);
      }
      occupied.add(key);
    }
    updates.set(id, {
      ...connection,
      bindings: {
        ...bindings,
        ...Object.fromEntries(missing.map(backend => [backend, { nativeName: existing.nativeName, enabled: true }])),
      },
    });
  }
  for (const [id, connection] of updates) registry.connections[id] = connection;
  return [...updates.keys()];
}

function projectServer(target: McpTarget, backend: McpBackend, id:string, nexusHome?:string): JsonObject | undefined {
  const variable = (name: string) => backend === "opencode" ? `{env:${name}}` : "${" + name + "}";
  const promptedVariables = (names: string[]) => names.map(name => ({ name, title: name }));
  if (target.kind === "http") {
    if (target.auth.kind === "bearer" && backend === "antigravity" && nexusHome) {
      const gateway = readMcpGatewayConfig(nexusHome);
      // Installation publishes Context before the new daemon provisions the gateway.
      if (!gateway) return undefined;
      return {
        serverUrl: mcpGatewayUpstreamUrl(gateway.port, id),
        headers: { Authorization: "Bearer " + mcpGatewayBackendToken(gateway, backend) },
      };
    }
    if (target.auth.kind === "oauth") {
      const gw = nexusHome ? readMcpGatewayConfig(nexusHome) : undefined;
      const gatewayUrl = mcpGatewayUpstreamUrl(gw?.port ?? 18889, id);
      const tokenVar = MCP_GATEWAY_TOKEN_ENV;
      switch (backend) {
        case "codex": return { url: gatewayUrl, bearer_token_env_var: tokenVar };
        case "claude": return { type: "http", url: gatewayUrl, headers: { Authorization: "Bearer " + variable(tokenVar) } };
        case "opencode": return { type: "remote", url: gatewayUrl, headers: { Authorization: "Bearer " + variable(tokenVar) }, oauth: false };
        case "antigravity":
          // Antigravity plugin configs cannot consume arbitrary process env vars.
          // Pass only the dedicated loopback-scoped Gateway token (never upstream OAuth secrets).
          return gw ? {
            serverUrl: gatewayUrl,
            headers: { Authorization: "Bearer " + mcpGatewayBackendToken(gw, backend) },
          } : undefined;
      }
    }
    const token = target.auth.kind === "bearer" ? target.auth.secretEnv : undefined;
    const headers = token ? { Authorization: "Bearer " + variable(token) } : undefined;
    switch (backend) {
      case "codex": return { url: target.url, ...(token ? { bearer_token_env_var: token } : {}) };
      case "claude": return { type: "http", url: target.url, ...(headers ? { headers } : {}) };
      case "opencode": return { type: "remote", url: target.url, ...(headers ? { headers, oauth: false } : {}) };
      case "antigravity": return { serverUrl: target.url, ...(headers && token ? { headers, variables: promptedVariables([token]) } : {}) };
    }
  }
  const args = target.args ?? [];
  const names = target.envVars ?? [];
  const env = Object.fromEntries(names.map(name => [name, variable(name)]));
  switch (backend) {
    case "codex": return { command: target.command, args, ...(names.length ? { env_vars: names } : {}) };
    case "claude": return { type: "stdio", command: target.command, args, ...(names.length ? { env } : {}) };
    case "opencode": return { type: "local", command: [target.command, ...args], ...(names.length ? { environment: env } : {}) };
    case "antigravity": return { command: target.command, args, ...(names.length ? { env, variables: promptedVariables(names) } : {}) };
  }
}

export function projectSharedMcp(registry: SharedMcpRegistry, backend: McpBackend,nexusHome?:string): Record<string, JsonObject> {
  return Object.fromEntries(Object.entries(registry.connections).filter(([,connection]) => isMcpEnabled(registry,connection,backend))
    .flatMap(([id,connection]) => {
      const server = projectServer(connection.target,backend,id,nexusHome);
      return server ? [[connection.bindings[backend]!.nativeName,server] as const] : [];
    })
    .sort(([a],[b])=>a.localeCompare(b)));
}

function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, ordered(v)]));
  return value;
}
function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(ordered(value))).digest("hex");
}

const BEGIN = "# BEGIN NEXUS MANAGED MCP";
const END = "# END NEXUS MANAGED MCP";
function toml(text: string): JsonObject {
  try { return parseToml(text) as JsonObject; }
  catch { throw new Error("Invalid Codex TOML configuration"); }
}
function splitToml(text: string): { base: string; block: boolean } {
  const lines = text.split("\n");
  const begins = lines.flatMap((line, i) => line.trimEnd() === BEGIN ? [i] : []);
  const ends = lines.flatMap((line, i) => line.trimEnd() === END ? [i] : []);
  if (!begins.length && !ends.length) return { base: text, block: false };
  if (begins.length !== 1 || ends.length !== 1 || begins[0]! >= ends[0]!) throw new Error("Invalid Codex managed MCP block");
  return { base: [...lines.slice(0, begins[0]), ...lines.slice(ends[0]! + 1)].join("\n"), block: true };
}

export function nativeConfig(backend: NativeBackend, home: string) {
  const file = backend === "codex" ? path.join(home, "config.toml")
    : backend === "claude" ? path.join(home, ".claude.json") : resolveOpencodeConfigPath(home);
  const manifest = path.join(home, ".nexus-mcp-ownership.json");
  const keys = backend === "claude" ? ["mcpServers"] : ["mcp", "servers"];
  return { file, manifest, keys };
}
export function nativeServers(backend: NativeBackend, text: string | undefined, keys: string[]): JsonObject {
  if (text === undefined) return {};
  if (backend === "codex") return object(toml(text).mcp_servers, "Codex mcp_servers");
  let current = json(text, backend);
  for (const key of keys) current = object(current[key], `${backend} ${key}`);
  return current;
}
export function codexAppsConfig(text: string | undefined): JsonObject {
  if (text === undefined) return {};
  return object(toml(text).apps, "Codex apps");
}
export function codexFeaturesConfig(text: string | undefined): JsonObject {
  if (text === undefined) return {};
  return object(toml(text).features, "Codex features");
}
export function loadManifest(file: string, configFile: string): Manifest {
  const content = readText(file);
  if (content === undefined) return { file: path.basename(configFile), servers: {} };
  const result = manifestSchema.safeParse(json(content, "MCP ownership manifest"));
  if (!result.success || result.data.file !== path.basename(configFile)) throw new Error("Invalid MCP ownership manifest or native configuration path changed");
  const { pending, ...manifest } = result.data;
  if (!pending) return manifest;
  const current = configFingerprint(readText(configFile));
  if (current === pending.after) return { ...manifest, servers: pending.servers };
  if (current === pending.before) return manifest;
  throw new Error("Native MCP configuration changed during an interrupted publication");
}
function configFingerprint(text: string | undefined): string | null {
  return text === undefined ? null : createHash("sha256").update(text).digest("hex");
}
function planNative(backend: NativeBackend, home: string, desired: Record<string, JsonObject>) {
  const config = nativeConfig(backend, home);
  if (!Object.keys(desired).length && !fs.lstatSync(config.manifest, { throwIfNoEntry: false })) return undefined;
  if (fs.existsSync(home)) {
    assertSyncPathWithinRoot(home, config.file);
    assertSyncPathWithinRoot(home, config.manifest);
  }
  const before = readText(config.file);
  const manifestBefore = readText(config.manifest);
  const previous = loadManifest(config.manifest, config.file);
  const current = nativeServers(backend, before, config.keys);
  for (const [name, hash] of Object.entries(previous.servers)) {
    if (Object.hasOwn(current, name) && digest(current[name]) !== hash) throw new Error(`${backend} managed MCP entry changed outside Nexus: ${name}`);
  }
  for (const name of Object.keys(desired)) {
    if (Object.hasOwn(current, name) && !Object.hasOwn(previous.servers, name)) throw new Error(`${backend} MCP name conflicts with an unmanaged server: ${name}`);
  }
  const previousNames = Object.keys(previous.servers);
  const currentOwned = Object.fromEntries(previousNames.filter(n => Object.hasOwn(current, n)).map(n => [n, current[n]]));
  const nextManifest: Manifest = { file: path.basename(config.file), servers: Object.fromEntries(Object.entries(desired).map(([n, v]) => [n, digest(v)])) };
  let after = before ?? (backend === "codex" ? "" : "{}\n");
  if (!isDeepStrictEqual(ordered(currentOwned), ordered(desired))) {
    if (backend === "codex") {
      const { base, block } = splitToml(after);
      const remaining = nativeServers("codex", base, []);
      if (previousNames.some(n => Object.hasOwn(remaining, n))) throw new Error("Codex managed MCP block was moved or reformatted; restore the block before changing the registry");
      if (block && Object.keys(current).some(n => !Object.hasOwn(remaining, n) && !Object.hasOwn(previous.servers, n))) throw new Error("Codex managed MCP block contains an unmanaged entry");
      after = base;
      if (Object.keys(desired).length) {
        if (after && !after.endsWith("\n")) after += "\n";
        after += BEGIN + "\n" + stringifyToml({ mcp_servers: desired }) + "\n" + END + "\n";
      }
      // Validate the complete TOML and ensure the native, unmanaged configuration is unchanged.
      const parsed = toml(after);
      const original = toml(before ?? "");
      const expected = { ...original, mcp_servers: { ...remaining, ...desired } };
      if (!Object.keys(expected.mcp_servers).length) delete (expected as JsonObject).mcp_servers;
      if (parsed.mcp_servers && !Object.keys(object(parsed.mcp_servers, "Codex mcp_servers")).length) delete parsed.mcp_servers;
      if (!isDeepStrictEqual(ordered(parsed), ordered(expected))) throw new Error("Codex MCP projection would change unrelated settings");
    } else {
      const fmt = { formattingOptions: { insertSpaces: true, tabSize: 2 } };
      for (const name of previousNames.filter(n => !Object.hasOwn(desired, n) && Object.hasOwn(current, n))) after = applyEdits(after, modify(after, [...config.keys, name], undefined, fmt));
      for (const [name, value] of Object.entries(desired)) {
        if (!isDeepStrictEqual(ordered(current[name]), ordered(value))) after = applyEdits(after, modify(after, [...config.keys, name], value, fmt));
      }
      const updated = nativeServers(backend, after, config.keys);
      const expected = { ...Object.fromEntries(Object.entries(current).filter(([name]) => !Object.hasOwn(previous.servers, name))), ...desired };
      if (!isDeepStrictEqual(ordered(updated), ordered(expected))) throw new Error(`${backend} MCP projection would change unrelated entries`);
    }
  }
  const manifestAfter = JSON.stringify(nextManifest, null, 2) + "\n";
  // Record both ownership states before replacing the config. Readers can
  // recover the matching state without accepting unrelated config changes.
  const manifestPending = before === after ? manifestBefore : JSON.stringify({
    ...previous,
    pending: { before: configFingerprint(before), after: configFingerprint(after), servers: nextManifest.servers },
  }, null, 2) + "\n";
  const changed = before !== after || manifestBefore !== manifestAfter;
  return { backend, file: config.file, manifest: config.manifest, before, after, manifestBefore, manifestAfter, changed,
    manifestPending, count: Object.keys(desired).length };
}

/** Preflight all native homes before changing any MCP entries. Ownership is scoped to the individual entries. */
export function syncNativeMcp(userRoot: string, homes: McpHomes,nexusHome?:string): { backend: NativeBackend; count: number; changed: boolean }[] {
  const registry = migrateRegistryOnPublication(userRoot);
  const plans = nativeBackends.map(backend => planNative(backend, homes[backend], projectSharedMcp(registry, backend,nexusHome))).filter(p => p !== undefined);
  for (const plan of plans) {
    if (!plan.changed) continue;
    if (plan.manifestPending !== undefined) writeAtomic(plan.manifest, plan.manifestBefore, plan.manifestPending);
    writeAtomic(plan.file, plan.before, plan.after);
    if (readText(plan.file) !== plan.after) throw new Error(`MCP configuration changed during publication: ${plan.file}`);
    writeAtomic(plan.manifest, plan.manifestPending, plan.manifestAfter);
  }
  return plans.map(({ backend, count, changed }) => ({ backend, count, changed }));
}
export function checkNativeMcp(userRoot: string, homes: McpHomes,nexusHome?:string): string[] {
  const registry = readSharedMcpRegistry(userRoot);
  return nativeBackends.flatMap(backend => {
    const plan = planNative(backend, homes[backend], projectSharedMcp(registry, backend,nexusHome));
    if (!plan) return [];
    if (plan.changed) throw new Error(`${backend} shared MCP configuration is not in sync`);
    return [`${backend} shared MCP entries (${plan.count})`];
  });
}

export function listSharedMcp(input: { userRoot: string; homes: McpHomes; antigravityHome?: string; antigravityEnabled: boolean; registry?:SharedMcpRegistry;nexusHome?:string }) {
  const registry = input.registry??readSharedMcpRegistry(input.userRoot);
  if (!Object.keys(registry.connections).length) return [];
  type Observation={entries:JsonObject;conflicted:Set<string>};
  const maps = Object.fromEntries(nativeBackends.map(backend => {
    const { file, keys, manifest } = nativeConfig(backend, input.homes[backend]);
    try {
      const entries = nativeServers(backend, readText(file), keys);
      const owned = loadManifest(manifest, file).servers;
      return [backend, {entries,conflicted:new Set(Object.entries(entries).filter(([name,value])=>owned[name]!==digest(value)).map(([name])=>name))}];
    } catch { return [backend, null]; }
  })) as Record<McpBackend, Observation | null>;
  try {
    const plugin = input.antigravityHome && path.join(input.antigravityHome, ".gemini/config/plugins/nexus-interactive");
    if(!plugin||!fs.existsSync(plugin))maps.antigravity={entries:{},conflicted:new Set()};
    else if(readText(path.join(plugin,".nexus-owner"))!==path.resolve(input.userRoot)+"\n")maps.antigravity=null;
    else maps.antigravity={entries:object(json(readText(path.join(plugin,"mcp_config.json"))??"{}","Antigravity").mcpServers,"Antigravity mcpServers"),conflicted:new Set()};
  } catch { maps.antigravity = null; }
  return Object.entries(registry.connections).sort(([,a],[,b])=>a.serviceId.localeCompare(b.serviceId)||a.label.localeCompare(b.label)).map(([id, connection]) => ({
    id, serviceId:connection.serviceId, serviceLabel:registry.services[connection.serviceId]!.label, label:connection.label,
    bindings:connection.bindings, auth:connection.target.kind==="http"?connection.target.auth.kind:"local",
    ...(connection.target.kind==="http"&&connection.target.auth.kind==="oauth"?{
      oauth:{
        hasClientId:Boolean(connection.target.auth.clientId),
        hasClientSecretEnv:Boolean(connection.target.auth.clientSecretEnv),
        scopes:connection.target.auth.scopes??[],
      },
    }:{}),
    enabled:connection.enabled,
    backends: Object.fromEntries(MCP_BACKENDS.map(backend => {
      const map = maps[backend];
      const binding = connection.bindings[backend];
      const enabled = isMcpEnabled(registry,connection,backend) && (backend !== "antigravity" || input.antigravityEnabled);
      const expected = enabled ? projectServer(connection.target,backend,id,input.nexusHome) : undefined;
      const state = !binding ? "disabled" : map === null ? "unavailable"
        : map.conflicted.has(binding.nativeName) ? "conflict"
        : !enabled ? Object.hasOwn(map.entries,binding.nativeName) ? "pending" : "disabled"
        : !expected ? "unavailable"
        : isDeepStrictEqual(ordered(map.entries[binding.nativeName]),ordered(expected)) ? "configured" : "pending";
      return [backend,state];
    })) as Record<McpBackend,"configured"|"pending"|"disabled"|"unavailable"|"conflict">,
  }));
}
