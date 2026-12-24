import fs from "node:fs";
import path from "node:path";
import { isMap, parseDocument } from "yaml";
import { assertSkillSetsDoNotCollide } from "./context-composer.js";
import { assertRootPath, isProtectedWorkspaceWritePath, isWithinRoot, resolveWorkspaceEntry, WorkspaceReadError, type RegisteredProjectRoot } from "../projects/workspace-reader.js";
import { mutateWorkspace, workspaceWriteCapabilities, type WorkspaceMutation } from "../projects/workspace-writer.js";

export type SkillCatalogRoot = { root: RegisteredProjectRoot; directory: string };
export type SkillCreation = { name: string; description: string; instructions: string; rootToken: string };

export function skillCreationToken(catalog: SkillCatalogRoot | null): string | null {
  if (!catalog) return null;
  const { root, directory } = catalog;
  const absolute = path.join(root.canonicalPath, directory);
  if (root.readOnlyPaths?.some(locked => isWithinRoot(locked, absolute)) ||
      root.excludedPaths?.some(excluded => isWithinRoot(excluded, absolute))) return null;
  try {
    const segments:string[]=[];
    for (const part of directory.split("/")) {
      segments.push(part);
      const relative=segments.join("/");
      assertRootPath(root,relative);
      if (fs.lstatSync(path.join(root.canonicalPath,relative),{throwIfNoEntry:false}) &&
          !resolveWorkspaceEntry(root.canonicalPath,relative).stat.isDirectory()) return null;
    }
  } catch { return null; }
  return workspaceWriteCapabilities(root, "", [])?.rootToken ?? null;
}

export function validateSkillDefinition(name: string, content: string): void {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(content);
  if (!match || Buffer.byteLength(content) > 128 * 1024 || content.includes("\0") ||
      Buffer.from(content).toString("utf8") !== content) {
    throw new WorkspaceReadError("invalid_path", "Skill requires UTF-8 frontmatter and at most 128 KiB of text");
  }
  const document = parseDocument(match[1]!);
  // The canonical identity is the directory name, not a renameable field in SKILL.md.
  if (document.errors.length || !isMap(document.contents) || document.get("name") !== name ||
      typeof document.get("description") !== "string" || !String(document.get("description")).trim() ||
      /^name:[ \t]*["']?([^"'\r\n]+)["']?[ \t]*$/m.exec(match[1]!)?.[1]?.trim() !== name ||
      !/^description:[ \t]*.+$/m.test(match[1]!)) {
    throw new WorkspaceReadError("invalid_path", "Skill frontmatter requires the original name and a nonempty description");
  }
}

/** Package identity is managed by the package API; ordinary associated files use Files. */
export function validateSkillFileMutation(name: string, operation: WorkspaceMutation): void {
  const skillEntry = (relative: string) => path.posix.basename(relative).toLowerCase() === "skill.md";
  if (operation.action === "save" && operation.path === "SKILL.md") {
    validateSkillDefinition(name, operation.text);
    return;
  }
  if (skillEntry(operation.path) || ("destination" in operation && skillEntry(operation.destination))) {
    throw new WorkspaceReadError("forbidden_path", "Manage SKILL.md through Edit or the Skill package action");
  }
}

/** Use the publisher's exact common/user/system collision rules before creating a User definition. */
export function assertUserSkillNameAvailable(roots: {commonRoot: string; userRoot: string; codexHome: string}, name: string): void {
  const parent = path.dirname(roots.userRoot);
  for (const relative of [path.basename(roots.userRoot), path.basename(roots.userRoot) + "/skills"]) {
    if (fs.lstatSync(path.join(parent, relative), { throwIfNoEntry: false })) {
      if (!resolveWorkspaceEntry(parent, relative).stat.isDirectory()) {
        throw new WorkspaceReadError("forbidden_path", "User Skill source is unavailable");
      }
    }
  }
  const sets = assertSkillSetsDoNotCollide({
    commonSkillsDir: path.join(roots.commonRoot, "skills"),
    userSkillsDir: path.join(roots.userRoot, "skills"),
    codexHome: roots.codexHome,
  });
  if (sets.common.has(name) || sets.user.has(name) || sets.system.has(name)) {
    throw new WorkspaceReadError("destination_exists", "Skill name is already owned by Common, User or system Context");
  }
}

export function createSkillPackage(catalog: SkillCatalogRoot, input: SkillCreation): { name: string } {
  const { root, directory } = catalog;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(input.name) ||
      isProtectedWorkspaceWritePath(input.name, true) || !input.description.trim() || !input.instructions.trim()) {
    throw new WorkspaceReadError("invalid_path", "Invalid Skill name, description or instructions");
  }
  const body = input.instructions.endsWith("\n") ? input.instructions : input.instructions + "\n";
  const content = ["---", `name: ${JSON.stringify(input.name)}`, `description: ${JSON.stringify(input.description.trim())}`, "---", "", body].join("\n");
  validateSkillDefinition(input.name, content);
  if (skillCreationToken(catalog) !== input.rootToken) {
    throw new WorkspaceReadError("root_changed", "Context root changed; reload the catalog");
  }
  // Create missing container directories through the same guarded writer as Files.
  const segments: string[] = [];
  for (const part of directory.split("/")) {
    segments.push(part);
    const relative = segments.join("/");
    assertRootPath(root, relative);
    const existing = fs.lstatSync(path.join(root.canonicalPath, relative), { throwIfNoEntry: false });
    if (!existing) mutateWorkspace(root, input.rootToken, { action: "create-directory", path: relative });
    else if (!resolveWorkspaceEntry(root.canonicalPath, relative).stat.isDirectory()) {
      throw new WorkspaceReadError("not_directory", "Skill container is not a directory");
    }
  }
  const relative = directory + "/" + input.name;
  const absolute = path.join(root.canonicalPath, relative);
  mutateWorkspace(root, input.rootToken, { action: "create-directory", path: relative });
  const owned = fs.lstatSync(absolute);
  try {
    mutateWorkspace(root, input.rootToken, { action: "upload", path: relative + "/SKILL.md",
      contentBase64: Buffer.from(content).toString("base64") });
  } catch (error) {
    // Only remove our own, still empty directory. Never recursively remove a partial package.
    try {
      const current = resolveWorkspaceEntry(root.canonicalPath, relative).stat;
      if (current.dev === owned.dev && current.ino === owned.ino && current.birthtimeMs === owned.birthtimeMs) fs.rmdirSync(absolute);
      else throw new Error("Package identity changed");
    } catch {
      throw new WorkspaceReadError("write_uncertain", "Skill creation may have left a package; inspect the current source");
    }
    throw error;
  }
  return { name: input.name };
}
