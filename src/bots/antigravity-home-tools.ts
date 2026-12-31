import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { readPublishedAntigravityAcpMcp, resolveAntigravityPluginPath } from "../context/antigravity-context.js";
import { assertSyncPathWithinRoot, syncTree, writeGeneratedFile } from "../context/sync-tree.js";
import type { BotToolFilter } from "./types.js";

/**
 * agy has no per-session tool settings. A plugin in the session cwd replaces the
 * published `nexus-interactive` plugin, and `.agents/skills.json` excludes other
 * Skills, so both live in the Bot Home. The dedicated agy directory keeps
 * standalone agy configuration out of these sessions.
 */
const PLUGIN_NAME = "nexus-interactive";
const OWNER = "nexus-bot-home-tools\n";

export interface AntigravityHomeToolsInput {
  botHome: string;
  antigravityHome: string;
  userRoot: string;
  nexusHome: string;
  isAllowedMcp?: (name: string) => boolean;
  skills?: BotToolFilter;
  isAllowedSkill: (name: string) => boolean;
}

function skillName(directory: string): string | null {
  let text: string;
  try {
    text = fs.readFileSync(path.join(directory, "SKILL.md"), "utf8");
  } catch {
    return null;
  }
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1];
  try {
    const name = frontmatter ? (parseYaml(frontmatter) as { name?: unknown } | null)?.name : undefined;
    if (typeof name === "string" && name.trim()) return name.trim();
  } catch {
    // agy falls back to the directory name too.
  }
  return path.basename(directory);
}

function skillsIn(root: string): Array<{ name: string; directory: string }> {
  let entries: string[];
  try {
    entries = fs.readdirSync(root);
  } catch {
    return [];
  }
  return entries.sort().flatMap((entry) => {
    const directory = path.join(root, entry);
    const name = skillName(directory);
    return name ? [{ name, directory }] : [];
  });
}

function preparePaths(botHome: string) {
  const agents = path.join(botHome, ".agents");
  const paths = {
    agents,
    plugin: path.join(agents, "plugins", PLUGIN_NAME),
    skillsJson: path.join(agents, "skills.json"),
    // Holds the exact skills.json Nexus wrote, so an edited or foreign file is never replaced.
    skillsMarker: path.join(agents, ".nexus-home-skills")
  };
  for (const target of Object.values(paths)) assertSyncPathWithinRoot(botHome, target);
  return paths;
}

const read = (file: string): string | null => fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;

function writeSkillsExclusion(paths: ReturnType<typeof preparePaths>, excluded: string[]): void {
  const current = read(paths.skillsJson);
  if (current !== null && current !== read(paths.skillsMarker)) {
    throw new Error("bot_home_tools_conflict: .agents/skills.json in the Bot Home is not managed by Nexus");
  }
  if (!excluded.length) {
    fs.rmSync(paths.skillsJson, { force: true });
    fs.rmSync(paths.skillsMarker, { force: true });
    return;
  }
  const content = JSON.stringify({ exclude: excluded }, null, 2) + "\n";
  fs.mkdirSync(paths.agents, { recursive: true });
  writeGeneratedFile(paths.skillsMarker, content);
  writeGeneratedFile(paths.skillsJson, content);
}

function ownsPlugin(plugin: string): boolean {
  if (!fs.existsSync(plugin)) return false;
  if (read(path.join(plugin, ".nexus-owner")) !== OWNER) {
    throw new Error("bot_home_tools_conflict: .agents/plugins/nexus-interactive in the Bot Home is not managed by Nexus");
  }
  return true;
}

/** Removes only what Nexus generated; used when the Bot no longer narrows its tools. */
export function clearAntigravityHomeTools(botHome: string): void {
  const paths = preparePaths(botHome);
  if (fs.existsSync(paths.skillsMarker)) writeSkillsExclusion(paths, []);
  if (read(path.join(paths.plugin, ".nexus-owner")) === OWNER) fs.rmSync(paths.plugin, { recursive: true, force: true });
}

export function projectAntigravityHomeTools(input: AntigravityHomeToolsInput): void {
  const paths = preparePaths(input.botHome);
  const published = resolveAntigravityPluginPath(input.antigravityHome);
  const filterable = [
    path.join(input.antigravityHome, "config", "skills"),
    path.join(input.antigravityHome, ".agents", "skills"),
    path.join(published, "skills")
  ].flatMap(skillsIn);
  const additional = [
    path.join(input.antigravityHome, "skills"),
    path.join(input.antigravityHome, "antigravity-cli", "skills")
  ].flatMap(skillsIn);
  const sharedNames = new Set([...filterable, ...additional].map(({ name }) => name));
  const collisions = skillsIn(path.join(input.botHome, ".agents", "skills"))
    .map(({ name }) => name).filter((name) => sharedNames.has(name));
  if (collisions.length) {
    throw new Error("bot_home_tools_conflict: Rename Bot Skills that match shared Antigravity Skills: " + collisions.join(", "));
  }
  if (!input.skills && !input.isAllowedMcp) {
    clearAntigravityHomeTools(input.botHome);
    return;
  }
  writeSkillsExclusion(paths, [...new Set(filterable.map(({ name }) => name).filter((name) => !input.isAllowedSkill(name)))].sort());

  const owned = ownsPlugin(paths.plugin);
  if (read(path.join(published, ".nexus-owner")) !== path.resolve(input.userRoot) + "\n") {
    if (owned) fs.rmSync(paths.plugin, { recursive: true, force: true });
    return;
  }
  fs.mkdirSync(path.dirname(paths.plugin), { recursive: true });
  const staging = fs.mkdtempSync(path.join(paths.agents, ".nexus-plugin-"));
  try {
    for (const entry of ["plugin.json", "rules", "prompts"]) {
      const source = path.join(published, entry);
      if (fs.existsSync(source)) fs.cpSync(source, path.join(staging, entry), { recursive: true });
    }
    for (const skill of skillsIn(path.join(published, "skills"))) {
      if (input.isAllowedSkill(skill.name)) {
        fs.cpSync(skill.directory, path.join(staging, "skills", path.basename(skill.directory)), { recursive: true });
      }
    }
    const config = read(path.join(published, "mcp_config.json"));
    if (config !== null) {
      // Gateway servers reach the session through `session/new`; a copy here would
      // reappear under a `nexus-interactive_<name>` alias that the filter never sees.
      const gateway = new Set(readPublishedAntigravityAcpMcp(input.userRoot, input.nexusHome, input.antigravityHome)
        .map((server) => server.name));
      const servers = Object.entries((JSON.parse(config) as { mcpServers: Record<string, unknown> }).mcpServers)
        .filter(([name]) => !gateway.has(name) && (input.isAllowedMcp?.(name) ?? true));
      if (servers.length) {
        fs.writeFileSync(path.join(staging, "mcp_config.json"),
          JSON.stringify({ mcpServers: Object.fromEntries(servers) }, null, 2) + "\n", { mode: 0o600 });
      }
    }
    if (!owned) {
      fs.mkdirSync(paths.plugin, { recursive: true, mode: 0o700 });
      writeGeneratedFile(path.join(paths.plugin, ".nexus-owner"), OWNER);
    }
    syncTree({ sourceDir: staging, targetDir: paths.plugin, manifestPath: path.join(paths.plugin, ".nexus-files") });
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}
