#!/usr/bin/env tsx

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { prepareContextComposition, resolveUserContextRoot } from "../src/context/context-composer.js";
import { allowDirtyCommonContext, inspectCommonContextGitState } from "../src/context/common-context-git.js";
import { loadNexusConfig } from "../src/config/product-config.js";
import { checkAntigravityContext } from "../src/context/antigravity-context.js";
import { resolveAntigravityHome } from "../src/config/paths.js";
import { checkNativeMcp } from "../src/context/shared-mcp.js";
import {
  buildContextOriginManifest,
  CONTEXT_ORIGINS_FILENAME,
  loadContextOriginManifest,
} from "../src/context/context-origin-manifest.js";
import {
  CLIENT_MANIFEST_FILENAME,
  CLIENT_PROMPTS_MANIFEST_FILENAME,
  SOURCE_STATE_FILENAME,
  listFilesRecursively,
  resolveSharedContextRoots,
} from "../src/context/shared-context-policy.js";

const LEGACY_INTERMEDIATE_NAMES = ["AGENTS.md", "skills", "prompts"] as const;

function readManifest(manifestPath: string): string[] {
  if (!fs.existsSync(manifestPath)) {
    return [];
  }
  return fs
    .readFileSync(manifestPath, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .sort();
}

function compareText(label: string, expectedPath: string, targetPath: string, failures: string[], checks: string[]): void {
  if (!fs.existsSync(targetPath)) {
    failures.push(`${label}: missing ${targetPath}`);
    return;
  }
  if (Buffer.compare(fs.readFileSync(expectedPath), fs.readFileSync(targetPath)) !== 0) {
    failures.push(`${label}: drift at ${targetPath}`);
    return;
  }
  checks.push(label);
}

function compareTree(label: string, expectedDir: string, targetDir: string, failures: string[], checks: string[]): void {
  const expectedFiles = listFilesRecursively(expectedDir, { excludeTopLevelDotSystem: true });
  for (const relativePath of expectedFiles) {
    const expectedPath = path.join(expectedDir, relativePath);
    const targetPath = path.join(targetDir, relativePath);
    if (!fs.existsSync(targetPath)) {
      failures.push(`${label}: missing ${targetPath}`);
      return;
    }
    if (Buffer.compare(fs.readFileSync(expectedPath), fs.readFileSync(targetPath)) !== 0) {
      failures.push(`${label}: drift at ${targetPath}`);
      return;
    }
  }
  checks.push(label);
}

function compareManagedManifest(label: string, manifestPath: string, expectedDir: string, failures: string[], checks: string[]): void {
  const expected = listFilesRecursively(expectedDir, { excludeTopLevelDotSystem: true }).sort();
  const actual = readManifest(manifestPath);
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    failures.push(`${label}: expected ${expected.length} managed file(s), found ${actual.length}`);
    return;
  }
  checks.push(label);
}

function compareOriginManifest(
  label: string,
  backendRoot: string,
  expected: ReturnType<typeof buildContextOriginManifest>,
  failures: string[],
  checks: string[],
): void {
  const actual = loadContextOriginManifest(backendRoot);
  if (!actual) {
    failures.push(`${label}: missing or invalid ${path.join(backendRoot, CONTEXT_ORIGINS_FILENAME)}`);
    return;
  }
  const comparableActual = { version: actual.version, agents: actual.agents, skills: actual.skills, prompts: actual.prompts };
  const comparableExpected = { version: expected.version, agents: expected.agents, skills: expected.skills, prompts: expected.prompts };
  if (JSON.stringify(comparableActual) !== JSON.stringify(comparableExpected)) {
    failures.push(`${label}: origin manifest drift at ${path.join(backendRoot, CONTEXT_ORIGINS_FILENAME)}`);
    return;
  }
  checks.push(label);
}

function listUnmanagedSkills(codexHome: string, expectedOrigins: Record<string, string>): string[] {
  const root = path.join(codexHome, "skills");
  if (!fs.existsSync(root)) {
    return [];
  }
  const unmanaged: string[] = [];
  for (const relativePath of listFilesRecursively(root, { excludeTopLevelDotSystem: true })) {
    if (path.posix.basename(relativePath) !== "SKILL.md") {
      continue;
    }
    const skillDir = path.posix.dirname(relativePath);
    if (!(skillDir in expectedOrigins)) {
      unmanaged.push(skillDir);
    }
  }
  return unmanaged.sort();
}

