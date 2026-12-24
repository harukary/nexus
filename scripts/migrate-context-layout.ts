#!/usr/bin/env tsx

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { resolveUserContextRoot } from "../src/context/context-composer.js";
import { resolveNexusContextHome } from "../src/context/shared-context-policy.js";

type MigrationConflict = {
  kind: "skill" | "prompt" | "symlink";
  identity: string;
  legacyPath: string;
  existingPath: string | null;
  archivePath: string;
  reason: string;
};

type CopyAction = { sourcePath: string; targetPath: string; kind: "skill" | "prompt" | "config" };

type MigrationReport = {
  version: number;
  dryRun: boolean;
  runtimeRoot: string;
  commonRoot: string;
  userRoot: string;
  archiveRoot: string;
  migrateLegacyAgents: boolean;
  actions: CopyAction[];
  identicalCommonSkills: number;
  alreadyPrivateSkills: number;
  identicalCommonPrompts: number;
  alreadyPrivatePrompts: number;
  conflicts: MigrationConflict[];
};

function sha256(filePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function copyIfMissing(sourcePath: string, targetPath: string): boolean {
  if (fs.existsSync(targetPath)) {
    return false;
  }
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.copyFileSync(sourcePath, targetPath);
  return true;
}

function parseSkillName(skillPath: string): string | null {
  if (!fs.existsSync(skillPath)) {
    return null;
  }
  const content = fs.readFileSync(skillPath, "utf8");
  return content.match(/^name:\s*["']?([^"'\r\n]+)["']?\s*$/m)?.[1]?.trim() ?? null;
}

function collectSkillDirs(
  rootDir: string,
  conflicts: MigrationConflict[],
  archiveRoot: string,
): Array<{ name: string; dir: string; relativeDir: string }> {
  if (!fs.existsSync(rootDir)) {
    return [];
  }
  const skills: Array<{ name: string; dir: string; relativeDir: string }> = [];
  const walk = (currentDir: string): void => {
    for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
      const candidate = path.join(currentDir, entry.name);
      if (entry.isSymbolicLink()) {
        const relativePath = path.relative(rootDir, candidate);
        conflicts.push({
          kind: "symlink",
          identity: relativePath,
          legacyPath: candidate,
          existingPath: null,
          archivePath: path.join(archiveRoot, path.basename(rootDir), relativePath),
          reason: "legacy Context contains a symlink and requires explicit classification",
        });
        continue;
      }
      if (!entry.isDirectory()) {
        continue;
      }
      const skillPath = path.join(candidate, "SKILL.md");
      const name = parseSkillName(skillPath);
      if (name) {
        skills.push({ name, dir: candidate, relativeDir: path.relative(rootDir, candidate) });
        continue;
      }
      walk(candidate);
    }
  };
  walk(rootDir);
  return skills.sort((left, right) => left.name.localeCompare(right.name));
}

function treeFileDigests(rootDir: string, ignoredRelativePaths: Set<string> = new Set()): Map<string, string> {
  const result = new Map<string, string>();
  if (!fs.existsSync(rootDir)) {
    return result;
  }
  const walk = (currentDir: string): void => {
    for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
      const absolutePath = path.join(currentDir, entry.name);
      const relativePath = path.relative(rootDir, absolutePath).replace(/\\/g, "/");
      if (ignoredRelativePaths.has(relativePath)) {
        continue;
      }
      if (entry.isSymbolicLink()) {
        result.set(relativePath, "<symlink>");
      } else if (entry.isDirectory()) {
        walk(absolutePath);
      } else if (entry.isFile()) {
        result.set(relativePath, sha256(absolutePath));
      }
    }
  };
  walk(rootDir);
  return result;
}

function treesEqual(left: string, right: string, ignoredRelativePaths: Set<string> = new Set()): boolean {
  const a = treeFileDigests(left, ignoredRelativePaths);
  const b = treeFileDigests(right);
  return JSON.stringify([...a.entries()].sort()) === JSON.stringify([...b.entries()].sort());
}

