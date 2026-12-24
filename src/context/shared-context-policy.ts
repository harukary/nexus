import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const CLIENT_MANIFEST_FILENAME = ".nexus-sync-manifest";
export const CLIENT_PROMPTS_MANIFEST_FILENAME = ".nexus-prompts-sync-manifest";
export const SOURCE_STATE_FILENAME = ".nexus-sync-state";

export function resolvePathLike(input: string): string {
  const value = input.trim();
  if (value === "~") {
    return os.homedir();
  }
  if (value.startsWith("~/")) {
    return path.join(os.homedir(), value.slice(2));
  }
  return path.resolve(value);
}

export function resolveOptionalPath(input: string | undefined, fallback: string): string {
  const value = input?.trim();
  return path.resolve(value && value.length > 0 ? value : fallback);
}

export function resolveNexusContextHome(explicit?: string, nexusHome?: string): string {
  const candidate =
    explicit?.trim() ||
    process.env.NEXUS_CONTEXT_HOME?.trim() ||
    nexusHome?.trim() ||
    process.env.NEXUS_HOME?.trim() ||
    path.join(os.homedir(), ".nexus");
  return resolvePathLike(candidate);
}

export function resolveSharedContextRoots(env: NodeJS.ProcessEnv = process.env): {
  nexusHome: string;
  nexusContextHome: string;
  codexHome: string;
  opencodeHome: string;
  claudeHome: string;
} {
  const nexusContextHome = resolveNexusContextHome(env.NEXUS_CONTEXT_HOME, env.NEXUS_HOME);
  const nexusHome = resolvePathLike(env.NEXUS_HOME?.trim() || nexusContextHome);
  return {
    nexusHome,
    nexusContextHome,
    codexHome: path.resolve(env.CODEX_HOME || path.join(env.NEXUS_HOME || nexusContextHome, ".codex")),
    opencodeHome: path.resolve(env.OPENCODE_HOME || path.join(nexusContextHome, ".config", "opencode")),
    claudeHome: path.resolve(env.CLAUDE_HOME || path.join(env.NEXUS_HOME || nexusContextHome, ".claude"))
  };
}

export function isTopLevelDotSystemPath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/");
  return normalized === ".system" || normalized.startsWith(".system/");
}

export function listFilesRecursively(rootDir: string, options: { excludeTopLevelDotSystem?: boolean; rejectSymlinks?: boolean } = {}): string[] {
  if (options.rejectSymlinks && fs.lstatSync(rootDir, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error(`context sync symlink is not supported: ${rootDir}`);
  }
  if (!fs.existsSync(rootDir)) {
    return [];
  }
  const out: string[] = [];
  const visited = new Set<string>();
  const walk = (currentDir: string) => {
    const realDir = fs.realpathSync.native(currentDir);
    if (visited.has(realDir)) {
      return;
    }
    visited.add(realDir);
    for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
      const abs = path.join(currentDir, entry.name);
      const rel = path.relative(rootDir, abs).replace(/\\/g, "/");
      if (options.excludeTopLevelDotSystem && isTopLevelDotSystemPath(rel)) {
        continue;
      }
      if (options.rejectSymlinks && entry.isSymbolicLink()) {
        throw new Error(`context sync symlink is not supported: ${abs}`);
      }
      if (entry.isDirectory() || (entry.isSymbolicLink() && fs.existsSync(abs) && fs.statSync(abs).isDirectory())) {
        walk(abs);
        continue;
      }
      if (entry.isFile() || (entry.isSymbolicLink() && fs.existsSync(abs) && fs.statSync(abs).isFile())) {
        out.push(rel);
      }
    }
  };
  walk(rootDir);
  out.sort();
  return out;
}
