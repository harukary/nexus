import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { personalClaudeSkillNames } from "../../src/backends/claude/skill-settings.js";
import { OpencodeClient } from "../../src/backends/opencode/client.js";
import { ensureClaudeBotSkillsLink } from "../../src/bots/paths.js";

let root: string;
beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-skill-test-")));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function write(relative: string, contents = ""): string {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
  return file;
}

it("blocks Claude personal names while retaining shared and native project collisions", () => {
  const personal = "home/.claude";
  write(`${personal}/skills/personal/SKILL.md`, "---\nname: other-name\n---\n");
  write(`${personal}/commands/group/legacy.md`);
  for (const name of ["shared", "project", "parent"]) write(`${personal}/skills/${name}/SKILL.md`);
  write("nexus/claude/skills/shared/SKILL.md");
  write("home/work/.claude/skills/parent/SKILL.md");
  write("home/work/repo/.git");
  write("home/work/repo/.claude/skills/project/SKILL.md");

  const home = path.join(root, "home");
  const config = path.join(root, "nexus/claude");
  expect(personalClaudeSkillNames(home, config, [path.join(home, "work/repo")]).sort())
    .toEqual(["group:legacy", "parent", "personal"]);
  expect(personalClaudeSkillNames(home, config, [path.join(home, "work")]).sort())
    .toEqual(["group:legacy", "personal", "project"]);
});

it("installs the Claude Bot link for existing Homes without overwriting an existing entry", () => {
  const skill = write("bot/.agents/skills/first/SKILL.md", "procedure");
  const bot = path.join(root, "bot");
  const link = path.join(bot, ".claude", "skills");
  ensureClaudeBotSkillsLink(bot);
  ensureClaudeBotSkillsLink(bot);
  expect(fs.readlinkSync(link)).toBe("../.agents/skills");
  expect(fs.realpathSync.native(path.join(link, "first/SKILL.md"))).toBe(skill);

  const existing = write("other/.claude/skills/first/SKILL.md", "existing");
  expect(() => ensureClaudeBotSkillsLink(path.join(root, "other"))).toThrow("bot_home_claude_skills_link_conflict");
  expect(fs.readFileSync(existing, "utf8")).toBe("existing");
});

it("uses OpenCode's catalog to retain native paths and exempts only the Bot's own Skill", async () => {
  const bot = path.join(root, "nexus/agents/bot");
  const client = new OpencodeClient({
    command: "unused", args: [], cwd: root, env: { HOME: root },
    resolveSessionBinding: () => null,
    resolveSessionDirectory: () => null,
    rememberSessionBinding: () => {},
    forgetSessionBinding: () => {}
  });
  const internals = client as unknown as {
    request: (endpoint: string) => Promise<unknown>;
    isolatedSkillPermissions: (cwd: string, agent: string, rules: unknown[], botHome?: string) => Promise<unknown>;
  };
  const ask = { action: "skill", resource: "ask-first", effect: "ask" };
  internals.request = vi.fn(async (endpoint) => endpoint === "/agent" ? [{
    id: "build",
    permissions: [{ action: "*", resource: "*", effect: "allow" }, ask]
  }] : [
    { id: "personal", path: write(".agents/skills/personal/SKILL.md") },
    { id: "parent", path: write("nexus/.agents/skills/parent/SKILL.md") },
    { id: "own", path: write("nexus/agents/bot/.agents/skills/own/SKILL.md") },
    { id: "ask-first", path: write("nexus/opencode/skills/ask-first/SKILL.md") },
    { id: "shadowed", path: write("nexus/opencode/skills/shadowed/SKILL.md") },
    { id: "opencode", path: "skill://opencode/SKILL.md" }
  ]);
  const denyAll = { action: "skill", resource: "*", effect: "deny" };
  const allow = (resource: string) => ({ action: "skill", resource, effect: "allow" });
  const denyMcp = { action: "mcp_*", resource: "*", effect: "deny" };
  expect(await internals.isolatedSkillPermissions(bot, "build", [denyMcp])).toEqual([
    denyMcp, denyAll, allow("parent"), allow("own"), ask, allow("shadowed"), allow("opencode")
  ]);
  write("nexus/agents/bot/.agents/skills/shadowed/SKILL.md");
  expect(await internals.isolatedSkillPermissions(bot, "build", [denyMcp, denyAll], bot)).toEqual([
    denyMcp, denyAll, allow("own")
  ]);
  await client.close();
});
