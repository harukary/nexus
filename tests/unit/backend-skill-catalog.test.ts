import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { listPublishedBackendSkills } from "../../src/server/http/backend-skill-catalog.js";

it.each(["claude", "opencode"] as const)("%s skips dangling ancestor skill links while retaining local and home skills", async backend => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-skill-links-"));
  const cwd = path.join(root, "project");
  const home = path.join(root, "runtime-home");
  const ancestorSkills = path.join(root, ".agents", "skills");
  async function writeSkill(directory: string, name: string) {
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} workflow\n---\nInstructions\n`);
  }
  try {
    await writeSkill(path.join(cwd, `.${backend}`, "skills", "local"), "local");
    await writeSkill(path.join(home, "skills", "published"), "published");
    await writeSkill(path.join(home, "skills", ".trash", "deleted"), "deleted");
    await writeSkill(path.join(home, "skills", ".system", "native"), "native");
    await fs.mkdir(ancestorSkills, { recursive: true });
    const missingDirectory = path.join(root, "removed-skill-directory");
    await fs.symlink(missingDirectory, path.join(ancestorSkills, "unavailable-directory"), "dir");
    const missingFileSkill = path.join(ancestorSkills, "unavailable-file");
    await fs.mkdir(missingFileSkill);
    await fs.symlink(path.join(root, "removed-SKILL.md"), path.join(missingFileSkill, "SKILL.md"));
    const nonDirectory = path.join(root, "file-instead-of-directory");
    await fs.writeFile(nonDirectory, "file");
    await fs.symlink(path.join(nonDirectory, "skill"), path.join(ancestorSkills, "invalid-directory-target"), "dir");
    const linkedDirectory = path.join(root, "linked-skill");
    await writeSkill(linkedDirectory, "linked");
    await fs.symlink(linkedDirectory, path.join(ancestorSkills, "valid-link"), "dir");

    const skills = await listPublishedBackendSkills({ backend, cwd, home });
    expect(skills.map(skill => skill.name).sort()).toEqual(["linked", "local", "native", "published"]);
    expect(skills.find(skill => skill.name === "native")?.origin).toBe("system");
    expect(skills.find(skill => skill.name === "local")?.scope).toBe("repo");
    expect(skills.find(skill => skill.name === "published")?.scope).toBe("user");
    // Listing is read-only, including unavailable links owned outside Nexus.
    expect((await fs.lstat(path.join(ancestorSkills, "unavailable-directory"))).isSymbolicLink()).toBe(true);
    expect((await fs.lstat(path.join(missingFileSkill, "SKILL.md"))).isSymbolicLink()).toBe(true);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

it.each(["claude", "opencode"] as const)("%s does not mistake a separate OS home for a project", async backend => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-skill-home-"));
  const cwd = path.join(root, "workspace", "project");
  const home = path.join(root, "runtime-home");
  const homedir = vi.spyOn(os, "homedir").mockReturnValue(root);
  try {
    for (const [dir, name] of [
      [path.join(root, `.${backend}`, "skills", "default"), "default"],
      [path.join(root, ".agents", "skills", "default-agents"), "default-agents"],
      [path.join(root, "workspace", ".agents", "skills", "ancestor"), "ancestor"],
      [path.join(home, "skills", "configured"), "configured"],
    ] as const) {
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: test\n---\n`);
    }
    await fs.mkdir(cwd, { recursive: true });
    const skills = await listPublishedBackendSkills({ backend, cwd, home });
    expect(skills.map(skill => skill.name).sort()).toEqual(["ancestor", "configured"]);
    expect(skills.find(skill => skill.name === "configured")?.origin).toBe("unmanaged");
  } finally {
    homedir.mockRestore();
    await fs.rm(root, { recursive: true, force: true });
  }
});
