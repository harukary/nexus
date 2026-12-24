import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { resolveSkillEnabled, type NexusConfig, type SkillMode } from "../config/product-config.js";
import type { BackendKind } from "../backends/contract.js";
import { applySkillInvocationMode } from "./skill-invocation.js";

const USER_DIRNAME = "user";
const DEFAULT_USER_DOCUMENT = "# User Instructions\n";
const USER_CONTEXT_START = "<!-- nexus:user-context:start -->";
const USER_CONTEXT_END = "<!-- nexus:user-context:end -->";

export type ContextCompositionResult = {
  commonRoot: string;
  userRoot: string;
  effectiveRoot: string;
  commonSkills: number;
  userSkills: number;
  commonPromptsFiles: number;
  userPromptsFiles: number;
  disabledSkills: string[];
};

function isInside(root: string, candidate: string): boolean {
  const normalizedRoot = path.resolve(root);
  const normalizedCandidate = path.resolve(candidate);
  return normalizedCandidate === normalizedRoot || normalizedCandidate.startsWith(`${normalizedRoot}${path.sep}`);
}

function ensureDirectory(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true });
}

function readRequiredText(filePath: string, label: string): string {
  if (!fs.existsSync(filePath)) {
    throw new Error(`${label} is missing at ${filePath}`);
  }
  const content = fs.readFileSync(filePath, "utf8");
  if (content.trim().length === 0) {
    throw new Error(`${label} is empty at ${filePath}`);
  }
  return content;
}

