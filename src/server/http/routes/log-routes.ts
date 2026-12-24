import type { FastifyInstance } from "fastify";
import { z } from "zod";

import type { SqliteStore } from "../../../storage/sqlite.js";

export function registerLogRoutes(
  secured: FastifyInstance,
  deps: {
    store: SqliteStore;
  }
): void {
  secured.get("/api/logs", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const q = z
      .object({
        limit: z.coerce.number().int().min(1).max(500).default(100),
        source: z.enum(["discord", "ui", "app-server", "system"]).optional(),
        eventType: z.string().min(1).optional(),
        createdFrom: z.string().min(1).optional(),
        createdTo: z.string().min(1).optional(),
        includePayload: z.enum(["true", "false"]).default("true")
      })
      .parse(request.query);
    const logs = deps.store.listEventLogs({
      limit: q.limit,
      ...(q.source ? { source: q.source } : {}),
      ...(q.eventType ? { eventType: q.eventType } : {}),
      ...(q.createdFrom ? { createdFrom: q.createdFrom } : {}),
      ...(q.createdTo ? { createdTo: q.createdTo } : {})
    });
    return q.includePayload === "false"
      ? logs.map(({id, workspaceId, source, eventType, createdAt}) => ({id, workspaceId, source, eventType, createdAt}))
      : logs;
  });
}
