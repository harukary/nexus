import { BACKEND_KINDS } from "../../../backends/contract.js";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { normalizeBackendUsage, type UsageBackend } from "../../../backends/usage.js";

import type { MonitoringBackend, MonitoringTurnStatus, SqliteStore } from "../../../storage/sqlite.js";

const monitoringScopeQuerySchema = z.object({
  workspaceId: z.string().min(1).optional(),
  backend: z.enum(BACKEND_KINDS).optional(),
  from: z.string().min(1).optional(),
  to: z.string().min(1).optional()
});

const monitoringModelQuerySchema = monitoringScopeQuerySchema.extend({
  model: z.string().min(1).optional()
});

const monitoringTurnsQuerySchema = monitoringModelQuerySchema.extend({
  status: z.enum(["running", "waiting_input", "succeeded", "failed", "abandoned"]).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().min(1).optional()
});

function buildWindow(query: { from?: string | undefined; to?: string | undefined }): { from: string | null; to: string | null } {
  return {
    from: query.from ?? null,
    to: query.to ?? null
  };
}

function compactMonitoringScopeFilters(query: {
  workspaceId?: string | undefined;
  backend?: MonitoringBackend | undefined;
  from?: string | undefined;
  to?: string | undefined;
}): {
  workspaceId?: string;
  backend?: MonitoringBackend;
  from?: string;
  to?: string;
} {
  return {
    ...(query.workspaceId ? { workspaceId: query.workspaceId } : {}),
    ...(query.backend ? { backend: query.backend } : {}),
    ...(query.from ? { from: query.from } : {}),
    ...(query.to ? { to: query.to } : {})
  };
}

function compactMonitoringModelFilters(query: {
  workspaceId?: string | undefined;
  backend?: MonitoringBackend | undefined;
  model?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
}): {
  workspaceId?: string;
  backend?: MonitoringBackend;
  model?: string;
  from?: string;
  to?: string;
} {
  return {
    ...compactMonitoringScopeFilters(query),
    ...(query.model ? { model: query.model } : {})
  };
}

