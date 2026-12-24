import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const scriptPath = path.join(repoRoot, "scripts", "sync-project-context.ts");
const tsxPath = path.join(repoRoot, "node_modules", ".bin", "tsx");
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

function seedProjectContext(repoDir: string): void {
  fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });

  writeFile(
    path.join(repoDir, ".agents", "skills", "claw", "project-context-demo", "SKILL.md"),
    "---\nname: project-context-demo\ndescription: project-local demo skill\n---\n\nProject context demo.\n"
  );
  writeFile(
    path.join(repoDir, ".agents", "commands", "global-context-review-apply.md"),
    "---\ndescription: apply review\n---\n\nApply review.\n"
  );
}

afterEach(() => {
  for (const dir of cleanupDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("sync-project-context", () => {
  it("prints a sync summary for a project-local repo", () => {
    const tempRepo = makeTempDir("project-context-refresh-");
    seedProjectContext(tempRepo);

    const output = execFileSync(tsxPath, [scriptPath], {
      cwd: tempRepo,
      encoding: "utf8"
    });

    expect(output).toContain(`OK  repoRoot ${fs.realpathSync.native(tempRepo)}`);
    expect(output).toContain("OK  .opencode commands synced=");
    expect(output).toContain("OK  .codex prompts synced=");
    expect(fs.existsSync(path.join(tempRepo, ".opencode", "commands", "global-context-review-apply.md"))).toBe(true);
    expect(fs.existsSync(path.join(tempRepo, ".codex", "prompts", "global-context-review-apply.md"))).toBe(true);
  });

  it("accepts an explicit --cwd target instead of relying on process cwd", () => {
    const tempRepo = makeTempDir("project-context-refresh-");
    const launcherDir = makeTempDir("project-context-refresh-launcher-");
    seedProjectContext(tempRepo);

    const output = execFileSync(tsxPath, [scriptPath, "--cwd", tempRepo], {
      cwd: launcherDir,
      encoding: "utf8"
    });

    expect(output).toContain(`OK  repoRoot ${fs.realpathSync.native(tempRepo)}`);
    expect(fs.existsSync(path.join(tempRepo, ".opencode", "commands", "global-context-review-apply.md"))).toBe(true);
  });



  it("fails outside a git repo", () => {
    const tempDir = makeTempDir("project-context-refresh-norepo-");

    let failure = "";
    try {
      execFileSync(tsxPath, [scriptPath], {
        cwd: tempDir,
        encoding: "utf8",
        stdio: "pipe"
      });
    } catch (error) {
      failure = (error as { stderr?: string }).stderr ?? "";
    }

    expect(failure).toContain(`NG  no git repo root found for ${fs.realpathSync.native(tempDir)}`);
  });




});
