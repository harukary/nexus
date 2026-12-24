import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { SharedContextSync } from "../../src/context/shared-context-sync.js";
import { syncTree } from "../../src/context/sync-tree.js";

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

function writeSkill(root: string, name: string, body = "Instructions\n"): void {
  writeFile(
    path.join(root, "skills", name, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${name} test skill\n---\n\n${body}`,
  );
}

afterEach(() => {
  for (const dir of cleanupDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("SharedContextSync", () => {
  it("leaves system and unmanaged symlinks outside manifest ownership alone", () => {
    const sourceDir = makeTempDir("context-source-");
    const targetDir = makeTempDir("context-target-");
    const outside = makeTempDir("context-backend-owned-");
    const manifestPath = path.join(makeTempDir("context-manifest-"), "manifest");
    writeFile(path.join(sourceDir, "managed", "SKILL.md"), "managed\n");
    writeFile(path.join(outside, "SKILL.md"), "backend-owned\n");
    fs.symlinkSync(outside, path.join(targetDir, ".system"));
    fs.symlinkSync(outside, path.join(targetDir, "unmanaged"));

    expect(syncTree({ sourceDir, targetDir, manifestPath })).toEqual({ synced: 1, deleted: 0 });
    expect(fs.readFileSync(path.join(targetDir, "managed", "SKILL.md"), "utf8")).toBe("managed\n");
    expect(fs.lstatSync(path.join(targetDir, ".system")).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(path.join(targetDir, "unmanaged")).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(outside, "SKILL.md"), "utf8")).toBe("backend-owned\n");
  });

  it.each(["current", "previous"])("rejects symlinks on %s managed paths before mutation", (kind) => {
    const sourceDir = makeTempDir("context-source-");
    const targetDir = makeTempDir("context-target-");
    const outside = makeTempDir("context-outside-");
    const manifestPath = path.join(makeTempDir("context-manifest-"), "manifest");
    writeFile(path.join(outside, "SKILL.md"), "keep\n");
    fs.symlinkSync(outside, path.join(targetDir, "managed"));
    if (kind === "current") writeFile(path.join(sourceDir, "managed", "SKILL.md"), "new\n");
    else fs.writeFileSync(manifestPath, "managed/SKILL.md\n");

    expect(() => syncTree({ sourceDir, targetDir, manifestPath })).toThrow(/symlink/);
    expect(fs.readFileSync(path.join(outside, "SKILL.md"), "utf8")).toBe("keep\n");
  });

  it("preflights a later backend before overwriting an earlier backend", () => {
    const commonRoot = makeTempDir("context-common-");
    const nexusContextHome = makeTempDir("context-runtime-");
    const codexHome = makeTempDir("context-codex-");
    const opencodeConfigHome = makeTempDir("context-opencode-");
    const claudeHome = makeTempDir("context-claude-");
    const codexAgents = path.join(codexHome, "AGENTS.md");
    writeFile(path.join(commonRoot, "AGENTS.md"), "new Context");
    writeSkill(commonRoot, "example");
    writeFile(codexAgents, "old Context");
    writeFile(path.join(claudeHome, "skills"), "unexpected file");

    const sync = new SharedContextSync({ commonContextRoot: commonRoot, nexusContextHome, codexHome, opencodeConfigHome, claudeHome });
    expect(() => sync.sync()).toThrow(/not a directory/);
    expect(fs.readFileSync(codexAgents, "utf8")).toBe("old Context");
    expect(fs.existsSync(path.join(nexusContextHome, "run", "context-build.lock"))).toBe(false);
  });

  it("composes common and user Context directly into backend roots and removes migrated intermediates", () => {
    const commonRoot = makeTempDir("context-common-");
    const nexusContextHome = makeTempDir("context-runtime-");
    const codexHome = makeTempDir("context-codex-");
    const opencodeHome = makeTempDir("context-opencode-");
    const claudeHome = makeTempDir("context-claude-");

    writeFile(path.join(commonRoot, "AGENTS.md"), "common agents\n");
    writeSkill(commonRoot, "common-demo");
    writeFile(path.join(commonRoot, "prompts", "common.md"), "common prompt\n");
    writeFile(path.join(nexusContextHome, "user", "USER.md"), "# User Instructions\n\nuser rule\n");
    writeFile(path.join(nexusContextHome, "user", ".context-layout-v1"), "{}\n");
    writeSkill(path.join(nexusContextHome, "user"), "user-demo");
    writeFile(path.join(nexusContextHome, "user", "prompts", "user.md"), "user prompt\n");
    writeFile(path.join(nexusContextHome, "AGENTS.md"), "legacy\n");
    writeFile(path.join(nexusContextHome, "skills", "legacy", "SKILL.md"), "legacy\n");
    writeFile(path.join(nexusContextHome, "prompts", "legacy.md"), "legacy\n");

    const result = new SharedContextSync({
      commonContextRoot: commonRoot,
      nexusContextHome,
      codexHome,
      opencodeConfigHome: opencodeHome,
      claudeHome,
    }).sync();

    const agents = fs.readFileSync(path.join(codexHome, "AGENTS.md"), "utf8");
    expect(agents).toContain("common agents");
    expect(agents).toContain("nexus:user-context:start");
    expect(agents).toContain("user rule");
    expect(fs.readFileSync(path.join(opencodeHome, "AGENTS.md"), "utf8")).toBe(agents);
    expect(fs.readFileSync(path.join(claudeHome, "CLAUDE.md"), "utf8")).toBe(agents);

    for (const root of [codexHome, opencodeHome, claudeHome]) {
      expect(fs.existsSync(path.join(root, "skills", "common-demo", "SKILL.md"))).toBe(true);
      expect(fs.existsSync(path.join(root, "skills", "user-demo", "SKILL.md"))).toBe(true);
    }
    expect(fs.existsSync(path.join(codexHome, "prompts", "common.md"))).toBe(true);
    expect(fs.existsSync(path.join(codexHome, "prompts", "user.md"))).toBe(true);
    for (const root of [codexHome, opencodeHome, claudeHome]) {
      const origins = JSON.parse(fs.readFileSync(path.join(root, ".nexus-context-origins.json"), "utf8"));
      expect(origins.skills).toMatchObject({ "common-demo": "common", "user-demo": "private_user" });
      expect(origins.prompts).toMatchObject({ "common.md": "common", "user.md": "private_user" });
    }
    expect(fs.existsSync(path.join(nexusContextHome, "AGENTS.md"))).toBe(false);
    expect(fs.existsSync(path.join(nexusContextHome, "skills"))).toBe(false);
    expect(fs.existsSync(path.join(nexusContextHome, "prompts"))).toBe(false);
    expect(result.removedLegacySurfaces.map((entry) => path.basename(entry)).sort()).toEqual(["AGENTS.md", "prompts", "skills"]);
    expect(result.composition).toEqual({
      commonSkills: 1,
      userSkills: 1,
      commonPromptsFiles: 1,
      userPromptsFiles: 1,
      disabledSkills: [],
    });
    expect(result.originManifest).toEqual({
      commonSkills: 1,
      privateUserSkills: 1,
      commonPrompts: 1,
      privateUserPrompts: 1,
    });
    expect(fs.readFileSync(path.join(nexusContextHome, ".nexus-sync-state"), "utf8")).toContain("direct_backend_publish");
  });


  it("publishes a checkout with no common prompts and removes retired managed prompts", () => {
    const commonRoot = makeTempDir("context-common-");
    const nexusContextHome = makeTempDir("context-runtime-");
    const codexHome = makeTempDir("context-codex-");
    const opencodeHome = makeTempDir("context-opencode-");
    const claudeHome = makeTempDir("context-claude-");
    writeFile(path.join(commonRoot, "AGENTS.md"), "common agents\n");
    writeSkill(commonRoot, "common-demo");
    writeFile(path.join(commonRoot, "prompts", "retired.md"), "old prompt\n");
    writeFile(path.join(nexusContextHome, "user", "USER.md"), "# User Instructions\n");
    writeFile(path.join(nexusContextHome, "user", "prompts", "private.md"), "private prompt\n");
    const sync = new SharedContextSync({
      commonContextRoot: commonRoot, nexusContextHome, codexHome,
      opencodeConfigHome: opencodeHome, claudeHome,
    });
    sync.sync();
    expect(fs.existsSync(path.join(codexHome, "prompts", "retired.md"))).toBe(true);
    fs.rmSync(path.join(commonRoot, "prompts"), { recursive: true });
    const result = sync.sync();
    expect(result.composition.commonPromptsFiles).toBe(0);
    expect(result.composition.userPromptsFiles).toBe(1);
    expect(fs.existsSync(path.join(codexHome, "prompts", "retired.md"))).toBe(false);
    expect(fs.readFileSync(path.join(codexHome, "prompts", "private.md"), "utf8")).toBe("private prompt\n");
    const origins = JSON.parse(fs.readFileSync(path.join(codexHome, ".nexus-context-origins.json"), "utf8"));
    expect(origins.prompts).toEqual({ "private.md": "private_user" });
    expect(fs.existsSync(path.join(commonRoot, "prompts"))).toBe(false);
  });

  it("filters disabled managed Skills from all backend surfaces and origin manifests", () => {
    const commonRoot = makeTempDir("context-config-common-");
    const nexusContextHome = makeTempDir("context-config-runtime-");
    const codexHome = makeTempDir("context-config-codex-");
    const opencodeHome = makeTempDir("context-config-opencode-");
    const claudeHome = makeTempDir("context-config-claude-");

    writeFile(path.join(commonRoot, "AGENTS.md"), "common agents\n");
    writeSkill(commonRoot, "browser");
    writeSkill(commonRoot, "mobile");
    writeSkill(path.join(nexusContextHome,"user"), "mobile-release-ops");
    writeSkill(commonRoot, "always-on");
    writeSkill(commonRoot, "explicit-only");
    writeFile(path.join(commonRoot, "prompts", ".keep"), "\n");
    writeFile(path.join(nexusContextHome, "user", "USER.md"), "# User Instructions\n");
    writeFile(
      path.join(nexusContextHome, "config.jsonc"),
      `${JSON.stringify({
        version: 1,
        features: { mobile: false },
        skills: { defaultMode: "auto", overrides: { browser: "disabled", "explicit-only": "manual" } },
      }, null, 2)}\n`,
    );

    const result = new SharedContextSync({
      commonContextRoot: commonRoot,
      nexusContextHome,
      codexHome,
      opencodeConfigHome: opencodeHome,
      claudeHome,
    }).sync();

    for (const root of [codexHome, opencodeHome, claudeHome]) {
      expect(fs.existsSync(path.join(root, "skills", "browser", "SKILL.md"))).toBe(false);
      expect(fs.existsSync(path.join(root, "skills", "mobile", "SKILL.md"))).toBe(false);
      expect(fs.existsSync(path.join(root, "skills", "mobile-release-ops", "SKILL.md"))).toBe(true);
      expect(fs.existsSync(path.join(root, "skills", "always-on", "SKILL.md"))).toBe(true);
      const origins = JSON.parse(fs.readFileSync(path.join(root, ".nexus-context-origins.json"), "utf8"));
      expect(origins.skills).toEqual({ "always-on": "common", "explicit-only": "common", "mobile-release-ops":"private_user" });
    }
    expect(fs.existsSync(path.join(commonRoot, "skills", "browser", "SKILL.md"))).toBe(true);
    expect(result.composition.disabledSkills).toEqual(["browser", "mobile"]);
    expect(result.composition.commonSkills).toBe(2);
    expect(fs.readFileSync(path.join(codexHome, "skills", "explicit-only", "agents", "openai.yaml"), "utf8")).toContain("allow_implicit_invocation: false");
    for (const home of [opencodeHome, claudeHome]) {
      expect(fs.readFileSync(path.join(home, "skills", "explicit-only", "SKILL.md"), "utf8")).toContain("disable-model-invocation: true");
    }
    expect(fs.readFileSync(path.join(commonRoot, "skills", "explicit-only", "SKILL.md"), "utf8")).not.toContain("disable-model-invocation");
    expect(fs.existsSync(path.join(commonRoot, "skills", "explicit-only", "agents", "openai.yaml"))).toBe(false);
    writeFile(path.join(nexusContextHome, "config.jsonc"), JSON.stringify({ features: { mobile: false }, skills: { defaultMode: "auto", overrides: { browser: "disabled" } } }));
    new SharedContextSync({ commonContextRoot: commonRoot, nexusContextHome, codexHome, opencodeConfigHome: opencodeHome, claudeHome }).sync();
    expect(fs.existsSync(path.join(codexHome, "skills", "explicit-only", "agents", "openai.yaml"))).toBe(false);
    for (const home of [opencodeHome, claudeHome]) {
      expect(fs.readFileSync(path.join(home, "skills", "explicit-only", "SKILL.md"), "utf8")).not.toContain("disable-model-invocation");
    }
  });

  it("rejects a user Skill whose frontmatter name collides with a common Skill", () => {
    const commonRoot = makeTempDir("context-common-");
    const nexusContextHome = makeTempDir("context-runtime-");
    const codexHome = makeTempDir("context-codex-");
    writeFile(path.join(commonRoot, "AGENTS.md"), "common agents\n");
    writeFile(path.join(commonRoot, "prompts", ".keep"), "\n");
    writeSkill(commonRoot, "demo");
    writeFile(path.join(nexusContextHome, "user", "USER.md"), "# User Instructions\n");
    writeSkill(path.join(nexusContextHome, "user"), "demo");

    const sync = new SharedContextSync({ commonContextRoot: commonRoot, nexusContextHome, codexHome });
    expect(() => sync.sync()).toThrow(/Skill name collision demo/);
  });

  it("rejects a common/user prompt collision before changing CODEX_HOME", () => {
    const commonRoot = makeTempDir("context-common-");
    const nexusContextHome = makeTempDir("context-runtime-");
    const codexHome = makeTempDir("context-codex-");
    writeFile(path.join(commonRoot, "AGENTS.md"), "common agents\n");
    writeFile(path.join(commonRoot, "skills", ".keep"), "\n");
    writeFile(path.join(commonRoot, "prompts", "same.md"), "common\n");
    writeFile(path.join(nexusContextHome, "user", "USER.md"), "# User Instructions\n");
    writeFile(path.join(nexusContextHome, "user", "prompts", "same.md"), "user\n");
    writeFile(path.join(codexHome, "AGENTS.md"), "existing codex agents\n");

    const sync = new SharedContextSync({ commonContextRoot: commonRoot, nexusContextHome, codexHome });
    expect(() => sync.sync()).toThrow(/context file collision at same\.md/);
    expect(fs.readFileSync(path.join(codexHome, "AGENTS.md"), "utf8")).toBe("existing codex agents\n");
  });

  it("rejects source symlinks before publishing", () => {
    const commonRoot = makeTempDir("context-common-");
    const nexusContextHome = makeTempDir("context-runtime-");
    const codexHome = makeTempDir("context-codex-");
    const outside = path.join(makeTempDir("context-outside-"), "SKILL.md");
    writeFile(path.join(commonRoot, "AGENTS.md"), "common agents\n");
    writeFile(path.join(commonRoot, "prompts", ".keep"), "\n");
    writeFile(outside, "---\nname: linked\ndescription: linked\n---\n");
    const linkedDir = path.join(commonRoot, "skills", "linked");
    fs.mkdirSync(linkedDir, { recursive: true });
    fs.symlinkSync(outside, path.join(linkedDir, "SKILL.md"));
    writeFile(path.join(nexusContextHome, "user", "USER.md"), "# User Instructions\n");

    const sync = new SharedContextSync({ commonContextRoot: commonRoot, nexusContextHome, codexHome });
    expect(() => sync.sync()).toThrow(/symlink/);
    expect(fs.existsSync(path.join(codexHome, "AGENTS.md"))).toBe(false);
  });

  it("recovers a stale build lock and rejects an active one", () => {
    const commonRoot = makeTempDir("context-common-");
    const nexusContextHome = makeTempDir("context-runtime-");
    const codexHome = makeTempDir("context-codex-");
    writeFile(path.join(commonRoot, "AGENTS.md"), "common agents\n");
    writeFile(path.join(commonRoot, "skills", ".keep"), "\n");
    writeFile(path.join(commonRoot, "prompts", ".keep"), "\n");
    writeFile(path.join(nexusContextHome, "user", "USER.md"), "# User Instructions\n");
    const lockPath = path.join(nexusContextHome, "run", "context-build.lock");
    writeFile(lockPath, `${JSON.stringify({ pid: 999999, startedAt: "2000-01-01T00:00:00.000Z" })}\n`);

    const sync = new SharedContextSync({ commonContextRoot: commonRoot, nexusContextHome, codexHome });
    expect(() => sync.sync()).not.toThrow();
    writeFile(lockPath, `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`);
    expect(() => sync.sync()).toThrow(/already running/);
  });
});
