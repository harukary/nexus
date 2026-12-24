#!/usr/bin/env node
// One-time migration of non-secret provider settings. Existing application
// projection scripts may still read .bitwarden.env; Nexus itself no longer does.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseEnv } from "node:util";
import { parse } from "jsonc-parser";
import { secretSettingsSchema } from "../src/config/secret-resolver.mjs";

function atomicWrite(file, body) {
  const temp = file + ".tmp-" + process.pid;
  try {
    fs.writeFileSync(temp, body, { encoding: "utf8", flag: "wx", mode: 0o600 });
    fs.renameSync(temp, file);
  } finally { fs.rmSync(temp, { force: true }); }
}
function readEnv(file) {
  try { return parseEnv(fs.readFileSync(file, "utf8")); }
  catch (error) { if (error.code === "ENOENT") return {}; throw error; }
}
function expand(file, home) {
  return path.resolve(home, file.startsWith("~/") ? path.join(os.homedir(), file.slice(2)) : file);
}

try {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || args[0] !== "--home")) throw new Error("Invalid migration arguments");
  const home = path.resolve(args[1] || process.env.NEXUS_HOME || path.join(os.homedir(), ".nexus"));
  const configPath = path.join(home, "config.jsonc");
  const original = fs.readFileSync(configPath, "utf8");
  const errors = [];
  const config = parse(original, errors, { allowTrailingComma: true });
  if (errors.length || !config || typeof config !== "object" || Array.isArray(config)) throw new Error("Invalid config.jsonc");
  if (config.secrets !== undefined) {
    if (!secretSettingsSchema.safeParse(config.secrets).success || Object.hasOwn(config.features ?? {}, "bitwarden")) {
      throw new Error("Existing secrets configuration requires manual review");
    }
    console.log(JSON.stringify({ status: "already_migrated", provider: config.secrets.provider }));
    process.exit(0);
  }
  const legacy = readEnv(path.join(home, ".bitwarden.env"));
  const providerEnabled = /^(true|1)$/i.test(legacy.BITWARDEN_SECRETS_ENABLED ?? "");
  let accessToken;
  if (providerEnabled) {
    if (!legacy.BITWARDEN_PROJECT_ID) throw new Error("Old Bitwarden project ID missing");
    if (legacy.BWS_ACCESS_TOKEN || legacy.BITWARDEN_ACCESS_TOKEN) throw new Error("Move the inline bootstrap token into protected storage before migrating");
    const file = expand(legacy.BITWARDEN_ACCESS_TOKEN_FILE || ".bitwarden-access-token", home);
    if (fs.existsSync(file)) {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.mode & 0o077 || (process.getuid && stat.uid !== process.getuid())) throw new Error("Unsafe old Bitwarden token file");
      accessToken = { source: "file", path: file };
    } else if (legacy.BITWARDEN_ACCESS_TOKEN_KEYCHAIN_ACCOUNT || legacy.HOST_ID) {
      accessToken = { source: "keychain", account: legacy.BITWARDEN_ACCESS_TOKEN_KEYCHAIN_ACCOUNT || legacy.HOST_ID,
        service: legacy.BITWARDEN_ACCESS_TOKEN_KEYCHAIN_SERVICE || "nexus.bitwarden-secrets" };
    } else {
      accessToken = { source: "environment" };
    }
    config.secrets = { provider: "bitwarden", projectId: legacy.BITWARDEN_PROJECT_ID,
      executable: legacy.BITWARDEN_EXECUTABLE || "bws", accessToken };
  } else {
    config.secrets = { provider: "local" };
  }
  if (!secretSettingsSchema.safeParse(config.secrets).success) throw new Error("Invalid provider settings");
  if (config.features) delete config.features.bitwarden;
  // Preserve host routing metadata, which previously lived in .bitwarden.env.
  const envPath = path.join(home, ".env");
  const hostId = legacy.HOST_ID;
  if (hostId && !readEnv(envPath).HOST_ID) {
    const existing = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : "";
    atomicWrite(envPath, existing + (existing && !existing.endsWith("\n") ? "\n" : "") + "HOST_ID=" + JSON.stringify(hostId) + "\n");
  }
  const backup = configPath + ".before-secrets";
  if (!fs.existsSync(backup)) fs.writeFileSync(backup, original, { flag: "wx", mode: 0o600 });
  atomicWrite(configPath, JSON.stringify(config, null, 2) + "\n");
  console.log(JSON.stringify({ status: "migrated", provider: config.secrets.provider,
    ...(accessToken ? { tokenSource: accessToken.source } : {}), legacyFileRetained: fs.existsSync(path.join(home, ".bitwarden.env")) }));
} catch {
  console.error("Secrets configuration migration failed; existing credential values were not changed.");
  process.exitCode = 2;
}
