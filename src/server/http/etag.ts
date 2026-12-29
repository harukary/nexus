import { createHash } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";

export function matchesIfNoneMatch(header: string | string[] | undefined, etag: string): boolean {
  const raw = Array.isArray(header) ? header.join(",") : header;
  if (!raw) return false;
  const opaque = etag.replace(/^W\//, "");
  return raw.split(",").some((part) => {
    const candidate = part.trim();
    return candidate === "*" || candidate.replace(/^W\//, "") === opaque;
  });
}

/**
 * Sends a successful JSON representation with a weak validator, or a bodyless 304.
 * Call only after authentication and visibility checks: the digest covers the
 * final bytes this actor would receive.
 *
 * `no-store` keeps private text out of HTTP disk caches. Clients revalidate from
 * their own memory by sending `If-None-Match` explicitly.
 */
export function sendJsonWithWeakETag(request: FastifyRequest, reply: FastifyReply, value: object): FastifyReply {
  const body = JSON.stringify(value);
  const etag = `W/"${createHash("sha256").update(body).digest("hex").slice(0, 32)}"`;
  reply.header("ETag", etag);
  reply.header("Cache-Control", "private, no-store");
  reply.header("Vary", "Accept-Encoding");
  if (matchesIfNoneMatch(request.headers["if-none-match"], etag)) return reply.code(304).send();
  return reply.type("application/json; charset=utf-8").send(body);
}