function collectGitIgnoredPaths(rootDir: string, relativePaths: string[]): Set<string> {
  if (relativePaths.length === 0) {
    return new Set();
  }
  const topLevel = spawnSync("git", ["-C", rootDir, "rev-parse", "--show-toplevel"], {
    encoding: "utf8",
  });
  if (topLevel.status !== 0 || !topLevel.stdout.trim()) {
    return new Set();
  }
  const ignored = spawnSync("git", ["-C", rootDir, "check-ignore", "--stdin", "-z"], {
    input: `${relativePaths.join("\0")}\0`,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (ignored.status !== 0 && ignored.status !== 1) {
    return new Set();
  }
  return new Set(
    (ignored.stdout ?? "")
      .split("\0")
      .filter(Boolean)
      .map((entry) => entry.replace(/\\/g, "/")),
  );
}

export function listFilesStrict(
  rootDir: string,
  options: { excludeTopLevelDotSystem?: boolean; excludeGitIgnored?: boolean } = {},
): string[] {
  if (!fs.existsSync(rootDir)) {
    return [];
  }
  const rootReal = fs.realpathSync.native(rootDir);
  const files: string[] = [];
  const walk = (currentDir: string): void => {
    for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
      const absolutePath = path.join(currentDir, entry.name);
      const relativePath = path.relative(rootDir, absolutePath).replace(/\\/g, "/");
      if (
        options.excludeTopLevelDotSystem &&
        (relativePath === ".system" || relativePath.startsWith(".system/"))
      ) {
        continue;
      }
      if (entry.isSymbolicLink()) {
        const resolved = fs.realpathSync.native(absolutePath);
        if (!isInside(rootReal, resolved)) {
          throw new Error(`context source symlink escapes its root: ${absolutePath} -> ${resolved}`);
        }
        throw new Error(`context source symlinks are not supported: ${absolutePath}`);
      }
      if (entry.isDirectory()) {
        walk(absolutePath);
        continue;
      }
      if (entry.isFile()) {
        files.push(relativePath);
      }
    }
  };
  walk(rootDir);
  files.sort();
  if (!options.excludeGitIgnored || files.length === 0) {
    return files;
  }
  const ignored = collectGitIgnoredPaths(rootDir, files);
  return ignored.size === 0 ? files : files.filter((relativePath) => !ignored.has(relativePath));
}

function copyTreeInto(input: {
  sourceDir: string;
  targetDir: string;
  occupied: Map<string, string>;
  label: string;
  excludeTopLevelDotSystem?: boolean;
  excludeGitIgnored?: boolean;
}): number {
  const files = listFilesStrict(input.sourceDir, {
    excludeTopLevelDotSystem: input.excludeTopLevelDotSystem === true,
    excludeGitIgnored: input.excludeGitIgnored === true,
  });
  for (const relativePath of files) {
    const previous = input.occupied.get(relativePath);
    if (previous) {
      throw new Error(`context file collision at ${relativePath}: ${previous} and ${input.label}`);
    }
    input.occupied.set(relativePath, input.label);
    const sourcePath = path.join(input.sourceDir, relativePath);
    const targetPath = path.join(input.targetDir, relativePath);
    ensureDirectory(path.dirname(targetPath));
    fs.copyFileSync(sourcePath, targetPath);
  }
  return files.length;
}

function parseSkillIdentity(skillPath: string): string {
  const text = fs.readFileSync(skillPath, "utf8");
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  if (!match) {
    throw new Error(`skill frontmatter missing: ${skillPath}`);
  }
  const frontmatter = match[1] ?? "";
  const nameMatch = frontmatter.match(/^name:\s*["']?([^"'\r\n]+)["']?\s*$/m);
  const descriptionMatch = frontmatter.match(/^description:\s*.+$/m);
  const name = nameMatch?.[1]?.trim();
  if (!name || !descriptionMatch) {
    throw new Error(`skill frontmatter requires name and description: ${skillPath}`);
  }
  if (path.basename(path.dirname(skillPath)) !== name) {
    throw new Error(`skill directory/name mismatch: ${skillPath} declares ${name}`);
  }
  return name;
}

function collectSkillNames(rootDir: string, options: { excludeGitIgnored?: boolean } = {}): Map<string, string> {
  const names = new Map<string, string>();
  for (const relativePath of listFilesStrict(rootDir, {
    excludeTopLevelDotSystem: true,
    excludeGitIgnored: options.excludeGitIgnored === true,
  })) {
    if (path.basename(relativePath) !== "SKILL.md") {
      continue;
    }
    const skillPath = path.join(rootDir, relativePath);
    const name = parseSkillIdentity(skillPath);
    const previous = names.get(name);
    if (previous) {
      throw new Error(`duplicate Skill name ${name}: ${previous} and ${skillPath}`);
    }
    names.set(name, skillPath);
  }
  return names;
}

export function collectSystemSkillNames(codexHome: string): Map<string, string> {
  const root = path.join(codexHome, "skills", ".system");
  if (!fs.existsSync(root)) {
    return new Map();
  }
  const names = new Map<string, string>();
  for (const relativePath of listFilesStrict(root)) {
    if (path.basename(relativePath) !== "SKILL.md") {
      continue;
    }
    const skillPath = path.join(root, relativePath);
    names.set(parseSkillIdentity(skillPath), skillPath);
  }
  return names;
}

export function assertSkillSetsDoNotCollide(input: {
  commonSkillsDir: string;
  userSkillsDir: string;
  codexHome: string;
}): { common: Map<string, string>; user: Map<string, string>; system: Map<string, string> } {
  const common = collectSkillNames(input.commonSkillsDir, { excludeGitIgnored: true });
  const user = collectSkillNames(input.userSkillsDir);
  const system = collectSystemSkillNames(input.codexHome);
  for (const [name, userPath] of user) {
    const commonPath = common.get(name);
    if (commonPath) {
      throw new Error(`Skill name collision ${name}: ${commonPath} and ${userPath}`);
    }
  }
  for (const [name, sourcePath] of [...common, ...user]) {
    const systemPath = system.get(name);
    if (systemPath) {
      throw new Error(`Skill name ${name} is reserved by a system Skill: ${sourcePath} and ${systemPath}`);
    }
  }
  return { common, user, system };
}

export function resolveUserContextRoot(nexusContextHome: string): string {
  return path.join(path.resolve(nexusContextHome), USER_DIRNAME);
}

export function composeAgentsDocument(commonContent: string, userContent: string): string {
  return [
    commonContent.trimEnd(),
    "",
    USER_CONTEXT_START,
    "",
    userContent.trimEnd(),
    "",
    USER_CONTEXT_END,
    "",
  ].join("\n");
}

export class PreparedContextComposition {
  readonly result: ContextCompositionResult;
  readonly agentsPath: string;
  readonly skillsDir: string;
  readonly promptsDir: string;
  private closed = false;
  private readonly projectedSkills = new Map<BackendKind, string>();

  constructor(
    private readonly stagingRoot: string,
    private readonly lockPath: string,
    result: ContextCompositionResult,
    private readonly skillModes: Map<string, Exclude<SkillMode, "disabled">>,
  ) {
    this.result = result;
    this.agentsPath = path.join(stagingRoot, "AGENTS.md");
    this.skillsDir = path.join(stagingRoot, "skills");
    this.promptsDir = path.join(stagingRoot, "prompts");
  }

  skillsFor(backend: BackendKind): string {
    const cached = this.projectedSkills.get(backend);
    if (cached) return cached;
    const directory = path.join(this.stagingRoot, `skills-${backend}`);
    fs.cpSync(this.skillsDir, directory, { recursive: true });
    for (const [relativeDir, mode] of this.skillModes) {
      applySkillInvocationMode(path.join(directory, relativeDir), backend, mode);
    }
    this.projectedSkills.set(backend, directory);
    return directory;
  }

  finalize(): void {
    if (this.closed) {
      return;
    }
    try {
      fs.rmSync(this.stagingRoot, { recursive: true, force: true });
    } finally {
      fs.rmSync(this.lockPath, { force: true });
      this.closed = true;
    }
  }
}

export function prepareContextComposition(input: {
  commonRoot: string;
  nexusContextHome: string;
  codexHome: string;
  initializeUserSource?: boolean;
  config?: NexusConfig | null;
}): PreparedContextComposition {
  const commonRoot = path.resolve(input.commonRoot);
  const nexusContextHome = path.resolve(input.nexusContextHome);
  const userRoot = resolveUserContextRoot(nexusContextHome);
  const commonAgentsPath = path.join(commonRoot, "AGENTS.md");
  const commonSkillsDir = path.join(commonRoot, "skills");
  const commonPromptsDir = path.join(commonRoot, "prompts");
  const userAgentsPath = path.join(userRoot, "USER.md");
  const userSkillsDir = path.join(userRoot, "skills");
  const userPromptsDir = path.join(userRoot, "prompts");

  ensureDirectory(nexusContextHome);
  if (input.initializeUserSource !== false) {
    ensureDirectory(userSkillsDir);
    ensureDirectory(userPromptsDir);
    ensureDirectory(path.join(userRoot, "config"));
    if (!fs.existsSync(userAgentsPath)) {
      fs.writeFileSync(userAgentsPath, DEFAULT_USER_DOCUMENT, "utf8");
    }
  }

  const commonAgents = readRequiredText(commonAgentsPath, "common AGENTS.md");
  const userAgents = readRequiredText(userAgentsPath, "user USER.md");
  if (!fs.existsSync(commonSkillsDir)) {
    throw new Error(`common skills directory is missing at ${commonSkillsDir}`);
  }
  // Common prompts are optional; a clean Git checkout has no directory when
  // the product ships none. listFilesStrict treats the absent source as empty.

  const skillSets = assertSkillSetsDoNotCollide({ commonSkillsDir, userSkillsDir, codexHome: input.codexHome });
  const disabledSkillNames = new Set(
    [...skillSets.common.keys(), ...skillSets.user.keys()].filter((name) => !resolveSkillEnabled(input.config ?? null, name).enabled),
  );
  const lockDir = path.join(nexusContextHome, "run");
  ensureDirectory(lockDir);
  const lockPath = path.join(lockDir, "context-build.lock");
  if (fs.existsSync(lockPath)) {
    let stale = true;
    try {
      const lock = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { pid?: number; startedAt?: string };
      if (typeof lock.pid === "number" && lock.pid > 0) {
        try {
          process.kill(lock.pid, 0);
          stale = false;
        } catch {
          stale = true;
        }
      }
      if (lock.startedAt) {
        const ageMs = Date.now() - Date.parse(lock.startedAt);
        if (Number.isFinite(ageMs) && ageMs > 30 * 60_000) {
          stale = true;
        }
      }
    } catch {
      stale = true;
    }
    if (!stale) {
      throw new Error(`context build is already running: ${lockPath}`);
    }
    fs.rmSync(lockPath, { force: true });
  }
  try {
    const lockFd = fs.openSync(lockPath, "wx", 0o600);
    try {
      try {
        fs.writeFileSync(lockFd, `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`, "utf8");
      } finally {
        fs.closeSync(lockFd);
      }
    } catch (error) {
      fs.rmSync(lockPath, { force: true });
      throw error;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(`context build is already running: ${lockPath}`);
    }
    throw error;
  }

  let stagingRoot: string | undefined;
  try {
    stagingRoot = fs.mkdtempSync(path.join(nexusContextHome, ".context-build-"));
    const stagedAgentsPath = path.join(stagingRoot, "AGENTS.md");
    const stagedSkillsDir = path.join(stagingRoot, "skills");
    const stagedPromptsDir = path.join(stagingRoot, "prompts");
    ensureDirectory(stagedSkillsDir);
    ensureDirectory(stagedPromptsDir);
    fs.writeFileSync(stagedAgentsPath, composeAgentsDocument(commonAgents, userAgents), "utf8");

    const skillFiles = new Map<string, string>();
    copyTreeInto({
      sourceDir: commonSkillsDir,
      targetDir: stagedSkillsDir,
      occupied: skillFiles,
      label: "common Skills",
      excludeTopLevelDotSystem: true,
      excludeGitIgnored: true,
    });
    copyTreeInto({
      sourceDir: userSkillsDir,
      targetDir: stagedSkillsDir,
      occupied: skillFiles,
      label: "user Skills",
      excludeTopLevelDotSystem: true,
    });

    const skillModes = new Map<string, Exclude<SkillMode, "disabled">>();
    for (const [name, skillPath] of [...skillSets.common, ...skillSets.user]) {
      const sourceRoot = skillSets.common.has(name) ? commonSkillsDir : userSkillsDir;
      const relativeDir = path.relative(sourceRoot, path.dirname(skillPath));
      const { mode } = resolveSkillEnabled(input.config ?? null, name);
      if (mode === "disabled") {
        fs.rmSync(path.join(stagedSkillsDir, relativeDir), { recursive: true, force: true });
      } else {
        skillModes.set(relativeDir, mode);
      }
    }

    const promptFiles = new Map<string, string>();
    const commonPromptsFiles = copyTreeInto({
      sourceDir: commonPromptsDir,
      targetDir: stagedPromptsDir,
      occupied: promptFiles,
      label: "common prompts",
      excludeGitIgnored: true,
    });
    const userPromptsFiles = copyTreeInto({
      sourceDir: userPromptsDir,
      targetDir: stagedPromptsDir,
      occupied: promptFiles,
      label: "user prompts",
    });

    return new PreparedContextComposition(stagingRoot, lockPath, {
      commonRoot,
      userRoot,
      effectiveRoot: stagingRoot,
      commonSkills: [...skillSets.common.keys()].filter((name) => !disabledSkillNames.has(name)).length,
      userSkills: [...skillSets.user.keys()].filter((name) => !disabledSkillNames.has(name)).length,
      commonPromptsFiles,
      userPromptsFiles,
      disabledSkills: [...disabledSkillNames].sort(),
    }, skillModes);
  } catch (error) {
    try {
      if (stagingRoot) fs.rmSync(stagingRoot, { recursive: true, force: true });
    } finally {
      fs.rmSync(lockPath, { force: true });
    }
    throw error;
  }
}