function planLegacySkills(input: {
  runtimeDir: string;
  commonDir: string;
  userDir: string;
  archiveRoot: string;
  mappingRelativePath: string;
  conflicts: MigrationConflict[];
  actions: CopyAction[];
}): { identicalCommon: number; alreadyPrivate: number } {
  const commonByName = new Map(
    collectSkillDirs(input.commonDir, input.conflicts, input.archiveRoot).map((entry) => [entry.name, entry] as const),
  );
  const userByName = new Map(
    collectSkillDirs(input.userDir, input.conflicts, input.archiveRoot).map((entry) => [entry.name, entry] as const),
  );
  let identicalCommon = 0;
  let alreadyPrivate = 0;

  for (const legacy of collectSkillDirs(input.runtimeDir, input.conflicts, input.archiveRoot)) {
    const common = commonByName.get(legacy.name);
    const ignored = legacy.name === "nexus-bitwarden" ? new Set([input.mappingRelativePath]) : new Set<string>();
    if (common) {
      if (treesEqual(legacy.dir, common.dir, ignored)) {
        identicalCommon += 1;
      } else {
        input.conflicts.push({
          kind: "skill",
          identity: legacy.name,
          legacyPath: legacy.dir,
          existingPath: common.dir,
          archivePath: path.join(input.archiveRoot, "skills", legacy.relativeDir),
          reason: "legacy Skill differs from the common Skill with the same frontmatter name",
        });
      }
      continue;
    }
    const existingUser = userByName.get(legacy.name);
    if (existingUser) {
      if (treesEqual(legacy.dir, existingUser.dir)) {
        alreadyPrivate += 1;
      } else {
        input.conflicts.push({
          kind: "skill",
          identity: legacy.name,
          legacyPath: legacy.dir,
          existingPath: existingUser.dir,
          archivePath: path.join(input.archiveRoot, "skills", legacy.relativeDir),
          reason: "legacy Skill differs from the existing private Skill with the same frontmatter name",
        });
      }
      continue;
    }
    input.actions.push({ sourcePath: legacy.dir, targetPath: path.join(input.userDir, legacy.relativeDir), kind: "skill" });
  }
  return { identicalCommon, alreadyPrivate };
}

function planLegacyPrompts(input: {
  runtimeDir: string;
  commonDir: string;
  userDir: string;
  archiveRoot: string;
  conflicts: MigrationConflict[];
  actions: CopyAction[];
}): { identicalCommon: number; alreadyPrivate: number } {
  if (!fs.existsSync(input.runtimeDir)) {
    return { identicalCommon: 0, alreadyPrivate: 0 };
  }
  let identicalCommon = 0;
  let alreadyPrivate = 0;
  const walk = (currentDir: string): void => {
    for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
      const sourcePath = path.join(currentDir, entry.name);
      const relativePath = path.relative(input.runtimeDir, sourcePath);
      if (entry.isSymbolicLink()) {
        input.conflicts.push({
          kind: "symlink",
          identity: relativePath,
          legacyPath: sourcePath,
          existingPath: null,
          archivePath: path.join(input.archiveRoot, "prompts", relativePath),
          reason: "legacy Prompt contains a symlink and requires explicit classification",
        });
      } else if (entry.isDirectory()) {
        walk(sourcePath);
      } else if (entry.isFile()) {
        const commonPath = path.join(input.commonDir, relativePath);
        const userPath = path.join(input.userDir, relativePath);
        if (fs.existsSync(commonPath)) {
          if (sha256(sourcePath) === sha256(commonPath)) {
            identicalCommon += 1;
          } else {
            input.conflicts.push({
              kind: "prompt",
              identity: relativePath.replace(/\\/g, "/"),
              legacyPath: sourcePath,
              existingPath: commonPath,
              archivePath: path.join(input.archiveRoot, "prompts", relativePath),
              reason: "legacy Prompt differs from the common Prompt at the same relative path",
            });
          }
        } else if (fs.existsSync(userPath)) {
          if (sha256(sourcePath) === sha256(userPath)) {
            alreadyPrivate += 1;
          } else {
            input.conflicts.push({
              kind: "prompt",
              identity: relativePath.replace(/\\/g, "/"),
              legacyPath: sourcePath,
              existingPath: userPath,
              archivePath: path.join(input.archiveRoot, "prompts", relativePath),
              reason: "legacy Prompt differs from the existing private Prompt at the same relative path",
            });
          }
        } else {
          input.actions.push({ sourcePath, targetPath: userPath, kind: "prompt" });
        }
      }
    }
  };
  walk(input.runtimeDir);
  return { identicalCommon, alreadyPrivate };
}

