import fs from "node:fs";
import path from "node:path";

export type ContextSyncCliOptions = {
  allowPositionalPath?: boolean;
};

export type ContextSyncCliParseResult = {
  cwdArgs: string[];
  explicitCwd: string | null;
};

export function parseContextSyncCliArgs(argv: string[], options: ContextSyncCliOptions = {}): ContextSyncCliParseResult {
  const { allowPositionalPath = false } = options;
  const args = [...argv];
  const cwdArgs: string[] = [];
  let explicitCwd: string | null = null;

  while (args.length > 0) {
    const current = args.shift();
    if (!current) {
      break;
    }
    if (current === "--") {
      continue;
    }
    if (current === "--cwd") {
      const value = args.shift();
      if (!value) {
        throw new Error("missing value for --cwd");
      }
      explicitCwd = value;
      cwdArgs.length = 0;
      cwdArgs.push("--cwd", value);
      continue;
    }
    if (current.startsWith("--cwd=")) {
      explicitCwd = current.slice("--cwd=".length);
      cwdArgs.length = 0;
      cwdArgs.push(current);
      continue;
    }
    if (current.startsWith("--")) {
      throw new Error(`unknown option: ${current}`);
    }
    if (!allowPositionalPath) {
      throw new Error(`unknown option: ${current}`);
    }
    if (explicitCwd) {
      throw new Error(`unexpected extra argument: ${current}`);
    }
    explicitCwd = current;
  }

  return { cwdArgs, explicitCwd };
}

export function resolveTargetCwdFromArgs(argv: string[], defaultCwd = process.cwd()): string {
  const { explicitCwd } = parseContextSyncCliArgs(argv, { allowPositionalPath: true });
  const resolved = path.resolve(explicitCwd ?? defaultCwd);
  return fs.existsSync(resolved) ? fs.realpathSync.native(resolved) : resolved;
}

export function findRepoRoot(startCwd: string): string | null {
  let current = path.resolve(startCwd);
  while (true) {
    const gitPath = path.join(current, ".git");
    if (fs.existsSync(gitPath)) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}
