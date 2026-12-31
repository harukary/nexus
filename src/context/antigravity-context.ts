import fs from "node:fs";
import { resolveAntigravityHome } from "../config/paths.js";
import path from "node:path";
import { resolveSkillEnabled, type NexusConfig } from "../config/product-config.js";
import { listFilesRecursively } from "./shared-context-policy.js";
import { assertSyncPathWithinRoot, readLineManifest, syncTree, writeGeneratedFile } from "./sync-tree.js";
import { mcpBackendEnabled, projectSharedMcp, readSharedMcpRegistry } from "./shared-mcp.js";
import { MCP_GATEWAY_PATH_PREFIX, mcpGatewayBackendToken, readMcpGatewayConfig } from "./mcp-gateway-config.js";
import { z } from "zod";

const pluginName = "nexus-interactive";
const ownerFilename = ".nexus-owner";
const manifestFilename = ".nexus-files";

export type AntigravityContextResult = {
  pluginPath: string;
  skills: string[];
  mcpServerCount: number;
  filesSynced: number;
  filesDeleted: number;
};

type Input = {
  home: string;
  userRoot: string;
  skillsDir: string;
  agentsPath: string;
  promptsDir: string;
  config: NexusConfig | null;
  nexusHome?:string;
};

export function resolveAntigravityPluginPath(home: string): string {
  return path.join(home, "config", "plugins", pluginName);
}

const publishedMcpSchema = z.object({
  mcpServers: z.record(z.string(), z.unknown()),
});
const publishedHttpServerSchema = z.object({
  serverUrl: z.string(),
  headers: z.object({ Authorization: z.string() }),
});

export function readPublishedAntigravityAcpMcp(userRoot: string, nexusHome: string, home = resolveAntigravityHome(nexusHome)) {
  const gateway = readMcpGatewayConfig(nexusHome);
  if (!gateway) return [];
  const plugin = resolveAntigravityPluginPath(home);
  const auth = "Bearer " + mcpGatewayBackendToken(gateway, "antigravity");
  const prefix = `http://127.0.0.1:${gateway.port}${MCP_GATEWAY_PATH_PREFIX}`;
  try {
    const owner = path.join(plugin, ownerFilename);
    const file = path.join(plugin, "mcp_config.json");
    assertSyncPathWithinRoot(home, owner);
    assertSyncPathWithinRoot(home, file);
    if (fs.readFileSync(owner, "utf8") !== path.resolve(userRoot) + "\n") return [];
    const published = publishedMcpSchema.parse(JSON.parse(fs.readFileSync(file, "utf8")));
    return Object.entries(published.mcpServers).flatMap(([name, value]) => {
      const server = publishedHttpServerSchema.safeParse(value);
      if (!server.success) return [];
      const { serverUrl, headers } = server.data;
      if (headers.Authorization !== auth || !serverUrl.startsWith(prefix) ||
          !/^mcp_[a-f0-9]{32}$/.test(serverUrl.slice(prefix.length))) return [];
      return [{ type: "http" as const, name, url: serverUrl, headers: [{ name: "Authorization", value: auth }] }];
    });
  } catch {
    return [];
  }
}

