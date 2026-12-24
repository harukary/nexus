import type {Env} from "../config/env.js";
import type {BackendKind,BackendCapabilities} from "../backends/port.js";
import type {CodexControlClient} from "../backends/appserver/client.js";
import type {SharedContextSync} from "./shared-context-sync.js";
import type {ProjectContextSync} from "./project-context-sync.js";
import {listSharedMcp,readSharedMcpRegistry,sharedMcpRevision,MCP_BACKENDS} from "./shared-mcp.js";
import {readNativeMcpInventory} from "./native-mcp.js";
import {loadNexusConfig} from "../config/product-config.js";

export type SharedContextRuntimeState = {
  status: "catalog_reloaded" | "future_sessions" | "failed";
  detail: string;
};

/** Owns Context publication and runtime catalog refresh independently of HTTP. */
export function createContextPublication(deps:{
  env:Env;repoRoot:string;resolvedCodexHome:string;antigravityHome:string;
  sharedContextSync:SharedContextSync;projectContextSync:ProjectContextSync;
  codexControlClient:CodexControlClient;
  readClaudeRuntimeSkills?: (input:{cwd:string;forceReload:boolean})=>Promise<Array<{name:string;description:string}>>;
  resolveBackendKind:()=>BackendKind;
  isCapabilitySupported:(capability:keyof BackendCapabilities,input:{backend:BackendKind})=>boolean;
  logSystemEvent:(eventType:string,action:string,payload:Record<string,unknown>)=>void;
}){
  const {sharedContextSync,projectContextSync,logSystemEvent,resolveBackendKind,isCapabilitySupported,resolvedCodexHome,antigravityHome,readClaudeRuntimeSkills:listClaudeRuntimeSkills}=deps;
  const runSharedContextSync = (input: { trigger: string; cwd?: string; skillName?: string; promptName?: string }) => {
    const syncResult = sharedContextSync.sync();
    const projectSyncResult = input.cwd ? projectContextSync.syncForCwd(input.cwd) : null;
    logSystemEvent(
      "shared_context.synced",
      "shared_context_synced",
      { runtimeRoot: syncResult.runtimeRoot, commonSourceRoot: syncResult.commonSourceRoot, userSourceRoot: syncResult.userSourceRoot, composition: syncResult.composition, removedLegacySurfaces: syncResult.removedLegacySurfaces, trigger: input.trigger, cwd: input.cwd ?? null, skillName: input.skillName ?? null, promptName: input.promptName ?? null, codex: syncResult.codex, opencode: syncResult.opencode, antigravity: syncResult.antigravity, project: projectSyncResult }
    );
    return syncResult;
  };
  const logSharedContextSyncFailed = (input: { trigger: string; error: unknown; cwd?: string; skillName?: string; promptName?: string }) => {
    logSystemEvent(
      "shared_context.sync_failed",
      "shared_context_sync_failed",
      { trigger: input.trigger, cwd: input.cwd ?? null, skillName: input.skillName ?? null, promptName: input.promptName ?? null, message: input.error instanceof Error ? input.error.message : "unknown error" }
    );
  };
  const reloadContext = async () => {
    const syncResult = runSharedContextSync({ trigger: "config_update", cwd: deps.repoRoot });
    const backend = resolveBackendKind();
    let skillsReloaded = false;
    if (backend === "claude" && listClaudeRuntimeSkills) {
      await listClaudeRuntimeSkills({ cwd: deps.repoRoot, forceReload: true });
      skillsReloaded = true;
    } else if (isCapabilitySupported("remoteSkills", { backend })) {
      await deps.codexControlClient.listSkills({ cwd: deps.repoRoot, forceReload: true });
      skillsReloaded = true;
    }
    return { syncResult, backend, skillsReloaded };
  };
  const reloadSkillCatalogs = async (backends:BackendKind[]) => {
    const states: Partial<Record<BackendKind, SharedContextRuntimeState>> = {};
    for (const backend of backends) {
      if (backend === "codex" && isCapabilitySupported("remoteSkills", { backend })) {
        try {
          await deps.codexControlClient.listSkills({ cwd: deps.repoRoot, forceReload: true });
          states[backend] = { status: "catalog_reloaded", detail: "The Skill catalog was reloaded; running turns are unchanged." };
        } catch {
          states[backend] = { status: "failed", detail: "Published, but the runtime catalog reload could not be confirmed." };
        }
      } else if (backend === "claude" && listClaudeRuntimeSkills) {
        try {
          await listClaudeRuntimeSkills({ cwd: deps.repoRoot, forceReload: true });
          states[backend] = { status: "catalog_reloaded", detail: "A fresh CLI catalog confirmed the published Skills." };
        } catch {
          states[backend] = { status: "failed", detail: "Published, but a fresh CLI catalog could not be confirmed." };
        }
      } else {
        states[backend] = { status: "future_sessions", detail: "Published for new sessions; active sessions may retain cached context." };
      }
    }
    return states;
  };
  const reloadMcpCatalogs = async (backends:BackendKind[]) => {
    const states: Partial<Record<BackendKind, SharedContextRuntimeState>> = {};
    for (const backend of backends) {
      if (backend === "codex") {
        try {
          await deps.codexControlClient.reloadMcpServers();
          states[backend] = { status: "catalog_reloaded", detail: "The registered MCP catalog was reloaded." };
        } catch {
          states[backend] = { status: "failed", detail: "Published, but the MCP catalog reload could not be confirmed." };
        }
      } else {
        states[backend] = { status: "future_sessions", detail: "Published for new sessions; active sessions may retain existing MCP connections." };
      }
    }
    return states;
  };
  const listMcpServers = async (_check = false) => {
    const config = loadNexusConfig({ nexusHome: deps.env.NEXUS_HOME }).config;
    const registry=readSharedMcpRegistry(sharedContextSync.userSourceRoot);
    const servers = listSharedMcp({
      registry,nexusHome:deps.env.NEXUS_HOME,
      userRoot: sharedContextSync.userSourceRoot,
      homes: { codex: resolvedCodexHome, claude: deps.env.CLAUDE_HOME, opencode: deps.env.OPENCODE_HOME },
      antigravityHome, antigravityEnabled: config?.backends.antigravity.enabled === true,
    });
    const native=readNativeMcpInventory({userRoot:sharedContextSync.userSourceRoot,homes:{codex:resolvedCodexHome,claude:deps.env.CLAUDE_HOME,opencode:deps.env.OPENCODE_HOME},antigravityHome,configuredBackends:MCP_BACKENDS.filter(backend=>config?.backends[backend].enabled??true)},registry);
    return { connections: servers, backendMcpEnabled: registry.backendMcpEnabled, revision:sharedMcpRevision(registry), native, statusScope: "configuration_only" };
  };
  return {runSharedContextSync,logSharedContextSyncFailed,reloadContext,reloadSkillCatalogs,reloadMcpCatalogs,listMcpServers};
}
