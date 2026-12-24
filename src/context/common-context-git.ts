import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export type CommonContextGitState = {
  checked: boolean;
  gitRoot?: string;
  relativePath?: string;
  dirtyEntries: string[];
};

export class DirtyCommonContextError extends Error {
  readonly gitRoot: string;
  readonly relativePath: string;
  readonly dirtyEntries: string[];

  constructor(input: { gitRoot: string; relativePath: string; dirtyEntries: string[] }) {
    super(
      `common Context source has uncommitted changes under ${input.relativePath}: ${input.dirtyEntries.join(", ")}. ` +
        "Commit or revert them before publishing generated backend Context.",
    );
    this.name = "DirtyCommonContextError";
    this.gitRoot = input.gitRoot;
    this.relativePath = input.relativePath;
    this.dirtyEntries = input.dirtyEntries;
  }
}

export function inspectCommonContextGitState(commonContextRoot: string): CommonContextGitState {
  const resolvedCommonRoot = path.resolve(commonContextRoot);
  const commonRoot = fs.existsSync(resolvedCommonRoot)
    ? fs.realpathSync.native(resolvedCommonRoot)
    : resolvedCommonRoot;
  const rootResult = spawnSync("git", ["-C", commonRoot, "rev-parse", "--show-toplevel"], {
    encoding: "utf8",
  });
  if (rootResult.status !== 0) {
    return { checked: false, dirtyEntries: [] };
  }
  const rawGitRoot = rootResult.stdout.trim();
  if (!rawGitRoot) {
    return { checked: false, dirtyEntries: [] };
  }
  const gitRoot = fs.existsSync(rawGitRoot) ? fs.realpathSync.native(rawGitRoot) : path.resolve(rawGitRoot);
  const relativePath = path.relative(gitRoot, commonRoot).replace(/\\/g, "/") || ".";
  const statusResult = spawnSync(
    "git",
    ["-C", gitRoot, "status", "--porcelain=v1", "--untracked-files=all", "--", relativePath],
    { encoding: "utf8" },
  );
  if (statusResult.status !== 0) {
    throw new Error(`failed to inspect common Context Git state: ${statusResult.stderr.trim() || "git status failed"}`);
  }
  const dirtyEntries = statusResult.stdout
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);
  return { checked: true, gitRoot, relativePath, dirtyEntries };
}

export function allowDirtyCommonContext(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NEXUS_ALLOW_DIRTY_COMMON_CONTEXT === "1";
}

export function assertCommonContextGitClean(commonContextRoot: string): CommonContextGitState {
  const state = inspectCommonContextGitState(commonContextRoot);
  if (
    !allowDirtyCommonContext() &&
    state.checked &&
    state.gitRoot &&
    state.relativePath &&
    state.dirtyEntries.length > 0
  ) {
    throw new DirtyCommonContextError({
      gitRoot: state.gitRoot,
      relativePath: state.relativePath,
      dirtyEntries: state.dirtyEntries,
    });
  }
  return state;
}
