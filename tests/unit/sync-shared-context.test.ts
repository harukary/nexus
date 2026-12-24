import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { main } from "../../scripts/sync-shared-context.js";

const ENV_KEYS = ["NEXUS_CONTEXT_HOME", "CODEX_HOME", "OPENCODE_HOME", "CLAUDE_HOME", "NEXUS_ALLOW_DIRTY_COMMON_CONTEXT"] as const;
const envSnapshot = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
const cleanupDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function writeFile(filePath: string, body: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, body, "utf8");
}

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = envSnapshot[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  for (const dir of cleanupDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("sync-shared-context", () => {
  it("builds common and private user sources directly into backend surfaces", () => {
    const nexusContextHome = makeTempDir("sync-shared-runtime-");
    process.env.NEXUS_CONTEXT_HOME = nexusContextHome;
    process.env.CODEX_HOME = makeTempDir("sync-shared-codex-");
    process.env.OPENCODE_HOME = makeTempDir("sync-shared-opencode-");
    process.env.CLAUDE_HOME = makeTempDir("sync-shared-claude-");
    process.env.NEXUS_ALLOW_DIRTY_COMMON_CONTEXT = "1";
    writeFile(path.join(nexusContextHome, "user", "USER.md"), "# User Instructions\n\nprivate test rule\n");
    writeFile(
      path.join(nexusContextHome, "user", "skills", "private-demo", "SKILL.md"),
      "---\nname: private-demo\ndescription: private test Skill\n---\n\nInstructions\n",
    );

    expect(main()).toBe(0);
    const agents = fs.readFileSync(path.join(process.env.CODEX_HOME!, "AGENTS.md"), "utf8");
    expect(agents).toContain("Nexus Common Instructions");
    expect(agents).toContain("private test rule");
    expect(fs.existsSync(path.join(process.env.OPENCODE_HOME!, "skills", "private-demo", "SKILL.md"))).toBe(true);
    expect(fs.readFileSync(path.join(process.env.CLAUDE_HOME!, "CLAUDE.md"), "utf8")).toBe(agents);
    expect(fs.existsSync(path.join(process.env.CLAUDE_HOME!, "skills", "private-demo", "SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(nexusContextHome, "AGENTS.md"))).toBe(false);
    expect(fs.existsSync(path.join(nexusContextHome, "skills"))).toBe(false);
    expect(fs.existsSync(path.join(nexusContextHome, "prompts"))).toBe(false);
  }, 30_000);
});
