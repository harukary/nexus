import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const scriptPath = path.join(repoRoot, "scripts", "audit-skill-content.py");
const cleanup: string[] = [];

function makeRoot(prefix: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanup.push(root);
  return root;
}

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function writeSkill(root: string, name: string, body = "## Workflow\n\nRead first.\n"): string {
  const skillPath = path.join(root, name, "SKILL.md");
  writeFile(skillPath, `---\nname: ${name}\ndescription: Test Skill content audit.\n---\n\n# ${name}\n\n${body}`);
  return skillPath;
}

function runAudit(commonRoot: string, userRoot: string, strict = true) {
  return spawnSync(
    "python3",
    [scriptPath, "--common-root", commonRoot, "--user-root", userRoot, "--json", ...(strict ? ["--strict"] : [])],
    { cwd: repoRoot, encoding: "utf8" },
  );
}

afterEach(() => {
  for (const root of cleanup.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("audit-skill-content", () => {
  it("passes a minimal clean common/private Skill set", () => {
    const commonRoot = makeRoot("skill-content-common-");
    const userRoot = makeRoot("skill-content-user-");
    writeSkill(commonRoot, "clean-common");
    writeSkill(userRoot, "clean-private");

    const result = runAudit(commonRoot, userRoot);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      status: "ok",
      commonSkills: 1,
      privateUserSkills: 1,
      errorsCount: 0,
      warningsCount: 0,
    });
  });

  it("rejects a browser arbitrary-script command without explicit unsafe opt-in", () => {
    const commonRoot = makeRoot("skill-content-common-");
    const userRoot = makeRoot("skill-content-user-");
    writeSkill(commonRoot, "clean-common");
    writeSkill(userRoot, "private-runner");
    writeFile(
      path.join(userRoot, "private-runner", "scripts", "run.sh"),
      "#!/usr/bin/env bash\nnexus browser --browser-profile work eval 'document.title'\nnexus browser --unsafe true eval 'document.title'\n",
    );

    const result = runAudit(commonRoot, userRoot);
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout).errors).toEqual(
      expect.arrayContaining([expect.stringContaining("lacks --unsafe true"),expect.stringContaining("lacks --confirm-action true")]),
    );
  });

  it("rejects concrete shared account identity and retired private host routes", () => {
    const commonRoot = makeRoot("skill-content-common-");
    const userRoot = makeRoot("skill-content-user-");
    writeSkill(commonRoot, "shared-account");
    writeFile(path.join(commonRoot, "shared-account", "references", "account.md"), "account: person@private.invalid\n");
    writeSkill(userRoot, "private-host");
    writeFile(path.join(userRoot, "private-host", "references", "route.md"), "run-on-air --repo demo\n");

    const result = runAudit(commonRoot, userRoot);
    expect(result.status).toBe(1);
    const errors = JSON.parse(result.stdout).errors as string[];
    expect(errors).toEqual(expect.arrayContaining([
      expect.stringContaining("concrete account identity"),
      expect.stringContaining("retired host route"),
    ]));
  });

  it("only exempts explicitly owned paths in both structural and content audits", () => {
    const commonRoot = makeRoot("skill-content-common-");
    const userRoot = makeRoot("skill-content-user-");
    writeSkill(commonRoot, "shared-guide");
    writeFile(path.join(commonRoot, "shared-guide/references/guide.md"), "Guide");
    writeSkill(userRoot, "peer");
    const external = "`peer`（`references/peer.md`）と対象 repo の `scripts/send.py`. Use target repository `scripts/run.py`";
    writeSkill(userRoot, "reader", external + " and `peer` (`references/other.md`)");
    const structural = () => spawnSync("python3", [
      path.join(repoRoot, "scripts/audit-shared-skills.py"), "--root", userRoot, "--profile", "user", "--json"
    ], { cwd: repoRoot, encoding: "utf8" });
    expect(structural().status).toBe(0);
    writeSkill(userRoot, "reader", external + " and `shared-guide`（`references/guide.md`）");
    expect(runAudit(commonRoot, userRoot).status).toBe(0);

    writeSkill(userRoot, "reader", [
      external + " and `scripts/send.py`",
      "`reader`（`references/self.md`）",
      "`unknown` (`references/local.md`)",
      "`peer` (`./references/explicit.md`)",
      "対象 repo の作業後に `scripts/check.py`"
    ].join("\n"));
    for (const result of [structural(), runAudit(commonRoot, userRoot)]) {
      expect(result.status).toBe(1);
      const paths = (JSON.parse(result.stdout).errors as string[]).map(error => error.split(": ").at(-1));
      expect(paths.sort()).toEqual([
        "references/explicit.md", "references/local.md", "references/self.md", "scripts/check.py", "scripts/send.py"
      ]);
    }
  });

  it("rejects a missing Skill-local reference", () => {
    const commonRoot = makeRoot("skill-content-common-");
    const userRoot = makeRoot("skill-content-user-");
    writeSkill(commonRoot, "broken-reference", "## Workflow\n\nRead `references/missing.md`.\n");

    const result = runAudit(commonRoot, userRoot);
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout).errors).toEqual(
      expect.arrayContaining([expect.stringContaining("referenced path does not exist")]),
    );
  });

  it("requires scope, safety and completion sections for nexus-bots", () => {
    const commonRoot = makeRoot("skill-content-common-");
    const userRoot = makeRoot("skill-content-user-");
    writeSkill(commonRoot, "nexus-bots");
    const result = runAudit(commonRoot, userRoot);
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout).warnings).toHaveLength(3);
  });

  it("rejects truncated picker metadata", () => {
    const commonRoot = makeRoot("skill-content-common-");
    const userRoot = makeRoot("skill-content-user-");
    writeSkill(commonRoot, "truncated-metadata");
    writeFile(
      path.join(commonRoot, "truncated-metadata", "agents", "openai.yaml"),
      [
        "interface:",
        '  display_name: "Truncated"',
        '  short_description: "This description was cut..."',
        '  default_prompt: "Use the Skill."',
      ].join("\n"),
    );

    const result = runAudit(commonRoot, userRoot);
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout).errors).toEqual(
      expect.arrayContaining([expect.stringContaining("truncated with ellipsis")]),
    );
  });

  it("rejects cross-skill relative Markdown links and Output Contract masquerading as Safety", () => {
    const commonRoot = makeRoot("skill-content-common-");
    const userRoot = makeRoot("skill-content-user-");
    writeSkill(commonRoot, "target-skill");
    writeSkill(
      commonRoot,
      "nexus-ops",
      "## Boundary\n\nSee [other](../target-skill/SKILL.md).\n\n## Output Contract\n\nSummary.\n",
    );

    const result = runAudit(commonRoot, userRoot);
    expect(result.status).toBe(1);
    const payload = JSON.parse(result.stdout);
    expect(payload.errors).toEqual(
      expect.arrayContaining([expect.stringContaining("cross-skill relative Markdown link escapes Skill directory")]),
    );
    expect(payload.warnings).toEqual(
      expect.arrayContaining([expect.stringContaining("no explicit Safety/Guardrail section")]),
    );
  });
});
