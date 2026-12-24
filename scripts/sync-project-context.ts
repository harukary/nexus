#!/usr/bin/env -S pnpm exec tsx

import { ProjectContextSync } from "../src/context/project-context-sync.js";
import { resolveTargetCwdFromArgs } from "./context-sync-cli.js";

let targetCwd: string;
try {
  targetCwd = resolveTargetCwdFromArgs(process.argv.slice(2));
} catch (error) {
  console.error(`NG  ${(error as Error).message}`);
  process.exit(1);
}

const sync = new ProjectContextSync();
const result = sync.syncForCwd(targetCwd);

if (!result) {
  console.error(`NG  no git repo root found for ${targetCwd}`);
  process.exitCode = 1;
} else {
  console.log(`OK  repoRoot ${result.repoRoot}`);
  console.log(`OK  .codex prompts synced=${result.codex.promptsFilesSynced} deleted=${result.codex.promptsFilesDeleted}`);
  console.log(
    `OK  .opencode commands synced=${result.opencode.commandsFilesSynced} deleted=${result.opencode.commandsFilesDeleted}`
  );
}
