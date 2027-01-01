/**
 * What a Bot Home loads on its current backend, derived from the same sources
 * Home turns use. Anything the Host cannot observe is listed as unknown.
 */
import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import type { BackendKind } from "../backends/port.js";
import { claudeSkillNames, personalClaudeSkillNames } from "../backends/claude/skill-settings.js";
import { skillDirectoryNames } from "../backends/skill-paths.js";
import { resolveAntigravityPluginPath } from "../context/antigravity-context.js";
import { codexFeaturesConfig, nativeConfig, nativeServers, readSharedMcpRegistry } from "../context/shared-mcp.js";
import {
  botToolNameSchema,
  claudeConnectorsAllowed,
  CLAUDE_CONNECTORS_NAME,
  effectiveFilters,
  isAllowedByFilter
} from "./home-tool-profile.js";
import type { BotHomeContents, BotHomeItem, BotHomeItemSource, BotHomeItemLock, BotRecord, BotToolFilter } from "./types.js";

export interface BotHomeRuntimeSkill {
  name: string;
  path?: string;
  scope?: string;
  enabled?: boolean;
  builtin?: boolean;
}

export interface BotHomeContentsInput {
  bot: Pick<BotRecord, "homeToolProfile">;
  backend: BackendKind | null;
  /** Canonical Bot Home directory. */
  botHome: string;
  homes: { codex: string; claude: string; opencode: string; antigravity: string };
  /** Root of the shared Context sources, which records shared MCP ownership. */
  userRoot: string;
  /** The operator's HOME, whose personal Skills and instructions Nexus keeps out. */
  operatorHome: string;
  /** Native catalog of the current backend. Rejects when it cannot be read. */
  runtimeSkills?: (cwd: string) => Promise<BotHomeRuntimeSkill[]>;
}

type Filters = { mcp?: BotToolFilter; skills?: BotToolFilter };

const APPLIES: Record<BackendKind, NonNullable<BotHomeContents["appliesOn"]>> = {
  claude: { skill: "next_turn", mcp: "next_turn" },
  codex: { skill: "next_session", mcp: "next_session" },
  opencode: { skill: "next_turn", mcp: "next_session" },
  antigravity: { skill: "next_session", mcp: "next_session" }
};

const real = (file: string): string => {
  try {
    return fs.realpathSync.native(file);
  } catch {
    return path.resolve(file);
  }
};

const within = (root: string, file: string): boolean => {
  const relative = path.relative(real(root), real(file));
  return relative !== "" && !relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative);
};

const isFile = (file: string): boolean => fs.statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;

/** `directory` and each parent, nearest first. */
function ancestors(directory: string): string[] {
  const result = [directory];
  for (let current = directory; path.dirname(current) !== current;) {
    current = path.dirname(current);
    result.push(current);
  }
  return result;
}

const unknownGroup = (kind: BotHomeItem["kind"], source: BotHomeItemSource): BotHomeItem =>
  ({ kind, name: null, source, enabled: null, canTurnOff: false, lock: "unobserved" });

const locked = (item: Omit<BotHomeItem, "canTurnOff" | "lock">, lock: BotHomeItemLock): BotHomeItem =>
  ({ ...item, canTurnOff: false, lock });

/** A Skill or MCP server that the Home filter controls by name. */
function filtered(kind: "skill" | "mcp", name: string, source: BotHomeItemSource, filter: BotToolFilter | undefined): BotHomeItem {
  const item = { kind, name, source, enabled: !filter || isAllowedByFilter(name, filter) };
  return botToolNameSchema.safeParse(name).success ? { ...item, canTurnOff: true } : locked(item, "name_unsupported");
}

