import { describe, expect, it } from "vitest";
import { makeToolPreview, readToolPreview } from "../../src/backends/work-preview.js";
import { skillAccesses } from "../../src/core/skill-access.js";

describe("skill access recognition", () => {
  it("counts loads and reference reads from read tools and cat-style commands", () => {
    expect(skillAccesses("Read", { file_path: "/home/u/repo/.agents/skills/deploy/SKILL.md" })).toEqual([{ name: "deploy" }]);
    expect(skillAccesses("Bash", { command: "cd /r && sed -n 1,80p ~/.codex/skills/verify/references/build.md" }))
      .toEqual([{ name: "verify", reference: "references/build.md" }]);
    expect(skillAccesses("run_command", { command: "/bin/zsh -lc 'cat /h/.claude/skills/a/SKILL.md'" })).toEqual([{ name: "a" }]);
    expect(skillAccesses("Skill", { skill: "nexus-dev" })).toEqual([{ name: "nexus-dev" }]);
  });

  it("ignores searches, edits and source checkouts", () => {
    expect(skillAccesses("Bash", { command: "rg -n foo /h/.codex/skills/verify/SKILL.md" })).toEqual([]);
    expect(skillAccesses("Edit", { file_path: "/h/.agents/skills/a/SKILL.md" })).toEqual([]);
    expect(skillAccesses("Read", { file_path: "/w/nexus/global/skills/nexus-ops/SKILL.md" })).toEqual([]);
  });

  it("keeps only the Skill name when the protected path is withheld", () => {
    const preview = makeToolPreview({ name: "Read", args: { file_path: "/home/u/.nexus/.claude/skills/commit/SKILL.md" } });
    expect(preview).toEqual({ name: "Read", skills: [{ name: "commit" }], withheld: true });
    expect(readToolPreview(preview)).toEqual(preview);
    expect(makeToolPreview({ prior: preview, content: "body" })).toEqual(preview);
  });
});
