import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import zlib from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { clearArtifactThumbnailCache } from "../../src/projects/artifact-thumbnail.js";
import { isSipsAvailable, withSipsJob } from "../../src/projects/sips.js";
import { createTestApp } from "../helpers/createTestApp.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  clearArtifactThumbnailCache();
  while (cleanups.length > 0) await cleanups.pop()!();
});

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const byte of buf) {
    c ^= byte;
    for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([head, body, crc]);
}

/** Solid half-transparent red RGBA PNG. */
function makePng(width: number, height: number, extra: Buffer[] = []): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 4).fill(Buffer.from([255, 0, 0, 128]))]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    ...extra,
    chunk("IDAT", zlib.deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))),
    chunk("IEND", Buffer.alloc(0))
  ]);
}

/** IHDR: width/height at byte 16/20, color type 6 = RGBA. */
const pngInfo = (buf: Buffer) => ({
  width: buf.readUInt32BE(16),
  height: buf.readUInt32BE(20),
  colorType: buf[25]
});

/** Big-endian TIFF block holding only Orientation=6 (rotate 90° CW for display). */
const ORIENTATION_6 = Buffer.from("4d4d002a000000080001011200030000000100060000" + "00000000", "hex");

function sipsConvert(source: Buffer, inputName: string, format: "jpeg" | "heic"): Buffer {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-thumb-test-"));
  try {
    const input = path.join(dir, inputName);
    const output = path.join(dir, `out.${format}`);
    fs.writeFileSync(input, source);
    execFileSync("/usr/bin/sips", ["-s", "format", format, input, "--out", output], { stdio: "ignore" });
    return fs.readFileSync(output);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function withOrientation(jpeg: Buffer): Buffer {
  const parts: Buffer[] = [jpeg.subarray(0, 2)];
  const exif = Buffer.concat([Buffer.from("Exif\0\0", "binary"), ORIENTATION_6]);
  const marker = Buffer.from([0xff, 0xe1, 0, 0]);
  marker.writeUInt16BE(exif.length + 2, 2);
  parts.push(marker, exif);
  let offset = 2;
  while (jpeg[offset] === 0xff && jpeg[offset + 1] !== 0xda) {
    const length = 2 + jpeg.readUInt16BE(offset + 2);
    if (jpeg[offset + 1] !== 0xe1) parts.push(jpeg.subarray(offset, offset + length));
    offset += length;
  }
  parts.push(jpeg.subarray(offset));
  return Buffer.concat(parts);
}

async function setup() {
  const ctx = await createTestApp();
  cleanups.push(ctx.close);
  const auth = { authorization: `Bearer ${ctx.env.GATEWAY_AUTH_TOKEN}` };
  const created = await ctx.app.inject({ method: "POST", url: "/api/conversations", headers: auth, payload: { title: "T" } });
  const conversationId = created.json().conversationId as string;
  const upload = async (fileName: string, bytes: Buffer) => {
    const response = await ctx.app.inject({
      method: "POST",
      url: `/api/conversations/${conversationId}/artifacts`,
      headers: auth,
      payload: { fileName, contentBase64: bytes.toString("base64") }
    });
    expect(response.statusCode).toBe(201);
    return response.json() as { artifactId: string; sha256: string; mimeType: string };
  };
  const get = (artifactId: string, query = "", headers: Record<string, string> = {}) =>
    ctx.app.inject({ method: "GET", url: `/api/artifacts/${artifactId}/thumbnail${query}`, headers: { ...auth, ...headers } });
  const storedPath = (artifactId: string) =>
    path.join(ctx.env.NEXUS_HOME, "data", "uploads", ctx.store.artifacts.getArtifact(artifactId)!.storageKey);
  return { ctx, auth, upload, get, storedPath };
}

const sipsTempDirs = () => fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith("nexus-sips-"));

describe("withSipsJob", () => {
  it("runs at most two jobs at once and removes temp dirs after success and failure", async () => {
    const dirs: string[] = [];
    let active = 0;
    let peak = 0;
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, (_, index) =>
        withSipsJob(Buffer.from("x"), ".png", async ({ inputPath }) => {
          dirs.push(path.dirname(inputPath));
          peak = Math.max(peak, (active += 1));
          await new Promise((resolve) => setTimeout(resolve, 10));
          active -= 1;
          if (index % 2) throw new Error("boom");
        })
      )
    );
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(3);
    expect(peak).toBe(2);
    expect(dirs).toHaveLength(6);
    expect(dirs.filter((dir) => fs.existsSync(dir))).toEqual([]);
  });
});

