import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const eventSite = /(eventType:\s*|log(Discord|System)Event\(\s*)"([a-zA-Z0-9_.\-]+)"/g;

function collectLiteralEventNames(): string[] {
  const names = new Set<string>();
  const visit = (directory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(absolute);
      } else if (entry.isFile() && entry.name.endsWith(".ts")) {
        const source = fs.readFileSync(absolute, "utf8");
        for (const match of source.matchAll(eventSite)) {
          const name = match[3];
          if (name) names.add(name);
        }
      }
    }
  };
  visit(path.join(repoRoot, "src"));
  return [...names].sort();
}

describe("literal event naming convention", () => {
  it("uses namespace.action names at event emission sites", () => {
    const names = collectLiteralEventNames();
    expect(names.length).toBeGreaterThan(0);
    expect(names.filter((name) => !/^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/.test(name))).toEqual([]);
  });
});
