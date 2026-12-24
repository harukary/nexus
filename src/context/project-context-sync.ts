import path from "node:path";

import { findRepoRoot } from "../codex/path-utils.js";
import { assertSyncPathWithinRoot, syncTree } from "./sync-tree.js";

const PROJECT_COMMANDS_MANIFEST_FILENAME = ".nexus-project-commands-manifest";

export type ProjectContextSyncResult = {
  repoRoot: string;
  codex: {
    promptsFilesSynced: number;
    promptsFilesDeleted: number;
  };
  opencode: {
    commandsFilesSynced: number;
    commandsFilesDeleted: number;
  };
};

export class ProjectContextSync {
  syncForCwd(cwd: string): ProjectContextSyncResult | null {
    const repoRoot = findRepoRoot(cwd);
    if (!repoRoot) {
      return null;
    }

    const agentsCommandsDir = path.join(repoRoot, ".agents", "commands");
    const opencodeRoot = path.join(repoRoot, ".opencode");
    const codexRoot = path.join(repoRoot, ".codex");
    // Reject linked parent directories before either publication surface is used.
    for (const candidate of [agentsCommandsDir, opencodeRoot, codexRoot]) {
      assertSyncPathWithinRoot(repoRoot, candidate);
    }
    const codexPrompts = syncTree({
      sourceDir: agentsCommandsDir,
      targetDir: path.join(codexRoot, "prompts"),
      manifestPath: path.join(codexRoot, PROJECT_COMMANDS_MANIFEST_FILENAME),
      pruneUntrackedTargetFiles: true
    });
    const opencodeCommands = syncTree({
      sourceDir: agentsCommandsDir,
      targetDir: path.join(opencodeRoot, "commands"),
      manifestPath: path.join(opencodeRoot, PROJECT_COMMANDS_MANIFEST_FILENAME),
      pruneUntrackedTargetFiles: true
    });

    return {
      repoRoot,
      codex: {
        promptsFilesSynced: codexPrompts.synced,
        promptsFilesDeleted: codexPrompts.deleted
      },
      opencode: {
        commandsFilesSynced: opencodeCommands.synced,
        commandsFilesDeleted: opencodeCommands.deleted
      }
    };
  }
}