function instructionItems(input: BotHomeContentsInput, backend: BackendKind): BotHomeItem[] {
  const items: BotHomeItem[] = [];
  const add = (name: string, source: BotHomeItemSource, enabled: boolean | null = true, note?: BotHomeItem["note"]) =>
    items.push(locked({ kind: "instructions", name, source, enabled, ...(note ? { note } : {}) }, "instructions"));
  const { botHome, homes, operatorHome } = input;

  const shared = {
    codex: path.join(homes.codex, "AGENTS.md"),
    claude: path.join(homes.claude, "CLAUDE.md"),
    opencode: path.join(homes.opencode, "AGENTS.md"),
    antigravity: path.join(resolveAntigravityPluginPath(homes.antigravity), "rules", "AGENTS.md")
  }[backend];
  if (isFile(shared)) add(path.basename(shared), "shared");

  const own = (name: string) => path.join(botHome, name);
  if (backend === "claude") {
    // Claude Code reads AGENTS.md only through the import in CLAUDE.md.
    const entry = isFile(own("CLAUDE.md")) ? fs.readFileSync(own("CLAUDE.md"), "utf8") : "";
    if (isFile(own("AGENTS.md"))) add("AGENTS.md", "bot", entry.includes("@AGENTS.md") ? true : null);
    if (entry.trim() && entry.trim() !== "@AGENTS.md") add("CLAUDE.md", "bot");
    for (const name of ["CLAUDE.local.md", path.join(".claude", "CLAUDE.md")]) if (isFile(own(name))) add(name, "bot");
  } else if (isFile(own("AGENTS.md"))) {
    add("AGENTS.md", "bot");
  }
  if (isFile(own("MEMORY.md"))) add("MEMORY.md", "bot", true, "first_input");

  const parents = ancestors(botHome).slice(1);
  const found = (directory: string, name: string, enabled: boolean | null) => {
    const file = path.join(directory, name);
    if (isFile(file)) add(path.relative(botHome, file), "project", enabled);
  };
  if (backend === "claude") {
    const personal = new Set([operatorHome, real(operatorHome)].map((root) => path.join(root, ".claude", "CLAUDE.md")));
    for (const directory of parents) {
      for (const name of ["CLAUDE.md", "CLAUDE.local.md", path.join(".claude", "CLAUDE.md")]) {
        const file = path.join(directory, name);
        // CLAUDE_HOME can sit above the Bot Home; its file is already listed as shared.
        if (!personal.has(file) && real(file) !== real(shared)) found(directory, name, true);
      }
    }
    // Claude Code's own memory is keyed internally by project.
    items.push(unknownGroup("instructions", "builtin"));
  } else if (backend === "codex") {
    // Codex walks from the repository root down to the cwd, and nowhere outside git.
    const all = ancestors(botHome);
    const root = all.findIndex((directory) => fs.existsSync(path.join(directory, ".git")));
    for (const directory of root > 0 ? all.slice(1, root + 1) : []) {
      found(directory, isFile(path.join(directory, "AGENTS.override.md")) ? "AGENTS.override.md" : "AGENTS.md", true);
    }
  } else {
    // How far these backends walk up has not been confirmed.
    for (const directory of parents) found(directory, "AGENTS.md", null);
  }
  return items;
}

function antigravitySkillName(directory: string): string {
  try {
    const text = fs.readFileSync(path.join(directory, "SKILL.md"), "utf8");
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1];
    const name = frontmatter ? (parseYaml(frontmatter) as { name?: unknown } | null)?.name : undefined;
    if (typeof name === "string" && name.trim()) return name.trim();
  } catch {
    // agy falls back to the directory name too.
  }
  return path.basename(directory);
}

const antigravitySkills = (root: string): string[] =>
  skillDirectoryNames(root).map((name) => antigravitySkillName(path.join(root, name)));

