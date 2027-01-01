import { BACKEND_KINDS } from "../backends/contract.js";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { secretSettingsSchema } from "./secret-resolver.mjs";

import { FEATURE_IDS, FEATURE_REGISTRY, type FeatureId, featureForSkill } from "./feature-registry.js";

export const NEXUS_CONFIG_FILENAME = "config.jsonc";
export const NEXUS_CONFIG_VERSION = 1 as const;

export const skillModeSchema = z.enum(["auto", "manual", "disabled"]);
export type SkillMode = z.infer<typeof skillModeSchema>;
const skillConfigSchema = z.union([
  z.object({
    defaultMode: skillModeSchema.default("auto"),
    overrides: z.record(z.string().min(1), skillModeSchema).default({}),
  }).strict(),
  // Normalize persisted boolean settings on read. Every subsequent write uses the canonical modes.
  z.object({
    defaultEnabled: z.boolean().default(true),
    overrides: z.record(z.string().min(1), z.boolean()).default({}),
  }).strict().transform((legacy): { defaultMode: SkillMode; overrides: Record<string, SkillMode> } => ({
    defaultMode: legacy.defaultEnabled ? "auto" : "disabled",
    overrides: Object.fromEntries(Object.entries(legacy.overrides).map(([name, enabled]) => [name, enabled ? "auto" : "disabled"])),
  })),
]).prefault({});

const featureSchema = z.object(
  Object.fromEntries(FEATURE_IDS.map((id) => [id, z.boolean().default(FEATURE_REGISTRY[id].defaultEnabled)])) as {
    [K in FeatureId]: z.ZodDefault<z.ZodBoolean>;
  },
).strict();

const DEFAULT_DEVICE_PROJECT_ROOTS = ["~/workspace"];
export const DEFAULT_PROJECT_REMOTE_HOSTS = ["github.com", "gitlab.com", "bitbucket.org"];

export const codexSandboxSchema = z.enum(["read-only", "workspace-write", "danger-full-access"]);
export const codexApprovalSchema = z.enum(["untrusted", "on-failure", "on-request", "never"]);
export const antigravityPermissionsSchema = z.object({
  approvalPolicy: z.enum(["on-request", "never"]),
  terminalSandbox: z.boolean()
}).strict();
export type AntigravityPermissions = z.infer<typeof antigravityPermissionsSchema>;

export const nexusConfigSchema = z.object({
  $schema: z.string().optional(),
  version: z.literal(NEXUS_CONFIG_VERSION).default(NEXUS_CONFIG_VERSION),
  server: z.object({
    host: z.string().min(1).default("127.0.0.1"),
    port: z.number().int().positive().max(65535).default(18889),
    publicBaseUrl: z.string().default(""),
    // Explicit local opt-in for a dedicated clean official checkout.
    allowRemoteUpdate:z.boolean().default(false),
  }).strict().prefault({}),
  security: z.object({
    webSearchMode: z.enum(["disabled", "cached", "live"]).default("live"),
    cwdPolicy: z.enum(["restricted", "unrestricted"]).default("restricted"),
    deviceProjectRoots: z.array(z.string().regex(/^(?:\/|~(?:\/|$))/, "must be absolute or start with ~/"))
      .default(DEFAULT_DEVICE_PROJECT_ROOTS),
    projectRemoteHosts: z.array(z.string().toLowerCase().regex(/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[1-9][0-9]{0,4})?$/, "must be a hostname or hostname:port"))
      .default(DEFAULT_PROJECT_REMOTE_HOSTS),
  }).strict().prefault({}),
  backends: z.object({
    default: z.enum(BACKEND_KINDS).default("codex"),
    codex: z.object({ enabled: z.boolean().default(true), model: z.string().trim().default(""), command: z.string().min(1).optional(), sandboxMode: codexSandboxSchema.default("workspace-write"), approvalPolicy: codexApprovalSchema.default("on-request") }).strict().prefault({}),
    claude: z.object({ enabled: z.boolean().default(true), model: z.string().trim().regex(/^(?:|haiku|sonnet|opus|fable|claude-.+)$/, "must be a Claude model or alias").default(""), command: z.string().min(1).optional() }).strict().prefault({}),
    antigravity: z.object({ enabled: z.boolean().default(false), command: z.string().min(1).default("agy"), permissions: antigravityPermissionsSchema.nullable().default(null) }).strict().prefault({}),
    opencode: z.object({ enabled: z.boolean().default(true), command: z.string().min(1).optional() }).strict().prefault({}),
  }).strict().prefault({}),
  features: featureSchema.prefault({}),
  secrets: secretSettingsSchema,
  skills: skillConfigSchema,
  retention: z.object({
    eventLogDays: z.number().int().min(1).max(3650).default(30),
    backendEventDays: z.number().int().min(1).max(3650).default(30),
  }).strict().prefault({}),
}).strict();

