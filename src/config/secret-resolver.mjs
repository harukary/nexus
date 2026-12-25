import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { parseEnv } from "node:util";
import { parse } from "jsonc-parser";
import { z } from "zod";

/** Only these values belong to the daemon, not to its child processes. */
export const RUNTIME_SECRET_KEYS = Object.freeze([
  "GATEWAY_AUTH_TOKEN", "OPENROUTER_API_KEY", "NEXUS_BOT_DECISION_API_KEY",
  "SLACK_BOT_TOKEN", "SLACK_APP_TOKEN", "SLACK_SIGNING_SECRET"
]);
export const BITWARDEN_BOOTSTRAP_KEYS = Object.freeze(["BWS_ACCESS_TOKEN", "BITWARDEN_ACCESS_TOKEN"]);
const ordinaryKeys = new Set([
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "TMP", "TEMP",
  "LANG", "LANGUAGE", "TERM", "COLORTERM", "TZ", "SSH_AUTH_SOCK",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR",
  "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SYSTEMROOT", "COMSPEC", "PATHEXT",
  "JAVA_HOME", "ANDROID_HOME", "ANDROID_SDK_ROOT", "DEVELOPER_DIR", "SDKROOT",
  "PNPM_HOME", "NVM_DIR", "MISE_DATA_DIR", "MISE_CONFIG_DIR", "CARGO_HOME", "RUSTUP_HOME",
  "GOPATH", "GOROOT", "UV_CACHE_DIR", "VIRTUAL_ENV", "SSL_CERT_FILE", "SSL_CERT_DIR",
  "NEXUS_HOME", "NEXUS_CONTEXT_HOME", "NEXUS_REPO_ROOT", "NEXUS_WORKSPACE_DIR", "NEXUS_BASE_URL"
]);

export function safeChildEnvironment(source = process.env) {
  return Object.fromEntries(Object.entries(source).filter(([key, value]) =>
    value !== undefined && (ordinaryKeys.has(key) || /^LC_[A-Z_]+$/.test(key))
  ));
}


const accessTokenSchema = z.discriminatedUnion("source", [
  z.object({ source: z.literal("keychain"), account: z.string().min(1), service: z.string().min(1).default("nexus.bitwarden-secrets") }).strict(),
  z.object({ source: z.literal("environment") }).strict(),
  z.object({ source: z.literal("file"), path: z.string().min(1) }).strict()
]);
export const secretSettingsSchema = z.discriminatedUnion("provider", [
  z.object({ provider: z.literal("local") }).strict(),
  z.object({ provider: z.literal("bitwarden"), projectId: z.string().min(1),
    executable: z.string().min(1).default("bws"), accessToken: accessTokenSchema }).strict()
]).default({ provider: "local" });

