import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { SessionOpencodePermissionRule, SessionTurnOverrides } from "../backends/contract.js";
import type { BackendKind } from "../backends/port.js";
import { nativeConfig, nativeServers } from "../context/shared-mcp.js";
import { assertSyncPathWithinRoot } from "../context/sync-tree.js";
import { projectAntigravityHomeTools } from "./antigravity-home-tools.js";
import type {
  BotHomeToolProfile,
  BotRecord,
  BotToolFilter
} from "./types.js";

const BOT_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const TOOL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CODEX_SERVER_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** Default OSS skill retained for Bot Home orchestration when no explicit skill allowlist is given. */
const ORCHESTRATOR_DEFAULT_SKILLS = ["nexus-bots"] as const;

export const DEFAULT_BOT_HOME_TOOL_PROFILE: BotHomeToolProfile = { profile: "standard" };

export const botToolNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine(
    (name) => TOOL_NAME_RE.test(name) && !name.includes("..") && !RESERVED_KEYS.has(name),
    "invalid_tool_name"
  );

export const botToolFilterSchema = z
  .object({
    allow: z.array(botToolNameSchema).max(100).optional(),
    deny: z.array(botToolNameSchema).max(100).optional()
  })
  .strict();

export const botHomeToolProfileSchema = z
  .object({
    profile: z.enum(["standard", "orchestrator"]),
    mcp: botToolFilterSchema.optional(),
    skills: botToolFilterSchema.optional()
  })
  .strict();

function dedupe(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of values) {
    if (!seen.has(item)) {
      seen.add(item);
      result.push(item);
    }
  }
  return result;
}

