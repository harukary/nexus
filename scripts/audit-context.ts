#!/usr/bin/env tsx

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { resolveSharedContextRoots } from "../src/context/shared-context-policy.js";

function run(label: string, command: string, args: string[], env: NodeJS.ProcessEnv): { label: string; ok: boolean; output: string } {
  const result = spawnSync(command, args, { encoding: "utf8", env, cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..") });
  return {
    label,
    ok: result.status === 0,
    output: `${result.stdout ?? ""}${result.stderr ?? ""}`.trim(),
  };
}

function clipText(value: string, limit = 1000): string {
  return value.length <= limit ? value : `${value.slice(0, limit)}…`;
}

function printJson(value: unknown, pretty: boolean): void {
  console.log(JSON.stringify(value, null, pretty ? 2 : 0));
}

export function main(argv: string[] = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env): number {
  const full = argv.includes("--full");
  const pretty = argv.includes("--pretty");
  const unknown = argv.filter((arg) => arg !== "--full" && arg !== "--pretty");
  if (unknown.length > 0) {
    console.error(`NG  context audit unknown option(s): ${unknown.join(" ")}`);
    return 2;
  }
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const roots = resolveSharedContextRoots(env);
  const userSkillsRoot = path.join(roots.nexusContextHome, "user", "skills");
  const parityArgs = ["exec", "tsx", "scripts/check-shared-context-sync.ts", ...(full ? ["--full"] : [])];
  const checks = [
    run("public boundary", "pnpm", ["exec", "tsx", "scripts/audit-public-context.ts"], env),
    run("common Skills", "python3", ["scripts/audit-shared-skills.py", "--root", "global/skills", "--profile", "shared", "--strict"], env),
    ...(fs.existsSync(userSkillsRoot)
      ? [run("private user Skills", "python3", ["scripts/audit-shared-skills.py", "--root", userSkillsRoot, "--profile", "user", "--strict"], env)]
      : []),
    run("Skill content", "python3", ["scripts/audit-skill-content.py", "--common-root", "global/skills", "--user-root", userSkillsRoot, "--strict"], env),
    run("Context parity", "pnpm", parityArgs, env),
  ];
  const failed = checks.filter((check) => !check.ok);
  if (full) {
    for (const check of checks) {
      console.log(`${check.ok ? "OK" : "NG"}  ${check.label}`);
      if (check.output) {
        console.log(check.output);
      }
    }
    if (failed.length > 0) {
      console.error(`context audit failed: ${failed.map((check) => check.label).join(", ")}`);
      return 1;
    }
    console.log(`OK  audited Context under ${repoRoot}`);
    return 0;
  }
  printJson(
    {
      status: failed.length > 0 ? "failed" : "ok",
      repoRoot,
      checkCount: checks.length,
      failedChecks: failed.map((check) => check.label),
      checks: checks.map((check) => ({
        label: check.label,
        ok: check.ok,
        ...(check.ok || !check.output ? {} : { output: clipText(check.output) }),
      })),
    },
    pretty,
  );
  return failed.length > 0 ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main();
}
