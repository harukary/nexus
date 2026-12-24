import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { APP_WORKSPACE_ID as WORKSPACE_ID } from "../../../config/workspace.js";

import type { CodexControlClient } from "../../../backends/appserver/client.js";
import type { BackendCapabilities } from "../../../backends/port.js";
import type { EventBus } from "../../../core/event-bus.js";
import type { SqliteStore } from "../../../storage/sqlite.js";


const codexMcpServersQuerySchema = z.object({
  cursor: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional()
});

const codexConfigQuerySchema = z.object({
  cwd: z.string().min(1).optional(),
  includeLayers: z
    .union([z.literal("true"), z.literal("false"), z.boolean()])
    .optional()
    .transform((value) => value === true || value === "true")
});

function logEvent(
  deps: {
    store: SqliteStore;
    eventBus: EventBus;
  },
  input: {
    source: "ui" | "system";
    eventType: string;
    action: string;
    payload: Record<string, unknown>;
  }
): void {
  deps.store.addEventLog({
    workspaceId: WORKSPACE_ID,
    source: input.source,
    eventType: input.eventType,
    payloadJson: JSON.stringify(input.payload)
  });
  deps.eventBus.publish({ type: "logs_changed", payload: { source: input.source, action: input.action } });
}

export function registerCodexControlRoutes(
  secured: FastifyInstance,
  deps: {
    store: SqliteStore;
    eventBus: EventBus;
    codexControlClient: CodexControlClient;
    ensureCodexControlCapability: (
      reply: FastifyReply,
      input: {
        capability: keyof BackendCapabilities;
        apiPath: string;
      }
    ) => boolean;
  }
): void {
  secured.get("/api/codex/mcp/servers", async (request, reply) => {
    if (!deps.ensureCodexControlCapability(reply, { capability: "mcpStatus", apiPath: "/api/codex/mcp/servers" })) {
      return reply;
    }
    const q = codexMcpServersQuerySchema.parse(request.query);

    try {
      const data = await deps.codexControlClient.listMcpServerStatus({
        ...(q.cursor ? { cursor: q.cursor } : {}),
        ...(q.limit ? { limit: q.limit } : {})
      });
      logEvent(deps, {
        source: "ui",
        eventType: "codex.mcp_servers_listed",
        action: "codex_mcp_servers_listed",
        payload: {
          cursor: q.cursor ?? null,
          limit: q.limit ?? null,
          count: data.data.length,
          nextCursor: data.nextCursor
        }
      });
      return data;
    } catch (error) {
      logEvent(deps, {
        source: "system",
        eventType: "codex.mcp_servers_list_failed",
        action: "codex_mcp_servers_list_failed",
        payload: {
          cursor: q.cursor ?? null,
          limit: q.limit ?? null,
          message: error instanceof Error ? error.message : "unknown error"
        }
      });
      return reply.code(503).send({ error: "codex_mcp_servers_unavailable" });
    }
  });

  secured.post("/api/codex/mcp/reload", async (_request, reply) => {
    if (!deps.ensureCodexControlCapability(reply, { capability: "mcpStatus", apiPath: "/api/codex/mcp/reload" })) {
      return reply;
    }
    try {
      await deps.codexControlClient.reloadMcpServers();
      logEvent(deps, {
        source: "ui",
        eventType: "codex.mcp_servers_reloaded",
        action: "codex_mcp_servers_reloaded",
        payload: {}
      });
      return reply.code(202).send({ status: "queued" });
    } catch (error) {
      logEvent(deps, {
        source: "system",
        eventType: "codex.mcp_servers_reload_failed",
        action: "codex_mcp_servers_reload_failed",
        payload: {
          message: error instanceof Error ? error.message : "unknown error"
        }
      });
      return reply.code(503).send({ error: "codex_mcp_servers_reload_failed" });
    }
  });

  secured.get("/api/codex/config", async (request, reply) => {
    if (!deps.ensureCodexControlCapability(reply, { capability: "configReadWrite", apiPath: "/api/codex/config" })) {
      return reply;
    }
    const q = codexConfigQuerySchema.parse(request.query);

    try {
      const data = await deps.codexControlClient.readConfig({
        ...(q.cwd ? { cwd: q.cwd } : {}),
        ...(q.includeLayers ? { includeLayers: true } : {})
      });
      logEvent(deps, {
        source: "ui",
        eventType: "codex.config_read",
        action: "codex_config_read",
        payload: {
          cwd: q.cwd ?? null,
          includeLayers: q.includeLayers
        }
      });
      return data;
    } catch (error) {
      logEvent(deps, {
        source: "system",
        eventType: "codex.config_read_failed",
        action: "codex_config_read_failed",
        payload: {
          cwd: q.cwd ?? null,
          includeLayers: q.includeLayers,
          message: error instanceof Error ? error.message : "unknown error"
        }
      });
      return reply.code(503).send({ error: "codex_config_unavailable" });
    }
  });

  secured.get("/api/codex/web-search-mode", async (_request, reply) => {
    if (!deps.ensureCodexControlCapability(reply, { capability: "configReadWrite", apiPath: "/api/codex/web-search-mode" })) {
      return reply;
    }
    const runtimeMode = deps.store.getSettings().webSearchMode;

    try {
      const config = await deps.codexControlClient.readConfig({});
      const raw = config.config.web_search;
      const parsed = z.enum(["disabled", "cached", "live"]).safeParse(raw);
      const codexMode = parsed.success ? parsed.data : null;
      return {
        runtimeMode,
        codexMode,
        inSync: codexMode !== null && runtimeMode === codexMode
      };
    } catch (error) {
      logEvent(deps, {
        source: "system",
        eventType: "codex.web_search_mode_read_failed",
        action: "codex_web_search_mode_read_failed",
        payload: {
          message: error instanceof Error ? error.message : "unknown error"
        }
      });
      return reply.code(503).send({ error: "codex_web_search_mode_unavailable" });
    }
  });

}
