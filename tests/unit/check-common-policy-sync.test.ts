import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { SharedContextSync } from "../../src/context/shared-context-sync.js";

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const scriptPath = path.join(repoRoot, "scripts", "check-common-policy-sync.ts");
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
  for (const dir of cleanupDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("check-common-policy-sync", () => {
  it("passes when common heartbeat policy is published directly to backend surfaces", () => {
    const nexusContextHome = makeTempDir("policy-sync-source-");
    const codexHome = makeTempDir("policy-sync-codex-");
    const opencodeHome = makeTempDir("policy-sync-opencode-");
    const claudeHome = makeTempDir("policy-sync-claude-");
    writeFile(path.join(nexusContextHome, "user", "USER.md"), "# User Instructions\n");

    new SharedContextSync({
      commonContextRoot: path.join(repoRoot, "global"),
      nexusContextHome,
      codexHome,
      opencodeConfigHome: opencodeHome,
      claudeHome,
    }).sync();

    const output = execFileSync("pnpm", ["exec", "tsx", scriptPath], {
      cwd: repoRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        NEXUS_CONTEXT_HOME: nexusContextHome,
        CODEX_HOME: codexHome,
        OPENCODE_HOME: opencodeHome,
        CLAUDE_HOME: claudeHome,
      },
    });

    expect(output).toContain("OK  heartbeat policy common source");
    expect(output).toContain("OK  heartbeat policy Codex generated");
    expect(output).toContain("OK  heartbeat policy OpenCode generated");
  }, 30_000);
});
