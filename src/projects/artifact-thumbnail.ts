import fs from "node:fs";
import { isSipsAvailable, SipsBusyError, withSipsJob } from "./sips.js";

/** Bump whenever the transform changes; it is part of both the cache key and the ETag. */
export const ARTIFACT_THUMBNAIL_SPEC = "sips-v1";
export const ARTIFACT_THUMBNAIL_SIZES = [256, 512] as const;
export const DEFAULT_ARTIFACT_THUMBNAIL_SIZE = 512;

export type ArtifactThumbnailSize = (typeof ARTIFACT_THUMBNAIL_SIZES)[number];

const SOURCE_EXTENSIONS: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/heic": ".heic",
  "image/heif": ".heif"
};
/** Source formats every client can decode, so an already small one is served unchanged. */
const PASSTHROUGH_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);

const MAX_SIDE_PX = 16_384;
const MAX_PIXELS = 64_000_000;
const CACHE_MAX_ENTRIES = 64;
const CACHE_MAX_BYTES = 16 * 1024 * 1024;

export interface ArtifactThumbnail {
  buffer: Buffer;
  mimeType: string;
}

export class ArtifactThumbnailError extends Error {
  constructor(
    readonly statusCode: 413 | 415 | 501,
    readonly code: string
  ) {
    super(code);
  }
}

const cache = new Map<string, ArtifactThumbnail>();
const inFlight = new Map<string, Promise<ArtifactThumbnail>>();
let cacheBytes = 0;

export function isThumbnailSourceMime(baseMime: string): boolean {
  return Object.hasOwn(SOURCE_EXTENSIONS, baseMime);
}

/** A still thumbnail would drop the animation, so animated PNG/WebP keep their original. */
function isAnimated(buffer: Buffer, baseMime: string): boolean {
  if (baseMime === "image/webp") {
    return buffer.length > 20 && buffer.toString("ascii", 12, 16) === "VP8X" && (buffer[20]! & 0x02) !== 0;
  }
  if (baseMime === "image/png") {
    // `acTL` must precede the first `IDAT` in an APNG.
    for (let offset = 8; offset + 8 <= buffer.length; offset += 12 + buffer.readUInt32BE(offset)) {
      const type = buffer.toString("ascii", offset + 4, offset + 8);
      if (type === "acTL") return true;
      if (type === "IDAT") return false;
    }
  }
  return false;
}

function cacheSet(key: string, value: ArtifactThumbnail): void {
  if (value.buffer.length > CACHE_MAX_BYTES) return;
  cacheBytes -= cache.get(key)?.buffer.length ?? 0;
  cache.delete(key);
  cache.set(key, value);
  cacheBytes += value.buffer.length;
  for (const [oldest, entry] of cache) {
    if (cache.size <= CACHE_MAX_ENTRIES && cacheBytes <= CACHE_MAX_BYTES) break;
    cache.delete(oldest);
    cacheBytes -= entry.buffer.length;
  }
}

/**
 * `sips -Z` keeps the EXIF orientation tag without rotating pixels, so the output renders with the
 * same orientation as the original. It also upscales, hence the explicit small-image branch.
 */
async function render(source: Buffer, baseMime: string, size: ArtifactThumbnailSize): Promise<ArtifactThumbnail> {
  return withSipsJob(source, SOURCE_EXTENSIONS[baseMime]!, async ({ inputPath, outputPath, run }) => {
    const info = await run(["-g", "pixelWidth", "-g", "pixelHeight", "-g", "hasAlpha", inputPath]);
    const width = Number(/pixelWidth: (\d+)/.exec(info)?.[1] ?? 0);
    const height = Number(/pixelHeight: (\d+)/.exec(info)?.[1] ?? 0);
    if (width <= 0 || height <= 0) throw new ArtifactThumbnailError(415, "thumbnail_undecodable");
    if (width > MAX_SIDE_PX || height > MAX_SIDE_PX || width * height > MAX_PIXELS) {
      throw new ArtifactThumbnailError(413, "thumbnail_too_many_pixels");
    }
    const fits = width <= size && height <= size;
    if (fits && PASSTHROUGH_MIMES.has(baseMime)) return { buffer: source, mimeType: baseMime };

    // sips cannot write WebP: keep transparency in PNG, otherwise use the smaller JPEG.
    const format = /hasAlpha: yes/.test(info) ? "png" : "jpeg";
    await run([
      "-s", "format", format,
      ...(format === "jpeg" ? ["-s", "formatOptions", "80"] : []),
      ...(fits ? [] : ["-Z", String(size)]),
      inputPath, "--out", outputPath
    ]);
    const buffer = await fs.promises.readFile(outputPath);
    if (buffer.length === 0) throw new ArtifactThumbnailError(415, "thumbnail_undecodable");
    return { buffer, mimeType: `image/${format}` };
  });
}

/**
 * Callers must have authorized the request and verified that `source` hashes to `sha256`: the
 * cache is keyed by that digest and performs no access checks of its own.
 */
export async function getArtifactThumbnail(input: {
  source: Buffer;
  sha256: string;
  baseMime: string;
  size: ArtifactThumbnailSize;
}): Promise<ArtifactThumbnail> {
  const { source, sha256, baseMime, size } = input;
  if (!isSipsAvailable()) throw new ArtifactThumbnailError(501, "thumbnail_unavailable");
  if (!isThumbnailSourceMime(baseMime) || isAnimated(source, baseMime)) {
    throw new ArtifactThumbnailError(415, "thumbnail_unsupported_type");
  }
  const key = `${sha256}:${baseMime}:${size}:${ARTIFACT_THUMBNAIL_SPEC}`;
  const cached = cache.get(key);
  if (cached) {
    cacheSet(key, cached);
    return cached;
  }
  const existing = inFlight.get(key);
  if (existing) return existing;

  const task = render(source, baseMime, size)
    .then((result) => {
      cacheSet(key, result);
      return result;
    })
    .catch((error: unknown) => {
      if (error instanceof ArtifactThumbnailError) throw error;
      throw new ArtifactThumbnailError(501, error instanceof SipsBusyError ? "thumbnail_busy" : "thumbnail_failed");
    })
    .finally(() => inFlight.delete(key));
  inFlight.set(key, task);
  return task;
}

export function clearArtifactThumbnailCache(): void {
  cache.clear();
  cacheBytes = 0;
}