function printJson(value: unknown, pretty: boolean): void {
  console.log(JSON.stringify(value, null, pretty ? 2 : 0));
}

function compactReport(report: MigrationReport): Record<string, unknown> {
  const actionKinds = report.actions.reduce<Record<string, number>>((counts, action) => {
    counts[action.kind] = (counts[action.kind] ?? 0) + 1;
    return counts;
  }, {});
  const conflicts = report.conflicts.slice(0, 20).map((conflict) => ({
    kind: conflict.kind,
    identity: conflict.identity,
    reason: conflict.reason,
    legacyPath: conflict.legacyPath,
    existingPath: conflict.existingPath,
    archivePath: conflict.archivePath,
  }));
  return {
    status: report.conflicts.length > 0 ? "conflict" : report.dryRun ? "dry_run" : "migrated",
    dryRun: report.dryRun,
    runtimeRoot: report.runtimeRoot,
    userRoot: report.userRoot,
    archiveRoot: report.archiveRoot,
    migrateLegacyAgents: report.migrateLegacyAgents,
    actionCount: report.actions.length,
    actionKinds,
    identicalCommonSkills: report.identicalCommonSkills,
    alreadyPrivateSkills: report.alreadyPrivateSkills,
    identicalCommonPrompts: report.identicalCommonPrompts,
    alreadyPrivatePrompts: report.alreadyPrivatePrompts,
    conflictCount: report.conflicts.length,
    conflicts,
    ...(report.conflicts.length > conflicts.length ? { conflictsTruncated: true } : {}),
  };
}