export type NexusConfig = z.infer<typeof nexusConfigSchema>;

export type LoadedNexusConfig = {
  path: string;
  exists: boolean;
  config: NexusConfig | null;
  legacyPermissions?: true;
};

function stripJsonComments(input: string): string {
  let output = "";
  let inString = false;
  let quote = "";
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  for (let index = 0; index < input.length; index += 1) {
    const char = input[index] ?? "";
    const next = input[index + 1] ?? "";
    if (lineComment) {
      if (char === "\n") {
        lineComment = false;
        output += char;
      } else {
        output += " ";
      }
      continue;
    }
    if (blockComment) {
      if (char === "*" && next === "/") {
        output += "  ";
        blockComment = false;
        index += 1;
      } else {
        output += char === "\n" ? "\n" : " ";
      }
      continue;
    }
    if (inString) {
      output += char;
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === quote) {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      quote = char;
      output += char;
      continue;
    }
    if (char === "/" && next === "/") {
      lineComment = true;
      output += "  ";
      index += 1;
      continue;
    }
    if (char === "/" && next === "*") {
      blockComment = true;
      output += "  ";
      index += 1;
      continue;
    }
    output += char;
  }
  return output;
}

function stripTrailingCommas(input: string): string {
  let output = "";
  let inString = false;
  let escaped = false;
  for (let index = 0; index < input.length; index += 1) {
    const char = input[index] ?? "";
    if (inString) {
      output += char;
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      output += char;
      continue;
    }
    if (char === ",") {
      let cursor = index + 1;
      while (cursor < input.length && /\s/.test(input[cursor] ?? "")) cursor += 1;
      const next = input[cursor];
      if (next === "}" || next === "]") {
        continue;
      }
    }
    output += char;
  }
  return output;
}

export function parseJsonc(text: string): unknown {
  return JSON.parse(stripTrailingCommas(stripJsonComments(text)));
}

/** Migrate only persisted installations. The public write schema uses provider-owned fields.
 * Preserve the old ACP launch flags for enabled providers; a disabled provider
 * has no observed permission grant and must be configured explicitly before activation.
 */
function parsePersistedConfig(raw: unknown): {config: NexusConfig; legacyPermissions?: true} {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {config:nexusConfigSchema.parse(raw)};
  const record = {...raw as Record<string, unknown>};
  delete record.globalReview;
  // Existing installations may still contain the retired human Todo feature flag.
  if (record.features && typeof record.features === "object" && !Array.isArray(record.features)) {
    const features = {...record.features as Record<string, unknown>};
    // Discard retired UI configuration only when reading persisted installations.
    delete features.controlUi;
    delete features.todo;
    delete features.globalReview;
    delete features.heartbeat;
    delete features.notion;
    delete features.revenueCat;
    record.features = features;
  }
  const security = z.record(z.string(), z.unknown()).parse(record.security ?? {});
  const backends = z.record(z.string(), z.unknown()).parse(record.backends ?? {});
  const codex = z.record(z.string(), z.unknown()).parse(backends.codex ?? {});
  const antigravity = z.record(z.string(), z.unknown()).parse(backends.antigravity ?? {});
  delete antigravity.skills;
  record.backends = {...backends, antigravity};
  const oldFields = Object.hasOwn(security,"sandboxMode") || Object.hasOwn(security,"approvalPolicy");
  const hasNativeFields = Object.hasOwn(codex,"sandboxMode") || Object.hasOwn(codex,"approvalPolicy") || Object.hasOwn(antigravity,"permissions");
  if (oldFields && hasNativeFields) throw new Error("Conflicting legacy and provider permission configuration");
  // Only a config that still has the legacy fields inherits the legacy defaults.
  if (!oldFields) return {config:nexusConfigSchema.parse(record)};
  const {sandboxMode: oldSandbox, approvalPolicy: oldApproval, ...hostSecurity} = security;
  const sandboxMode = codexSandboxSchema.default("danger-full-access").parse(oldSandbox);
  const approvalPolicy = codexApprovalSchema.default("never").parse(oldApproval);
  const permissions = antigravity.enabled === true && sandboxMode === "danger-full-access" &&
    (approvalPolicy === "on-request" || approvalPolicy === "never")
    ? {approvalPolicy, terminalSandbox:false} : null;
  const config = nexusConfigSchema.parse({...record, security:hostSecurity,
    backends:{...backends,codex:{...codex,sandboxMode,approvalPolicy},antigravity:{...antigravity,permissions}}});
  return {config,legacyPermissions:true};
}

