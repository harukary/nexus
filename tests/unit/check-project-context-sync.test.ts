import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const scriptPath = path.join(repoRoot, "scripts", "check-project-context-sync.mjs");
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
    path.join(repoDir, ".agents", "skills", "demo", "SKILL.md"),
    "---\nname: demo\ndescription: demo skill\n---\n\nDemo.\n"
  );
  writeFile(
    path.join(repoDir, ".agents", "commands", "global-context-review-apply.md"),
    "---\ndescription: apply review\n---\n\nApply review.\n"
  );

  writeFile(
    path.join(repoDir, ".opencode", "commands", "global-context-review-apply.md"),
    "---\ndescription: apply review\n---\n\nApply review.\n"
  );
  writeFile(
    path.join(repoDir, ".codex", "prompts", "global-context-review-apply.md"),
    "---\ndescription: apply review\n---\n\nApply review.\n"
  );
  writeFile(
    path.join(repoDir, ".opencode", "commands", "global-context-review-apply.md"),
    "---\ndescription: apply review\n---\n\nApply review.\n"
  );

  writeFile(
    path.join(repoDir, ".opencode", ".nexus-project-commands-manifest"),
    "global-context-review-apply.md\n"
  );
  writeFile(
    path.join(repoDir, ".codex", ".nexus-project-commands-manifest"),
    "global-context-review-apply.md\n"
  );
  writeFile(
    path.join(repoDir, ".opencode", ".nexus-project-commands-manifest"),
    "global-context-review-apply.md\n"
  );
}

afterEach(() => {
  for (const dir of cleanupDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("check-project-context-sync", () => {
  it("passes when project-local source, generated surfaces, and manifests match", () => {
    const tempRepo = makeTempDir("project-context-check-");
    seedProjectContext(tempRepo);

    const output = execFileSync("node", [scriptPath], {
      cwd: tempRepo,
      encoding: "utf8"
    });

    expect(output).toContain("OK  project commands mirrored to .opencode/commands");
    expect(output).toContain("OK  project skills are not generated into .codex/skills");
    expect(output).toContain("OK  project skills are not generated into .opencode/skills");
    expect(output).toContain("checked 3 project-local source files");
  });

  it("fails when the project-local demo skill is copied into .codex/skills", () => {
    const tempRepo = makeTempDir("project-context-check-");
    seedProjectContext(tempRepo);
    writeFile(
      path.join(tempRepo, ".codex", "skills", "claw", "project-context-demo", "SKILL.md"),
      "---\nname: project-context-demo\ndescription: project-local demo skill\n---\n\nProject context demo.\n"
    );

    let failure = "";
    try {
      execFileSync("node", [scriptPath], {
        cwd: tempRepo,
        encoding: "utf8",
        stdio: "pipe"
      });
    } catch (error) {
      failure = (error as { stderr?: string }).stderr ?? "";
    }

    expect(failure).toContain("project skills are not generated into .codex/skills");
    expect(failure).toContain("unexpected generated copy");
  });

  it("accepts an explicit --cwd target instead of relying on process cwd", () => {
    const tempRepo = makeTempDir("project-context-check-");
    const launcherDir = makeTempDir("project-context-check-launcher-");
    seedProjectContext(tempRepo);

    const output = execFileSync("node", [scriptPath, "--cwd", tempRepo], {
      cwd: launcherDir,
      encoding: "utf8"
    });

    expect(output).toContain("OK  project commands mirrored to .opencode/commands");
    expect(output).toContain("checked 3 project-local source files");
  });



  it("fails when a generated project skill remains under .opencode/skills", () => {
    const tempRepo = makeTempDir("project-context-check-");
    seedProjectContext(tempRepo);
    writeFile(
      path.join(tempRepo, ".opencode", "skills", "claw", "project-context-demo", "SKILL.md"),
      "---\nname: project-context-demo\ndescription: project-local demo skill\n---\n\nProject context demo.\n"
    );

    let failure = "";
    try {
      execFileSync("node", [scriptPath], {
        cwd: tempRepo,
        encoding: "utf8",
        stdio: "pipe"
      });
    } catch (error) {
      failure = (error as { stderr?: string }).stderr ?? "";
    }

    expect(failure).toContain("project skills are not generated into .opencode/skills");
    expect(failure).toContain("unexpected generated copy");
  });


  it("fails outside a git repo instead of reporting a zero-file success", () => {
    const tempDir = makeTempDir("project-context-check-norepo-");

    let failure = "";
    try {
      execFileSync("node", [scriptPath, "--cwd", tempDir], {
        cwd: repoRoot,
        encoding: "utf8",
        stdio: "pipe"
      });
    } catch (error) {
      failure = (error as { stderr?: string }).stderr ?? "";
    }

    expect(failure).toContain(`NG  no git repo root found for ${fs.realpathSync.native(tempDir)}`);
  });



});