describe("GET /api/artifacts/:id/thumbnail", () => {
  it("advertises the capability only where sips exists", async () => {
    const { ctx, auth } = await setup();
    const info = await ctx.app.inject({ method: "GET", url: "/api/client/info", headers: auth });
    expect(info.json().capabilities.artifactThumbnails).toBe(isSipsAvailable());
  });

  it("rejects invalid sizes and non-raster or animated sources", async () => {
    const { upload, get } = await setup();
    const png = await upload("a.png", makePng(8, 8));
    for (const query of ["?size=99999", "?size=0", "?size=513", "?size=512.0", "?size=", "?size=256&size=512"]) {
      const response = await get(png.artifactId, query);
      expect(response.statusCode, query).toBe(400);
    }
    const rejected: Array<[string, Buffer]> = [
      ["a.svg", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')],
      ["a.html", Buffer.from("<html></html>")],
      ["a.pdf", Buffer.from("%PDF-1.4\n")],
      ["a.gif", Buffer.from("GIF89a\x01\x00\x01\x00")],
      ["a.txt", Buffer.from("hello")],
      ["fake.png", Buffer.from("not a png")]
    ];
    for (const [name, bytes] of rejected) {
      const { artifactId } = await upload(name, bytes);
      expect((await get(artifactId)).statusCode, name).toBe(415);
    }
    if (isSipsAvailable()) {
      const apng = await upload("anim.png", makePng(8, 8, [chunk("acTL", Buffer.alloc(8))]));
      expect((await get(apng.artifactId)).statusCode).toBe(415);
    }
  });

  it.runIf(!isSipsAvailable())("returns 501 without sips", async () => {
    const { upload, get } = await setup();
    const { artifactId } = await upload("a.png", makePng(8, 8));
    expect((await get(artifactId)).statusCode).toBe(501);
  });

  it.runIf(isSipsAvailable())("resizes with alpha, revalidates with a strong ETag, and reuses the cache", async () => {
    const { upload, get } = await setup();
    const source = makePng(1000, 600);
    const { artifactId, sha256 } = await upload("big.png", source);
    const before = sipsTempDirs();

    const [first, concurrent] = await Promise.all([get(artifactId), get(artifactId)]);
    expect(first.statusCode).toBe(200);
    expect(first.headers["content-type"]).toBe("image/png");
    expect(first.headers["cache-control"]).toBe("private, no-cache");
    expect(first.headers["x-content-type-options"]).toBe("nosniff");
    expect(pngInfo(first.rawPayload)).toEqual({ width: 512, height: 307, colorType: 6 });
    expect(concurrent.rawPayload.equals(first.rawPayload)).toBe(true);
    const etag = `"${createHash("sha256").update(`${sha256}:thumb:512:sips-v1`).digest("hex")}"`;
    expect(first.headers.etag).toBe(etag);
    expect(sipsTempDirs()).toEqual(before);

    const notModified = await get(artifactId, "?size=512", { "if-none-match": etag });
    expect(notModified.statusCode).toBe(304);
    expect(notModified.rawPayload.length).toBe(0);

    const small = await get(artifactId, "?size=256", { "if-none-match": etag });
    expect(small.statusCode).toBe(200);
    expect(small.headers.etag).not.toBe(etag);
    expect(pngInfo(small.rawPayload).width).toBe(256);
  });

  it.runIf(isSipsAvailable())("never upscales, keeps JPEG orientation, and converts HEIC", async () => {
    const { upload, get } = await setup();
    const tiny = makePng(20, 10);
    const small = await get((await upload("tiny.png", tiny)).artifactId);
    expect(small.statusCode).toBe(200);
    expect(small.rawPayload.equals(tiny)).toBe(true);

    const jpeg = withOrientation(sipsConvert(makePng(1000, 600), "in.png", "jpeg"));
    const rotated = await get((await upload("rotated.jpg", jpeg)).artifactId);
    expect(rotated.statusCode).toBe(200);
    expect(rotated.headers["content-type"]).toBe("image/jpeg");
    // Pixels stay unrotated and the Orientation tag survives, so clients rotate it like the original.
    expect(rotated.rawPayload.includes(Buffer.from("011200030000000100060000", "hex"))).toBe(true);

    const heic = await upload("photo.heic", sipsConvert(makePng(1000, 600), "in.png", "heic"));
    expect(heic.mimeType).toMatch(/^image\/hei[cf]$/);
    const converted = await get(heic.artifactId);
    expect(converted.statusCode).toBe(200);
    expect(converted.headers["content-type"]).toBe("image/png");
    expect(pngInfo(converted.rawPayload).width).toBe(512);
  });

  it.runIf(isSipsAvailable())("rejects undecodable and oversized-dimension images", async () => {
    const { upload, get } = await setup();
    const signature = makePng(1, 1).subarray(0, 8);
    const broken = await upload("broken.png", Buffer.concat([signature, Buffer.from("garbage")]));
    expect((await get(broken.artifactId)).statusCode).toBe(415);

    const flood = await upload("flood.png", makePng(17_000, 2));
    expect((await get(flood.artifactId)).statusCode).toBe(413);
  });

  it.runIf(isSipsAvailable())("never serves 304 or a cached thumbnail once access or integrity is lost", async () => {
    const { ctx, upload, get, storedPath } = await setup();
    const pairing = ctx.store.devices.createPairingRequest({ origin: "http://127.0.0.1:0" });
    const paired = ctx.store.devices.consumePairingCode({
      serverId: pairing.serverId,
      code: pairing.code,
      deviceName: "Test phone",
      platform: "ios"
    });
    if (!paired.ok) throw new Error(paired.reason);
    const device = { authorization: `Bearer ${paired.token}` };
    const { artifactId } = await upload("a.png", makePng(600, 600));
    const first = await get(artifactId, "", device);
    expect(first.statusCode).toBe(200);
    const conditional = { "if-none-match": first.headers.etag as string };

    ctx.store.devices.revokeDevice(paired.device.id);
    expect((await get(artifactId, "", { ...device, ...conditional })).statusCode).toBe(401);
    expect((await get(artifactId, "", { authorization: "Bearer wrong", ...conditional })).statusCode).toBe(401);

    // Same size, different bytes: the digest no longer matches.
    const file = storedPath(artifactId);
    const original = fs.readFileSync(file);
    const tampered = Buffer.from(original);
    tampered[tampered.length - 1]! ^= 0xff;
    fs.writeFileSync(file, tampered);
    expect((await get(artifactId, "", conditional)).statusCode).toBe(404);

    fs.rmSync(file);
    fs.symlinkSync(path.join(os.tmpdir(), "elsewhere.png"), file);
    expect((await get(artifactId, "", conditional)).statusCode).toBe(404);
    fs.rmSync(file);
    expect((await get(artifactId, "", conditional)).statusCode).toBe(404);

    fs.writeFileSync(file, original);
    const db = (ctx.store as unknown as { db: DatabaseSync }).db;
    db.prepare("UPDATE artifacts SET workspace_id = 'other' WHERE id = ?").run(artifactId);
    expect((await get(artifactId, "", conditional)).statusCode).toBe(404);
    expect((await get("art_missing", "", conditional)).statusCode).toBe(404);
  });
});