async function skillItems(input: BotHomeContentsInput, backend: BackendKind, filters: Filters): Promise<BotHomeItem[]> {
  const { botHome, homes } = input;
  const filter = filters.skills;
  const ownRoot = path.join(botHome, ".agents", "skills");
  const items = new Map<string, BotHomeItem>();
  const put = (item: BotHomeItem) => {
    const key = `${item.source}\0${item.name}`;
    if (!items.has(key)) items.set(key, item);
  };
  const ownSkill = (name: string, enabled: boolean | null = true) =>
    put(locked({ kind: "skill", name, source: "bot", enabled }, "bot_skill"));
  /** Claude Code and OpenCode keep the shared Skill when names collide. */
  const shadowedSkill = (name: string) => put(locked({ kind: "skill", name, source: "bot", enabled: false }, "shadowed"));

  if (backend === "antigravity") {
    const plugin = resolveAntigravityPluginPath(homes.antigravity);
    const shared = [path.join(homes.antigravity, "config", "skills"), path.join(homes.antigravity, ".agents", "skills"),
      path.join(plugin, "skills")].flatMap(antigravitySkills);
    const external = [path.join(homes.antigravity, "skills"), path.join(homes.antigravity, "antigravity-cli", "skills")]
      .flatMap(antigravitySkills);
    for (const name of shared) put(filtered("skill", name, "shared", filter));
    for (const name of external) put(locked({ kind: "skill", name, source: "external", enabled: true }, "unfilterable"));
    const taken = new Set([...shared, ...external]);
    // A collision stops Home turns until the Bot Skill is renamed.
    for (const name of antigravitySkills(ownRoot)) ownSkill(name, taken.has(name) ? null : true);
    put(unknownGroup("skill", "builtin"));
    put(unknownGroup("skill", "external"));
    return [...items.values()];
  }

  let runtime: BotHomeRuntimeSkill[] | null = null;
  try {
    runtime = await input.runtimeSkills?.(botHome) ?? null;
  } catch {
    runtime = null;
  }

  if (backend === "claude") {
    const shared = new Set(claudeSkillNames(homes.claude));
    const own = new Set(skillDirectoryNames(ownRoot));
    const project = new Set<string>();
    for (const directory of ancestors(botHome)) {
      if (directory === real(input.operatorHome)) break;
      if (directory !== botHome) for (const name of claudeSkillNames(path.join(directory, ".claude"))) project.add(name);
      if (fs.existsSync(path.join(directory, ".git"))) break;
    }
    const personal = new Set(personalClaudeSkillNames(real(input.operatorHome), homes.claude, [botHome]));
    for (const name of shared) put(filtered("skill", name, "shared", filter));
    for (const name of project) if (!shared.has(name)) put(filtered("skill", name, "project", filter));
    for (const name of own) if (shared.has(name)) shadowedSkill(name); else ownSkill(name);
    for (const skill of runtime ?? []) {
      const { name } = skill;
      if (shared.has(name) || project.has(name) || own.has(name) || (!skill.builtin && personal.has(name))) continue;
      if (skill.builtin) put(filtered("skill", name, "builtin", filter));
      else if (name.includes(":")) put(locked({ kind: "skill", name, source: "external", enabled: true }, "plugin"));
      else put(filtered("skill", name, "external", filter));
    }
  } else {
    const own = new Set(skillDirectoryNames(ownRoot));
    const seenOwn = new Set<string>();
    for (const skill of runtime ?? []) {
      const file = skill.path && path.isAbsolute(skill.path) ? skill.path : null;
      if (file && within(ownRoot, file)) {
        seenOwn.add(path.basename(path.dirname(file)));
        ownSkill(skill.name, skill.enabled !== false);
        continue;
      }
      const source: BotHomeItemSource = !file || skill.scope === "system" || within(path.join(homes[backend], "skills", ".system"), file)
        ? "builtin"
        : within(homes[backend], file) ? "shared"
          : ancestors(botHome).some((directory) => [".agents", ".claude"].some((name) => within(path.join(directory, name, "skills"), file)))
            ? "project" : "external";
      put(skill.enabled === false
        ? locked({ kind: "skill", name: skill.name, source, enabled: false }, "host_disabled")
        : filtered("skill", skill.name, source, filter));
    }
    if (!runtime) {
      for (const name of skillDirectoryNames(path.join(homes[backend], "skills"))) {
        const item = filtered("skill", name, "shared", filter);
        put({ ...item, enabled: item.enabled ? null : false });
      }
    }
    for (const name of own) {
      if (seenOwn.has(name)) continue;
      if (runtime && backend === "opencode" && items.has(`shared\0${name}`)) shadowedSkill(name);
      else ownSkill(name, runtime ? null : true);
    }
  }
  if (!runtime) for (const source of ["builtin", "external"] as const) put(unknownGroup("skill", source));
  return [...items.values()];
}

