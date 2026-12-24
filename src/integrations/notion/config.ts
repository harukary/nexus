import fs from "node:fs";
import path from "node:path";

import { defaultNexusHome } from "../../config/paths.js";
import { readRepoJsonConfig } from "../../config/repo-config.js";

export const NOTION_MCP_URL = "https://mcp.notion.com/mcp";
export const NOTION_KEYCHAIN_SERVICE = "nexus.notion.mcp.oauth";
export const DEFAULT_NOTION_PROFILE = "default";

export interface PendingNotionLogin {
  redirectUri: string;
  expectedState: string;
  authorizationUrl: string;
  startedAt: string;
}

export interface NotionCliConfig {
  lastAuthAt?: string;
  pendingLogin?: PendingNotionLogin;
  lastAuthAtByProfile?: Record<string, string>;
  pendingLoginByProfile?: Record<string, PendingNotionLogin>;
}

interface RepoNotionConfig {
  profile?: string;
}

export function notionConfigPath(): string {
  const nexusHome = process.env.NEXUS_HOME?.trim() || defaultNexusHome();
  return path.join(nexusHome, "data", "notion-cli.json");
}

export function loadNotionConfig(): NotionCliConfig {
  const configPath = notionConfigPath();
  if (!fs.existsSync(configPath)) {
    return {};
  }

  try {
    const raw = fs.readFileSync(configPath, "utf8");
    const parsed = JSON.parse(raw) as NotionCliConfig;
    return parsed ?? {};
  } catch {
    return {};
  }
}

export function saveNotionConfig(config: NotionCliConfig): void {
  const configPath = notionConfigPath();
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
}

export function loadRepoNotionProfile(startDir = process.cwd()): string | undefined {
  const parsed = readRepoJsonConfig<RepoNotionConfig>(startDir, path.join(".codex", "notion.json"));
  const profile = parsed?.profile?.trim();
  return profile ? profile : undefined;
}

export function resolveNotionProfile(explicitProfile?: string, startDir = process.cwd()): string {
  const profile = explicitProfile?.trim() || loadRepoNotionProfile(startDir) || DEFAULT_NOTION_PROFILE;
  return profile;
}

export function loadLastAuthAt(profile: string): string | undefined {
  const config = loadNotionConfig();
  if (config.lastAuthAtByProfile?.[profile]) {
    return config.lastAuthAtByProfile[profile];
  }
  if (profile === DEFAULT_NOTION_PROFILE) {
    return config.lastAuthAt;
  }
  return undefined;
}

export function saveLastAuthAt(profile: string, lastAuthAt: string): void {
  const config = loadNotionConfig();
  saveNotionConfig({
    ...config,
    lastAuthAtByProfile: {
      ...(config.lastAuthAtByProfile ?? {}),
      [profile]: lastAuthAt
    }
  });
}

export function loadPendingLogin(profile: string): PendingNotionLogin | undefined {
  const config = loadNotionConfig();
  if (config.pendingLoginByProfile?.[profile]) {
    return config.pendingLoginByProfile[profile];
  }
  if (profile === DEFAULT_NOTION_PROFILE) {
    return config.pendingLogin;
  }
  return undefined;
}

export function savePendingLogin(profile: string, pendingLogin: PendingNotionLogin | undefined): void {
  const config = loadNotionConfig();
  const pendingLoginByProfile = { ...(config.pendingLoginByProfile ?? {}) };
  if (pendingLogin) {
    pendingLoginByProfile[profile] = pendingLogin;
  } else {
    delete pendingLoginByProfile[profile];
  }

  const nextConfig: NotionCliConfig = {
    ...config,
    pendingLoginByProfile
  };
  if (profile === DEFAULT_NOTION_PROFILE) {
    delete nextConfig.pendingLogin;
  }
  saveNotionConfig(nextConfig);
}
