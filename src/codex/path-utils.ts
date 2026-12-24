import fs from "node:fs";
import path from "node:path";

export function findRepoRoot(startCwd: string): string | null {
  let current = path.resolve(startCwd);
  while (true) {
    const gitPath = path.join(current, ".git");
    if (fs.existsSync(gitPath)) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}
