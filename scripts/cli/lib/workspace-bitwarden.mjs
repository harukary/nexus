import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { fail, firstNonEmpty } from "./cli-common.mjs";
import { createSecretResolver, loadSecretSettings, SecretResolutionError } from "../../../src/config/secret-resolver.mjs";

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

export function resolveManifestPath() {
  const runtimeRoot = firstNonEmpty(
    process.env.NEXUS_CONTEXT_HOME,
    process.env.NEXUS_HOME,
    path.join(process.env.HOME ?? "", ".nexus")
  );
  if (!runtimeRoot) {
    fail("NEXUS_CONTEXT_HOME or NEXUS_HOME is required to resolve the private workspace mapping");
  }
  return path.join(path.resolve(runtimeRoot), "user", "config", "workspace-secrets.json");
}

export function loadWorkspaceManifest() {
  const manifestPath = resolveManifestPath();
  if (!fs.existsSync(manifestPath)) {
    fail(`Private workspace mapping is not configured: ${manifestPath}`);
  }
  const payload = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (!Array.isArray(payload?.repos)) {
    fail(`Invalid Bitwarden manifest: ${manifestPath}`);
  }
  for (const entry of payload.repos) {
    for (const mapping of entry.mappings ?? []) {
      const targets = String(mapping.target ?? "")
        .split("/")
        .map((item) => item.trim())
        .filter(Boolean);
      mapping.targets = targets;
      mapping.target = targets.join(", ");
    }
  }
  return payload;
}

// Nexus may run from an installed release, so the location of the projects
// cannot be derived from where it runs; the private mapping states it.
export function resolveWorkspaceRoot(manifest) {
  const value = typeof manifest?.workspaceRoot === "string" ? manifest.workspaceRoot.trim() : "";
  const expanded = value.startsWith("~/") ? path.join(process.env.HOME || os.homedir(), value.slice(2)) : value;
  if (!path.isAbsolute(expanded)) {
    fail(`sync requires "workspaceRoot" (an absolute or ~/ path) in ${resolveManifestPath()}`);
  }
  return expanded;
}

export function listRepoEntries(manifest) {
  return manifest.repos.map((entry) => cloneJson(entry));
}

export function selectRepoEntries(manifest, repoSelector) {
  const entries = listRepoEntries(manifest);
  if (!repoSelector || repoSelector === "all") {
    return entries;
  }
  const match = entries.find((entry) => entry.id === repoSelector);
  if (!match) {
    fail(`Unknown repo: ${repoSelector}`);
  }
  return [match];
}

export function listRequiredSecretKeys(entries, { includeOptional = false } = {}) {
  const keys = new Set();
  for (const entry of entries) {
    for (const mapping of entry.mappings ?? []) {
      if (mapping.required === false && !includeOptional) {
        continue;
      }
      keys.add(mapping.bitwardenKey);
    }
  }
  return [...keys].sort();
}

export function buildRepoCheckReport(entries, secretItems, { includeOptional = false } = {}) {
  const present = new Set(secretItems.map((item) => item?.key).filter(Boolean));
  return entries.map((entry) => {
    const requiredMappings = (entry.mappings ?? []).filter((mapping) => mapping.required !== false);
    const optionalMappings = includeOptional
      ? (entry.mappings ?? []).filter((mapping) => mapping.required === false && mapping.target !== "runtime")
      : [];
    const missingRequired = requiredMappings.filter((mapping) => !present.has(mapping.bitwardenKey));
    const missingOptional = optionalMappings.filter((mapping) => !present.has(mapping.bitwardenKey));
    return {
      repo: entry.id,
      mode: entry.mode,
      description: entry.description,
      syncConfigured: Boolean(entry.sync),
      requiredCount: requiredMappings.length,
      optionalCount: optionalMappings.length,
      missingRequired,
      missingOptional,
      complete: missingRequired.length === 0
    };
  });
}

export function runRepoSync(entry, { workspaceRoot, projectId, account } = {}) {
  if (!entry.sync) {
    return {
      repo: entry.id,
      status: "skipped",
      reason: "runtime_direct"
    };
  }

  const repoDir = path.join(workspaceRoot, entry.repoPath);
  const scriptPath = path.join(repoDir, entry.sync.script);
  if (!fs.existsSync(scriptPath)) {
    return {
      repo: entry.id,
      status: "failed",
      scriptPath,
      reason: "sync_script_not_found"
    };
  }

  const command = [
    entry.sync.runner ?? "bash",
    scriptPath,
    ...(entry.sync.args ?? []),
    ...(projectId ? ["--project-id", projectId] : []),
    ...(account ? ["--account", account] : [])
  ];

  try {
    execFileSync(command[0], command.slice(1), {
      cwd: repoDir,
      encoding: "utf8",
      stdio: ["ignore", "ignore", "ignore"],
      env: process.env
    });
    return {
      repo: entry.id,
      status: "synced",
      scriptPath,
      exitCode: 0
    };
  } catch (error) {
    return {
      repo: entry.id,
      status: "failed",
      scriptPath,
      reason: "sync_command_failed",
      exitCode: Number.isInteger(error?.status) ? error.status : null
    };
  }
}

function safeFailure(error) {
  const code = error instanceof SecretResolutionError ? error.reason ?? error.code : "bitwarden_cli_failed";
  const messages = {
    bitwarden_disabled: "Bitwarden is not the configured secret provider.",
    bitwarden_executable_not_found: "Bitwarden CLI executable was not found.",
    bitwarden_access_token_missing: "Bitwarden access token is not configured.",
    bitwarden_auth_failed: "Bitwarden authentication failed.",
    bitwarden_invalid_response: "Bitwarden CLI returned an invalid response.",
    bitwarden_duplicate_key: "More than one secret matches the requested name.",
    bitwarden_cli_failed: "Bitwarden CLI command failed.",
    invalid_secret_settings: "Invalid secret provider settings."
  };
  return { code, message: messages[code] ?? "Secret provider unavailable." };
}

export function resolveBitwardenProjectState(dotenv) {
  let settings;
  let secretItems = [];
  let failure = null;
  try {
    settings = loadSecretSettings(dotenv);
    secretItems = createSecretResolver(dotenv, settings).listKeys().map(key => ({ key }));
  } catch (error) { failure = safeFailure(error); }
  const bitwarden = settings?.provider === "bitwarden" ? settings : null;
  return {
    projectId: bitwarden?.projectId ?? null,
    account: bitwarden?.accessToken.source === "keychain" ? bitwarden.accessToken.account : null,
    executable: bitwarden?.executable ?? "bws",
    available: failure === null,
    accessTokenSource: bitwarden?.accessToken.source ?? null,
    secretCount: secretItems.length, secretItems, failure
  };
}
