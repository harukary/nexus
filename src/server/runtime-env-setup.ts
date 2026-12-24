import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { LoadedNexusConfig } from "../config/product-config.js";
import { loadEnv } from "../config/env.js";
import { createSecretResolver, RUNTIME_SECRET_KEYS, type SecretResolver } from "../config/secret-resolver.mjs";
import type { Env } from "../config/env.js";
import { resolveRuntimeEnv } from "../config/runtime-env.js";
import {
  defaultArtifactsDir,
  defaultClaudeHome,
  defaultCodexHome,
  defaultOpencodeHome,
  defaultSqlitePath,
  resolvePathLikeFromBase
} from "../config/paths.js";
import { resolveNexusContextHome } from "../context/shared-context-sync.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function resolveRepoRoot(): string {
  const candidates = [
    path.resolve(__dirname, "../.."),
    path.resolve(__dirname, "../../.."),
    process.cwd()
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, "package.json"))) {
      return candidate;
    }
  }
  throw new Error(`repo root not found; checked: ${candidates.join(", ")}`);
}

export function loadResolvedEnv(): { envRaw: Record<string, string>; env: Env; loadedConfig: LoadedNexusConfig; secretResolver: SecretResolver } {
  const { envRaw, loadedConfig } = resolveRuntimeEnv();
  const secretResolver = createSecretResolver(envRaw);
  {
    for (const key of RUNTIME_SECRET_KEYS) {
      delete envRaw[key];
      try {
        const value = secretResolver.resolve(key);
        if (value !== undefined) envRaw[key] = value;
      } catch (error) {
        if (key === "GATEWAY_AUTH_TOKEN") throw error;
        console.warn(JSON.stringify({ tag: "nexus.runtime_secret_unavailable", name: key }));
      }
    }
  }

  const loadedEnv = loadEnv(envRaw);
  const resolvedNexusContextHome = (() => {
    const candidate = resolveNexusContextHome(loadedEnv.NEXUS_CONTEXT_HOME, loadedEnv.NEXUS_HOME);
    try {
      fs.mkdirSync(candidate, { recursive: true });
      return candidate;
    } catch (error) {
      throw new Error(`Cannot create NEXUS_CONTEXT_HOME: ${candidate}`, { cause: error });
    }
  })();
  const env: Env = {
    ...loadedEnv,
    NEXUS_CONTEXT_HOME: resolvedNexusContextHome,
    CODEX_HOME:
      loadedEnv.CODEX_HOME.trim().length > 0
        ? resolvePathLikeFromBase(loadedEnv.CODEX_HOME, loadedEnv.NEXUS_HOME)
        : defaultCodexHome(loadedEnv.NEXUS_HOME),
    OPENCODE_HOME:
      loadedEnv.OPENCODE_HOME.trim().length > 0
        ? resolvePathLikeFromBase(loadedEnv.OPENCODE_HOME, loadedEnv.NEXUS_HOME)
        : defaultOpencodeHome(loadedEnv.NEXUS_HOME),
    CLAUDE_HOME:
      loadedEnv.CLAUDE_HOME.trim().length > 0
        ? resolvePathLikeFromBase(loadedEnv.CLAUDE_HOME, loadedEnv.NEXUS_HOME)
        : defaultClaudeHome(loadedEnv.NEXUS_HOME),
    CODEX_WORKSPACE_PATH:
      loadedEnv.CODEX_WORKSPACE_PATH.trim().length > 0
        ? resolvePathLikeFromBase(loadedEnv.CODEX_WORKSPACE_PATH, loadedEnv.NEXUS_HOME)
        : defaultArtifactsDir(loadedEnv.NEXUS_HOME),
    SQLITE_PATH:
      loadedEnv.SQLITE_PATH.trim().length > 0
        ? resolvePathLikeFromBase(loadedEnv.SQLITE_PATH, loadedEnv.NEXUS_HOME)
        : defaultSqlitePath(loadedEnv.NEXUS_HOME)
  };

  return { envRaw, env, loadedConfig, secretResolver };
}

export function ensureRuntimeDirectories(env: Env): void {
  fs.mkdirSync(env.CODEX_HOME, { recursive: true });
  fs.mkdirSync(env.OPENCODE_HOME, { recursive: true });
  fs.mkdirSync(env.CLAUDE_HOME, { recursive: true });
  fs.mkdirSync(env.CODEX_WORKSPACE_PATH, { recursive: true });
  if (!env.SQLITE_PATH.startsWith(":")) {
    fs.mkdirSync(path.dirname(env.SQLITE_PATH), { recursive: true });
  }
}

export function logStartupPaths(repoRoot: string, env: Env): void {
  console.info(
    JSON.stringify(
      {
        tag: "nexus.startup_paths",
        repoRoot,
        nexusHome: env.NEXUS_HOME,
        nexusContextHome: resolveNexusContextHome(env.NEXUS_CONTEXT_HOME),
        codexHome: env.CODEX_HOME,
        opencodeHome: env.OPENCODE_HOME,
        claudeHome: env.CLAUDE_HOME,
        artifactsDir: env.CODEX_WORKSPACE_PATH,
        sqlitePath: env.SQLITE_PATH,
        nodeHome: os.homedir()
      },
      null,
      0
    )
  );
}
