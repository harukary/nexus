import { timingSafeEqual } from "node:crypto";
import { Readable } from "node:stream";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { MCP_GATEWAY_PATH_PREFIX, mcpGatewayBackendToken, readMcpGatewayConfig, type McpGatewayConfig } from "../../../context/mcp-gateway-config.js";
import type { McpGatewayOAuthService } from "../../../context/mcp-gateway-oauth.js";
import { MCP_BACKENDS, isMcpEnabled, readSharedMcpRegistry, type McpBackend } from "../../../context/shared-mcp.js";

const MAX_REQUEST_BYTES = 8 * 1024 * 1024;
const CONNECTION_ID_RE = /^mcp_[a-f0-9]{32}$/;

const isLoopbackAddress = (ip: string | undefined): boolean =>
  ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";

const isForwardedRequestHeader = (name: string): boolean =>
  name === "accept" ||
  name === "content-type" ||
  name === "last-event-id" ||
  name.startsWith("mcp-");

const isForwardedResponseHeader = (name: string): boolean =>
  name === "content-type" || name.startsWith("mcp-");

function parseBearer(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const matched = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return matched?.[1];
}

function tokenMatches(actual: string | undefined, expected: string): boolean {
  if (!actual) return false;
  const bufA = Buffer.from(actual);
  const bufB = Buffer.from(expected);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export interface McpGatewayRelayDeps {
  nexusHome: string;
  userRoot: string;
  isBackendEnabled: (backend: McpBackend) => boolean;
  oauth: McpGatewayOAuthService;
  resolveSecret?: (name: string) => string | undefined;
  getGatewayConfig?: () => McpGatewayConfig | undefined;
  fetchImpl?: typeof fetch;
}

export function registerMcpGatewayRelayRoute(app: FastifyInstance, deps: McpGatewayRelayDeps): void {
  const fetchImpl = deps.fetchImpl ?? fetch;

  app.register(async (scope) => {
    // Pass raw request bytes straight through so upstream JSON/SSE payloads are untouched.
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: MAX_REQUEST_BYTES }, (_req, body, done) => {
      done(null, body);
    });

    const handle = async (request: FastifyRequest, reply: FastifyReply) => {
      reply.header("Cache-Control", "no-store");

      if (!isLoopbackAddress(request.socket.remoteAddress)) {
        return reply.code(403).send({ error: "loopback_only" });
      }
      // Browser origins are disallowed on the MCP relay endpoint per MCP spec.
      if (request.headers.origin !== undefined) {
        return reply.code(403).send({ error: "browser_origin_forbidden" });
      }

      const gatewayConfig = deps.getGatewayConfig?.() ?? readMcpGatewayConfig(deps.nexusHome);
      if (!gatewayConfig) {
        return reply.code(503).send({ error: "mcp_gateway_unavailable" });
      }

      const bearer = parseBearer(request.headers.authorization);
      const backend = MCP_BACKENDS.find(kind => tokenMatches(bearer, mcpGatewayBackendToken(gatewayConfig, kind)));
      if (!backend) {
        reply.header("WWW-Authenticate", 'Bearer error="invalid_token"');
        return reply.code(401).send({
          error: "invalid_mcp_credential",
          message: "A valid Nexus MCP Gateway credential is required.",
        });
      }
      if (!deps.isBackendEnabled(backend)) {
        return reply.code(404).send({ error: "mcp_connection_not_found" });
      }

      const method = request.method.toUpperCase();
      if (method !== "GET" && method !== "POST" && method !== "DELETE") {
        reply.header("Allow", "GET, POST, DELETE");
        return reply.code(405).send({ error: "method_not_allowed" });
      }

      const { id } = request.params as { id?: string };
      if (!id || !CONNECTION_ID_RE.test(id)) {
        return reply.code(404).send({ error: "mcp_connection_not_found" });
      }

      const registry = readSharedMcpRegistry(deps.userRoot);
      const connection = registry.connections[id];
      if (!connection || !isMcpEnabled(registry, connection, backend) || connection.target.kind !== "http") {
        return reply.code(404).send({ error: "mcp_connection_not_found" });
      }
      const auth = connection.target.auth;
      if (auth.kind === "native" || (auth.kind === "bearer" && backend !== "antigravity")) {
        return reply.code(404).send({ error: "mcp_connection_not_found" });
      }
      const upstreamUrl = connection.target.url;

      const bodyBuffer =
        method === "POST" && Buffer.isBuffer(request.body)
          ? request.body
          : method === "POST" && typeof request.body === "string"
            ? Buffer.from(request.body, "utf8")
            : undefined;
      if (bodyBuffer && bodyBuffer.byteLength > MAX_REQUEST_BYTES) {
        return reply.code(413).send({ error: "payload_too_large" });
      }

      const forwardedHeaders: Record<string, string> = {};
      for (const [rawKey, rawVal] of Object.entries(request.headers)) {
        const key = rawKey.toLowerCase();
        if (!isForwardedRequestHeader(key)) continue;
        if (typeof rawVal === "string") forwardedHeaders[key] = rawVal;
        else if (Array.isArray(rawVal) && rawVal.length > 0) forwardedHeaders[key] = rawVal.join(", ");
      }

      const controller = new AbortController();
      const onClose = () => controller.abort();
      request.raw.once("aborted", onClose);
      reply.raw.once("close", () => {
        if (!reply.raw.writableEnded) controller.abort();
      });

      const sendUpstream = async (accessToken: string): Promise<Response> => {
        const init: RequestInit = {
          method,
          redirect: "manual",
          signal: controller.signal,
          headers: {
            ...forwardedHeaders,
            Authorization: `Bearer ${accessToken}`,
          },
        };
        if (bodyBuffer !== undefined) {
          init.body = new Uint8Array(bodyBuffer);
        }
        return fetchImpl(upstreamUrl, init);
      };

      const sendSignInRequired = () =>
        reply.code(401).send({
          error: "mcp_sign_in_required",
          message: `Sign in to ${connection.label} in Nexus, then try again.`,
        });

      try {
        const token = auth.kind === "bearer"
          ? deps.resolveSecret?.(auth.secretEnv)
          : await deps.oauth.getAccessToken(id);
        if (!token) {
          return auth.kind === "bearer"
            ? reply.code(503).send({ error: "mcp_secret_unavailable" })
            : sendSignInRequired();
        }

        let upstream = await sendUpstream(token);
        if (auth.kind === "oauth" && upstream.status === 401) {
          await upstream.body?.cancel().catch(() => undefined);
          const refreshed = await deps.oauth.getAccessToken(id, { refusedToken: token });
          if (!refreshed || refreshed === token) {
            return sendSignInRequired();
          }
          upstream = await sendUpstream(refreshed);
          if (upstream.status === 401) {
            await upstream.body?.cancel().catch(() => undefined);
            return sendSignInRequired();
          }
        }

        // Never leak redirects that might misdirect callers or tokens.
        if (upstream.status >= 300 && upstream.status < 400) {
          await upstream.body?.cancel().catch(() => undefined);
          return reply.code(502).send({ error: "mcp_upstream_redirect_refused" });
        }

        reply.code(upstream.status);
        upstream.headers.forEach((value, key) => {
          if (isForwardedResponseHeader(key.toLowerCase())) {
            reply.header(key, value);
          }
        });

        if (!upstream.body) {
          return reply.send();
        }
        const contentType = upstream.headers.get("content-type")?.toLowerCase() ?? "";
        if (contentType.includes("text/event-stream")) {
          const stream = Readable.fromWeb(upstream.body as import("node:stream/web").ReadableStream);
          stream.on("error", () => {
            if (!reply.raw.destroyed) reply.raw.destroy();
          });
          return reply.send(stream);
        }
        const arrayBuf = await upstream.arrayBuffer();
        return reply.send(Buffer.from(arrayBuf));
      } catch (error) {
        if (controller.signal.aborted) {
          return reply.raw.destroyed ? undefined : reply.code(499).send();
        }
        void error;
        return reply.code(502).send({ error: "mcp_upstream_unreachable" });
      } finally {
        request.raw.off("aborted", onClose);
      }
    };

    scope.all(`${MCP_GATEWAY_PATH_PREFIX}:id`, handle);
  });
}
