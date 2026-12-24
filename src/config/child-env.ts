import os from "node:os";
import path from "node:path";
import { BITWARDEN_BOOTSTRAP_KEYS, RUNTIME_SECRET_KEYS, SecretResolutionError } from "./secret-resolver.mjs";
import { isMcpEnabled, type McpBackend, type SharedMcpRegistry } from "../context/shared-mcp.js";
import { MCP_GATEWAY_TOKEN_ENV, mcpGatewayBackendToken, readMcpGatewayConfig } from "../context/mcp-gateway-config.js";
import type { SecretResolver } from "./secret-resolver.mjs";

import { safeChildEnvironment } from "./secret-resolver.mjs";
export { safeChildEnvironment } from "./secret-resolver.mjs";

/** The daemon owns these installation coordinates. Children must not inherit
 * a stale installation selection from the process which started the daemon. */
export function localHostCliEnvironment(input:{
  nexusHome:string;contextHome:string;repoRoot:string;workspaceDir:string;gatewayPort:number;
  source?:NodeJS.ProcessEnv;
}):NodeJS.ProcessEnv{
  const env=safeChildEnvironment(input.source);
  return {...env,NEXUS_HOME:input.nexusHome,NEXUS_CONTEXT_HOME:input.contextHome,
    NEXUS_REPO_ROOT:input.repoRoot,NEXUS_WORKSPACE_DIR:input.workspaceDir,
    NEXUS_BASE_URL:"http://127.0.0.1:"+input.gatewayPort,
    PATH:[path.join(input.repoRoot,"bin"),path.join(input.nexusHome,"bin"),
      "/opt/homebrew/bin","/usr/local/bin",path.join(env.HOME??os.homedir(),".local/bin"),env.PATH]
      .filter(Boolean).join(path.delimiter)};
}

const backendKeys: Record<McpBackend, readonly string[]> = {
  codex: ["CODEX_HOME"],
  claude: ["CLAUDE_HOME", "CLAUDE_CONFIG_DIR", "ANTHROPIC_BASE_URL"],
  opencode: ["OPENCODE_HOME", "OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR"],
  antigravity: []
};
const backendSecretKeys: Record<McpBackend, readonly string[]> = {
  codex: ["OPENAI_API_KEY", "OPENROUTER_API_KEY"],
  claude: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"],
  opencode: ["OPENAI_API_KEY", "OPENROUTER_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY"],
  antigravity: []
};

export function mcpSecretNames(registry: SharedMcpRegistry, backend: McpBackend): string[] {
  const keys = new Set<string>();
  for (const connection of Object.values(registry.connections)) {
    if (!isMcpEnabled(registry,connection,backend)) continue;
    const target=connection.target;
    if (target.kind==="http") {
      if (target.auth.kind==="bearer") keys.add(target.auth.secretEnv);
    } else {
      for (const key of target.envVars??[]) keys.add(key);
    }
  }
  return [...keys];
}

export function buildBackendEnvironment(input: {
  backend: McpBackend;
  source: NodeJS.ProcessEnv;
  registry: SharedMcpRegistry;
  resolver: SecretResolver;
  nexusHome?: string;
  onUnavailable?: (name: string, status: string) => void;
}): NodeJS.ProcessEnv {
  const result = safeChildEnvironment(input.source);
  for (const key of backendKeys[input.backend]) {
    if (input.source[key] !== undefined) result[key] = input.source[key];
  }
  for (const key of backendSecretKeys[input.backend]) {
    try {
      const value = input.resolver.resolve(key);
      if (value !== undefined) result[key] = value;
    } catch (error) {
      input.onUnavailable?.(key, error instanceof SecretResolutionError ? error.code : "unavailable");
    }
  }
  const forbidden = new Set([...RUNTIME_SECRET_KEYS, ...BITWARDEN_BOOTSTRAP_KEYS, MCP_GATEWAY_TOKEN_ENV]);
  // Antigravity's plugin variables are native user-prompted credentials, not
  // environment references. Do not inject keys it cannot consume.
  if (input.backend === "antigravity") return result;
  if (input.nexusHome) {
    const gatewayConfig = readMcpGatewayConfig(input.nexusHome);
    if (gatewayConfig) {
      result[MCP_GATEWAY_TOKEN_ENV] = mcpGatewayBackendToken(gatewayConfig, input.backend);
    }
  }
  for (const name of mcpSecretNames(input.registry, input.backend)) {
    if (forbidden.has(name)) {
      input.onUnavailable?.(name, "reserved");
      continue;
    }
    try {
      const value = input.resolver.resolve(name);
      if (value !== undefined) result[name] = value;
      else input.onUnavailable?.(name, "missing");
    } catch (error) {
      input.onUnavailable?.(name, error instanceof SecretResolutionError ? error.code : "unavailable");
    }
  }
  return result;
}
