#!/usr/bin/env tsx

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { resolveSharedContextRoots } from "../src/context/shared-context-policy.js";

const HEARTBEAT_POLICY_NEEDLES = [
  "Heartbeat is for monitoring nexus's running state",
  "It does not rewrite AGENTS, Skills, Prompts, or project source",
  "Do not perform conversation reflection"
];

const HEARTBEAT_TEMPLATE_NEEDLES = [
  "report runtime health, outstanding jobs, and concrete incidents with evidence.",
  "do not run conversation reflection or self-improvement during heartbeat.",
  "do not edit AGENTS, Skills, Prompts, or project code from a heartbeat."
];

type Check = {
  label: string;
  filePath: string;
  needles: string[];
};

function resolveRepoRoot(env: NodeJS.ProcessEnv = process.env): string {
  return path.resolve(env.NEXUS_REPO_ROOT || path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
}

function heartbeatPolicyPath(root: string): string {
  return path.join(
    root,
    "skills",
    "nexus-ops",
    "references",
    "heartbeat-reflection-runbook.md"
  );
}

function buildChecks(env: NodeJS.ProcessEnv = process.env): Check[] {
  const roots = resolveSharedContextRoots(env);
  const repoRoot = resolveRepoRoot(env);
  return [
    {
      label: "heartbeat policy common source",
      filePath: heartbeatPolicyPath(path.join(repoRoot, "global")),
      needles: HEARTBEAT_POLICY_NEEDLES
    },
    {
      label: "heartbeat policy Codex generated",
      filePath: heartbeatPolicyPath(roots.codexHome),
      needles: HEARTBEAT_POLICY_NEEDLES
    },
    {
      label: "heartbeat policy OpenCode generated",
      filePath: heartbeatPolicyPath(roots.opencodeHome),
      needles: HEARTBEAT_POLICY_NEEDLES
    },
    {
      label: "heartbeat template",
      filePath: path.join(repoRoot, "templates", "HEARTBEAT.md"),
      needles: HEARTBEAT_TEMPLATE_NEEDLES
    },
  ];
}

function extractMatchingLines(text: string, needles: string[]): string[] {
  const lines = text.split(/\r?\n/);
  return needles.map((needle) => lines.find((line) => line.includes(needle))?.trim() ?? "");
}

export function main(env: NodeJS.ProcessEnv = process.env): number {
  const failures: string[] = [];
  const resolved = new Map<string, Check & { matchedLines: string[] }>();

  for (const check of buildChecks(env)) {
    if (!fs.existsSync(check.filePath)) {
      failures.push(`${check.label}: missing file ${check.filePath}`);
      continue;
    }
    const text = fs.readFileSync(check.filePath, "utf8");
    const missing = check.needles.filter((needle) => !text.includes(needle));
    if (missing.length > 0) {
      failures.push(`${check.label}: missing ${missing.length} required snippet(s) in ${check.filePath}`);
      continue;
    }
    resolved.set(check.label, { ...check, matchedLines: extractMatchingLines(text, check.needles) });
    console.log(`OK  ${check.label}`);
  }

  for (const targetLabel of ["heartbeat policy Codex generated", "heartbeat policy OpenCode generated"]) {
    const source = resolved.get("heartbeat policy common source");
    const target = resolved.get(targetLabel);
    if (source && target && JSON.stringify(source.matchedLines) !== JSON.stringify(target.matchedLines)) {
      failures.push(`${targetLabel}: policy drift from heartbeat policy source in ${target.filePath}`);
    }
  }

  if (failures.length > 0) {
    failures.forEach((failure) => console.error(`NG  ${failure}`));
    return 1;
  }

  console.log(`checked ${resolved.size} files`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main();
}
