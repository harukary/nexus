import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  readFileNoFollow,
  resolveWorkspaceFile,
  WorkspaceReadError
} from "./workspace-reader.js";
import { isSipsAvailable, withSipsJob } from "./sips.js";

export const PROJECT_ICON_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const THUMBNAIL_MAX_PX = 128;
const THUMBNAIL_MIN_BYTES = 64 * 1024;
const MAX_SOURCE_BYTES = 16 * 1024 * 1024;
const CACHE_MAX_ENTRIES = 64;

export interface ProjectIconResult {
  buffer: Buffer;
  mimeType: string;
  etag: string;
}

const iconCache = new Map<string, ProjectIconResult>();
const inFlight = new Map<string, Promise<ProjectIconResult>>();

function cacheGet(key: string): ProjectIconResult | undefined {
  const entry = iconCache.get(key);
  if (!entry) return undefined;
  // Refresh insertion order for LRU eviction.
  iconCache.delete(key);
  iconCache.set(key, entry);
  return entry;
}

function cacheSet(key: string, value: ProjectIconResult): void {
  if (iconCache.has(key)) iconCache.delete(key);
  iconCache.set(key, value);
  while (iconCache.size > CACHE_MAX_ENTRIES) {
    const oldest = iconCache.keys().next().value;
    if (oldest === undefined) break;
    iconCache.delete(oldest);
  }
}

async function generateMacThumbnail(rawBuffer: Buffer, ext: string): Promise<Buffer | null> {
  if (!isSipsAvailable()) return null;
  try {
    return await withSipsJob(rawBuffer, ext, async ({ inputPath, outputPath, run }) => {
      await run(["-s", "format", "png", "-Z", String(THUMBNAIL_MAX_PX), inputPath, "--out", outputPath]);
      const out = await fs.promises.readFile(outputPath);
      return out.length > 0 ? out : null;
    });
  } catch {
    return null;
  }
}

export function clearProjectIconCache(): void {
  iconCache.clear();
  inFlight.clear();
}

function sniffImageMime(buf: Buffer): string | null {
  if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length >= 4 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return "image/gif";
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

export async function readProjectIcon(input: {
  primaryRoot: string;
  iconPath: string;
}): Promise<ProjectIconResult> {
  const ext = path.posix.extname(input.iconPath).toLowerCase();
  if (!PROJECT_ICON_EXTS.has(ext)) {
    throw new WorkspaceReadError("forbidden_path", "invalid project icon extension");
  }
  const entry = resolveWorkspaceFile(input.primaryRoot, input.iconPath, "deny");
  const cacheKey = `${entry.fullPath}:${entry.stat.ino}:${entry.stat.size}:${Math.trunc(entry.stat.mtimeMs)}:${THUMBNAIL_MAX_PX}`;
  const cached = cacheGet(cacheKey);
  if (cached) return cached;

  const existing = inFlight.get(cacheKey);
  if (existing) return existing;

  const task = (async (): Promise<ProjectIconResult> => {
    const { buffer: rawBuffer } = readFileNoFollow(input.primaryRoot, entry.fullPath, MAX_SOURCE_BYTES);
    const detectedMime = sniffImageMime(rawBuffer);
    if (!detectedMime) {
      throw new WorkspaceReadError("forbidden_path", "project icon is not a supported image");
    }

    let buffer = rawBuffer;
    let mimeType = detectedMime;
    if (rawBuffer.length > THUMBNAIL_MIN_BYTES && detectedMime !== "image/gif") {
      const thumb = await generateMacThumbnail(rawBuffer, ext);
      if (thumb) {
        buffer = thumb;
        mimeType = "image/png";
      }
    }

    const etag = `"${createHash("sha256").update(buffer).digest("hex").slice(0, 16)}"`;
    const result: ProjectIconResult = { buffer, mimeType, etag };
    cacheSet(cacheKey, result);
    return result;
  })().finally(() => {
    inFlight.delete(cacheKey);
  });

  inFlight.set(cacheKey, task);
  return task;
}