function checkLegacyIntermediatesAbsent(nexusContextHome: string, userRoot: string, failures: string[], checks: string[]): void {
  const migrationMarker = path.join(userRoot, ".context-layout-v1");
  if (!fs.existsSync(migrationMarker)) {
    return;
  }
  const found = LEGACY_INTERMEDIATE_NAMES.filter((name) => {
    const targetPath = path.join(nexusContextHome, name);
    return fs.existsSync(targetPath) || Boolean(fs.lstatSync(targetPath, { throwIfNoEntry: false }));
  });
  for (const name of found) {
    failures.push(`legacy intermediate Context surface still exists: ${path.join(nexusContextHome, name)}`);
  }
  if (found.length === 0) {
    checks.push("legacy intermediate Context surfaces absent");
  }
}

function printJson(value: unknown, pretty: boolean): void {
  console.log(JSON.stringify(value, null, pretty ? 2 : 0));
}

function clipText(value: string, limit = 320): string {
  return value.length <= limit ? value : `${value.slice(0, limit)}…`;
}

export function main(argv: string[] = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env): number {
  const full = argv.includes("--full");
  const pretty = argv.includes("--pretty");
  const unknown = argv.filter((arg) => arg !== "--full" && arg !== "--pretty");
  if (unknown.length > 0) {
    console.error(`NG  context check unknown option(s): ${unknown.join(" ")}`);
    return 2;
  }

  const failures: string[] = [];
  const checks: string[] = [];
  const info: string[] = [];
  let disabledSkills: string[] = [];
  let unmanagedCount = 0;
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const commonRoot = path.join(repoRoot, "global");
  const roots = resolveSharedContextRoots(env);
  const userRoot = resolveUserContextRoot(roots.nexusContextHome);
  const loadedConfig = loadNexusConfig({ nexusHome: roots.nexusHome });
  const commonGitState = inspectCommonContextGitState(commonRoot);
  if (commonGitState.checked && commonGitState.dirtyEntries.length > 0) {
    if (allowDirtyCommonContext(env)) {
      info.push(`common Context Git source is dirty but explicitly allowed for this process: ${commonGitState.dirtyEntries.join(", ")}`);
    } else {
      failures.push(
        `common Context source has uncommitted changes: ${commonGitState.dirtyEntries.join(", ")}`,
      );
    }
  } else if (commonGitState.checked) {
    checks.push("common Context Git source is clean");
  }
  let prepared: ReturnType<typeof prepareContextComposition> | null = null;

  try {
    prepared = prepareContextComposition({
      commonRoot,
      nexusContextHome: roots.nexusContextHome,
      codexHome: roots.codexHome,
      initializeUserSource: false,
      config: loadedConfig.config,
    });
    disabledSkills = prepared.result.disabledSkills;
    checks.push(`source composition validation disabledSkills=${disabledSkills.length}${disabledSkills.length ? ` (${disabledSkills.join(", ")})` : ""}`);

    compareText("Codex AGENTS", prepared.agentsPath, path.join(roots.codexHome, "AGENTS.md"), failures, checks);
    compareText("OpenCode AGENTS", prepared.agentsPath, path.join(roots.opencodeHome, "AGENTS.md"), failures, checks);
    compareText("Claude CLAUDE.md", prepared.agentsPath, path.join(roots.claudeHome, "CLAUDE.md"), failures, checks);

    compareTree("Codex Skills", prepared.skillsFor("codex"), path.join(roots.codexHome, "skills"), failures, checks);
    compareTree("OpenCode Skills", prepared.skillsFor("opencode"), path.join(roots.opencodeHome, "skills"), failures, checks);
    compareTree("Claude Skills", prepared.skillsFor("claude"), path.join(roots.claudeHome, "skills"), failures, checks);
    compareTree("Codex prompts", prepared.promptsDir, path.join(roots.codexHome, "prompts"), failures, checks);

    compareManagedManifest("Codex Skills manifest", path.join(roots.codexHome, CLIENT_MANIFEST_FILENAME), prepared.skillsFor("codex"), failures, checks);
    compareManagedManifest("OpenCode Skills manifest", path.join(roots.opencodeHome, CLIENT_MANIFEST_FILENAME), prepared.skillsFor("opencode"), failures, checks);
    compareManagedManifest("Claude Skills manifest", path.join(roots.claudeHome, CLIENT_MANIFEST_FILENAME), prepared.skillsFor("claude"), failures, checks);
    compareManagedManifest("Codex prompts manifest", path.join(roots.codexHome, CLIENT_PROMPTS_MANIFEST_FILENAME), prepared.promptsDir, failures, checks);

    const expectedOrigins = buildContextOriginManifest({ commonRoot, userRoot, config: loadedConfig.config });
    compareOriginManifest("Codex origin manifest", roots.codexHome, expectedOrigins, failures, checks);
    compareOriginManifest("OpenCode origin manifest", roots.opencodeHome, expectedOrigins, failures, checks);
    compareOriginManifest("Claude origin manifest", roots.claudeHome, expectedOrigins, failures, checks);
    const antigravityCheck = checkAntigravityContext({ home: resolveAntigravityHome(roots.nexusHome), userRoot, skillsDir: prepared.skillsFor("antigravity"), agentsPath: prepared.agentsPath, promptsDir: prepared.promptsDir, config: loadedConfig.config,nexusHome:roots.nexusHome });
    if (antigravityCheck) checks.push(antigravityCheck);
    checks.push(...checkNativeMcp(userRoot, { codex: roots.codexHome, claude: roots.claudeHome, opencode: roots.opencodeHome },roots.nexusHome));

    const unmanaged = listUnmanagedSkills(roots.codexHome, expectedOrigins.skills);
    unmanagedCount = unmanaged.length;
    info.push(`unmanaged Codex Skills: ${unmanaged.length}${unmanaged.length > 0 ? ` (${unmanaged.join(", ")})` : ""}`);

    const state = readManifest(path.join(roots.nexusContextHome, SOURCE_STATE_FILENAME));
    if (!state.includes("initialized") || !state.includes("composed") || !state.includes("direct_backend_publish")) {
      failures.push(`context state is not directly published at ${path.join(roots.nexusContextHome, SOURCE_STATE_FILENAME)}`);
    } else {
      checks.push("context state initialized, composed, and directly published");
    }

    checkLegacyIntermediatesAbsent(roots.nexusContextHome, userRoot, failures, checks);
  } catch (error) {
    failures.push(`source composition validation failed: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    prepared?.finalize();
  }

  if (failures.length > 0) {
    if (full) {
      for (const check of checks) {
        console.log(`OK  ${check}`);
      }
      for (const message of info) {
        console.log(`INFO ${message}`);
      }
      for (const failure of failures) {
        console.error(`NG  ${failure}`);
      }
    } else {
      printJson(
        {
          status: "failed",
          checkCount: checks.length,
          checks: checks.slice(0, 20).map((check) => clipText(check)),
          ...(checks.length > 20 ? { checksTruncated: true } : {}),
          info: info.map((message) => clipText(message)),
          failureCount: failures.length,
          failures: failures.slice(0, 20).map((failure) => clipText(failure, 1000)),
          ...(failures.length > 20 ? { failuresTruncated: true } : {}),
          disabledSkillCount: disabledSkills.length,
          disabledSkills: disabledSkills.slice(0, 20),
          ...(disabledSkills.length > 20 ? { disabledSkillsTruncated: true } : {}),
          unmanagedCount,
        },
        pretty,
      );
    }
    return 1;
  }
  if (full) {
    for (const check of checks) {
      console.log(`OK  ${check}`);
    }
    for (const message of info) {
      console.log(`INFO ${message}`);
    }
    console.log("OK  Context sources and backend surfaces are consistent");
  } else {
    printJson(
      {
        status: "ok",
        checkCount: checks.length,
        checks: checks.slice(0, 20).map((check) => clipText(check)),
        ...(checks.length > 20 ? { checksTruncated: true } : {}),
        info: info.map((message) => clipText(message)),
        disabledSkillCount: disabledSkills.length,
        disabledSkills: disabledSkills.slice(0, 20),
        ...(disabledSkills.length > 20 ? { disabledSkillsTruncated: true } : {}),
        unmanagedCount,
      },
      pretty,
    );
  }
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main();
}
