import { BACKEND_KINDS } from "../../../backends/contract.js";
import type { FastifyInstance } from "fastify";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { APP_WORKSPACE_ID as WORKSPACE_ID } from "../../../config/workspace.js";

import type { CodexControlClient } from "../../../backends/appserver/client.js";
import type { BackendCapabilities, BackendKind } from "../../../backends/port.js";
import type { EventBus } from "../../../core/event-bus.js";
import type { CronRuntime } from "../../../runtime/cron-runtime.js";
import type { SqliteStore } from "../../../storage/sqlite.js";
import type { PromptsStore } from "../../../codex/prompts-store.js";
import { annotateSkillSourceOrigins, loadContextOriginManifest, resolveSkillSourceOrigin } from "../../../context/context-origin-manifest.js";
import { listPublishedBackendSkills } from "../backend-skill-catalog.js";

const AGENT_DOC_CANDIDATE_NAMES = ["AGENTS.override.md", "AGENTS.md"] as const;

const sharedContextReloadSchema = z.object({
  cwd: z.string().min(1).optional(),
  backend: z.enum(BACKEND_KINDS).optional()
});
const contextAgentsQuerySchema = z.object({
  cwd: z.string().min(1).optional()
});
const contextSnapshotQuerySchema = z.object({
  cwd: z.string().min(1).optional(),
  conversationId: z.string().min(1).optional(),
  forceReload: z
    .union([z.literal("true"), z.literal("false"), z.boolean()])
    .optional()
    .transform((value) => value === true || value === "true"),
  includeContent: z
    .union([z.literal("true"), z.literal("false"), z.boolean()])
    .optional()
    .transform((value) => value === true || value === "true")
});

import {ContextCwdPolicyError} from "../../../context/scope.js";

function safeStat(filePath: string): { exists: boolean; sizeBytes: number | null; mtimeMs: number | null } {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      return { exists: false, sizeBytes: null, mtimeMs: null };
    }
    return { exists: true, sizeBytes: stat.size, mtimeMs: stat.mtimeMs };
  } catch {
    return { exists: false, sizeBytes: null, mtimeMs: null };
  }
}

