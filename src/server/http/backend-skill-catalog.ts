import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadContextOriginManifest, resolveSkillSourceOrigin, type ContextSourceOrigin } from "../../context/context-origin-manifest.js";

export type PublishedSkill = { name: string; description: string; path: string; scope: "repo" | "user"; origin: ContextSourceOrigin };

/** Read the same published homes and native project directories visible to the selected backend. */
export async function listPublishedBackendSkills(input: { backend: "codex" | "claude" | "opencode" | "antigravity"; home: string; cwd: string; originHome?: string }): Promise<PublishedSkill[]> {
  const homeSkills = input.home ? path.join(path.resolve(input.home), "skills") : null;
  const manifest = input.home ? loadContextOriginManifest(input.originHome ?? input.home) : null;
  const roots: Array<{ directory: string; scope: "repo" | "user" }> = [];
  let directory = path.resolve(input.cwd);
  const userHome = path.resolve(os.homedir());
  // The OS user home is not a project; only the configured backend home supplies user Skills.
  while (directory !== userHome) {
    const projectRoots = [
      ...(input.backend === "codex" || input.backend === "antigravity" ? [] : [path.join(directory, `.${input.backend}`, "skills")]),
      path.join(directory, ".agents", "skills"),
    ];
    for (const root of projectRoots) {
      if (root !== homeSkills) roots.push({ directory: root, scope: "repo" });
    }
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  if (homeSkills) roots.push({ directory: homeSkills, scope: "user" });
  const skills: PublishedSkill[] = [];
  const visited = new Set<string>();
  async function visit(directory: string, scope: "repo" | "user"): Promise<void> {
    let real: string;
    try { real = await fs.realpath(directory); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (visited.has(real)) return;
    visited.add(real);
    const entries = await fs.readdir(directory, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === ".trash") continue;
      const filename = path.join(directory, entry.name);
      let isDirectory = entry.isDirectory();
      if (entry.isSymbolicLink()) {
        try { isDirectory = (await fs.stat(filename)).isDirectory(); }
        catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ENOENT" || code === "ENOTDIR") continue;
          throw error;
        }
      }
      if (isDirectory) {
        await visit(filename, scope);
      } else if (entry.name === "SKILL.md") {
        const content = await fs.readFile(filename, "utf8");
        const metadata = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
        if (!metadata) continue;
        const scalar = (key: string) => {
          const value = metadata.match(new RegExp(`^${key}:\\s*(.*)$`, "m"))?.[1]?.trim() ?? "";
          if (value === "|" || value === ">") {
            return metadata.match(new RegExp(`^${key}:.*\\r?\\n((?:[ \\t]+[^\\r\\n]*\\r?\\n?)+)`, "m"))?.[1]?.trim().replace(/\s+/g, " ") ?? "";
          }
          if (value.startsWith('"')) {
            try { const parsed: unknown = JSON.parse(value); return typeof parsed === "string" ? parsed : ""; }
            catch { return ""; }
          }
          return value.replace(/^'(.*)'$/, "$1");
        };
        const name = scalar("name");
        const description = scalar("description");
        if (name && description) skills.push({
          name, description, path: filename, scope,
          origin: scope === "repo" ? "project" : resolveSkillSourceOrigin({
            skillPath: filename, codexHome: input.home, manifest,
          }),
        });
      }
    }
  }
  for (const root of roots) await visit(root.directory, root.scope);
  return skills;
}
