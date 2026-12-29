import zlib from "node:zlib";
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { registerResponseCompression } from "../../src/server/http/compression.js";

describe("registerResponseCompression", () => {
  const build = async () => {
    const app = Fastify({ logger: false });
    registerResponseCompression(app);
    const big = { items: Array.from({ length: 120 }, (_, i) => ({ id: i, title: `Thread number ${i} with repeated text` })) };
    app.get("/big", async () => big);
    app.get("/small", async () => ({ ok: true }));
    app.get("/sse", async (_req, reply) => {
      reply.header("Content-Type", "text/event-stream");
      return "data: " + "x".repeat(2000) + "\n\n";
    });
    app.get("/png", async (_req, reply) => {
      reply.header("Content-Type", "image/png");
      return Buffer.alloc(4096, 0x41);
    });
    app.get("/etag", async (_req, reply) => {
      reply.header("ETag", '"abcdef0123456789"');
      return big;
    });
    app.get("/weak-etag", async (_req, reply) => {
      reply.header("ETag", 'W/"abcdef0123456789"');
      return big;
    });
    await app.ready();
    return { app, big };
  };

  it("compresses large JSON with gzip and brotli when accepted", async () => {
    const { app, big } = await build();
    const raw = JSON.stringify(big);

    const gz = await app.inject({ url: "/big", headers: { "accept-encoding": "gzip, deflate" } });
    expect(gz.statusCode).toBe(200);
    expect(gz.headers["content-encoding"]).toBe("gzip");
    expect(String(gz.headers.vary).toLowerCase()).toContain("accept-encoding");
    expect(gz.rawPayload.length).toBeLessThan(raw.length);
    expect(JSON.parse(zlib.gunzipSync(gz.rawPayload).toString("utf8"))).toEqual(big);

    const br = await app.inject({ url: "/big", headers: { "accept-encoding": "br" } });
    expect(br.statusCode).toBe(200);
    expect(br.headers["content-encoding"]).toBe("br");
    expect(JSON.parse(zlib.brotliDecompressSync(br.rawPayload).toString("utf8"))).toEqual(big);

    await app.close();
  });

  it("compresses weakly tagged JSON and keeps its validator", async () => {
    const { app, big } = await build();
    for (const encoding of ["gzip", "br"]) {
      const res = await app.inject({ url: "/weak-etag", headers: { "accept-encoding": encoding } });
      expect(res.headers["content-encoding"]).toBe(encoding);
      expect(res.headers.etag).toBe('W/"abcdef0123456789"');
      const decode = encoding === "gzip" ? zlib.gunzipSync : zlib.brotliDecompressSync;
      expect(JSON.parse(decode(res.rawPayload).toString("utf8"))).toEqual(big);
    }
    await app.close();
  });

  it("skips small payloads, SSE, binary images, and strong ETag responses", async () => {
    const { app } = await build();
    for (const url of ["/small", "/sse", "/png", "/etag"]) {
      const res = await app.inject({ url, headers: { "accept-encoding": "gzip, br" } });
      expect(res.headers["content-encoding"], url).toBeUndefined();
    }
    const plain = await app.inject({ url: "/big", headers: { "accept-encoding": "identity" } });
    expect(plain.headers["content-encoding"]).toBeUndefined();
    expect(String(plain.headers.vary).toLowerCase()).toContain("accept-encoding");
    await app.close();
  });
});