export function registerMonitoringRoutes(
  secured: FastifyInstance,
  deps: {
    store: SqliteStore;
  }
): void {
  secured.get("/api/monitoring/usage", async (request) => {
    const q = z.object({ workspaceId: z.string().min(1).optional(), backend: z.enum(BACKEND_KINDS),
      threadId: z.string().min(1).optional(), limit: z.coerce.number().int().min(1).max(1000).default(200) }).strict().parse(request.query);
    const filter = { ...(q.workspaceId ? { workspaceId: q.workspaceId } : {}), ...(q.threadId ? { threadId: q.threadId } : {}), limit: q.limit };
    const events = q.backend === "codex" ? deps.store.listCodexBackendEvents(filter)
      : q.backend === "antigravity" ? deps.store.listAntigravityBackendEvents(filter)
      : q.backend === "claude" ? deps.store.listClaudeBackendEvents(filter) : deps.store.listOpencodeBackendEvents(filter);
    const seen = new Set<string>();
    const items = events.flatMap(event => {
      const eventType = "eventMethod" in event ? event.eventMethod : event.eventType;
      let payload: Record<string, unknown>;
      try { payload = JSON.parse(event.payloadJson); } catch { return []; }
      const usage = q.backend === "antigravity" ? null : normalizeBackendUsage(q.backend as UsageBackend, eventType, payload);
      if (!usage) return [];
      const info = (payload.properties as { info?: { id?: string; sessionID?: string } } | undefined)?.info;
      const threadId = event.threadId ?? info?.sessionID ?? null;
      const identity = usage.scope === "thread_cumulative" ? threadId : usage.scope === "turn" ? event.turnId : payload.messageId;
      const key = identity ? JSON.stringify([event.workspaceId, threadId, usage.scope, identity]) : null;
      if (key && seen.has(key)) return [];
      if (key) seen.add(key);
      const triggerPurpose = threadId ? deps.store.getUsageTriggerPurpose(event.workspaceId, threadId, event.turnId ?? null) : "unknown";
      return [{ backend: q.backend, threadId, turnId: event.turnId ?? null, observedAt: event.createdAt, ...usage,
        triggerPurpose, purpose: usage.scope !== "thread_cumulative" ? triggerPurpose : usage.purpose }];
    });
    return { items, scannedEvents: events.length, scanLimit: q.limit, possiblyTruncated: events.length === q.limit,
      aggregation: "Latest per scope identity within the scanned event window; scopes must not be summed together. Missing metrics and purpose remain unknown." };
  });

  secured.get("/api/monitoring/overview", async (request) => {
    const q = monitoringScopeQuerySchema.parse(request.query);
    return deps.store.getMonitoringOverview(compactMonitoringScopeFilters(q));
  });

  secured.get("/api/monitoring/turns", async (request) => {
    const q = monitoringTurnsQuerySchema.parse(request.query);
    const result = deps.store.listMonitoringTurns({
      ...compactMonitoringModelFilters(q),
      ...(q.status ? { status: q.status } : {}),
      limit: q.limit,
      ...(q.cursor ? { cursor: q.cursor } : {})
    });
    return {
      generatedAt: new Date().toISOString(),
      window: buildWindow(q),
      filters: {
        workspaceId: q.workspaceId ?? null,
        backend: (q.backend ?? null) as MonitoringBackend | null,
        model: q.model ?? null,
        status: (q.status ?? null) as MonitoringTurnStatus | null
      },
      items: result.items.map((item) => ({
        backend: item.backend,
        workspaceId: item.workspaceId,
        conversationId: item.conversationId,
        threadId: item.threadId,
        turnId: item.turnId,
        model: item.model,
        provider: item.provider,
        reasoningEffort: item.reasoningEffort,
        turnStatus: item.turnStatus,
        turnLatencyMs: item.turnLatencyMs,
        backendProcessingTimeMs: item.backendProcessingTimeMs,
        toolCalls: item.toolCalls,
        toolUnavailableReason: item.toolUnavailableReason,
        tokenInput: item.tokenInput,
        tokenOutput: item.tokenOutput,
        tokenTotal: item.tokenTotal,
        tokenUnavailableReason: item.tokenUnavailableReason
      })),
      nextCursor: result.nextCursor
    };
  });

  secured.get("/api/monitoring/incidents", async (request) => {
    const q = monitoringScopeQuerySchema.parse(request.query);
    const filters = compactMonitoringScopeFilters(q);
    return {
      generatedAt: new Date().toISOString(),
      window: buildWindow(q),
      filters: {
        workspaceId: q.workspaceId ?? null,
        backend: q.backend ?? null
      },
      items: deps.store.listMonitoringIncidents(filters).map((item) => ({
        eventType: item.eventType,
        backend: item.backend,
        count1h: item.count1h,
        count24h: item.count24h,
        latestAt: item.latestAt
      }))
    };
  });

  secured.get("/api/monitoring/backends", async (request) => {
    const q = monitoringModelQuerySchema.parse(request.query);
    const filters = compactMonitoringModelFilters(q);
    return {
      generatedAt: new Date().toISOString(),
      window: buildWindow(q),
      filters: {
        workspaceId: q.workspaceId ?? null,
        backend: q.backend ?? null,
        model: q.model ?? null
      },
      items: deps.store.listMonitoringBackends(filters).map((item) => ({
        backend: item.backend,
        turnCount: item.turnCount,
        successRate: item.successRate,
        turnLatencyP50Ms: item.turnLatencyP50Ms,
        turnLatencyP95Ms: item.turnLatencyP95Ms,
        backendProcessingTimeP50Ms: item.backendProcessingTimeP50Ms,
        backendProcessingTimeP95Ms: item.backendProcessingTimeP95Ms,
        toolCallsAvg: item.toolCallsAvg,
        toolCallsP95: item.toolCallsP95,
        tokenTotalSum: item.tokenTotalSum,
        tokenTotalAvg: item.tokenTotalAvg,
        toolMetricsAvailable: item.toolMetricsAvailable,
        tokenMetricsAvailable: item.tokenMetricsAvailable,
        toolMetricsReason: item.toolMetricsReason,
        tokenMetricsReason: item.tokenMetricsReason
      }))
    };
  });

  secured.get("/api/monitoring/models", async (request) => {
    const q = monitoringModelQuerySchema.parse(request.query);
    const filters = compactMonitoringModelFilters(q);
    return {
      generatedAt: new Date().toISOString(),
      window: buildWindow(q),
      filters: {
        workspaceId: q.workspaceId ?? null,
        backend: q.backend ?? null,
        model: q.model ?? null
      },
      items: deps.store.listMonitoringModels(filters).map((item) => ({
        workspaceId: item.workspaceId,
        backend: item.backend,
        model: item.model,
        provider: item.provider,
        reasoningEffort: item.reasoningEffort,
        turnCount: item.turnCount,
        successRate: item.successRate,
        turnLatencyP50Ms: item.turnLatencyP50Ms,
        turnLatencyP95Ms: item.turnLatencyP95Ms,
        backendProcessingTimeP50Ms: item.backendProcessingTimeP50Ms,
        backendProcessingTimeP95Ms: item.backendProcessingTimeP95Ms,
        toolCallsAvg: item.toolCallsAvg,
        toolCallsP95: item.toolCallsP95,
        tokenTotalSum: item.tokenTotalSum,
        tokenTotalAvg: item.tokenTotalAvg,
        toolMetricsAvailable: item.toolMetricsAvailable,
        tokenMetricsAvailable: item.tokenMetricsAvailable,
        toolMetricsReason: item.toolMetricsReason,
        tokenMetricsReason: item.tokenMetricsReason
      }))
    };
  });
}
