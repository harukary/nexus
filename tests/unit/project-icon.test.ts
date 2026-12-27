import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { clearProjectIconCache, readProjectIcon } from "../../src/projects/project-icon.js";

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function makeLargePng(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const rowSize = 1 + width * 4;
  const raw = Buffer.alloc(rowSize * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * rowSize;
    raw[rowStart] = 0;
    for (let x = 0; x < width; x += 1) {
      const i = rowStart + 1 + x * 4;
      raw[i] = (x * 7 + y * 13) & 0xff;
      raw[i + 1] = (x * 3 ^ y * 11) & 0xff;
      raw[i + 2] = (x * 5 + y * 17) & 0xff;
      raw[i + 3] = 255;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0))
  ]);
}

describe("readProjectIcon", () => {
  const dirs: string[] = [];
  afterEach(() => {
    clearProjectIconCache();
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  const makeRoot = () => {
    const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-icon-test-")));
    dirs.push(dir);
    return dir;
  };

  it("rejects non-image extensions, traversal, and non-image bytes", async () => {
    const root = makeRoot();
    fs.writeFileSync(path.join(root, "notes.txt"), "hello");
    fs.writeFileSync(path.join(root, "fake.png"), "not a png");
    await expect(readProjectIcon({ primaryRoot: root, iconPath: "notes.txt" })).rejects.toThrow();
    await expect(readProjectIcon({ primaryRoot: root, iconPath: "../escape.png" })).rejects.toThrow();
    await expect(readProjectIcon({ primaryRoot: root, iconPath: "fake.png" })).rejects.toThrow();
  });

  it("returns cached result and downscales large PNGs on macOS", async () => {
    const root = makeRoot();
    const bigPng = makeLargePng(512, 512);
    expect(bigPng.length).toBeGreaterThan(64 * 1024);
    const iconFile = path.join(root, "icon.png");
    fs.writeFileSync(iconFile, bigPng);

    const first = await readProjectIcon({ primaryRoot: root, iconPath: "icon.png" });
    const second = await readProjectIcon({ primaryRoot: root, iconPath: "icon.png" });
    expect(first.mimeType).toBe("image/png");
    expect(first.etag).toMatch(/^"[0-9a-f]{16}"$/);
    expect(second.buffer).toBe(first.buffer);
    if (process.platform === "darwin") {
      expect(first.buffer.length).toBeLessThan(bigPng.length);
    }

    // Mutating the file changes the stat-based cache key and ETag.
    const smallPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    fs.writeFileSync(iconFile, smallPng);
    const third = await readProjectIcon({ primaryRoot: root, iconPath: "icon.png" });
    expect(third.etag).not.toBe(first.etag);
    expect(third.buffer.equals(smallPng)).toBe(true);
  });
});
