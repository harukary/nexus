#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";

import { findRepoRoot, resolveTargetCwdFromArgs } from "./context-sync-cli.ts";

let targetCwd;
try {
  targetCwd = resolveTargetCwdFromArgs(process.argv.slice(2));
} catch (error) {
  console.error(`NG  ${(error).message}`);
  process.exit(1);
}

const repoRoot = findRepoRoot(targetCwd);
if (!repoRoot) {
  console.error(`NG  no git repo root found for ${targetCwd}`);
  process.exit(1);
}

function listFilesRecursively(rootDir) {
  if (!fs.existsSync(rootDir)) {
    return [];
  }
  const out = [];
  const visited = new Set();
  const walk = (currentDir) => {
    const realDir = fs.realpathSync.native(currentDir);
    if (visited.has(realDir)) {
      return;
    }
    visited.add(realDir);
    for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
      const abs = path.join(currentDir, entry.name);
      if (entry.isDirectory() || (entry.isSymbolicLink() && fs.existsSync(abs) && fs.statSync(abs).isDirectory())) {
        walk(abs);
        continue;
      }
      if (entry.isFile() || (entry.isSymbolicLink() && fs.existsSync(abs) && fs.statSync(abs).isFile())) {
        out.push(path.relative(rootDir, abs));
      }
    }
  };
  walk(rootDir);
  return out.sort();
}

function readText(filePath) {
  return fs.readFileSync(filePath, "utf8");
}

function readManifest(filePath) {
  if (!fs.existsSync(filePath)) {
    return [];
  }
  return readText(filePath)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .sort();
}

function assertSameFiles({ label, sourceDir, targetDir, failures }) {
  const sourceFiles = listFilesRecursively(sourceDir);
  const targetFiles = listFilesRecursively(targetDir);
  for (const rel of sourceFiles) {
    const sourcePath = path.join(sourceDir, rel);
    const targetPath = path.join(targetDir, rel);
    if (!fs.existsSync(targetPath)) {
      failures.push(`${label}: missing ${targetPath}`);
      continue;
    }
    if (readText(sourcePath) !== readText(targetPath)) {
      failures.push(`${label}: content drift at ${targetPath}`);
    }
  }
  for (const rel of targetFiles) {
    if (!sourceFiles.includes(rel)) {
      failures.push(`${label}: unexpected stale file ${path.join(targetDir, rel)}`);
    }
  }
  if (failures.length === 0 || !failures[failures.length - 1].startsWith(`${label}:`)) {
    console.log(`OK  ${label}`);
  }
  return sourceFiles;
}

function assertManifest({ label, manifestPath, expectedFiles, failures }) {
  const actual = readManifest(manifestPath);
  if (JSON.stringify(actual) !== JSON.stringify(expectedFiles)) {
    failures.push(`${label}: manifest drift at ${manifestPath}`);
    return;
  }
  console.log(`OK  ${label}`);
}

function assertForbiddenOverlap({ label, sourceFiles, forbiddenRoot, failures }) {
  for (const rel of sourceFiles) {
    const sourcePath = path.join(agentsSkillsDir, rel);
    const forbiddenPath = path.join(forbiddenRoot, rel);
    if (fs.existsSync(forbiddenPath)) {
      if (readText(sourcePath) === readText(forbiddenPath)) {
        failures.push(`${label}: unexpected generated copy ${forbiddenPath}`);
      }
    }
  }
  if (failures.length === 0 || !failures[failures.length - 1].startsWith(`${label}:`)) {
    console.log(`OK  ${label}`);
  }
}

const failures = [];

const agentsSkillsDir = path.join(repoRoot, ".agents", "skills");
const agentsCommandsDir = path.join(repoRoot, ".agents", "commands");
const opencodeSkillsDir = path.join(repoRoot, ".opencode", "skills");
const opencodeCommandsDir = path.join(repoRoot, ".opencode", "commands");
const codexPromptsDir = path.join(repoRoot, ".codex", "prompts");
const codexSkillsDir = path.join(repoRoot, ".codex", "skills");

const commandFiles = assertSameFiles({
  label: "project commands mirrored to .opencode/commands",
  sourceDir: agentsCommandsDir,
  targetDir: opencodeCommandsDir,
  failures
});
assertSameFiles({
  label: "project commands mirrored to .codex/prompts",
  sourceDir: agentsCommandsDir,
  targetDir: codexPromptsDir,
  failures
});

assertManifest({
  label: "OpenCode project commands manifest matches source",
  manifestPath: path.join(repoRoot, ".opencode", ".nexus-project-commands-manifest"),
  expectedFiles: commandFiles,
  failures
});
assertManifest({
  label: "Codex project commands manifest matches source",
  manifestPath: path.join(repoRoot, ".codex", ".nexus-project-commands-manifest"),
  expectedFiles: commandFiles,
  failures
});

assertForbiddenOverlap({
  label: "project skills are not generated into .codex/skills",
  sourceFiles: listFilesRecursively(agentsSkillsDir),
  forbiddenRoot: codexSkillsDir,
  failures
});
assertForbiddenOverlap({
  label: "project skills are not generated into .opencode/skills",
  sourceFiles: listFilesRecursively(agentsSkillsDir),
  forbiddenRoot: opencodeSkillsDir,
  failures
});

if (failures.length > 0) {
  for (const failure of failures) {
    console.error(`NG  ${failure}`);
  }
  process.exitCode = 1;
} else {
  console.log(`checked ${listFilesRecursively(agentsSkillsDir).length + commandFiles.length} project-local source files`);
}
