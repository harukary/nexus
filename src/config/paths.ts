import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function expandTilde(input: string): string {
  const value = input.trim();
  if (value === "~") {
    return os.homedir();
  }
  if (value.startsWith("~/")) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

export function resolvePathLike(input: string): string {
  return path.resolve(expandTilde(input));
}

export function resolvePathLikeFromBase(input: string, baseDir: string): string {
  const expanded = expandTilde(input);
  if (path.isAbsolute(expanded)) {
    return path.normalize(expanded);
  }
  return path.resolve(baseDir, expanded);
}

export function defaultNexusHome(): string {
  return path.join(os.homedir(), ".nexus");
}

export function resolveAntigravityHome(nexusHome: string): string {
  return path.join(nexusHome.trim() ? resolvePathLike(nexusHome) : defaultNexusHome(), ".gemini");
}

// The main CLI and ACP use different spellings. Never retry without the flag.
export function antigravityCliArgs(nexusHome: string, args: string[]): string[] {
  return ["--gemini_dir", resolveAntigravityHome(nexusHome), ...args];
}

export function defaultCodexHome(nexusHome: string): string {
  return path.join(nexusHome, ".codex");
}

export function defaultOpencodeHome(nexusHome: string): string {
  return path.join(nexusHome, ".config", "opencode");
}

export function defaultClaudeHome(nexusHome: string): string {
  return path.join(nexusHome, ".claude");
}

export function resolveOpencodeConfigPath(opencodeHome: string): string {
  const home = path.resolve(opencodeHome);
  const jsoncPath = path.join(home, "opencode.jsonc");
  if (fs.existsSync(jsoncPath)) {
    return jsoncPath;
  }
  return path.join(home, "opencode.json");
}

export function defaultArtifactsDir(nexusHome: string): string {
  return path.join(nexusHome, "artifacts");
}

export function defaultSqlitePath(nexusHome: string): string {
  return path.join(nexusHome, "data", "nexus.sqlite3");
}
