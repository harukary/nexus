import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function parseEnv(raw) {
  const out = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const idx = trimmed.indexOf("=");
    if (idx <= 0) continue;
    let value = trimmed.slice(idx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[trimmed.slice(0, idx).trim()] = value;
  }
  return out;
}

async function readEnvFile(filePath) {
  try {
    return parseEnv(await fs.readFile(filePath, "utf8"));
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return {};
    }
    throw error;
  }
}

function resolveHome(input) {
  if (!input || !input.trim()) return path.join(os.homedir(), ".nexus");
  if (input === "~") return os.homedir();
  if (input.startsWith("~/")) return path.join(os.homedir(), input.slice(2));
  return path.resolve(input);
}

async function buildDecryptEnv() {
  const repoEnv = await readEnvFile(path.join(repoRoot, ".env"));
  const envHome = process.env.NEXUS_HOME?.trim() || repoEnv.NEXUS_HOME?.trim() || "";
  const nexusHome = resolveHome(envHome);
  const runtimeEnv = await readEnvFile(path.join(nexusHome, ".env"));
  const runtimeSecretEnv = await readEnvFile(path.join(nexusHome, ".env.secret"));
  const defaultContextHome = path.join(os.homedir(), ".nexus");
  const resolvedNexusHome =
    process.env.NEXUS_HOME?.trim() ||
    repoEnv.NEXUS_HOME?.trim() ||
    runtimeEnv.NEXUS_HOME?.trim() ||
    runtimeSecretEnv.NEXUS_HOME?.trim() ||
    nexusHome;
  const resolvedNexusContextHome =
    process.env.NEXUS_CONTEXT_HOME?.trim() ||
    repoEnv.NEXUS_CONTEXT_HOME?.trim() ||
    runtimeEnv.NEXUS_CONTEXT_HOME?.trim() ||
    runtimeSecretEnv.NEXUS_CONTEXT_HOME?.trim() ||
    defaultContextHome;
  return {
    ...repoEnv,
    ...runtimeEnv,
    ...runtimeSecretEnv,
    ...process.env,
    NEXUS_HOME: resolvedNexusHome,
    NEXUS_CONTEXT_HOME: resolvedNexusContextHome,
  };
}

async function loadProjectionEnv() {
  const childEnv = await buildDecryptEnv();
  return { values: childEnv, source: "runtime" };
}

function formatEnv(entries) {
  return `${entries.map(([k, v]) => `${k}=${v ?? ""}`).join("\n")}\n`;
}

function pick(env, sharedKey, plainKey = sharedKey.replace(/^NEXUS_/, "")) {
  return env[sharedKey] ?? env[plainKey] ?? "";
}

function pickWithFallback(env, sharedKey, fallback, plainKey = sharedKey.replace(/^NEXUS_/, "")) {
  const value = pick(env, sharedKey, plainKey);
  return value.trim().length > 0 ? value : fallback;
}

const { values: env, source } = await loadProjectionEnv();

await fs.writeFile(
  path.join(repoRoot, ".env"),
  formatEnv([
    ["GATEWAY_HOST", pick(env, "NEXUS_GATEWAY_HOST")],
    ["GATEWAY_PORT", pick(env, "NEXUS_GATEWAY_PORT")],
    ["PUBLIC_BASE_URL", pick(env, "NEXUS_PUBLIC_BASE_URL", "PUBLIC_BASE_URL")],
    ["GATEWAY_AUTH_TOKEN", pick(env, "NEXUS_GATEWAY_AUTH_TOKEN")],
    ["NEXUS_HOME", pick(env, "NEXUS_HOME", "NEXUS_HOME")],
    ["NEXUS_CONTEXT_HOME", pick(env, "NEXUS_CONTEXT_HOME", "NEXUS_CONTEXT_HOME")],
    ["CODEX_COMMAND", pick(env, "NEXUS_CODEX_COMMAND", "CODEX_COMMAND")],
    ["CODEX_HOME", pick(env, "NEXUS_CODEX_HOME", "CODEX_HOME")],
    ["CODEX_MODEL_PRIMARY", pick(env, "NEXUS_CODEX_MODEL_PRIMARY", "CODEX_MODEL_PRIMARY")],
    ["CODEX_APPROVAL_POLICY", pick(env, "NEXUS_CODEX_APPROVAL_POLICY", "CODEX_APPROVAL_POLICY")],
    ["CODEX_SANDBOX_MODE", pick(env, "NEXUS_CODEX_SANDBOX_MODE", "CODEX_SANDBOX_MODE")],
    ["CODEX_WEB_SEARCH_MODE", pick(env, "NEXUS_CODEX_WEB_SEARCH_MODE", "CODEX_WEB_SEARCH_MODE")],
    ["CODEX_APP_SERVER_ARGS", pick(env, "NEXUS_CODEX_APP_SERVER_ARGS", "CODEX_APP_SERVER_ARGS")],
    ["CODEX_WORKSPACE_PATH", pick(env, "NEXUS_CODEX_WORKSPACE_PATH", "CODEX_WORKSPACE_PATH")],
    ["OPENCODE_SERVE_ARGS", pickWithFallback(env, "NEXUS_OPENCODE_SERVE_ARGS", "serve --port 0 --hostname 127.0.0.1")],
    ["HOST_ID", pick(env, "NEXUS_HOST_ID", "HOST_ID")],
    ["DEFAULT_HOST_ID", pick(env, "NEXUS_DEFAULT_HOST_ID", "DEFAULT_HOST_ID")],
    ["KNOWN_HOST_IDS", pick(env, "NEXUS_KNOWN_HOST_IDS", "KNOWN_HOST_IDS")],
    ["HOST_BASE_URLS", pick(env, "NEXUS_HOST_BASE_URLS", "HOST_BASE_URLS")],
    ["SQLITE_PATH", pick(env, "NEXUS_SQLITE_PATH", "SQLITE_PATH")],
    ["AUTO_REMEDIATION_ENABLED", pick(env, "NEXUS_AUTO_REMEDIATION_ENABLED", "AUTO_REMEDIATION_ENABLED")],
    ["LOG_LEVEL", pick(env, "NEXUS_LOG_LEVEL", "LOG_LEVEL")],
    ["OPENCODE_SKIP_PERMISSIONS", pick(env, "NEXUS_OPENCODE_SKIP_PERMISSIONS", "OPENCODE_SKIP_PERMISSIONS")],
    ["OPENCODE_MODEL_PRIMARY", pick(env, "NEXUS_OPENCODE_MODEL_PRIMARY", "OPENCODE_MODEL_PRIMARY")],
    ["GEMINI_API_KEY", pick(env, "NEXUS_GEMINI_API_KEY", "GEMINI_API_KEY")],
    ["NEON_API_KEY", pick(env, "NEXUS_NEON_API_KEY", "NEON_API_KEY")],
    ["ALIBABA_CODING_PLAN_API_KEY", pick(env, "NEXUS_ALIBABA_CODING_PLAN_API_KEY", "ALIBABA_CODING_PLAN_API_KEY")],
  ]),
  "utf8",
);

process.stdout.write(`[env] wrote .env (${source})\n`);