function mcpItems(input: BotHomeContentsInput, backend: BackendKind, filters: Filters): BotHomeItem[] {
  const filter = filters.mcp;
  const items: BotHomeItem[] = [];
  let shared = new Set<string>();
  try {
    shared = new Set(Object.values(readSharedMcpRegistry(input.userRoot).connections)
      .flatMap((connection) => connection.bindings[backend]?.nativeName ?? []));
  } catch {
    // Ownership only decides the source label.
  }
  const source = (name: string): BotHomeItemSource => shared.has(name) ? "shared" : "external";
  const jsonServers = (file: string): Record<string, { disabled?: unknown; enabled?: unknown }> =>
    isFile(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as { mcpServers?: Record<string, object> }).mcpServers ?? {} : {};

  if (backend === "antigravity") {
    const home = input.homes.antigravity;
    const plugin = resolveAntigravityPluginPath(home);
    const read = (file: string, add: (name: string, value: { disabled?: unknown }) => BotHomeItem) => {
      try {
        items.push(...Object.entries(jsonServers(file)).map(([name, value]) => add(name, value)));
      } catch {
        items.push(unknownGroup("mcp", "external"));
      }
    };
    read(path.join(plugin, "mcp_config.json"), (name) => filtered("mcp", name, "shared", filter));
    const external = (name: string, value: { disabled?: unknown }) =>
      locked({ kind: "mcp", name, source: "external", enabled: value.disabled !== true }, "unfilterable");
    read(path.join(home, "config", "mcp_config.json"), external);
    const plugins = path.join(home, "config", "plugins");
    for (const entry of fs.existsSync(plugins) ? fs.readdirSync(plugins) : []) {
      if (path.join(plugins, entry) !== plugin) read(path.join(plugins, entry, "mcp_config.json"), external);
    }
    items.push(unknownGroup("mcp", "builtin"));
    return items;
  }

  const home = input.homes[backend];
  let text: string | undefined;
  try {
    const config = nativeConfig(backend, home);
    text = isFile(config.file) ? fs.readFileSync(config.file, "utf8") : undefined;
    for (const [name, raw] of Object.entries(nativeServers(backend, text, config.keys))) {
      const value = raw as { enabled?: unknown; disabled?: unknown };
      if (value.enabled === false || value.disabled === true) {
        items.push(locked({ kind: "mcp", name, source: source(name), enabled: false }, "host_disabled"));
        continue;
      }
      const item = filtered("mcp", name, source(name), filter);
      items.push(backend === "opencode" ? { ...item, note: "definitions_may_remain" } : item);
    }
  } catch {
    items.push(unknownGroup("mcp", "shared"));
  }

  if (backend === "claude") {
    let off = false;
    try {
      const settings = path.join(home, "settings.json");
      off = isFile(settings) && (JSON.parse(fs.readFileSync(settings, "utf8")) as { disableClaudeAiConnectors?: unknown }).disableClaudeAiConnectors === true;
    } catch {
      // Unreadable settings leave the connectors governed by the Home filter.
    }
    const connectors = { kind: "mcp" as const, name: CLAUDE_CONNECTORS_NAME, source: "external" as const, note: "connectors_not_listable" as const };
    items.push(off
      ? locked({ ...connectors, enabled: false }, "host_disabled")
      : { ...connectors, enabled: claudeConnectorsAllowed(filter), canTurnOff: true });
    // Any Home MCP filter starts Claude Code with a strict config, which drops these.
    const project = path.join(input.botHome, ".mcp.json");
    try {
      for (const name of Object.keys(jsonServers(project))) {
        items.push(locked({ kind: "mcp", name, source: "project", enabled: filter ? false : null }, "project"));
      }
    } catch {
      items.push(unknownGroup("mcp", "project"));
    }
    if (!filter) items.push(unknownGroup("mcp", "external"));
  } else {
    if (backend === "codex") {
      let apps = true;
      try {
        apps = codexFeaturesConfig(text).apps !== false;
      } catch {
        // Reported as unknown below with the rest of the config.
      }
      items.push(locked({ kind: "mcp", name: "Codex Apps", source: "external", enabled: apps ? null : false }, "codex_apps"));
    }
    // Plugin and project servers are not enumerated.
    items.push(unknownGroup("mcp", "external"));
  }
  return items;
}

export async function describeBotHomeContents(input: BotHomeContentsInput): Promise<BotHomeContents> {
  const filters = effectiveFilters(input.bot.homeToolProfile);
  const newItemsEnabled = { skill: filters.skills?.allow === undefined, mcp: filters.mcp?.allow === undefined };
  const backend = input.backend;
  if (!backend) {
    return { homeBackend: null, appliesOn: null, newItemsEnabled,
      items: (["instructions", "skill", "mcp"] as const).map((kind) => unknownGroup(kind, "shared")) };
  }
  return {
    homeBackend: backend,
    appliesOn: APPLIES[backend],
    newItemsEnabled,
    items: [
      ...instructionItems(input, backend),
      ...await skillItems(input, backend, filters),
      ...mcpItems(input, backend, filters)
    ]
  };
}