export class SecretResolutionError extends Error {
  constructor(code, key, reason) {
    super("Secret " + code + (key ? ": " + key : "") + (reason ? " (" + reason + ")" : ""));
    this.name = "SecretResolutionError";
    this.code = code;
    this.key = key;
    this.reason = reason;
  }
}
const nonempty = value => typeof value === "string" && value.trim() !== "" ? value : undefined;
function homePath(config) {
  const home = config.HOME || os.homedir();
  const value = config.NEXUS_HOME || path.join(home, ".nexus");
  return path.resolve(value === "~" ? home : value.startsWith("~/") ? path.join(home, value.slice(2)) : value);
}
function expandHome(file, config) {
  return file.startsWith("~/") ? path.join(config.HOME ?? os.homedir(), file.slice(2)) : path.resolve(homePath(config), file);
}
export function loadSecretSettings(config = process.env) {
  const home = homePath(config);
  let raw;
  try {
    const errors = [];
    raw = parse(fs.readFileSync(path.join(home, "config.jsonc"), "utf8"), errors, { allowTrailingComma: true });
    if (errors.length || !raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("invalid");
  } catch (error) {
    if (error.code !== "ENOENT") throw new SecretResolutionError("unavailable", undefined, "invalid_config");
    raw = {};
  }
  if (Object.hasOwn(raw.features ?? {}, "bitwarden") || (raw.secrets === undefined && fs.existsSync(path.join(home, ".bitwarden.env")))) {
    throw new SecretResolutionError("unavailable", undefined, "secrets_config_migration_required");
  }
  const result = secretSettingsSchema.safeParse(raw.secrets);
  if (!result.success) throw new SecretResolutionError("unavailable", undefined, "invalid_secret_settings");
  return result.data;
}
function readPrivateFile(file) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())) {
      throw new SecretResolutionError("unavailable", undefined, "unsafe_secret_file");
    }
    return fs.readFileSync(fd, "utf8");
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
function commandEnv(config) {
  const result = safeChildEnvironment(config);
  for (const key of ["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy"]) {
    if (typeof config[key] === "string") result[key] = config[key];
  }
  return result;
}
export function resolveBitwardenAccessToken(config, settings = loadSecretSettings(config)) {
  if (settings.provider !== "bitwarden") return null;
  const source = settings.accessToken;
  try {
    if (source.source === "environment") return nonempty(config.BWS_ACCESS_TOKEN)?.trim() ?? null;
    if (source.source === "file") return nonempty(readPrivateFile(expandHome(source.path, config)))?.trim() ?? null;
    return nonempty(execFileSync("security", ["find-generic-password", "-a", source.account, "-s", source.service, "-w"], {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10000, env: commandEnv(config)
    }))?.trim() ?? null;
  } catch (error) {
    if (error instanceof SecretResolutionError) throw error;
    return null;
  }
}
function bitwardenCommand(config, settings, token, args) {
  let output;
  try {
    output = execFileSync(settings.executable, args, {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 20000,
      env: { ...commandEnv(config), BWS_ACCESS_TOKEN: token }
    });
  } catch (error) {
    const reason = error.code === "ENOENT" ? "bitwarden_executable_not_found"
      : /Unauthorized|Missing bearer or basic authentication/i.test(String(error.stderr ?? "")) ? "bitwarden_auth_failed"
      : "bitwarden_cli_failed";
    throw new SecretResolutionError("unavailable", undefined, reason);
  }
  try { return JSON.parse(output); }
  catch { throw new SecretResolutionError("unavailable", undefined, "bitwarden_invalid_response"); }
}
export function createSecretResolver(config = process.env, settings = loadSecretSettings(config)) {
  const environment = { ...config };
  let local;
  let metadata;
  let metadataFetchedAt = 0;
  let token;
  const BITWARDEN_CACHE_TTL_MS = 5 * 60_000;
  const resolved = new Map();
  function invalidateIfExpired() {
    if (metadata && Date.now() - metadataFetchedAt >= BITWARDEN_CACHE_TTL_MS) {
      metadata = undefined;
      resolved.clear();
    }
  }
  function localValues() {
    if (local) return local;
    let file = {};
    try { file = parseEnv(readPrivateFile(path.join(homePath(environment), ".env.secret"))); }
    catch (error) {
      if (error.code !== "ENOENT") throw new SecretResolutionError("unavailable", undefined, "invalid_local_secret_file");
    }
    local = { ...file, ...environment };
    return local;
  }
  function inventory() {
    if (settings.provider !== "bitwarden") throw new SecretResolutionError("unavailable", undefined, "bitwarden_disabled");
    invalidateIfExpired();
    if (metadata) return metadata;
    token = resolveBitwardenAccessToken(environment, settings);
    if (!token) throw new SecretResolutionError("unavailable", undefined, "bitwarden_access_token_missing");
    const rows = bitwardenCommand(environment, settings, token, ["secret", "list", settings.projectId, "--output", "json"]);
    if (!Array.isArray(rows) || rows.some(row => typeof row?.key !== "string" || typeof row?.id !== "string")) {
      throw new SecretResolutionError("unavailable", undefined, "bitwarden_invalid_response");
    }
    metadata = rows.map(row => ({ key: row.key, id: row.id }));
    metadataFetchedAt = Date.now();
    return metadata;
  }
  function validateName(name) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || BITWARDEN_BOOTSTRAP_KEYS.includes(name)) throw new SecretResolutionError("invalid_name");
  }
  function find(name) {
    const matches = inventory().filter(row => row.key === name);
    if (matches.length > 1) throw new SecretResolutionError("ambiguous", name, "bitwarden_duplicate_key");
    return matches[0];
  }
  function resolve(name) {
    validateName(name);
    if (settings.provider === "local") return nonempty(localValues()[name]);
    invalidateIfExpired();
    if (resolved.has(name)) return resolved.get(name);
    const item = find(name);
    if (!item) return undefined;
    const value = nonempty(bitwardenCommand(environment, settings, token, ["secret", "get", item.id, "--output", "json"])?.value);
    if (value !== undefined) resolved.set(name, value);
    return value;
  }
  return {
    resolve,
    check(name) {
      try { return resolve(name) === undefined ? "missing" : "present"; }
      catch (error) { return error instanceof SecretResolutionError ? error.code : "unavailable"; }
    },
    listKeys() { return inventory().map(row => row.key); }
  };
}
