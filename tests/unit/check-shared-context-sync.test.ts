import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { SharedContextSync } from "../../src/context/shared-context-sync.js";

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const scriptPath = path.join(repoRoot, "scripts", "check-shared-context-sync.ts");
const commonContextRoot = path.join(repoRoot, "global");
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

describe("check-shared-context-sync", () => {
  it("passes when common and user sources match direct backend surfaces", () => {
    const nexusContextHome = makeTempDir("check-shared-runtime-");
    const codexHome = makeTempDir("check-shared-codex-");
    const opencodeHome = makeTempDir("check-shared-opencode-");
    const claudeHome = makeTempDir("check-shared-claude-");
    writeFile(path.join(nexusContextHome, "user", "USER.md"), "# User Instructions\n");

    new SharedContextSync({
      commonContextRoot,
      nexusContextHome,
      codexHome,
      opencodeConfigHome: opencodeHome,
      claudeHome,
    }).sync();

    const output = execFileSync("pnpm", ["exec", "tsx", scriptPath, "--full"], {
      cwd: repoRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        NEXUS_HOME: nexusContextHome,
        NEXUS_CONTEXT_HOME: nexusContextHome,
        CODEX_HOME: codexHome,
        OPENCODE_HOME: opencodeHome,
        CLAUDE_HOME: claudeHome,
        NEXUS_ALLOW_DIRTY_COMMON_CONTEXT: "1",
      },
    });

    expect(output).toContain("OK  Codex AGENTS");
    expect(output).toContain("OK  OpenCode Skills");
    expect(output).toContain("OK  Claude Skills");
    expect(output).toContain("OK  context state initialized, composed, and directly published");
    expect(output).toContain("OK  Codex origin manifest");
  }, 30_000);

  it("fails when the origin manifest drifts", () => {
    const nexusContextHome = makeTempDir("check-shared-runtime-");
    const codexHome = makeTempDir("check-shared-codex-");
    const opencodeHome = makeTempDir("check-shared-opencode-");
    const claudeHome = makeTempDir("check-shared-claude-");
    writeFile(path.join(nexusContextHome, "user", "USER.md"), "# User Instructions\n");
    new SharedContextSync({ commonContextRoot, nexusContextHome, codexHome, opencodeConfigHome: opencodeHome, claudeHome }).sync();
    const originPath = path.join(codexHome, ".nexus-context-origins.json");
    const origin = JSON.parse(fs.readFileSync(originPath, "utf8"));
    origin.skills["context-management"] = "private_user";
    fs.writeFileSync(originPath, `${JSON.stringify(origin, null, 2)}\n`, "utf8");

    const result = spawnSync("pnpm", ["exec", "tsx", scriptPath], {
      cwd: repoRoot,
      encoding: "utf8",
      env: { ...process.env, NEXUS_HOME: nexusContextHome, NEXUS_CONTEXT_HOME: nexusContextHome, CODEX_HOME: codexHome, OPENCODE_HOME: opencodeHome, CLAUDE_HOME: claudeHome, NEXUS_ALLOW_DIRTY_COMMON_CONTEXT: "1" },
    });
    expect(result.status).toBe(1);
    expect(`${result.stdout}${result.stderr}`).toContain("origin manifest drift");
  }, 30_000);

  it("fails source composition validation on a common/private Skill collision", () => {
    const nexusContextHome = makeTempDir("check-shared-runtime-");
    const codexHome = makeTempDir("check-shared-codex-");
    const opencodeHome = makeTempDir("check-shared-opencode-");
    const claudeHome = makeTempDir("check-shared-claude-");
    writeFile(path.join(nexusContextHome, "user", "USER.md"), "# User Instructions\n");
    writeFile(
      path.join(nexusContextHome, "user", "skills", "context-management", "SKILL.md"),
      "---\nname: context-management\ndescription: collision\n---\n",
    );
    const result = spawnSync("pnpm", ["exec", "tsx", scriptPath], {
      cwd: repoRoot,
      encoding: "utf8",
      env: { ...process.env, NEXUS_HOME: nexusContextHome, NEXUS_CONTEXT_HOME: nexusContextHome, CODEX_HOME: codexHome, OPENCODE_HOME: opencodeHome, CLAUDE_HOME: claudeHome, NEXUS_ALLOW_DIRTY_COMMON_CONTEXT: "1" },
    });
    expect(result.status).toBe(1);
    expect(`${result.stdout}${result.stderr}`).toContain("Skill name collision context-management");
  }, 30_000);
});
