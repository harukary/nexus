import fs from "node:fs";
import path from "node:path";

import type { Env } from "../config/env.js";
import type { SqliteStore } from "../storage/sqlite.js";
import { EventBus } from "../core/event-bus.js";
import { ProjectContextSync } from "./project-context-sync.js";
import { SharedContextSync, resolveNexusContextHome } from "./shared-context-sync.js";
import { DirtyCommonContextError } from "./common-context-git.js";
import { resolveAntigravityHome } from "../config/paths.js";

export function syncSharedContextOnStartup(input: {
  env: Env;
  store: SqliteStore;
  eventBus: EventBus;
  repoRoot: string;
}): void {
  const sharedContextSync = new SharedContextSync({
    commonContextRoot: path.join(input.repoRoot, "global"),
    nexusContextHome: input.env.NEXUS_CONTEXT_HOME || resolveNexusContextHome(),
    configHome: input.env.NEXUS_HOME,
    antigravityHome: resolveAntigravityHome(input.env.NEXUS_HOME),
    codexHome: input.env.CODEX_HOME,
    opencodeConfigHome: input.env.OPENCODE_HOME,
    claudeHome: input.env.CLAUDE_HOME,
    enforceCleanCommon: true
  });
  const projectContextSync = new ProjectContextSync();

  try {
    const result = sharedContextSync.sync();
    const project = projectContextSync.syncForCwd(input.repoRoot);
    input.store.addEventLog({
      workspaceId: "default",
      source: "system",
      eventType: "shared_context.synced",
      payloadJson: JSON.stringify({
        commonSourceRoot: result.commonSourceRoot,
        userSourceRoot: result.userSourceRoot,
        runtimeRoot: result.runtimeRoot,
        removedLegacySurfaces: result.removedLegacySurfaces,
        composition: result.composition,
        trigger: "startup",
        codex: result.codex,
        opencode: result.opencode,
        claude: result.claude,
        antigravity: result.antigravity,
        project
      })
    });
    input.eventBus.publish({ type: "logs_changed", payload: { source: "system", action: "shared_context_synced" } });
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown error";
    if (
      error instanceof DirtyCommonContextError &&
      fs.existsSync(sharedContextSync.codexAgentsPath) &&
      fs.existsSync(sharedContextSync.codexSkillsDir)
    ) {
      input.store.addEventLog({
        workspaceId: "default",
        source: "system",
        eventType: "shared_context.sync_skipped_dirty_common",
        payloadJson: JSON.stringify({
          trigger: "startup",
          message,
          dirtyEntries: error.dirtyEntries,
          generatedSurfaceRetained: true
        })
      });
      input.eventBus.publish({
        type: "logs_changed",
        payload: { source: "system", action: "shared_context_sync_skipped_dirty_common" }
      });
      return;
    }
    input.store.addEventLog({
      workspaceId: "default",
      source: "system",
      eventType: "shared_context.sync_failed",
      payloadJson: JSON.stringify({
        trigger: "startup",
        message
      })
    });
    input.eventBus.publish({ type: "logs_changed", payload: { source: "system", action: "shared_context_sync_failed" } });
    throw new Error(`startup shared context sync failed: ${message}`);
  }
}
