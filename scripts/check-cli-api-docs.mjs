#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..");
const readmePath = path.join(repoRoot, "README.md");
const cliPath = path.join(repoRoot, "bin", "nexus");
const routeSourceDir = path.join(repoRoot, "src", "server", "http");

function readRouteSources() {
  const routeFiles = [
    "app.ts",
    ...fs.readdirSync(path.join(routeSourceDir, "routes"), { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
      .map((entry) => path.join("routes", entry.name))
  ];
  return routeFiles.map((file) => ({
    file,
    text: fs.readFileSync(path.join(routeSourceDir, file), "utf8")
  }));
}

export function collectDocumentedCommands(readme) {
  const commands = [...readme.matchAll(/```[^\n]*\n([\s\S]*?)```|`([^`\n]+)`/g)]
    .map((match) => match[1] ?? match[2]).join("\n");
  return [...new Set(
    [...commands.matchAll(/\b(nexus(?:ctl)?)[ \t]+([a-z][a-z0-9-]*)\b/gi)]
      .map((match) => match[1].toLowerCase() + " " + match[2].toLowerCase())
  )].sort();
}

export function collectSourceCommands(cliSource) {
  const dispatchStart = cliSource.indexOf('case "$cmd" in');
  if (dispatchStart < 0) {
    throw new Error('top-level CLI dispatch `case "$cmd" in` was not found');
  }
  return [...new Set(
    [...cliSource.slice(dispatchStart).matchAll(/^  ([a-z][a-z0-9-]*)\)/gm)]
      .map((match) => match[1])
  )].sort();
}

function normalizeRoutePath(routePath) {
  const normalized = routePath
    .split("/")
    .map((segment) => (segment === "*" || segment.startsWith(":") ? ":param" : segment))
    .join("/")
    .replace(/\/$/, "");
  return normalized || "/";
}

export function collectDocumentedApiEntries(readme) {
  return [...new Set(
    [...readme.matchAll(/\b(GET|POST|PUT|PATCH|DELETE)\s+`?(\/[^\s`）)]*)`?/g)]
      .map((match) => `${match[1]} ${normalizeRoutePath(match[2])}`)
  )].sort();
}

export function collectSourceApiEntries(routeSources) {
  const entries = [];
  for (const { file, text } of routeSources) {
    for (const match of text.matchAll(/\b(?:app|secured)\.(get|post|put|patch|delete)\(\s*["']([^"']+)["']/g)) {
      entries.push({
        entry: `${match[1].toUpperCase()} ${normalizeRoutePath(match[2])}`,
        file
      });
    }
  }
  return entries;
}

export function buildInventory({ readme, cliSource, controlSource, routeSources }) {
  const documentedCommands = collectDocumentedCommands(readme);
  const sourceCommands = [
    ...collectSourceCommands(cliSource).map(name => "nexus " + name),
    ...collectSourceCommands(controlSource).map(name => "nexusctl " + name),
    "nexus help", "nexus secrets", "nexusctl help"
  ];
  const documentedApiEntries = collectDocumentedApiEntries(readme);
  const sourceApiEntries = collectSourceApiEntries(routeSources);
  const sourceApiSet = new Set(sourceApiEntries.map(({ entry }) => entry));
  const documentedApiSet = new Set(documentedApiEntries);

  return {
    documentedCommands,
    sourceCommands,
    missingCommands: documentedCommands.filter((command) => !sourceCommands.includes(command)),
    documentedApiEntries,
    sourceApiEntries: [...new Set(sourceApiEntries.map(({ entry }) => entry))].sort(),
    missingApiEntries: documentedApiEntries.filter((entry) => !sourceApiSet.has(entry)),
    sourceOnlyApiEntries: [...sourceApiSet].filter((entry) => !documentedApiSet.has(entry)).sort()
  };
}

export function loadInventory() {
  return buildInventory({
    readme: fs.readFileSync(readmePath, "utf8"),
    cliSource: fs.readFileSync(cliPath, "utf8"),
    controlSource: fs.readFileSync(path.join(repoRoot, "bin", "nexusctl"), "utf8"),
    routeSources: readRouteSources()
  });
}

function printHumanReport(inventory) {
  if (inventory.missingCommands.length > 0) {
    console.error(`Missing README CLI commands: ${inventory.missingCommands.join(", ")}`);
  }
  if (inventory.missingApiEntries.length > 0) {
    console.error(`Missing README API entries: ${inventory.missingApiEntries.join(", ")}`);
  }
  if (inventory.sourceOnlyApiEntries.length > 0) {
    console.log(`INFO source-only API routes (${inventory.sourceOnlyApiEntries.length}):`);
    for (const entry of inventory.sourceOnlyApiEntries) console.log(`  ${entry}`);
  }
  if (inventory.missingCommands.length > 0 || inventory.missingApiEntries.length > 0) {
    return 1;
  }
  console.log(
    `CLI/API docs surface check passed: ${inventory.documentedCommands.length} CLI commands, ` +
    `${inventory.documentedApiEntries.length} API entries`
  );
  return 0;
}

export function main(argv = process.argv.slice(2)) {
  const inventory = loadInventory();
  if (argv.includes("--json")) {
    console.log(JSON.stringify(inventory, null, 2));
    return inventory.missingCommands.length === 0 && inventory.missingApiEntries.length === 0 ? 0 : 1;
  }
  return printHumanReport(inventory);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  process.exitCode = main();
}