export function main(argv: string[] = process.argv.slice(2)): number {
  const dryRun = argv.includes("--dry-run");
  const full = argv.includes("--full");
  const pretty = argv.includes("--pretty");
  const unknown = argv.filter((arg) => !["--dry-run", "--full", "--pretty"].includes(arg));
  if (unknown.length > 0) {
    console.error(`NG  unknown migration option(s): ${unknown.join(" ")}`);
    return 2;
  }

  // Source runs from scripts/, while the installed entry runs from dist/scripts/.
  const commonRoot = path.resolve(fileURLToPath(new URL(
    import.meta.url.endsWith(".ts") ? "../global/" : "../../global/", import.meta.url,
  )));
  if (!fs.statSync(path.join(commonRoot, "AGENTS.md"), { throwIfNoEntry: false })?.isFile() ||
      !fs.statSync(path.join(commonRoot, "skills"), { throwIfNoEntry: false })?.isDirectory()) {
    console.error(`NG  common Context is missing: ${commonRoot}`);
    return 1;
  }
  const runtimeRoot = resolveNexusContextHome();
  const userRoot = resolveUserContextRoot(runtimeRoot);
  const markerPath = path.join(userRoot, ".context-layout-v1");
  if (fs.existsSync(markerPath)) {
    if (full) {
      console.log(`OK  context layout already migrated: ${markerPath}`);
    } else {
      printJson({ status: "already_migrated", markerPath }, pretty);
    }
    return 0;
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const archiveRoot = path.join(runtimeRoot, "archive", `context-layout-v1-${stamp}`);
  const conflicts: MigrationConflict[] = [];
  const actions: CopyAction[] = [];
  const mappingName = ["workspace", "secrets"].join("-") + ".json";
  const mappingRelativePath = `manifest/${mappingName}`;
  const legacyMappingPath = path.join(runtimeRoot, "skills", "claw", "nexus-bitwarden", mappingRelativePath);
  const privateMappingPath = path.join(userRoot, "config", mappingName);
  if (fs.existsSync(legacyMappingPath) && !fs.existsSync(privateMappingPath)) {
    actions.push({ sourcePath: legacyMappingPath, targetPath: privateMappingPath, kind: "config" });
  }

  const skillPlan = planLegacySkills({
    runtimeDir: path.join(runtimeRoot, "skills"),
    commonDir: path.join(commonRoot, "skills"),
    userDir: path.join(userRoot, "skills"),
    archiveRoot,
    mappingRelativePath,
    conflicts,
    actions,
  });
  const promptPlan = planLegacyPrompts({
    runtimeDir: path.join(runtimeRoot, "prompts"),
    commonDir: path.join(commonRoot, "prompts"),
    userDir: path.join(userRoot, "prompts"),
    archiveRoot,
    conflicts,
    actions,
  });

  const legacyAgentsPath = path.join(runtimeRoot, "AGENTS.md");
  const userAgentsPath = path.join(userRoot, "USER.md");
  const migrateLegacyAgents = !fs.existsSync(userAgentsPath) && fs.existsSync(legacyAgentsPath);
  const report: MigrationReport = {
    version: 2,
    dryRun,
    runtimeRoot,
    commonRoot,
    userRoot,
    archiveRoot,
    migrateLegacyAgents,
    actions,
    identicalCommonSkills: skillPlan.identicalCommon,
    alreadyPrivateSkills: skillPlan.alreadyPrivate,
    identicalCommonPrompts: promptPlan.identicalCommon,
    alreadyPrivatePrompts: promptPlan.alreadyPrivate,
    conflicts,
  };

  if (dryRun) {
    printJson(full ? report : compactReport(report), pretty);
    return conflicts.length > 0 ? 1 : 0;
  }

  fs.mkdirSync(path.join(userRoot, "skills"), { recursive: true });
  fs.mkdirSync(path.join(userRoot, "prompts"), { recursive: true });
  fs.mkdirSync(path.join(userRoot, "config"), { recursive: true });
  fs.mkdirSync(archiveRoot, { recursive: true });
  for (const name of ["AGENTS.md", "skills", "prompts"] as const) {
    const sourcePath = path.join(runtimeRoot, name);
    const archivePath = path.join(archiveRoot, name);
    if (fs.existsSync(sourcePath) && !fs.existsSync(archivePath)) {
      fs.cpSync(sourcePath, archivePath, { recursive: true, force: false, dereference: false });
    }
  }

  if (conflicts.length > 0) {
    const conflictPath = path.join(userRoot, "migration-conflicts.json");
    fs.writeFileSync(conflictPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    if (full) {
      printJson(report, pretty);
    } else {
      printJson({ ...compactReport(report), status: "blocked", conflictReportPath: conflictPath }, pretty);
    }
    console.error(`NG  context migration requires explicit classification: ${conflictPath}`);
    return 1;
  }


  if (!fs.existsSync(userAgentsPath)) {
    if (migrateLegacyAgents) {
      fs.writeFileSync(
        userAgentsPath,
        [
          "# User Instructions",
          "",
          "<!-- Migrated from the legacy combined AGENTS surface. Review and reduce duplicated common rules over time. -->",
          "",
          fs.readFileSync(legacyAgentsPath, "utf8").trimEnd(),
          "",
        ].join("\n"),
        "utf8",
      );
    } else {
      fs.writeFileSync(userAgentsPath, "# User Instructions\n", "utf8");
    }
  }
  for (const action of actions) {
    if (action.kind === "skill") {
      fs.mkdirSync(path.dirname(action.targetPath), { recursive: true });
      fs.cpSync(action.sourcePath, action.targetPath, { recursive: true, force: false, dereference: false });
    } else {
      copyIfMissing(action.sourcePath, action.targetPath);
    }
  }

  fs.writeFileSync(
    markerPath,
    `${JSON.stringify(
      {
        version: 2,
        migratedAt: new Date().toISOString(),
        archiveRoot,
        migratedLegacyAgents: migrateLegacyAgents,
        copiedUserSkills: actions.filter((action) => action.kind === "skill").length,
        copiedUserPrompts: actions.filter((action) => action.kind === "prompt").length,
        copiedPrivateConfig: actions.filter((action) => action.kind === "config").length,
        identicalCommonSkills: skillPlan.identicalCommon,
        identicalCommonPrompts: promptPlan.identicalCommon,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  fs.rmSync(path.join(userRoot, "migration-conflicts.json"), { force: true });
  printJson(full ? report : compactReport(report), pretty);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main();
}
