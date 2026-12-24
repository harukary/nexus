import fs from "node:fs";
import path from "node:path";
import type { BackendKind } from "../backends/contract.js";
import { resolveSkillEnabled, type NexusConfig } from "../config/product-config.js";
import { readRootFileBytes } from "../projects/workspace-reader.js";
import { resolveAntigravityPluginPath } from "./antigravity-context.js";
import { listFilesStrict } from "./context-composer.js";
import { CONTEXT_ORIGINS_FILENAME } from "./context-origin-manifest.js";
import { CLIENT_MANIFEST_FILENAME } from "./shared-context-policy.js";
import type { McpHomes } from "./shared-mcp.js";
import type { SharedSkillPackage } from "./skill-files.js";
import { projectSkillInvocationMetadata, skillInvocationMetadataPath } from "./skill-invocation.js";
import { assertSyncPathWithinRoot } from "./sync-tree.js";

export type SkillPublicationState = "current" | "out_of_sync" | "excluded" | "unverified" | "conflict";
const MAX_PACKAGE_BYTES = 32 * 1024 * 1024;
const MAX_FILES = 2000;

type Surface = { root: string; manifest: string; manifestPrefix: string; selected: boolean; antigravity: boolean };

function readBytes(root: string, relative: string, maxBytes: number): Buffer {
  // Keep the same no-link and sensitive-path boundary as the package reader.
  return readRootFileBytes(root, relative, maxBytes).buffer;
}

function manifestFiles(surface: Surface): Set<string> | null {
  const file = path.join(surface.root, surface.manifest);
  if (!fs.lstatSync(file, {throwIfNoEntry:false})) return null;
  return new Set(readBytes(surface.root, surface.manifest, 4 * 1024 * 1024).toString("utf8").split(/\r?\n/).filter(Boolean));
}

function readExpected(skill: SharedSkillPackage): Map<string, Buffer> {
  const source = skill.root.canonicalPath;
  const files = listFilesStrict(source, {excludeGitIgnored: skill.origin === "common"});
  if (!files.includes("SKILL.md") || files.length > MAX_FILES || files.some(file => file !== "SKILL.md" && path.posix.basename(file) === "SKILL.md")) {
    throw new Error("Package cannot be verified as one source definition");
  }
  const bytes = new Map<string, Buffer>();
  let remaining = MAX_PACKAGE_BYTES;
  for (const file of files) {
    const buffer = readBytes(source, file, remaining);
    bytes.set(file, buffer);
    remaining -= buffer.length;
  }
  return bytes;
}

function inspectSurface(input: {
  surface: Surface; skill: SharedSkillPackage; backend: BackendKind;
  config: NexusConfig; source: Map<string, Buffer> | null; userRoot: string;
}): SkillPublicationState {
  const { surface, skill, backend, config, source } = input;
  const packagePath = "skills/" + skill.sourcePath;
  const manifestPackage = surface.manifestPrefix + skill.sourcePath;
  const target = path.join(surface.root, packagePath);
  const exists = fs.lstatSync(surface.root, {throwIfNoEntry:false});
  if (!exists) return surface.selected ? "out_of_sync" : "excluded";
  if (exists.isSymbolicLink() || !exists.isDirectory()) return "unverified";
  assertSyncPathWithinRoot(surface.root, target);
  if (surface.antigravity) {
    const owner = path.join(surface.root, ".nexus-owner");
    if (!fs.lstatSync(owner, {throwIfNoEntry:false})) return "unverified";
    if (readBytes(surface.root, ".nexus-owner", 16 * 1024).toString("utf8") !== path.resolve(input.userRoot)+"\n") return "unverified";
  }

  const manifest = manifestFiles(surface);
  const targetStat = fs.lstatSync(target, {throwIfNoEntry:false});
  if (!targetStat && !surface.selected) {
    return manifest && [...manifest].some(file=>file.startsWith(manifestPackage+"/")) ? "out_of_sync" : "excluded";
  }
  if (!manifest) return "unverified";
  if (!surface.selected) return "out_of_sync";
  if (!targetStat) return "out_of_sync";
  if (!source || !targetStat.isDirectory()) return "unverified";

  if (!surface.antigravity) {
    const originFile = path.join(surface.root, CONTEXT_ORIGINS_FILENAME);
    if (!fs.lstatSync(originFile, {throwIfNoEntry:false})) return "unverified";
    const origin = JSON.parse(readBytes(surface.root, CONTEXT_ORIGINS_FILENAME, 4*1024*1024).toString("utf8"));
    if (origin.version !== 1 || origin.skills?.[skill.sourcePath] !== (skill.origin==="common"?"common":"private_user")) return "out_of_sync";
  }
  const mode = resolveSkillEnabled(config, skill.name).mode;
  if (mode === "disabled") return "out_of_sync";
  const expected = new Map(source);
  const metadata = skillInvocationMetadataPath(backend);
  const original = expected.get(metadata)?.toString("utf8") ?? null;
  const projected = projectSkillInvocationMetadata(backend, mode, original);
  if (projected !== null && projected !== original) expected.set(metadata, Buffer.from(projected));
  const actualFiles = listFilesStrict(target);
  if (actualFiles.length !== expected.size || actualFiles.some(file => !expected.has(file))) return "out_of_sync";
  const managed = [...manifest].filter(file=>file.startsWith(manifestPackage+"/"));
  if (managed.length !== expected.size) return "out_of_sync";
  for (const [file,bytes] of expected) {
    const relative = packagePath+"/"+file;
    if (!manifest.has(manifestPackage+"/"+file)) return "out_of_sync";
    const stat = fs.lstatSync(path.join(surface.root,relative));
    if (!stat.isFile() || stat.size!==bytes.length || !readBytes(surface.root,relative,bytes.length).equals(bytes)) return "out_of_sync";
  }
  return "current";
}

/** Observes generated files now, not a remembered successful mutation or a native catalog claim. */
export function inspectSkillPublication(input: {
  skill: SharedSkillPackage; config: NexusConfig; homes: McpHomes; antigravityHome?: string;
  userRoot: string; backends: BackendKind[];
}): Partial<Record<BackendKind, SkillPublicationState>> {
  const {skill,config}=input;
  let source: Map<string, Buffer> | null = null;
  if (!skill.problem) {
    try { source=readExpected(skill); } catch { /* Source may be inaccessible or exceed the verification budget. */ }
  }
  return Object.fromEntries(input.backends.map(backend => {
    if (skill.problem) return [backend, skill.problem==="unverified"?"unverified":"conflict"];
    const enabled = resolveSkillEnabled(config,skill.name).enabled;
    let surface: Surface;
    if (backend === "antigravity") {
      if (!input.antigravityHome) return [backend,"unverified"];
      const agy=config.backends.antigravity;
      const selected=enabled&&agy.enabled&&skill.sourcePath===skill.name;
      surface={root:resolveAntigravityPluginPath(input.antigravityHome),manifest:".nexus-files",manifestPrefix:"skills/",selected,antigravity:true};
    } else {
      surface={root:input.homes[backend],manifest:CLIENT_MANIFEST_FILENAME,manifestPrefix:"",selected:enabled,antigravity:false};
    }
    try {
      return [backend,inspectSurface({...input,backend,surface,source})];
    } catch { return [backend,"unverified"]; }
  }));
}