export function defaultNexusConfigPath(nexusHome: string): string {
  return path.join(path.resolve(nexusHome), NEXUS_CONFIG_FILENAME);
}

export function loadNexusConfig(input: { nexusHome: string; configPath?: string }): LoadedNexusConfig {
  const configPath = path.resolve(input.configPath ?? defaultNexusConfigPath(input.nexusHome));
  // Loaded configs are cached by (mtime, size) so hot-path callers (e.g. per-request
  // featureEnabled) do not re-read, re-parse and re-validate on every call, while any
  // external edit that touches the file still invalidates the cache.
  const cacheKey = loadedConfigStatKey(configPath);
  const cached = loadedConfigCache.get(configPath);
  if (cached && cached.statKey === cacheKey) {
    return cached.loaded;
  }
  let loaded: LoadedNexusConfig;
  if (!fs.existsSync(configPath)) {
    loaded = { path: configPath, exists: false, config: null };
  } else {
    const raw = parseJsonc(fs.readFileSync(configPath, "utf8"));
    loaded = { path: configPath, exists: true, ...parsePersistedConfig(raw) };
  }
  loadedConfigCache.set(configPath, { statKey: cacheKey, loaded });
  return loaded;
}

type LoadedConfigCacheEntry = { statKey: string; loaded: LoadedNexusConfig };
const loadedConfigCache = new Map<string, LoadedConfigCacheEntry>();

function loadedConfigStatKey(configPath: string): string {
  try {
    const stat = fs.statSync(configPath);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return "missing";
  }
}

