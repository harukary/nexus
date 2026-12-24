import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const scriptPath = path.join(repoRoot, "scripts", "audit-shared-skills.py");

describe("audit-shared-skills", () => {
  it("passes for the repository shared Skill surface", { timeout: 30_000 }, () => {
    const result = spawnSync("python3", [scriptPath], { cwd: repoRoot, encoding: "utf8" });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toContain("OK   audited");
  });

  it("rejects missing references and restricted-use assets", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "shared-skill-audit-"));
    const skill = path.join(root, "bad-skill");
    fs.mkdirSync(skill, { recursive: true });
    fs.writeFileSync(
      path.join(skill, "SKILL.md"),
      "---\nname: bad-skill\ndescription: bad fixture\n---\n\nRead `references/missing.md`.\n"
    );
    fs.writeFileSync(path.join(skill, "terms.txt"), "These are not for commercial usage.\n");

    const result = spawnSync("python3", [scriptPath, "--root", root], { cwd: repoRoot, encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("restricted-use marker");
    expect(result.stderr).toContain("referenced path does not exist");
  });

  it("audits project-local Skills with size warnings and strict escalation", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "project-skill-audit-"));
    const skill = path.join(root, "large-project-skill");
    fs.mkdirSync(skill, { recursive: true });
    fs.writeFileSync(
      path.join(skill, "SKILL.md"),
      [
        "---",
        "name: large-project-skill",
        "description: project fixture",
        "---",
        "",
        ...Array.from({ length: 250 }, (_, index) => `line ${index + 1}`),
        ""
      ].join("\n")
    );

    const normal = spawnSync(
      "python3",
      [scriptPath, "--root", root, "--profile", "project", "--json"],
      { cwd: repoRoot, encoding: "utf8" }
    );
    expect(normal.status, normal.stderr).toBe(0);
    expect(JSON.parse(normal.stdout)).toMatchObject({
      status: "ok",
      profile: "project",
      errorsCount: 0,
      warningsCount: 1
    });

    const strict = spawnSync(
      "python3",
      [scriptPath, "--root", root, "--profile", "project", "--json", "--strict"],
      { cwd: repoRoot, encoding: "utf8" }
    );
    expect(strict.status).toBe(1);
    expect(JSON.parse(strict.stdout)).toMatchObject({ status: "failed", errorsCount: 0, warningsCount: 1 });
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("allows an empty project-local Skill root", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "empty-project-skill-audit-"));

    const result = spawnSync(
      "python3",
      [scriptPath, "--root", root, "--profile", "project", "--json"],
      { cwd: repoRoot, encoding: "utf8" }
    );

    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      status: "ok",
      profile: "project",
      skillsCount: 0,
      errorsCount: 0,
      warningsCount: 0
    });
    fs.rmSync(root, { recursive: true, force: true });
  });
});
