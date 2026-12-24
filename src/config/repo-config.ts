import fs from "node:fs";
import path from "node:path";

export function findRepoConfigFile(startDir: string, relativePath: string): string | undefined {
  let currentDir = path.resolve(startDir);

  while (true) {
    const candidate = path.join(currentDir, relativePath);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
    const parentDir = path.dirname(currentDir);
    if (parentDir === currentDir) {
      return undefined;
    }
    currentDir = parentDir;
  }
}

export function readRepoJsonConfig<T>(startDir: string, relativePath: string): T | undefined {
  const configFile = findRepoConfigFile(startDir, relativePath);
  if (!configFile) {
    return undefined;
  }

  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(configFile, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("expected a JSON object");
    }
    return parsed as T;
  } catch (error) {
    throw new Error(`Invalid repository config: ${configFile}`, { cause: error });
  }
}
