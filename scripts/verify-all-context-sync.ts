#!/usr/bin/env -S pnpm exec tsx

import { fileURLToPath } from "node:url";

import { parseTargetCwd, runStep, validateTarget as validateContextSyncTarget } from "./verify-context-sync.js";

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
  validateContextSyncTarget(argv);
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

  runStep(["pnpm", "verify:shared-context-sync"], [], deps);
  runStep(["pnpm", "verify:context-sync"], cwdArgs, deps);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main();
}