export function writeNexusConfig(configPath: string, config: NexusConfig): void {
  const validated = nexusConfigSchema.parse(config);
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  if (fs.existsSync(configPath)) {
    fs.copyFileSync(configPath, `${configPath}.bak`);
    fs.chmodSync(`${configPath}.bak`, 0o600);
  }
  const tempPath = `${configPath}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
  fs.writeFileSync(tempPath, `${JSON.stringify(validated, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tempPath, configPath);
}

export function restoreNexusConfigBackup(configPath: string): NexusConfig {
  const backupPath = `${configPath}.bak`;
  if (!fs.existsSync(backupPath)) {
    throw new Error(`config backup is missing: ${backupPath}`);
  }
  const raw = fs.readFileSync(backupPath, "utf8");
  const {config} = parsePersistedConfig(parseJsonc(raw));
  const tempPath = `${configPath}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
  fs.writeFileSync(tempPath, raw.endsWith("\n") ? raw : `${raw}\n`, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tempPath, configPath);
  return config;
}

export function resolveFeatureEnabled(config: NexusConfig | null, featureId: FeatureId): boolean {
  return config?.features[featureId] ?? FEATURE_REGISTRY[featureId].defaultEnabled;
}

/** Parent folders in which paired devices may register projects. An empty list disables registration from devices. */
export function resolveDeviceProjectRoots(config: NexusConfig | null): string[] {
  return config?.security.deviceProjectRoots ?? DEFAULT_DEVICE_PROJECT_ROOTS;
}

export function resolveSkillEnabled(config: NexusConfig | null, skillName: string): { mode: SkillMode; enabled: boolean; reason: string } {
  const feature = featureForSkill(skillName);
  if (feature && !resolveFeatureEnabled(config, feature.id)) {
    return { mode: "disabled", enabled: false, reason: `disabled_by_feature:${feature.id}` };
  }
  const override = config?.skills.overrides[skillName];
  const mode = override ?? config?.skills.defaultMode ?? "auto";
  const reason = mode === "auto" ? "enabled" : mode;
  return { mode, enabled: mode !== "disabled", reason: `${reason}_by_${override === undefined ? "default" : "override"}` };
}

export function disabledSkillNames(config: NexusConfig | null, skillNames: Iterable<string>): Set<string> {
  const disabled = new Set<string>();
  for (const name of skillNames) {
    if (!resolveSkillEnabled(config, name).enabled) disabled.add(name);
  }
  return disabled;
}


export function enableFeatureWithDependencies(config: NexusConfig, featureId: FeatureId): NexusConfig {
  const next = structuredClone(config);
  const visited = new Set<FeatureId>();
  const visit = (id: FeatureId): void => {
    if (visited.has(id)) return;
    visited.add(id);
    next.features[id] = true;
    for (const dependency of FEATURE_REGISTRY[id].dependencies) visit(dependency);
  };
  visit(featureId);
  return nexusConfigSchema.parse(next);
}

export function disableFeatureWithDependents(config: NexusConfig, featureId: FeatureId): NexusConfig {
  const next = structuredClone(config);
  const visited = new Set<FeatureId>();
  const visit = (id: FeatureId): void => {
    if (visited.has(id)) return;
    visited.add(id);
    next.features[id] = false;
    for (const candidate of FEATURE_IDS) {
      if (FEATURE_REGISTRY[candidate].dependencies.includes(id)) visit(candidate);
    }
  };
  visit(featureId);
  return nexusConfigSchema.parse(next);
}

export function validateFeatureDependencies(config: NexusConfig): string[] {
  const failures: string[] = [];
  const backendEnabled = {
    codex: config.backends.codex.enabled,
    opencode: config.backends.opencode.enabled,
    claude: config.backends.claude.enabled,
    antigravity: config.backends.antigravity.enabled,
  };
  if (!Object.values(backendEnabled).some(Boolean)) {
    failures.push("at least one backend must be enabled");
  }
  if (!backendEnabled[config.backends.default]) {
    failures.push(`backends.default (${config.backends.default}) must be enabled`);
  }
  if (config.backends.antigravity.enabled && !config.backends.antigravity.permissions) {
    failures.push("backends.antigravity.permissions must be explicitly configured before enabling Antigravity");
  }
  for (const id of FEATURE_IDS) {
    if (!config.features[id]) continue;
    for (const dependency of FEATURE_REGISTRY[id].dependencies) {
      if (!config.features[dependency]) {
        failures.push(`features.${id} requires features.${dependency}`);
      }
    }
  }
  return failures;
}

export function configToEnvOverrides(config: NexusConfig): Record<string, string> {
  return {
    GATEWAY_HOST: config.server.host,
    GATEWAY_PORT: String(config.server.port),
    PUBLIC_BASE_URL: config.server.publicBaseUrl,
    CODEX_SANDBOX_MODE: config.backends.codex.sandboxMode,
    CODEX_APPROVAL_POLICY: config.backends.codex.approvalPolicy,
    CODEX_WEB_SEARCH_MODE: config.security.webSearchMode,
    AGENT_BACKEND: config.backends.default,
    ANTIGRAVITY_ENABLED: String(config.backends.antigravity.enabled),
    ANTIGRAVITY_COMMAND: config.backends.antigravity.command,
    ...(config.backends.antigravity.permissions ? {
      ANTIGRAVITY_APPROVAL_POLICY: config.backends.antigravity.permissions.approvalPolicy,
      ANTIGRAVITY_TERMINAL_SANDBOX: String(config.backends.antigravity.permissions.terminalSandbox)
    } : {}),
    ...(config.backends.codex.command ? { CODEX_COMMAND: config.backends.codex.command } : {}),
    ...(config.backends.opencode.command ? { OPENCODE_COMMAND: config.backends.opencode.command } : {}),
    ...(config.backends.claude.command ? { CLAUDE_COMMAND: config.backends.claude.command } : {}),
    EVENT_LOG_RETENTION_DAYS: String(config.retention.eventLogDays),
    BACKEND_EVENT_RETENTION_DAYS: String(config.retention.backendEventDays),
  };
}


function readSkillName(content: string): string | null {
  const lines = content.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return null;
  for (const line of lines.slice(1)) {
    if (line.trim() === "---") break;
    const match = line.match(/^name:\s*["']?([^"']+?)["']?\s*$/);
    if (match?.[1]) return match[1].trim();
  }
  return null;
}

function collectSkillNames(rootDir: string): string[] {
  if (!fs.existsSync(rootDir)) return [];
  const names: string[] = [];
  const walk = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(absolute);
      } else if (entry.isFile() && entry.name === "SKILL.md") {
        const name = readSkillName(fs.readFileSync(absolute, "utf8"));
        if (name) names.push(name);
      }
    }
  };
  walk(rootDir);
  return names;
}

export function discoverManagedSkillNames(input: { commonRoot: string; userRoot: string }): string[] {
  return [...new Set([
    ...collectSkillNames(path.join(input.commonRoot, "skills")),
    ...collectSkillNames(path.join(input.userRoot, "skills")),
  ])].sort();
}

export function effectiveConfigReport(config: NexusConfig | null, skillNames: Iterable<string> = []): Record<string, unknown> {
  const resolved = config ?? nexusConfigSchema.parse({});
  return {
    source: config ? "config.jsonc" : "legacy_default",
    config: resolved,
    features: FEATURE_IDS.map((id) => ({ ...FEATURE_REGISTRY[id], enabled: resolveFeatureEnabled(config, id) })),
    skills: [...skillNames].sort().map((name) => {
      const feature = featureForSkill(name);
      return {
        name,
        configuredMode: resolved.skills.overrides[name] ?? resolved.skills.defaultMode,
        owningFeature: feature?.id ?? null,
        ...resolveSkillEnabled(config, name),
      };
    }),
  };
}