export function readPrivateAntigravityMcpServers(userRoot: string): Record<string, unknown> {
  const mcpSource = path.join(userRoot, "config", "antigravity", "mcp_config.json");
  const stat = fs.lstatSync(mcpSource, { throwIfNoEntry: false });
  if (!stat) return {};
  assertSyncPathWithinRoot(userRoot, mcpSource);
  if (!stat.isFile()) throw new Error("Antigravity MCP configuration must be a regular file");
  let value: unknown;
  try {
    value = JSON.parse(fs.readFileSync(mcpSource, "utf8"));
  } catch {
    throw new Error("Invalid Antigravity MCP configuration JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      !("mcpServers" in value) || !value.mcpServers || typeof value.mcpServers !== "object" ||
      Array.isArray(value.mcpServers) || Object.keys(value).length !== 1 ||
      Object.values(value.mcpServers).some((server) => !server || typeof server !== "object" || Array.isArray(server))) {
    throw new Error("Antigravity MCP configuration must contain a native mcpServers object");
  }
  return value.mcpServers as Record<string, unknown>;
}

/** Compose managed native rules and skills. Never install hooks or agent executables. */
function preparePlugin(input: Input): { root: string; skills: string[]; mcpServerCount: number; active: boolean } {
  const root = fs.mkdtempSync(path.join(path.dirname(input.skillsDir), "antigravity-plugin-"));
  try {
    const backend = input.config?.backends.antigravity;
    const available = fs.readdirSync(input.skillsDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && fs.existsSync(path.join(input.skillsDir, entry.name, "SKILL.md")))
      .map(entry => entry.name);
    const skills = backend?.enabled ? available.sort() : [];
    if (backend?.enabled) {
      fs.mkdirSync(path.join(root, "rules"), { recursive: true });
      fs.copyFileSync(input.agentsPath, path.join(root, "rules", "AGENTS.md"));
      if (fs.existsSync(input.promptsDir)) fs.cpSync(input.promptsDir, path.join(root, "prompts"), { recursive: true });
    }
    const selected: string[] = [];
    for (const name of skills) {
      if (!resolveSkillEnabled(input.config, name).enabled) continue;
      const source = path.join(input.skillsDir, name);
      if (!fs.existsSync(path.join(source, "SKILL.md"))) throw new Error(`Antigravity Skill not found: ${name}`);
      const destination = path.join(root, "skills", name);
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.cpSync(source, destination, { recursive: true, preserveTimestamps: true, errorOnExist: true, force: false });
      selected.push(name);
    }

    const registry = readSharedMcpRegistry(input.userRoot);
    const sharedServers = backend?.enabled ? projectSharedMcp(registry, "antigravity",input.nexusHome) : {};
    const nativeServers = backend?.enabled && mcpBackendEnabled(registry, "antigravity")
      ? readPrivateAntigravityMcpServers(input.userRoot) : {};
    for (const connection of Object.values(registry.connections)) {
      const name=connection.bindings.antigravity?.nativeName;
      if (name && Object.hasOwn(nativeServers, name)) throw new Error(`Antigravity MCP name conflicts with the native private configuration: ${name}`);
    }
    const mcpServers = { ...nativeServers, ...sharedServers };
    const mcpServerCount = Object.keys(mcpServers).length;
    if (mcpServerCount) fs.writeFileSync(path.join(root, "mcp_config.json"), JSON.stringify({ mcpServers }, null, 2) + "\n", { mode: 0o600 });
    const active = backend?.enabled === true;
    if (active) {
      fs.writeFileSync(path.join(root, "plugin.json"), JSON.stringify({
        name: pluginName, displayName: "Nexus Interactive", version: "1.0.0",
        description: "Managed Nexus rules, Skills, prompt resources and MCP servers."
      }, null, 2) + "\n");
    }
    return { root, skills: selected, mcpServerCount, active };
  } catch (error) {
    fs.rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

function pluginPaths(input: Pick<Input, "home" | "userRoot">) {
  const pluginPath = resolveAntigravityPluginPath(input.home);
  return {
    pluginPath, ownerPath: path.join(pluginPath, ownerFilename), manifestPath: path.join(pluginPath, manifestFilename),
    owner: path.resolve(input.userRoot) + "\n"
  };
}

function existingOwnership(input: Pick<Input, "home" | "userRoot">, paths: ReturnType<typeof pluginPaths>, active: boolean): boolean {
  if (!fs.lstatSync(paths.pluginPath, { throwIfNoEntry: false })) return false;
  assertSyncPathWithinRoot(input.home, paths.pluginPath);
  assertSyncPathWithinRoot(input.home, paths.ownerPath);
  assertSyncPathWithinRoot(input.home, paths.manifestPath);
  const owned = fs.existsSync(paths.ownerPath) && fs.readFileSync(paths.ownerPath, "utf8") === paths.owner;
  if (!owned && active) throw new Error("Antigravity plugin already exists and is not owned by this Context");
  if (!owned) return false;
  const managed = new Set([ownerFilename, manifestFilename, ...readLineManifest(paths.manifestPath)]);
  if (listFilesRecursively(paths.pluginPath, { rejectSymlinks: true }).some((file) => !managed.has(file))) {
    throw new Error("Antigravity plugin contains unmanaged files; resolve the conflict before publishing");
  }
  return true;
}

export function syncAntigravityContext(input: Input): AntigravityContextResult | undefined {
  const prepared = preparePlugin(input);
  try {
    const paths = pluginPaths(input);
    const owned = existingOwnership(input, paths, prepared.active);
    if (!prepared.active && !owned) return;
    assertSyncPathWithinRoot(input.home, paths.pluginPath);
    if (!owned) {
      fs.mkdirSync(paths.pluginPath, { recursive: true });
      writeGeneratedFile(paths.ownerPath, paths.owner);
    }
    const result = syncTree({ sourceDir: prepared.root, targetDir: paths.pluginPath, manifestPath: paths.manifestPath });
    if (!prepared.active) {
      fs.rmSync(paths.manifestPath, { force: true });
      fs.rmSync(paths.ownerPath, { force: true });
      // Only the generated directory is removed; no native or unmanaged plugins are touched.
      fs.rmdirSync(paths.pluginPath);
    }
    return { pluginPath: paths.pluginPath, skills: prepared.skills, mcpServerCount: prepared.mcpServerCount,
      filesSynced: result.synced, filesDeleted: result.deleted };
  } finally {
    fs.rmSync(prepared.root, { recursive: true, force: true });
  }
}

/** Read-only parity check; shares the exact selection and composition rules with publication. */
export function checkAntigravityContext(input: Input): string | undefined {
  const prepared = preparePlugin(input);
  try {
    const paths = pluginPaths(input);
    const owned = existingOwnership(input, paths, prepared.active);
    if (!prepared.active && !owned) return;
    if (!prepared.active || !owned) throw new Error("Antigravity managed plugin is not in sync");
    const expected = listFilesRecursively(prepared.root, { rejectSymlinks: true });
    if (JSON.stringify(expected) !== JSON.stringify(readLineManifest(paths.manifestPath).sort())) {
      throw new Error("Antigravity plugin manifest is not in sync");
    }
    for (const relative of expected) {
      const target = path.join(paths.pluginPath, relative);
      assertSyncPathWithinRoot(paths.pluginPath, target);
      if (!fs.existsSync(target) || !fs.readFileSync(path.join(prepared.root, relative)).equals(fs.readFileSync(target))) {
        throw new Error("Antigravity plugin contents are not in sync");
      }
    }
    return "Antigravity native plugin";
  } finally {
    fs.rmSync(prepared.root, { recursive: true, force: true });
  }
}

/** Only the explicitly selected legacy directory is eligible for this offline cleanup. */
export function removeLegacyAntigravityPlugin(home: string, userRoot: string): boolean {
  const input = { home, userRoot };
  const paths = pluginPaths(input);
  if (!existingOwnership(input, paths, false)) return false;
  if (!fs.lstatSync(paths.manifestPath, { throwIfNoEntry: false })?.isFile()) {
    throw new Error("Missing legacy Antigravity plugin manifest");
  }
  fs.rmSync(paths.pluginPath, { recursive: true });
  return true;
}
