#!/usr/bin/env -S pnpm exec tsx

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

type StepRunner = (bin: string, args: string[]) => { status: number | null };
type ExitFn = (code: number) => never;
type ErrorFn = (message: string) => void;

type MainDeps = {
  run?: StepRunner;
  exit?: ExitFn;
  error?: ErrorFn;
};

export function buildStepArgs(command: string[]): [string, string[]] {
  const [bin, ...rest] = command;
  if (!bin) {
    throw new Error("command is required");
  }
  return [bin, rest];
}

export function runStep(command: string[], deps: MainDeps = {}): void {
  const [bin, args] = buildStepArgs(command);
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
  if (argv.length > 0) {
    reportError(`NG  shared verify does not accept arguments: ${argv.join(" ")}`);
    exit(1);
  }

  runStep(["pnpm", "context:publish"], deps);
  runStep(["pnpm", "context:check"], deps);
  runStep(["pnpm", "test:shared-context-sync"], deps);
  runStep(["pnpm", "test:sync-shared-context"], deps);
  runStep(["pnpm", "test:check-shared-context-sync"], deps);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2));
}