function normalizeFilter(filter: { allow?: string[] | undefined; deny?: string[] | undefined } | undefined): BotToolFilter | undefined {
  if (!filter) return undefined;
  const allow = filter.allow !== undefined ? dedupe(filter.allow) : undefined;
  const deny = filter.deny !== undefined ? dedupe(filter.deny) : undefined;
  const normalized: BotToolFilter = {
    ...(allow !== undefined ? { allow } : {}),
    ...(deny !== undefined && deny.length > 0 ? { deny } : {})
  };
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

export function normalizeBotHomeToolProfile(
  input:
    | BotHomeToolProfile
    | {
        profile: BotHomeToolProfile["profile"];
        mcp?: { allow?: string[] | undefined; deny?: string[] | undefined } | undefined;
        skills?: { allow?: string[] | undefined; deny?: string[] | undefined } | undefined;
      }
    | null
    | undefined
): BotHomeToolProfile {
  if (!input) return { profile: "standard" };
  const parsed = botHomeToolProfileSchema.safeParse(input);
  if (!parsed.success) throw new Error("invalid_bot_request");
  const mcp = normalizeFilter(parsed.data.mcp);
  const skills = normalizeFilter(parsed.data.skills);
  return {
    profile: parsed.data.profile,
    ...(mcp ? { mcp } : {}),
    ...(skills ? { skills } : {})
  };
}

/** Returns null when equivalent to the backward-compatible default "standard" profile. */
export function serializeBotHomeToolProfile(input: BotHomeToolProfile | null): string | null {
  if (input === null) return null;
  const normalized = normalizeBotHomeToolProfile(input);
  if (normalized.profile === "standard" && !normalized.mcp && !normalized.skills) return null;
  return JSON.stringify(normalized);
}

export function parseBotHomeToolProfileJson(raw: unknown): BotHomeToolProfile {
  if (raw === null || raw === undefined) return { profile: "standard" };
  if (typeof raw !== "string") return { profile: "standard" };
  try {
    return normalizeBotHomeToolProfile(JSON.parse(raw) as BotHomeToolProfile);
  } catch {
    return { profile: "standard" };
  }
}

export function isAllowedByFilter(name: string, filter: BotToolFilter): boolean {
  if (filter.deny?.includes(name)) return false;
  if (filter.allow !== undefined) return filter.allow.includes(name);
  return true;
}

export function effectiveFilters(profile: BotHomeToolProfile): { mcp?: BotToolFilter; skills?: BotToolFilter } {
  const normalized = normalizeBotHomeToolProfile(profile);
  if (normalized.profile === "standard") {
    return {
      ...(normalized.mcp ? { mcp: normalized.mcp } : {}),
      ...(normalized.skills ? { skills: normalized.skills } : {})
    };
  }
  return {
    mcp: {
      allow: normalized.mcp?.allow ?? [],
      ...(normalized.mcp?.deny ? { deny: normalized.mcp.deny } : {})
    },
    skills: {
      allow: normalized.skills?.allow ?? [...ORCHESTRATOR_DEFAULT_SKILLS],
      ...(normalized.skills?.deny ? { deny: normalized.skills.deny } : {})
    }
  };
}

function readNativeMcpEntriesSafe(backend: "codex" | "claude" | "opencode", home: string): Record<string, unknown> {
  if (!home.trim() || !fs.existsSync(home)) return {};
  try {
    const config = nativeConfig(backend, home);
    assertSyncPathWithinRoot(home, config.file);
    const stat = fs.lstatSync(config.file, { throwIfNoEntry: false });
    if (!stat || !stat.isFile()) return {};
    const text = fs.readFileSync(config.file, "utf8");
    return nativeServers(backend, text, config.keys);
  } catch {
    return {};
  }
}

/**
 * Turns one Skill or MCP server on or off. A list that already works as an
 * allowlist (including the Orchestrator defaults) stays an allowlist, so items
 * added later remain off and existing narrowing is never dropped.
 */
export function setBotHomeToolItem(
  profile: BotHomeToolProfile,
  kind: "skill" | "mcp",
  name: string,
  enabled: boolean
): BotHomeToolProfile {
  const filters = effectiveFilters(profile);
  const key = kind === "skill" ? "skills" : "mcp";
  const filter = filters[key] ?? {};
  const without = (names: readonly string[] = []) => names.filter((item) => item !== name);
  filters[key] = filter.allow !== undefined
    ? { allow: enabled ? [...without(filter.allow), name] : without(filter.allow), deny: without(filter.deny) }
    : { deny: enabled ? without(filter.deny) : [...without(filter.deny), name] };
  return normalizeBotHomeToolProfile({ profile: profile.profile, ...filters });
}

/** Deny or allow entry that stands for every claude.ai account connector. */
export const CLAUDE_CONNECTORS_NAME = "claude_ai";

export function claudeConnectorsAllowed(filter: BotToolFilter | undefined): boolean {
  if (!filter) return true;
  if (filter.deny?.includes(CLAUDE_CONNECTORS_NAME)) return false;
  return filter.allow === undefined
    || filter.allow.some((name) => name === CLAUDE_CONNECTORS_NAME || name.startsWith(`${CLAUDE_CONNECTORS_NAME}_`));
}

export function botProfileRuntimeDir(nexusHome: string, slug: string): string {
  if (!nexusHome.trim() || !path.isAbsolute(nexusHome)) throw new Error("bot_home_unavailable");
  if (!BOT_SLUG_RE.test(slug)) throw new Error("invalid_bot_slug");
  return path.join(nexusHome, "runtime", "bot-profiles", slug);
}

/** Deterministically writes `$NEXUS_HOME/runtime/bot-profiles/<slug>/claude-mcp.json` without touching published Context surfaces. */
function projectClaudeBotMcpConfig(nexusHome: string, slug: string, servers: Record<string, unknown>): string {
  const root = path.join(nexusHome, "runtime", "bot-profiles");
  const dir = botProfileRuntimeDir(nexusHome, slug);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  assertSyncPathWithinRoot(nexusHome, root);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertSyncPathWithinRoot(root, dir);
  const target = path.join(dir, "claude-mcp.json");
  assertSyncPathWithinRoot(dir, target);

  const sortedServers = Object.fromEntries(
    Object.entries(servers).sort(([a], [b]) => a.localeCompare(b))
  );
  const content = JSON.stringify({ mcpServers: sortedServers }, null, 2) + "\n";

  const existingStat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (existingStat?.isFile()) {
    try {
      if (fs.readFileSync(target, "utf8") === content) return target;
    } catch {
      // Rewrite below.
    }
  }
  const temporary = path.join(dir, `.claude-mcp.${randomUUID()}.tmp`);
  fs.writeFileSync(temporary, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
  fs.renameSync(temporary, target);
  return target;
}

export interface ResolveBotHomeToolOverridesInput {
  bot: Pick<BotRecord, "slug" | "homeToolProfile">;
  backend: BackendKind;
  nexusHome: string;
  homes: { codex: string; claude: string; opencode: string };
  antigravity?: { botHome: string; home: string; userRoot: string };
  antigravitySharedMcpServers?: () => ReadonlyArray<{ name: string }>;
}

/**
 * Resolves opt-in Bot Home tool overrides for a single Home turn.
 * Work Threads and ordinary Threads must never call this helper.
 */
export function resolveBotHomeToolOverrides(
  input: ResolveBotHomeToolOverridesInput
): Pick<SessionTurnOverrides, "mcp" | "skills" | "opencodePermissions"> | undefined {
  const { mcp: mcpFilter, skills: skillsFilter } = effectiveFilters(input.bot.homeToolProfile);
  if (input.backend === "antigravity" && input.antigravity) {
    const { botHome, home, userRoot } = input.antigravity;
    projectAntigravityHomeTools({
      botHome, antigravityHome: home, userRoot, nexusHome: input.nexusHome,
      ...(mcpFilter ? { isAllowedMcp: (name: string) => isAllowedByFilter(name, mcpFilter) } : {}),
      ...(skillsFilter ? { skills: skillsFilter } : {}),
      isAllowedSkill: (name) => !skillsFilter || isAllowedByFilter(name, skillsFilter)
    });
  }
  if (!mcpFilter && !skillsFilter) return undefined;

  const skills = skillsFilter ? { skills: skillsFilter } : {};

  if (input.backend === "claude") {
    if (!mcpFilter) return { ...skills };
    const entries = readNativeMcpEntriesSafe("claude", input.homes.claude);
    const filtered: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(entries)) {
      if (isAllowedByFilter(name, mcpFilter)) filtered[name] = value;
    }
    const configPath = projectClaudeBotMcpConfig(input.nexusHome, input.bot.slug, filtered);
    const disallowed: string[] = [];
    if (!claudeConnectorsAllowed(mcpFilter)) disallowed.push("mcp__claude_ai_*");
    for (const denied of mcpFilter.deny ?? []) {
      if (denied !== CLAUDE_CONNECTORS_NAME) disallowed.push(`mcp__${denied}__*`);
    }
    const disallowedTools = dedupe(disallowed);
    return {
      ...skills,
      mcp: {
        strictConfig: true,
        configPaths: [configPath],
        ...(disallowedTools.length > 0 ? { disallowedTools } : {})
      }
    };
  }

  if (input.backend === "antigravity") {
    // Skills are narrowed by the Bot Home files written above.
    if (!mcpFilter) return undefined;
    const denySet = new Set(mcpFilter.deny ?? []);
    const allowedServers =
      mcpFilter.allow !== undefined
        ? mcpFilter.allow.filter((name) => !denySet.has(name))
        : dedupe((input.antigravitySharedMcpServers?.() ?? []).map((server) => server.name))
            .filter((name) => !denySet.has(name))
            .sort((a, b) => a.localeCompare(b));
    return { mcp: { allowedServers } };
  }

  if (input.backend === "codex") {
    if (!mcpFilter) return { ...skills };
    const entries = readNativeMcpEntriesSafe("codex", input.homes.codex);
    const disabled = new Set<string>();
    for (const name of Object.keys(entries)) {
      if (!isAllowedByFilter(name, mcpFilter)) disabled.add(name);
    }
    // Codex rejects the whole session when an override names a server its config does not define,
    // so deny entries saved for another backend are left out.
    const disabledServers = [...disabled]
      .filter((name) => CODEX_SERVER_KEY_RE.test(name) && !RESERVED_KEYS.has(name))
      .sort((a, b) => a.localeCompare(b));
    const overrides = { ...skills, ...(disabledServers.length > 0 ? { mcp: { disabledServers } } : {}) };
    return Object.keys(overrides).length > 0 ? overrides : undefined;
  }

  if (input.backend === "opencode") {
    const rules: SessionOpencodePermissionRule[] = [];
    if (skillsFilter) {
      const denySet = new Set(skillsFilter.deny ?? []);
      if (skillsFilter.allow !== undefined) {
        rules.push({ action: "skill", resource: "*", effect: "deny" });
        for (const name of skillsFilter.allow) {
          if (!denySet.has(name)) rules.push({ action: "skill", resource: name, effect: "allow" });
        }
      } else {
        for (const name of skillsFilter.deny ?? []) {
          rules.push({ action: "skill", resource: name, effect: "deny" });
        }
      }
    }
    if (mcpFilter) {
      const entries = readNativeMcpEntriesSafe("opencode", input.homes.opencode);
      const disabled = new Set<string>();
      for (const name of Object.keys(entries)) {
        if (!isAllowedByFilter(name, mcpFilter)) disabled.add(name);
      }
      for (const name of mcpFilter.deny ?? []) {
        disabled.add(name);
      }
      const actionPatterns = new Set<string>();
      for (const name of [...disabled].sort((a, b) => a.localeCompare(b))) {
        actionPatterns.add(`${name}_*`);
        if (name.includes("-")) actionPatterns.add(`${name.replace(/-/g, "_")}_*`);
      }
      for (const action of actionPatterns) {
        rules.push({ action, resource: "*", effect: "deny" });
      }
    }
    return rules.length > 0 ? { opencodePermissions: rules } : undefined;
  }

  return undefined;
}
