#!/usr/bin/env -S pnpm exec tsx

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { findRepoRoot, parseContextSyncCliArgs, resolveTargetCwdFromArgs } from "./context-sync-cli.js";

type StepRunner = (bin: string, args: string[]) => { status: number | null };
type ExitFn = (code: number) => never;
type ErrorFn = (message: string) => void;
type ValidateTargetFn = (argv: string[]) => void;

type MainDeps = {
  run?: StepRunner;
  exit?: ExitFn;
  error?: ErrorFn;
  validateTarget?: ValidateTargetFn;
};

export function validateTarget(argv: string[]): void {
  const targetCwd = resolveTargetCwdFromArgs(argv);
  if (!findRepoRoot(targetCwd)) {
    throw new Error(`no git repo root found for ${targetCwd}`);
  }
}

export function parseTargetCwd(argv: string[]): string[] {
  const { cwdArgs, explicitCwd } = parseContextSyncCliArgs(argv, { allowPositionalPath: true });
  if (cwdArgs.length > 0) {
    return cwdArgs;
  }
  return explicitCwd ? ["--cwd", explicitCwd] : [];
}

export function buildStepArgs(command: string[], cwdArgs: string[] = []): [string, string[]] {
  const [bin, ...rest] = command;
  if (!bin) {
    throw new Error("command is required");
  }
  return [bin, [...rest, ...(cwdArgs.length > 0 ? ["--", ...cwdArgs] : [])]];
}

export function runStep(command: string[], cwdArgs: string[] = [], deps: MainDeps = {}): void {
  const [bin, args] = buildStepArgs(command, cwdArgs);
  const run = deps.run ?? ((spawnBin, spawnArgs) => spawnSync(spawnBin, spawnArgs, { stdio: "inherit" }));
  const exit = deps.exit ?? ((code) => process.exit(code));
  const result = run(bin, args);
  if (result.status !== 0) {
    exit(result.status ?? 1);
  }
}

export function main(argv: string[] = process.argv.slice(2), deps: MainDeps = {}): void {
  const exit = deps.exit ?? ((code) => process.exit(code));
  const reportError = deps.error ?? ((message) => console.error(message));
  let cwdArgs: string[] = [];
  try {
    cwdArgs = parseTargetCwd(argv);
    (deps.validateTarget ?? validateTarget)(argv);
  } catch (caughtError) {
    const message = caughtError instanceof Error ? caughtError.message : String(caughtError);
    reportError(`NG  ${message}`);
    exit(1);
  }

  runStep(["pnpm", "context:sync:refresh"], cwdArgs, deps);
  runStep(["pnpm", "context:sync:check"], cwdArgs, deps);
  runStep(["pnpm", "test:context-sync"], [], deps);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main();
}
