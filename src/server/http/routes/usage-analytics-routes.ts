import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { BACKEND_KINDS } from "../../../backends/contract.js";
import { listRepositorySkills } from "../../../context/skill-files.js";
import { buildRegisteredProjectRoots } from "../../../projects/workspace-reader.js";
import type { PricingCatalogSync } from "../../../runtime/pricing-catalog-sync.js";
import type { SqliteStore } from "../../../storage/sqlite.js";
import { buildSkillUsageAnalytics, type SkillCatalog } from "../../../context/skill-usage-analytics.js";
import type {
  ThreadUsageAnalyticsQuery,
  UsageAnalyticsQuery
} from "../../../storage/usage-analytics-repository.js";

const isoTimestampSchema = z
  .string()
  .min(1)
  .refine((value) => Number.isFinite(Date.parse(value)), { message: "invalid_iso_timestamp" });

const usageAnalyticsQuerySchema = z.object({
  workspaceId: z.string().min(1).optional(),
  range: z.enum(["24h", "7d", "30d", "all"]).optional(),
  from: isoTimestampSchema.optional(),
  to: isoTimestampSchema.optional(),
  backend: z.enum(BACKEND_KINDS).optional(),
  projectId: z.string().min(1).optional(),
  botId: z.string().min(1).optional(),
  origin: z.string().min(1).optional()
});

const dashboardQuerySchema = usageAnalyticsQuerySchema.pick({ range: true, workspaceId: true }).extend({
  view: z.literal("dashboard"),
  kind: z.enum(["bot", "project", "thread", "model", "quota"]).optional(),
  id: z.string().min(1).max(512).optional(),
  tzOffsetMinutes: z.coerce.number().int().min(-840).max(840).optional()
}).strict().refine(q => Boolean(q.kind) === Boolean(q.id));

const threadUsageAnalyticsQuerySchema = usageAnalyticsQuerySchema.extend({
  sort: z.enum(["cost", "weighted", "cache_write", "cache_read", "context_load", "turns", "recent"]).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional()
});

const skillUsageQuerySchema = z.object({
  projectId: z.string().min(1).optional(),
  workspaceId: z.string().min(1).optional(),
  range: z.enum(["24h", "7d", "30d", "all"]).optional(),
  from: isoTimestampSchema.optional(),
  to: isoTimestampSchema.optional(),
  backend: z.enum(BACKEND_KINDS).optional(),
  scope: z.enum(["common", "user", "repository", "unlisted"]).optional(),
  mode: z.enum(["auto", "manual", "disabled"]).optional(),
  unusedOnly: z.enum(["true", "false"]).optional()
});

const RANGE_MS = { "24h": 86_400_000, "7d": 7 * 86_400_000, "30d": 30 * 86_400_000 } as const;

const threadDetailParamsSchema = z.object({
  conversationId: z.string().min(1)
});

function toAnalyticsQuery(parsed: z.infer<typeof usageAnalyticsQuerySchema>): UsageAnalyticsQuery {
  return {
    ...(parsed.workspaceId ? { workspaceId: parsed.workspaceId } : {}),
    ...(parsed.range ? { range: parsed.range } : {}),
    ...(parsed.from ? { from: parsed.from } : {}),
    ...(parsed.to ? { to: parsed.to } : {}),
    ...(parsed.backend ? { backend: parsed.backend } : {}),
    ...(parsed.projectId ? { projectId: parsed.projectId } : {}),
    ...(parsed.botId ? { botId: parsed.botId } : {}),
    ...(parsed.origin ? { origin: parsed.origin } : {})
  };
}

function toThreadAnalyticsQuery(
  parsed: z.infer<typeof threadUsageAnalyticsQuerySchema>
): ThreadUsageAnalyticsQuery {
  return {
    ...toAnalyticsQuery(parsed),
    ...(parsed.sort ? { sort: parsed.sort } : {}),
    ...(parsed.limit !== undefined ? { limit: parsed.limit } : {})
  };
}

