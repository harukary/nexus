import fs from "node:fs";
import path from "node:path";

export function skillDirectoryNames(directory: string): string[] {
  try {
    return fs.readdirSync(directory).filter((name) => fs.existsSync(path.join(directory, name, "SKILL.md")));
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return [];
    throw error;
  }
}
