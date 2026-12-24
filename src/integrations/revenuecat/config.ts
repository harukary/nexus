import os from "node:os";
import path from "node:path";

import { readRepoJsonConfig } from "../../config/repo-config.js";

export const DEFAULT_REVENUECAT_MCP_URL = "https://mcp.revenuecat.ai/mcp";
export const DEFAULT_REVENUECAT_API_KEY_ENV = "RC_AUTH_TOKEN";
export const DEFAULT_REVENUECAT_OAUTH_TOKEN_URL = "https://api.revenuecat.com/oauth2/token";
export const REVENUECAT_SHARED_BITWARDEN_KEY = "REVENUECAT_SHARED__OAUTH_JSON";

export interface RepoRevenueCatConfig {
  apiKeyEnv?: string;
  mcpUrl?: string;
  projectId?: string;
  appId?: string;
}

export interface RevenueCatResolvedConfig {
  apiKeyEnv: string;
  mcpUrl: string;
  sharedOAuthPath: string;
  repoConfig: RepoRevenueCatConfig;
}

export function resolveSharedRevenueCatOAuthPath(): string {
  const nexusHome = process.env.NEXUS_HOME?.trim() || path.join(os.homedir(), ".nexus");
  return path.join(nexusHome, "artifacts", "secrets", "revenuecat", "oauth.json");
}

export function loadRepoRevenueCatConfig(startDir = process.cwd()): RepoRevenueCatConfig {
  return readRepoJsonConfig<RepoRevenueCatConfig>(startDir, path.join(".codex", "revenuecat.json")) ?? {};
}

export function resolveRevenueCatConfig(input: {
  explicitApiKeyEnv?: string;
  explicitMcpUrl?: string;
  startDir?: string;
}): RevenueCatResolvedConfig {
  const repoConfig = loadRepoRevenueCatConfig(input.startDir);
  const apiKeyEnv =
    input.explicitApiKeyEnv?.trim() ||
    repoConfig.apiKeyEnv?.trim() ||
    DEFAULT_REVENUECAT_API_KEY_ENV;
  const mcpUrl =
    input.explicitMcpUrl?.trim() ||
    repoConfig.mcpUrl?.trim() ||
    DEFAULT_REVENUECAT_MCP_URL;

  return {
    apiKeyEnv,
    mcpUrl,
    sharedOAuthPath: resolveSharedRevenueCatOAuthPath(),
    repoConfig
  };
}