function isPathWithin(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function buildAgentFileCandidatesForDir(dirPath: string): Array<{
  name: "AGENTS.override.md" | "AGENTS.md";
  path: string;
  exists: boolean;
  sizeBytes: number | null;
  mtimeMs: number | null;
}> {
  return AGENT_DOC_CANDIDATE_NAMES.map((name) => {
    const filePath = path.join(dirPath, name);
    const stat = safeStat(filePath);
    return {
      name,
      path: filePath,
      exists: stat.exists,
      sizeBytes: stat.sizeBytes,
      mtimeMs: stat.mtimeMs
    };
  });
}

function buildAgentHierarchyDirs(root: string, target: string): string[] {
  const normalizedRoot = path.resolve(root);
  const normalizedTarget = path.resolve(target);
  if (!isPathWithin(normalizedRoot, normalizedTarget)) {
    return [];
  }
  const rel = path.relative(normalizedRoot, normalizedTarget);
  if (!rel || rel === ".") {
    return [normalizedRoot];
  }
  const segments = rel.split(path.sep).filter((segment) => segment.length > 0);
  const dirs: string[] = [normalizedRoot];
  let current = normalizedRoot;
  for (const segment of segments) {
    current = path.join(current, segment);
    dirs.push(current);
  }
  return dirs;
}

function buildAgentsView(input: { codexHome: string; repoRoot: string; cwd: string }): {
  cwd: string;
  codexHome: string;
  repoRoot: string;
  user: {
    path: string;
    exists: boolean;
    sizeBytes: number | null;
    mtimeMs: number | null;
  };
  repoHierarchy: Array<{
    dirPath: string;
    candidates: Array<{
      name: "AGENTS.override.md" | "AGENTS.md";
      path: string;
      exists: boolean;
      sizeBytes: number | null;
      mtimeMs: number | null;
    }>;
    activePath: string | null;
  }>;
} {
  const codexHome = path.resolve(input.codexHome);
  const repoRoot = path.resolve(input.repoRoot);
  const cwd = path.resolve(input.cwd);
  const codexHomeAgentsPath = path.join(codexHome, "AGENTS.md");
  const codexHomeAgents = safeStat(codexHomeAgentsPath);
  const repoHierarchyDirs = buildAgentHierarchyDirs(repoRoot, cwd);
  const repoHierarchy = repoHierarchyDirs.map((dirPath) => {
    const candidates = buildAgentFileCandidatesForDir(dirPath);
    const active = candidates.find((candidate) => candidate.exists) ?? null;
    return {
      dirPath,
      candidates,
      activePath: active?.path ?? null
    };
  });

  return {
    cwd,
    codexHome,
    repoRoot,
    user: {
      path: codexHomeAgentsPath,
      exists: codexHomeAgents.exists,
      sizeBytes: codexHomeAgents.sizeBytes,
      mtimeMs: codexHomeAgents.mtimeMs
    },
    repoHierarchy
  };
}

function readFilePreview(filePath: string, includeContent: boolean, maxChars = 4000): {
  hasContent: boolean;
  content?: string;
  contentPreview?: string;
  contentLength?: number;
  sha256?: string;
} {
  if (!includeContent) {
    return { hasContent: false };
  }
  const raw = fs.readFileSync(filePath, "utf8");
  const content = raw.length > maxChars ? `${raw.slice(0, maxChars)}\n...<truncated>` : raw;
  return {
    hasContent: true,
    content,
    contentLength: raw.length,
    sha256: createHash("sha256").update(raw).digest("hex")
  };
}

export function registerContextRoutes(
  secured: FastifyInstance,
  deps: {
    store: SqliteStore;
    eventBus: EventBus;
    codexHome: string;
    repoRoot: string;
    promptsStore: PromptsStore;
    codexControlClient: CodexControlClient;
    developerInstructions: string;
    cronRuntime?: CronRuntime;
    resolveAgentsCwd: (input: { requestedCwd?: string }) => string;
    resolveSnapshotCwd: (input: { requestedCwd?: string; conversationId?: string }) => string;
    resolveReloadCwd: (input: { requestedCwd?: string }) => string;
    getCwdPolicy: () => "restricted" | "unrestricted";
    getPreferredBackendSessionForConversation: (conversationId: string) => { threadId: string } | null;
    runSharedContextSync: (input: { trigger: string; cwd?: string; skillName?: string }) => unknown;
    logSharedContextSyncFailed: (input: { trigger: string; error: unknown; cwd?: string; skillName?: string }) => void;
    resolveBackendKind: () => BackendKind;
    backendHomes: Record<BackendKind, string>;
    readClaudeRuntimeSkills?: (input: { cwd: string; forceReload: boolean }) => Promise<Array<{ name: string; description: string }>>;
    listConfiguredBackends?: () => BackendKind[];
    isCapabilitySupported: (capability: keyof BackendCapabilities, input?: { backend?: BackendKind }) => boolean;
  }
): void {
  secured.get("/api/skills", async (request, reply) => {
    const query = z.object({ cwd: z.string().min(1).optional(), backend: z.enum(BACKEND_KINDS).optional(),
      forceReload: z.enum(["true", "false"]).optional() }).parse(request.query);
    const backend = query.backend ?? deps.resolveBackendKind();
    if (deps.listConfiguredBackends && !deps.listConfiguredBackends().includes(backend)) {
      return reply.code(400).send({ error: "backend_not_configured", backend });
    }
    let cwd: string;
    try {
      cwd = deps.resolveReloadCwd({ ...(query.cwd ? { requestedCwd: query.cwd } : {}) });
    } catch (error) {
      if (error instanceof ContextCwdPolicyError) return reply.code(403).send({ error: "context_cwd_not_allowed" });
      throw error;
    }
    let publish: unknown = null;
    if (query.forceReload === "true") {
      try { publish = deps.runSharedContextSync({ trigger: "skills_reload", cwd }); }
      catch (error) {
        deps.logSharedContextSyncFailed({ trigger: "skills_reload", cwd, error });
        return reply.code(503).send({ error: "shared_context_sync_failed" });
      }
    }
    if (backend === "codex" && deps.isCapabilitySupported("remoteSkills", { backend })) {
      const entries = await deps.codexControlClient.listSkills({ cwd, forceReload: query.forceReload === "true" });
      const data = entries.map((entry) => ({ ...entry,
        skills: annotateSkillSourceOrigins(entry.skills, { backendHome: deps.codexHome, repoRoot: deps.repoRoot })
      }));
      return { data, publish, backend, runtimeReloaded: query.forceReload === "true", runtimeConfirmed: true, status: "runtime_confirmed" };
    }
    const skills = await listPublishedBackendSkills({ backend, home: deps.backendHomes[backend], cwd, ...(backend === "antigravity" ? { originHome: deps.codexHome } : {}) });
    if (backend === "claude" && deps.readClaudeRuntimeSkills) {
      try {
        const available = await deps.readClaudeRuntimeSkills({ cwd, forceReload: query.forceReload === "true" });
        const names = new Set(available.map((entry) => entry.name));
        return { data: [{ cwd, skills: skills.filter((skill) => names.has(skill.name)), errors: [] }], publish, backend,
          runtimeReloaded: query.forceReload === "true", runtimeConfirmed: true, status: "runtime_confirmed",
          runtimeScope: "fresh_cli_process" };
      } catch {
        return { data: [{ cwd, skills, errors: [] }], publish, backend, runtimeReloaded: false, runtimeConfirmed: false,
          status: "unverified", reason: "claude_runtime_skill_probe_failed" };
      }
    }
    return { data: [{ cwd, skills, errors: [] }], publish, backend, runtimeReloaded: false, runtimeConfirmed: false,
      status: "unverified", reason: "backend_runtime_skill_read_not_supported" };
  });

  secured.get("/api/context/agents", async (request, reply) => {
    const q = contextAgentsQuerySchema.parse(request.query);
    let cwd: string;
    try {
      cwd = deps.resolveAgentsCwd({
        ...(q.cwd !== undefined ? { requestedCwd: q.cwd } : {})
      });
    } catch (error) {
      if (error instanceof ContextCwdPolicyError) {
        return reply.code(403).send({ error: "codex_cwd_not_allowed" });
      }
      throw error;
    }

    return buildAgentsView({
      codexHome: deps.codexHome,
      repoRoot: deps.repoRoot,
      cwd
    });
  });

  secured.get("/api/context/snapshot", async (request, reply) => {
    const q = contextSnapshotQuerySchema.parse(request.query);
    let cwd: string;
    try {
      cwd = deps.resolveSnapshotCwd({
        ...(q.cwd !== undefined ? { requestedCwd: q.cwd } : {}),
        ...(q.conversationId !== undefined ? { conversationId: q.conversationId } : {})
      });
    } catch (error) {
      if (error instanceof ContextCwdPolicyError) {
        return reply.code(403).send({ error: "codex_cwd_not_allowed" });
      }
      throw error;
    }

    const includeContent = q.includeContent === true;
    const errors: Array<{
      layer: string;
      code: string;
      message: string;
    }> = [];

    const settings = deps.store.getSettings();
    const automationSettings = deps.store.getAutomationSettings();
    const heartbeatSettings = deps.store.getHeartbeatSettings();

    let conversationBinding:
      | {
          conversationId: string;
          threadId: string | null;

        }
      | null = null;
    if (q.conversationId) {
      const mapped = deps.getPreferredBackendSessionForConversation(q.conversationId);
      conversationBinding = {
        conversationId: q.conversationId,
        threadId: mapped?.threadId ?? null,

      };
    }

    let codexSkills: Awaited<ReturnType<CodexControlClient["listSkills"]>> | null = null;
    try {
      const listedSkills = await deps.codexControlClient.listSkills({
        cwd,
        ...(q.forceReload ? { forceReload: true } : {})
      });
      const originManifest = loadContextOriginManifest(deps.codexHome);
      codexSkills = listedSkills.map((entry) => ({
        ...entry,
        skills: entry.skills.map((skill) => ({
          ...skill,
          origin: skill.origin ?? resolveSkillSourceOrigin({
            skillPath: skill.path,
            codexHome: deps.codexHome,
            repoRoot: deps.repoRoot,
            manifest: originManifest,
          }),
        })),
      }));
    } catch (error) {
      errors.push({
        layer: "skills",
        code: "CODEX_SKILLS_UNAVAILABLE",
        message: error instanceof Error ? error.message : "unknown error"
      });
    }

    const skillConflicts: Array<{
      cwd: string;
      name: string;
      scopes: string[];
      origins: string[];
    }> = [];
    if (codexSkills) {
      for (const entry of codexSkills) {
        const byName = new Map<string, Set<string>>();
        for (const skill of entry.skills) {
          const set = byName.get(skill.name) ?? new Set<string>();
          set.add(String(skill.scope));
          byName.set(skill.name, set);
        }
        for (const [name, scopes] of byName.entries()) {
          if (scopes.size > 1 || entry.skills.filter((skill) => skill.name === name).length > 1) {
            skillConflicts.push({
              cwd: entry.cwd,
              name,
              scopes: [...scopes].sort(),
              origins: [...new Set(entry.skills.filter((skill) => skill.name === name).map((skill) => String(skill.origin ?? "unmanaged")))].sort()
            });
          }
        }
      }
    }

    const prompts = deps.promptsStore.list(cwd);
    const promptContents = prompts.map((entry) => {
      try {
        return {
          name: entry.name,
          scope: entry.scope,
          path: entry.path,
          ...readFilePreview(entry.path, includeContent)
        };
      } catch (error) {
        errors.push({
          layer: "prompts",
          code: "PROMPT_FILE_READ_FAILED",
          message: error instanceof Error ? `${entry.path}: ${error.message}` : `${entry.path}: unknown error`
        });
        return {
          name: entry.name,
          scope: entry.scope,
          path: entry.path,
          hasContent: false
        };
      }
    });

    let codexConfig: Awaited<ReturnType<CodexControlClient["readConfig"]>> | null = null;
    try {
      codexConfig = await deps.codexControlClient.readConfig({
        cwd,
        includeLayers: true
      });
    } catch (error) {
      errors.push({
        layer: "codex_config",
        code: "CODEX_CONFIG_UNAVAILABLE",
        message: error instanceof Error ? error.message : "unknown error"
      });
    }

    const agents = buildAgentsView({
      codexHome: deps.codexHome,
      repoRoot: deps.repoRoot,
      cwd
    });
    const activeAgentPaths = [
      ...(agents.user.exists ? [agents.user.path] : []),
      ...agents.repoHierarchy
        .map((entry) => entry.activePath)
        .filter((value): value is string => Boolean(value))
    ];
    const agentsContent = activeAgentPaths.map((filePath) => {
      try {
        return {
          path: filePath,
          ...readFilePreview(filePath, includeContent)
        };
      } catch (error) {
        errors.push({
          layer: "agents",
          code: "AGENT_FILE_READ_FAILED",
          message: error instanceof Error ? `${filePath}: ${error.message}` : `${filePath}: unknown error`
        });
        return {
          path: filePath,
          hasContent: false
        };
      }
    });

    const skillFileContents =
      codexSkills?.flatMap((entry) =>
        entry.skills.map((skill) => {
          try {
            return {
              cwd: entry.cwd,
              name: skill.name,
              scope: skill.scope,
              path: skill.path,
              enabled: skill.enabled,
              ...readFilePreview(skill.path, includeContent)
            };
          } catch (error) {
            errors.push({
              layer: "skills",
              code: "SKILL_FILE_READ_FAILED",
              message: error instanceof Error ? `${skill.path}: ${error.message}` : `${skill.path}: unknown error`
            });
            return {
              cwd: entry.cwd,
              name: skill.name,
              scope: skill.scope,
              path: skill.path,
              enabled: skill.enabled,
              hasContent: false
            };
          }
        })
      ) ?? [];

    const developerInstructionsMeta = {
      source: "APP_SERVER_DEVELOPER_INSTRUCTIONS",
      length: deps.developerInstructions.length,
      sha256: createHash("sha256").update(deps.developerInstructions).digest("hex"),
      ...(includeContent ? { content: deps.developerInstructions } : {})
    };

    const cronStatus = deps.cronRuntime ? deps.cronRuntime.status() : { enabled: false, running: false, jobs: { total: 0, enabled: 0 } };
    const cronJobs = deps.cronRuntime ? deps.cronRuntime.listJobs({ includeDisabled: true, limit: 200 }) : [];

    const status = errors.length === 0 ? "ok" : "degraded";
    deps.store.addEventLog({
      workspaceId: WORKSPACE_ID,
      source: "ui",
      eventType: "context.snapshot_read",
      payloadJson: JSON.stringify({
        cwd,
        includeContent,
        forceReloadSkills: q.forceReload === true,
        conversationId: q.conversationId ?? null,
        status,
        errorCount: errors.length
      })
    });
    deps.eventBus.publish({ type: "logs_changed", payload: { source: "ui", action: "context_snapshot_read" } });
    return {
      status,
      meta: {
        capturedAt: new Date().toISOString(),
        cwd,
        workspaceId: WORKSPACE_ID,
        includeContent,
        forceReloadSkills: q.forceReload === true,
        ...(q.conversationId ? { conversationId: q.conversationId } : {}),
        cwdPolicy: settings.cwdPolicy
      },
      layers: {
        developerInstructions: developerInstructionsMeta,
        agents: {
          ...agents,
          activeContents: agentsContent
        },
        skills: {
          data: codexSkills,
          conflicts: skillConflicts,
          fileContents: skillFileContents
        },
        prompts: {
          data: prompts,
          fileContents: promptContents
        },
        runtimeSettings: settings,
        automationSettings,
        heartbeatSettings,


        conversationBinding,
        cron: {
          status: cronStatus,
          jobs: cronJobs
        },
        codexConfig
      },
      errors,
      diffHints: [
        ...new Set(
          errors.map((item) => {
            if (item.layer === "skills") {
              return "skills_reload_or_recover_needed";
            }
            if (item.layer === "codex_config") {
              return "codex_config_readback_failed";
            }
            if (item.layer === "agents") {
              return "agents_file_read_failed";
            }
            return "context_layer_error_detected";
          })
        )
      ]
    };
  });

  secured.post("/api/context/reload", async (request, reply) => {
    const parsed = sharedContextReloadSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues });
    }

    const body = parsed.data;
    const backend = body.backend ?? deps.resolveBackendKind();
    if (deps.listConfiguredBackends && !deps.listConfiguredBackends().includes(backend)) {
      return reply.code(400).send({ error: "backend_not_configured", backend });
    }
    let cwd: string;
    try {
      cwd = deps.resolveReloadCwd({
        ...(body.cwd !== undefined ? { requestedCwd: body.cwd } : {})
      });
    } catch (error) {
      if (error instanceof ContextCwdPolicyError) {
        return reply.code(403).send({ error: "codex_cwd_not_allowed" });
      }
      throw error;
    }

    let syncResult;
    try {
      syncResult = deps.runSharedContextSync({ trigger: "api_context_reload", cwd });
    } catch (error) {
      deps.logSharedContextSyncFailed({ trigger: "api_context_reload", cwd, error });
      return reply.code(503).send({ error: "shared_context_sync_failed" });
    }

    const skillsReloadSupported = backend === "claude" ? Boolean(deps.readClaudeRuntimeSkills)
      : deps.isCapabilitySupported("remoteSkills", { backend });
    let skillsReloaded = false;
    let skillsReloadReason: string | null = null;

    if (skillsReloadSupported) {
      try {
        if (backend === "claude") await deps.readClaudeRuntimeSkills?.({ cwd, forceReload: true });
        else await deps.codexControlClient.listSkills({ cwd, forceReload: true });
        skillsReloaded = true;
      } catch (error) {
        deps.store.addEventLog({
          workspaceId: WORKSPACE_ID,
          source: "system",
          eventType: "shared_context.runtime_reload_failed",
          payloadJson: JSON.stringify({
            trigger: "api_context_reload",
            backend,
            cwd,
            capability: "remoteSkills",
            message: error instanceof Error ? error.message : "unknown error"
          })
        });
        deps.eventBus.publish({ type: "logs_changed", payload: { source: "system", action: "shared_context_runtime_reload_failed" } });
        return reply.code(503).send({ error: "shared_context_runtime_reload_failed" });
      }
    } else {
      skillsReloadReason = "backend_remote_skills_not_supported";
    }

    deps.store.addEventLog({
      workspaceId: WORKSPACE_ID,
      source: "system",
      eventType: "shared_context.reloaded",
      payloadJson: JSON.stringify({
        trigger: "api_context_reload",
        backend,
        cwd,
        skillsReloadSupported,
        skillsReloaded,
        skillsReloadReason,
        instructionsReloadedForFutureSessions: true
      })
    });
    deps.eventBus.publish({ type: "logs_changed", payload: { source: "system", action: "shared_context_reloaded" } });

    return {
      data: {
        sync: syncResult,
        runtime: {
          backend,
          skillsReloadSupported,
          skillsReloaded,
          skillsReloadReason,
          status: skillsReloaded ? "runtime_confirmed" : "unverified",
          instructionsStatus: "published_for_future_sessions",
          instructionsReloadedForFutureSessions: true
        }
      }
    };
  });
}
