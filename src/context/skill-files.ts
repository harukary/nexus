import path from "node:path";
import { createHash } from "node:crypto";
import { collectSystemSkillNames, listFilesStrict } from "./context-composer.js";
import { validateSkillDefinition } from "./skill-package-management.js";
import { buildSkillReadRoot, isWithinRoot, listDirectory, readRootFileBytes, type RegisteredProjectRoot } from "../projects/workspace-reader.js";

export type SkillOrigin = "repository" | "common" | "user";

export interface SkillPackage {
  name: string;
  description: string | null;
  origin: SkillOrigin;
  root: RegisteredProjectRoot;
  identityValid: boolean;
}

export type SharedSkillProblem = "invalid_definition" | "name_conflict" | "system_conflict" | "unverified";
export interface SharedSkillPackage extends SkillPackage {
  origin: "common" | "user";
  packageId: string;
  sourcePath: string;
  problem: SharedSkillProblem | null;
  installed?: import("./external-skills.js").InstalledSkill | null;
}

const SKILL_ENTRY = "SKILL.md";
const MAX_METADATA_BYTES = 128 * 1024;

function validName(name: string): boolean {
  return name.length <= 128 && /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(name);
}

function readSkillEntry(root: RegisteredProjectRoot) {
  const { buffer } = readRootFileBytes(root.canonicalPath, SKILL_ENTRY, MAX_METADATA_BYTES);
  const body = buffer.toString("utf8");
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(body)?.[1];
  const name = frontmatter?.match(/^name:[ \t]*["']?([^"'\r\n]+)["']?[ \t]*$/m)?.[1]?.trim() ?? null;
  const description = frontmatter?.match(/^description:[ \t]*(.+)$/m)?.[1]?.trim().slice(0, 500) ?? null;
  let identityValid = false;
  try { validateSkillDefinition(root.label, body); identityValid = true; } catch { /* Repairable source. */ }
  return { name, description, identityValid };
}

function repositoryPackageAllowed(projectRoot: RegisteredProjectRoot, relative: string): boolean {
  const candidate = path.join(projectRoot.canonicalPath, relative);
  return !projectRoot.excludedPaths?.some(excluded =>
    isWithinRoot(excluded, candidate) || isWithinRoot(candidate, excluded));
}

export function readRepositorySkill(projectRoot: RegisteredProjectRoot, name: string): SkillPackage | null {
  const relative = ".agents/skills/" + name;
  if (!validName(name) || !repositoryPackageAllowed(projectRoot, relative)) return null;
  const skill = readPackage(projectRoot.canonicalPath, relative, name, "repository");
  if (!skill) return null;
  return { ...skill, root: { ...skill.root, access: projectRoot.access, writeAnchor: projectRoot.canonicalPath,
    ...(projectRoot.readOnlyPaths ? {readOnlyPaths: projectRoot.readOnlyPaths} : {}) } };
}

function readPackage(source: string, relative: string, name: string, origin: SkillOrigin): SkillPackage | null {
  try {
    const root = buildSkillReadRoot(source, relative, name);
    const entry = readSkillEntry(root);
    return { name, description: entry.description, origin, root, identityValid: entry.identityValid };
  } catch {
    return null;
  }
}

function listPackages(source: string, container: string, origin: SkillOrigin, projectRoot?: RegisteredProjectRoot): SkillPackage[] {
  const packages: SkillPackage[] = [];
  function visit(relative: string) {
    let entries;
    try {
      const root = buildSkillReadRoot(source, relative, path.basename(relative));
      entries = listDirectory({ roots: [root] }).entries;
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.kind !== "dir" || !validName(entry.name)) continue;
      const child = relative + "/" + entry.name;
      const item = projectRoot ? readRepositorySkill(projectRoot, entry.name) : readPackage(source, child, entry.name, origin);
      if (item) packages.push(item);
      else if (origin !== "repository") visit(child);
    }
  }
  visit(container);
  return packages;
}

export function listRepositorySkills(projectRoot: RegisteredProjectRoot): SkillPackage[] {
  const container = ".agents/skills";
  if (projectRoot.excludedPaths?.some(excluded => isWithinRoot(excluded, path.join(projectRoot.canonicalPath, container)))) return [];
  return listPackages(projectRoot.canonicalPath, container, "repository", projectRoot);
}

/** Package identity is independent of the invocation name, so conflicts remain repairable. */
export function sharedSkillPackageId(origin: "common" | "user", sourcePath: string): string {
  return "skill_" + createHash("sha256").update(JSON.stringify([origin, sourcePath])).digest("hex");
}

export function listSharedSkillPackages(roots: { commonRoot: string; userRoot: string; codexHome: string }): SharedSkillPackage[] {
  const packages = (["common", "user"] as const).flatMap(origin => {
    const source = origin === "common" ? roots.commonRoot : roots.userRoot;
    return listPackages(source, "skills", origin).map(item => {
      const sourcePath = path.relative(path.join(source, "skills"), item.root.canonicalPath).split(path.sep).join("/");
      return { ...item, origin, sourcePath, packageId: sharedSkillPackageId(origin, sourcePath) };
    });
  });
  // Common Git-ignored definitions are not part of the publisher's input.
  let commonFiles: Set<string> | null = null;
  try { commonFiles = new Set(listFilesStrict(path.join(roots.commonRoot,"skills"),{excludeTopLevelDotSystem:true,excludeGitIgnored:true})); } catch { /* Keep repairable entries visible. */ }
  const visible = packages.filter(item => item.origin !== "common" || !commonFiles || commonFiles.has(item.sourcePath+"/SKILL.md"));
  const counts = new Map<string, number>();
  for (const item of visible) counts.set(item.name, (counts.get(item.name) ?? 0) + 1);
  let system: Map<string, string> | null = null;
  try { system = collectSystemSkillNames(roots.codexHome); } catch { /* Cannot verify reserved names. */ }
  return visible.map((item): SharedSkillPackage => ({
    ...item,
    problem: !item.identityValid ? "invalid_definition" : (counts.get(item.name) ?? 0) > 1 ? "name_conflict" :
      system?.has(item.name) ? "system_conflict" : system === null || commonFiles === null ? "unverified" : null,
  })).sort((a,b)=>a.name.localeCompare(b.name)||a.origin.localeCompare(b.origin)||a.sourcePath.localeCompare(b.sourcePath));
}
