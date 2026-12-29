import { promisify } from "node:util";
import zlib from "node:zlib";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

const gzipAsync = promisify(zlib.gzip);
const brotliAsync = promisify(zlib.brotliCompress);

const MIN_COMPRESS_BYTES = 1024;
const COMPRESSIBLE_CONTENT_TYPE =
  /^(?:application\/(?:json|javascript|xml|x-javascript|[a-z0-9.+-]+\+(?:json|xml))|text\/(?!event-stream\b)[a-z0-9.+-]+|image\/svg\+xml)(?:\s*;|$)/i;

function pickEncoding(header: string | string[] | undefined): "gzip" | "br" | null {
  const raw = Array.isArray(header) ? header.join(",") : header;
  if (!raw) return null;
  let acceptGzip = false;
  let acceptBr = false;
  for (const part of raw.split(",")) {
    const [tokenRaw, ...params] = part.split(";");
    const token = tokenRaw?.trim().toLowerCase();
    if (token !== "gzip" && token !== "br" && token !== "*") continue;
    let q = 1;
    for (const p of params) {
      const m = /^\s*q\s*=\s*([0-9.]+)\s*$/i.exec(p);
      if (m) q = Number(m[1]);
    }
    if (!Number.isFinite(q) || q <= 0) continue;
    if (token === "gzip" || token === "*") acceptGzip = true;
    if (token === "br") acceptBr = true;
  }
  if (acceptGzip) return "gzip";
  if (acceptBr) return "br";
  return null;
}

function appendVaryAcceptEncoding(reply: FastifyReply): void {
  const existing = reply.getHeader("vary");
  if (!existing) {
    reply.header("Vary", "Accept-Encoding");
    return;
  }
  const value = Array.isArray(existing) ? existing.join(", ") : String(existing);
  if (!value.toLowerCase().split(",").some((part) => part.trim() === "accept-encoding")) {
    reply.header("Vary", `${value}, Accept-Encoding`);
  }
}

export function registerResponseCompression(app: FastifyInstance): void {
  app.addHook("onSend", async (request: FastifyRequest, reply: FastifyReply, payload: unknown) => {
    if (request.method === "HEAD") return payload;
    if (reply.statusCode < 200 || reply.statusCode === 204 || reply.statusCode === 304) return payload;
    // A strong ETag names exact bytes; only weak validators survive re-encoding.
    const etag = reply.getHeader("etag");
    if (reply.getHeader("content-encoding") || reply.getHeader("content-range") || (etag && !String(etag).startsWith("W/"))) {
      return payload;
    }
    const contentType = reply.getHeader("content-type");
    if (typeof contentType !== "string" || !COMPRESSIBLE_CONTENT_TYPE.test(contentType)) {
      return payload;
    }
    if (typeof payload !== "string" && !Buffer.isBuffer(payload)) {
      return payload;
    }
    const raw = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, "utf8");
    if (raw.length < MIN_COMPRESS_BYTES) return payload;

    const encoding = pickEncoding(request.headers["accept-encoding"]);
    if (!encoding) {
      appendVaryAcceptEncoding(reply);
      return payload;
    }

    const compressed =
      encoding === "gzip"
        ? await gzipAsync(raw, { level: 4 })
        : await brotliAsync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } });
    if (compressed.length >= raw.length) {
      appendVaryAcceptEncoding(reply);
      return payload;
    }

    appendVaryAcceptEncoding(reply);
    reply.header("Content-Encoding", encoding);
    reply.header("Content-Length", String(compressed.length));
    return compressed;
  });
}