function repositorySkillNames(store: SqliteStore, { workspaceId, projectId }: { workspaceId: string; projectId?: string }) {
  const projects = projectId
    ? [store.getProject({ workspaceId, projectId })]
    : store.listProjects({ workspaceId, limit: Number.MAX_SAFE_INTEGER });
  const names = new Set<string>();
  const visited = new Set<string>();
  for (const project of projects) {
    if (!project) continue;
    const secondaryRoots = store.listProjectRoots({ workspaceId, projectId: project.id });
    for (const root of buildRegisteredProjectRoots({ primaryRoot: project.primaryRoot, secondaryRoots })) {
      if (visited.has(root.canonicalPath)) continue;
      visited.add(root.canonicalPath);
      for (const skill of listRepositorySkills(root)) {
        if (skill.identityValid) names.add(skill.name);
      }
    }
  }
  return names;
}

export function registerUsageAnalyticsRoutes(
  secured: FastifyInstance,
  deps: {
    store: SqliteStore;
    loadSkillCatalog: () => SkillCatalog;
    pricingCatalog?: PricingCatalogSync;
  }
): void {
  secured.post("/api/monitoring/analytics/pricing/refresh", async (_request, reply) => {
    if (!deps.pricingCatalog) return reply.code(503).send({ status: "failed", reason: "unavailable" });
    return deps.pricingCatalog.refresh();
  });

  secured.get("/api/monitoring/analytics/skills", async (request) => {
    const q = skillUsageQuerySchema.parse(request.query);
    const range = q.range ?? "30d";
    const now = new Date();
    const explicitWindow = q.from !== undefined || q.to !== undefined;
    const from = q.from ? new Date(q.from).toISOString()
      : explicitWindow || range === "all" ? null : new Date(now.getTime() - RANGE_MS[range]).toISOString();
    const to = q.to ? new Date(q.to).toISOString() : explicitWindow || range === "all" ? null : now.toISOString();
    const scope = { workspaceId: q.workspaceId ?? "default", from, to, ...(q.projectId ? { projectId: q.projectId } : {}), ...(q.backend ? { backend: q.backend } : {}) };
    return {
      generatedAt: now.toISOString(),
      window: { range, from, to },
      ...buildSkillUsageAnalytics({
        catalog: deps.loadSkillCatalog(),
        loadRepositorySkillNames: () => repositorySkillNames(deps.store, scope),
        reads: deps.store.usageSkills.listReads(scope),
        explicit: deps.store.usageSkills.listExplicit(scope),
        filter: {
          ...(q.scope ? { scope: q.scope } : {}),
          ...(q.mode ? { mode: q.mode } : {}),
          unusedOnly: q.unusedOnly === "true"
        }
      })
    };
  });

  secured.get("/api/monitoring/analytics/summary", async (request) => {
    if ((request.query as { view?: string }).view === "dashboard") {
      const { range, workspaceId, kind, id, tzOffsetMinutes = 0 } = dashboardQuerySchema.parse(request.query);
      return deps.store.usageAnalytics.getDashboard(
        { ...(range ? { range } : {}), ...(workspaceId ? { workspaceId } : {}), tzOffsetMinutes },
        kind && id ? { kind, id } : undefined
      );
    }
    const q = usageAnalyticsQuerySchema.parse(request.query);
    return deps.store.getUsageAnalyticsSummary(toAnalyticsQuery(q));
  });

  secured.get("/api/monitoring/analytics/bots", async (request) => {
    const q = usageAnalyticsQuerySchema.parse(request.query);
    return deps.store.listBotUsageAnalytics(toAnalyticsQuery(q));
  });

  secured.get("/api/monitoring/analytics/threads", async (request) => {
    const q = threadUsageAnalyticsQuerySchema.parse(request.query);
    return deps.store.listThreadUsageAnalytics(toThreadAnalyticsQuery(q));
  });

  secured.get("/api/monitoring/analytics/threads/:conversationId", async (request) => {
    const params = threadDetailParamsSchema.parse(request.params);
    const q = usageAnalyticsQuerySchema.parse(request.query);
    return deps.store.getThreadUsageAnalytics(params.conversationId, toAnalyticsQuery(q));
  });
}
