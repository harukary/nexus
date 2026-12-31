import type { FastifyInstance } from "fastify";
import type { BackendKind } from "../../../backends/port.js";
import { readAntigravityUsage, readClaudeUsage, readOpencodeUsage } from "../../../backends/usage-readers.js";
import { USAGE_BACKEND_ORDER, type BackendUsageService } from "../../../backends/usage-service.js";
import type { Env } from "../../../config/env.js";

export function registerUsageRoutes(
  secured: FastifyInstance,
  deps: { env: Env; usage: BackendUsageService }
): void {
  const { configured, read } = deps.usage;

  secured.get("/api/usage", async (request,reply) => {
    const backend = (request.query as {backend?:unknown}|undefined)?.backend;
    if (backend !== undefined && !USAGE_BACKEND_ORDER.includes(backend as BackendKind)) {
      return reply.code(400).send({error:"invalid_backend"});
    }
    const backends = await Promise.all((backend === undefined ? USAGE_BACKEND_ORDER : [backend as BackendKind]).map(read));
    return { fetchedAt: new Date().toISOString(), backends };
  });

  secured.get("/api/claude/usage", async (_request, reply) => {
    if (!configured("claude")) return reply.code(409).send({ error: "claude_backend_not_configured" });
    try {
      return {
        backend: "claude" as const,
        usage: await readClaudeUsage({ command: deps.env.CLAUDE_COMMAND, home: deps.env.CLAUDE_HOME })
      };
    } catch {
      return reply.code(503).send({ error: "claude_usage_unavailable" });
    }
  });

  secured.get("/api/antigravity/usage", async (_request, reply) => {
    if (!configured("antigravity")) return reply.code(409).send({ error: "antigravity_backend_not_configured" });
    try {
      return {
        backend: "antigravity" as const,
        usage: await readAntigravityUsage({ command: deps.env.ANTIGRAVITY_COMMAND, nexusHome: deps.env.NEXUS_HOME })
      };
    } catch {
      return reply.code(503).send({ error: "antigravity_usage_unavailable" });
    }
  });

  secured.get("/api/opencode/usage", async (_request, reply) => {
    if (!configured("opencode")) return reply.code(409).send({ error: "opencode_backend_not_configured" });
    try {
      return {
        backend: "opencode" as const,
        usage: await readOpencodeUsage({ command: deps.env.OPENCODE_COMMAND, home: deps.env.OPENCODE_HOME })
      };
    } catch {
      return reply.code(503).send({ error: "opencode_usage_unavailable" });
    }
  });
}
