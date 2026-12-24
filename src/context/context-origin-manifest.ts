import fs from "node:fs";
import path from "node:path";

import { resolveSkillEnabled, type NexusConfig } from "../config/product-config.js";

export const CONTEXT_ORIGINS_FILENAME = ".nexus-context-origins.json";

export type ContextSourceOrigin = "common" | "private_user" | "project" | "system" | "unmanaged";

export type ContextOriginManifest = {
  version: 1;
  generatedAt: string;
  agents: {
    common: string;
    privateUser: string;
  };
  skills: Record<string, "common" | "private_user">;
  prompts: Record<string, "common" | "private_user">;
};

function normalizeRelative(value: string): string {
  return value.replace(/\\/g, "/");
}

function listFiles(rootDir: string): string[] {
  if (!fs.existsSync(rootDir)) {
    return [];
  }
  const files: string[] = [];
  const walk = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(absolute);
      } else if (entry.isFile()) {
        files.push(normalizeRelative(path.relative(rootDir, absolute)));
      }
    }
  };
  walk(rootDir);
  return files.sort();
}

function collectSkillOrigins(
  rootDir: string,
  origin: "common" | "private_user",
  config: NexusConfig | null,
): Record<string, "common" | "private_user"> {
  const out: Record<string, "common" | "private_user"> = {};
  for (const relativePath of listFiles(rootDir)) {
    if (path.posix.basename(relativePath) !== "SKILL.md") {
      continue;
    }
    const absolutePath = path.join(rootDir, relativePath);
    const text = fs.readFileSync(absolutePath, "utf8");
    const name = text.match(/^---\r?\n[\s\S]*?^name:\s*["']?([^"'\r\n]+)["']?\s*$[\s\S]*?^---\r?$/m)?.[1]?.trim();
    if (!name || !resolveSkillEnabled(config, name).enabled) continue;
    const skillDir = path.posix.dirname(relativePath);
    out[skillDir === "." ? "" : skillDir] = origin;
  }
  return out;
}

function collectPromptOrigins(rootDir: string, origin: "common" | "private_user"): Record<string, "common" | "private_user"> {
  const out: Record<string, "common" | "private_user"> = {};
  for (const relativePath of listFiles(rootDir)) {
    out[relativePath] = origin;
  }
  return out;
}

export function buildContextOriginManifest(input: {
  commonRoot: string;
  userRoot: string;
  config?: NexusConfig | null;
}): ContextOriginManifest {
  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    agents: {
      common: path.join(path.resolve(input.commonRoot), "AGENTS.md"),
      privateUser: path.join(path.resolve(input.userRoot), "USER.md"),
    },
    skills: {
      ...collectSkillOrigins(path.join(input.commonRoot, "skills"), "common", input.config ?? null),
      ...collectSkillOrigins(path.join(input.userRoot, "skills"), "private_user", input.config ?? null),
    },
    prompts: {
      ...collectPromptOrigins(path.join(input.commonRoot, "prompts"), "common"),
      ...collectPromptOrigins(path.join(input.userRoot, "prompts"), "private_user"),
    },
  };
}

export function writeContextOriginManifest(targetRoot: string, manifest: ContextOriginManifest): string {
  const targetPath = path.join(path.resolve(targetRoot), CONTEXT_ORIGINS_FILENAME);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
  fs.writeFileSync(tempPath, `${JSON.stringify(manifest, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tempPath, targetPath);
  return targetPath;
}

export function loadContextOriginManifest(targetRoot: string): ContextOriginManifest | null {
  const manifestPath = path.join(path.resolve(targetRoot), CONTEXT_ORIGINS_FILENAME);
  if (!fs.existsSync(manifestPath)) {
    return null;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as ContextOriginManifest;
    if (parsed.version !== 1 || typeof parsed.skills !== "object" || typeof parsed.prompts !== "object") {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function annotateSkillSourceOrigins<Skill extends { path: string }>(skills: Skill[], input: {
  backendHome: string;
  repoRoot: string;
}) {
  const manifest = loadContextOriginManifest(input.backendHome);
  return skills.map((skill) => ({ ...skill, origin: resolveSkillSourceOrigin({
    skillPath: skill.path, codexHome: input.backendHome, repoRoot: input.repoRoot, manifest
  }) }));
}

export function resolveSkillSourceOrigin(input: {
  skillPath: string;
  codexHome: string;
  repoRoot?: string;
  manifest?: ContextOriginManifest | null;
}): ContextSourceOrigin {
  const skillPath = path.resolve(input.skillPath);
  const codexSkillsRoot = path.join(path.resolve(input.codexHome), "skills");
  const systemRoot = path.join(codexSkillsRoot, ".system");
  if (skillPath === systemRoot || skillPath.startsWith(`${systemRoot}${path.sep}`)) {
    return "system";
  }
  const projectMarker = `${path.sep}.agents${path.sep}skills${path.sep}`;
  if (skillPath.includes(projectMarker)) {
    return "project";
  }
  if (input.repoRoot) {
    const projectRoot = path.join(path.resolve(input.repoRoot), ".agents", "skills");
    if (skillPath === projectRoot || skillPath.startsWith(`${projectRoot}${path.sep}`)) {
      return "project";
    }
  }
  if (skillPath === codexSkillsRoot || skillPath.startsWith(`${codexSkillsRoot}${path.sep}`)) {
    const relativeSkillPath = normalizeRelative(path.relative(codexSkillsRoot, skillPath));
    const skillDir = path.posix.dirname(relativeSkillPath);
    return input.manifest?.skills?.[skillDir] ?? "unmanaged";
  }
  return "unmanaged";
}
