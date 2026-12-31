import { spawnSync } from "node:child_process";
import { resolveRuntimeEnv } from "../src/config/runtime-env.js";
import { resolveSharedContextRoots } from "../src/context/shared-context-policy.js";
import { antigravityCliArgs, resolveOpencodeConfigPath } from "../src/config/paths.js";
import { isMcpEnabled, listSharedMcp, readSharedMcpRegistry, MCP_BACKENDS, type McpBackend } from "../src/context/shared-mcp.js";
import { buildBackendEnvironment } from "../src/config/child-env.js";
import { createSecretResolver } from "../src/config/secret-resolver.mjs";
import { claudeInventory, workspaceInventory } from "../src/context/workspace-connectors.js";
import path from "node:path";

const [backend, command, ...args] = process.argv.slice(2);
if (!backend || !MCP_BACKENDS.includes(backend as McpBackend) || !command || args.length === 0) {
  console.error("Invalid native MCP command");
  process.exit(2);
}
const { envRaw, loadedConfig } = resolveRuntimeEnv();
const roots = resolveSharedContextRoots(envRaw);
const userRoot = path.join(roots.nexusContextHome, "user");
const registry = readSharedMcpRegistry(userRoot);
const kind = backend as McpBackend;
const listArgs:Record<McpBackend,string[]> = {codex:["mcp","list"],claude:["mcp","list"],opencode:["mcp","list","--standalone"],antigravity:["plugin","list"]};
const relayLogin = (kind === "codex" || kind === "claude") &&
  args.length === 4 && args[0] === "mcp" && args[1] === "login" && args[2] === "--no-browser";
const interactive = (kind !== "antigravity" && args.length === 3 && args[0] === "mcp" &&
  args[1] === (kind === "opencode" ? "auth" : "login")) || relayLogin;
const nativeName = relayLogin ? args[3] : args[2];
const status = JSON.stringify(args) === JSON.stringify(listArgs[kind]);
function deny(code:string):never {
  console.error(JSON.stringify({error:code,backend:kind}));
  process.exit(2);
}
if (!interactive && !status) deny("invalid_native_mcp_operation");
if (loadedConfig.config && !loadedConfig.config.backends[kind].enabled) deny("backend_disabled");
const selected = interactive ? Object.entries(registry.connections).find(([,connection])=>connection.bindings[kind]?.nativeName===nativeName) : undefined;
if (interactive) {
  if (!selected) deny("shared_mcp_server_not_found");
  const [id,connection]=selected;
  if (!isMcpEnabled(registry,connection,kind)) deny("shared_mcp_server_disabled");
  if (connection.target.kind!=="http" || connection.target.auth.kind!=="native") deny("shared_mcp_native_oauth_not_applicable");
  const row = listSharedMcp({userRoot,homes:{codex:roots.codexHome,claude:roots.claudeHome,opencode:roots.opencodeHome},
    antigravityEnabled:false,nexusHome:roots.nexusHome}).find(item=>item.id===id);
  if (row?.backends[kind] !== "configured") deny("shared_mcp_publication_required");
}
const source = { ...envRaw, CODEX_HOME: roots.codexHome, CLAUDE_HOME: roots.claudeHome,
  CLAUDE_CONFIG_DIR: roots.claudeHome, OPENCODE_HOME: roots.opencodeHome,
  OPENCODE_CONFIG_DIR: roots.opencodeHome, OPENCODE_CONFIG: resolveOpencodeConfigPath(roots.opencodeHome)
};
const env = buildBackendEnvironment({
  backend: kind, source,
  nexusHome: roots.nexusHome,
  registry:interactive&&selected?{...registry,connections:{[selected[0]]:selected[1]}}:registry,
  resolver: createSecretResolver(envRaw),
  onUnavailable: (name, status) => console.error("MCP secret " + status + ": " + name)
});
const result = spawnSync(command, kind === "antigravity" ? antigravityCliArgs(roots.nexusHome, [...args, "--json"]) : args, { env, stdio: interactive ? "inherit" : ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: interactive ? undefined : 45000 });
if (!interactive) {
  // Only emit the known inventory/status lines, never native debug logs or
  // rendered request headers. Native plugin list is a registration observation.
  if (backend === "antigravity") {
    const output = result.stdout ?? "";
    const plugins: unknown = result.status === 0 ? JSON.parse(output) : null;
    if (!Array.isArray(plugins)) deny("plugin_list_unavailable");
    console.log(JSON.stringify({ backend, statusScope: "plugin_registration",
      workspace: workspaceInventory("antigravity", plugins),
      registered: plugins.some(p => p?.name === "nexus-interactive"), exitCode: result.status }));
  } else {
    const output = result.stdout ?? "";
    const lines = output.replace(/\x1b\[[0-9;]*m/g, "").split(/\r?\n/);
    const missingReason = lines.some(line => /^\s*No MCP servers configured\.?\s*$/i.test(line))
      ? "cli_catalog_empty"
      : "cli_server_not_listed";
    const servers = Object.entries(registry.connections).filter(([,connection])=>isMcpEnabled(registry,connection,kind)).map(([id,connection]) => {
      const name=connection.bindings[kind]!.nativeName;
      const line = lines.find(line => line.trimStart().startsWith(name + ":") || line.trimStart().startsWith(name + " ") || line.trimStart().slice(1).trimStart().startsWith(name + " "));
      const status = !line ? "not_reported" : /needs authentication|not authenticated|not logged in|unauthorized|auth required/i.test(line) ? "needs_authentication" : /connected|✓|✔/i.test(line) && !/disconnected|failed|error/i.test(line) ? "connected" : /failed|error|disconnected/i.test(line) ? "failed" : "unknown";
      return { id, name, status, ...(status === "not_reported" ? { reason: missingReason } : {}) };
    });
    console.log(JSON.stringify({ backend, statusScope: "native_cli", servers, workspace: kind === "claude" && result.status === 0 ? claudeInventory(lines) : undefined, exitCode: result.status }));
  }
}
process.exitCode = result.status ?? 1;
