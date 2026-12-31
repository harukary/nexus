import fs from "node:fs";
import path from "node:path";
import { skillDirectoryNames } from "../skill-paths.js";

function entries(directory: string): string[] {
  try {
    return fs.readdirSync(directory);
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return [];
    throw error;
  }
}

function commandNames(directory: string, ancestors = new Set<string>()): string[] {
  if (!fs.existsSync(directory)) return [];
  const real = fs.realpathSync.native(directory);
  if (ancestors.has(real)) return [];
  const visited = new Set([...ancestors, real]);
  return entries(directory).flatMap((entry) => {
    const item = path.join(directory, entry);
    const stat = fs.statSync(item, { throwIfNoEntry: false });
    if (stat?.isDirectory()) return commandNames(item, visited).map((name) => `${entry}:${name}`);
    return stat?.isFile() && entry.endsWith(".md") ? [entry.slice(0, -3)] : [];
  });
}

export function claudeSkillNames(config: string): string[] {
  return [...skillDirectoryNames(path.join(config, "skills")), ...commandNames(path.join(config, "commands"))];
}

export function personalClaudeSkillNames(home: string, config: string, directories: string[]): string[] {
  const personal = path.join(home, ".claude");
  const names = claudeSkillNames(personal);
  if (!names.length) return names;
  const retained = new Set(claudeSkillNames(config));
  for (const directory of directories) {
    let current = fs.realpathSync.native(directory);
    for (;;) {
      if (current === home) break;
      for (const name of claudeSkillNames(path.join(current, ".claude"))) retained.add(name);
      const parent = path.dirname(current);
      if (parent === current || fs.existsSync(path.join(current, ".git"))) break;
      current = parent;
    }
  }
  return names.filter((name) => !retained.has(name));
}
