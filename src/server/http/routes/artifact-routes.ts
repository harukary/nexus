import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { ArtifactRecord } from "../../../storage/artifact-repository.js";
import type { SqliteStore } from "../../../storage/sqlite.js";
import { actorIdFromRequest } from "../device-auth.js";
import { matchesIfNoneMatch } from "../etag.js";
import {
  ARTIFACT_THUMBNAIL_SIZES,
  ARTIFACT_THUMBNAIL_SPEC,
  ArtifactThumbnailError,
  DEFAULT_ARTIFACT_THUMBNAIL_SIZE,
  getArtifactThumbnail,
  isThumbnailSourceMime
} from "../../../projects/artifact-thumbnail.js";
import { isSipsAvailable } from "../../../projects/sips.js";
import { detectMimeType } from "../../../projects/workspace-reader.js";
import { isActiveContentMimeType, parseSingleByteRange } from "./workspace-files-routes.js";

const MAX_ARTIFACT_BYTES = 25 * 1024 * 1024;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const readFdBytes: (fd: number) => Promise<Buffer> = promisify(fs.readFile);

async function computeFdSha256(fd: number, total: number): Promise<string> {
  const hash = createHash("sha256");
  const chunkSize = 64 * 1024;
  if (total > 0) {
    const buf = Buffer.allocUnsafe(Math.min(chunkSize, total));
    let offset = 0;
    while (offset < total) {
      const toRead = Math.min(chunkSize, total - offset);
      const bytesRead = await new Promise<number>((resolve, reject) => {
        fs.read(fd, buf, 0, toRead, offset, (err, read) => {
          if (err) reject(err);
          else resolve(read);
        });
      });
      if (bytesRead <= 0) {
        throw new Error("artifact_short_read");
      }
      hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
      offset += bytesRead;
    }
  }
  return hash.digest("hex");
}

/**
 * Client-declared MIME types accepted only when byte/extension detection is inconclusive.
 * Scriptable or document types (HTML, SVG, XML, JavaScript) are never taken from the client.
 */
const CLIENT_MIME_ALLOWLIST = new Set([
  "text/plain",
  "text/markdown",
  "text/csv",
  "application/json",
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/heic",
  "image/heif",
  "video/mp4",
  "video/quicktime",
  "video/webm",
  "audio/mpeg",
  "audio/mp4",
  "audio/aac",
  "audio/wav",
  "audio/ogg",
  "audio/flac",
  "audio/webm"
]);

const uploadArtifactSchema = z
  .object({
    fileName: z.string().trim().min(1).max(255),
    mimeType: z.string().trim().min(1).max(128).optional(),
    contentBase64: z.string().min(1)
  })
  .strict();

function sanitizeFileName(raw: string): string {
  const base = path.basename(raw.replace(/\\/g, "/")).replace(/[^\w.\- ()]/g, "_").trim();
  return base || "upload.bin";
}

/** Magic-byte check for binary image/PDF/media container types so spoofed headers/extensions cannot pass as valid media. */
function detectMagicBinaryMime(buffer: Buffer): string | null {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return "image/png";
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  if (buffer.length >= 6 && (buffer.subarray(0, 6).toString("ascii") === "GIF87a" || buffer.subarray(0, 6).toString("ascii") === "GIF89a")) {
    return "image/gif";
  }
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString("ascii") === "RIFF" && buffer.subarray(8, 12).toString("ascii") === "WEBP") {
    return "image/webp";
  }
  if (buffer.length >= 5 && buffer.subarray(0, 5).toString("ascii") === "%PDF-") {
    return "application/pdf";
  }
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString("ascii") === "RIFF" && buffer.subarray(8, 12).toString("ascii") === "WAVE") {
    return "audio/wav";
  }
  if (buffer.length >= 4 && buffer.subarray(0, 4).toString("ascii") === "fLaC") {
    return "audio/flac";
  }
  if (buffer.length >= 4 && buffer.subarray(0, 4).toString("ascii") === "OggS") {
    return "audio/ogg";
  }
  if (buffer.length >= 3 && buffer.subarray(0, 3).toString("ascii") === "ID3") {
    return "audio/mpeg";
  }
  if (buffer.length >= 12 && buffer.subarray(4, 8).toString("ascii") === "ftyp") {
    const brand = buffer.subarray(8, 12).toString("ascii");
    if (brand === "heic" || brand === "heix" || brand === "hevc" || brand === "hevx") return "image/heic";
    if (brand === "mif1" || brand === "msf1") return "image/heif";
    if (brand === "qt  ") return "video/quicktime";
    if (brand === "M4A " || brand === "M4B ") return "audio/mp4";
    if (brand === "isom" || brand === "iso2" || brand === "mp41" || brand === "mp42" || brand === "avc1" || brand === "dash") {
      return "video/mp4";
    }
  }
  return null;
}

const STRICT_MAGIC_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "application/pdf"]);

/** Byte/extension detection first; strict magic-byte check for PNG/JPEG/GIF/WEBP/PDF. */
export function resolveArtifactMimeType(safeName: string, buffer: Buffer, clientMimeType: string | undefined): string {
  const magic = detectMagicBinaryMime(buffer);
  const detected = detectMimeType(safeName, buffer);
  if (magic) {
    // Allow audio/mp4 or audio/webm extensions to refine generic MP4/WebM container sniffing.
    if (magic === "video/mp4" && detected === "audio/mp4") return "audio/mp4";
    if (magic === "video/mp4" && path.extname(safeName).toLowerCase() === ".m4a") return "audio/mp4";
    return magic;
  }
  // If extension or client claims a strict magic-byte media type but bytes do not match, never trust it.
  if (STRICT_MAGIC_MIMES.has(detected)) {
    return "application/octet-stream";
  }
  if (detected !== "application/octet-stream") return detected;
  const clientBase = (clientMimeType?.split(";", 1)[0] ?? "").trim().toLowerCase();
  if (clientBase && CLIENT_MIME_ALLOWLIST.has(clientBase) && !STRICT_MAGIC_MIMES.has(clientBase)) {
    return clientBase.startsWith("text/") ? `${clientBase}; charset=utf-8` : clientBase;
  }
  return "application/octet-stream";
}

function resolveStoragePath(uploadsRoot: string, storageKey: string): string | null {
  const rootResolved = path.resolve(uploadsRoot);
  const fullPath = path.resolve(uploadsRoot, storageKey);
  return fullPath.startsWith(rootResolved + path.sep) ? fullPath : null;
}

/**
 * Opens a stored artifact inside `uploadsRoot` without following symlinks and confirms the fd is
 * the file that was checked. The caller owns the returned fd.
 */
function openStoredArtifact(
  uploadsRoot: string,
  storageKey: string
): { fd: number; realFile: string; fdStat: fs.Stats } | null {
  const fullPath = resolveStoragePath(uploadsRoot, storageKey);
  if (!fullPath) return null;
  let stat: fs.Stats;
  let realFile: string;
  try {
    const realRoot = fs.realpathSync.native(path.resolve(uploadsRoot));
    realFile = fs.realpathSync.native(fullPath);
    if (!realFile.startsWith(realRoot + path.sep)) return null;
    stat = fs.lstatSync(fullPath);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) return null;

  let fd: number;
  try {
    fd = fs.openSync(realFile, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch {
    return null;
  }
  try {
    const fdStat = fs.fstatSync(fd);
    if (fdStat.isFile() && fdStat.dev === stat.dev && fdStat.ino === stat.ino) {
      return { fd, realFile, fdStat };
    }
  } catch {
    // Fall through to close the fd.
  }
  fs.closeSync(fd);
  return null;
}

/**
 * Deletes unreferenced artifacts older than `maxAgeMs` (row first, then file),
 * and sweeps orphaned disk files under `uploadsRoot` that have no matching DB record.
 * Returns the number of artifact records + orphaned disk files removed.
 */
export function cleanupExpiredUnreferencedArtifacts(store: SqliteStore, uploadsRoot: string, maxAgeMs: number): number {
  const cutoffMs = Date.now() - maxAgeMs;
  // `created_at` uses SQLite CURRENT_TIMESTAMP format (`YYYY-MM-DD HH:MM:SS`, UTC).
  const cutoff = new Date(cutoffMs).toISOString().replace("T", " ").slice(0, 19);
  const rootResolved = path.resolve(uploadsRoot);
  const rootEntry = fs.lstatSync(rootResolved, { throwIfNoEntry: false });
  if (rootEntry && !rootEntry.isDirectory()) return 0;
  const realRoot = rootEntry ? fs.realpathSync.native(rootResolved) : null;
  let removed = 0;
  for (const record of store.artifacts.listUnreferencedOlderThan(cutoff)) {
    // Delete the DB row first so a concurrent send cannot reference an already-removed file.
    // If file removal fails, the orphan sweep below retries on the next cycle.
    if (!store.artifacts.deleteArtifact(record.id)) continue;
    removed += 1;
    const fullPath = resolveStoragePath(uploadsRoot, record.storageKey);
    if (fullPath && realRoot) {
      try {
        const realParent = fs.realpathSync.native(path.dirname(fullPath));
        if (realParent === realRoot || realParent.startsWith(realRoot + path.sep)) {
          fs.rmSync(fullPath, { force: true });
        }
      } catch {
        // Best-effort removal; orphan sweep retries on the next cleanup cycle.
      }
    }
  }

  // Sweep orphaned files on disk that are not referenced by any DB row and are older than maxAgeMs.
  if (realRoot) {
    const knownKeys = store.artifacts.listAllStorageKeys();
    const walkOrphans = (dir: string, relPrefix: string): void => {
      let entries: fs.Dirent[];
      try {
        const realDir = fs.realpathSync.native(dir);
        if (realDir !== realRoot && !realDir.startsWith(realRoot + path.sep)) return;
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const absPath = path.join(dir, entry.name);
        const relKey = relPrefix ? path.join(relPrefix, entry.name) : entry.name;
        if (entry.isDirectory()) {
          walkOrphans(absPath, relKey);
          continue;
        }
        if (!entry.isFile()) continue;
        if (knownKeys.has(relKey)) continue;
        try {
          const stat = fs.lstatSync(absPath);
          if (stat.isFile() && stat.mtimeMs < cutoffMs) {
            fs.rmSync(absPath, { force: true });
            removed += 1;
          }
        } catch {
          // Best-effort sweep; retry next startup/cleanup cycle.
        }
      }
    };
    walkOrphans(rootResolved, "");
  }

  return removed;
}

export function registerArtifactRoutes(
  secured: FastifyInstance,
  deps: {
    store: SqliteStore;
    workspaceId: string;
    uploadsRoot: string;
  }
): void {
  const ws = deps.workspaceId;

  secured.post("/api/conversations/:id/artifacts", async (request, reply) => {
    const { id: conversationId } = z.object({ id: z.string().min(1) }).parse(request.params);
    const conversation = deps.store.conversations.get(ws, conversationId);
    if (!conversation) {
      return reply.code(404).send({ error: "conversation_not_found" });
    }
    if (conversation.archivedAt) return reply.code(409).send({error:"conversation_archived"});

    const parsed = uploadArtifactSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "validation_error", issues: parsed.error.issues });
    }

    // Approximate base64 upper bound before decoding to avoid huge allocations
    if (parsed.data.contentBase64.length > Math.ceil((MAX_ARTIFACT_BYTES * 4) / 3) + 16) {
      return reply.code(413).send({ error: "artifact_too_large", maxBytes: MAX_ARTIFACT_BYTES });
    }

    const buffer = Buffer.from(parsed.data.contentBase64, "base64");
    if (buffer.length > MAX_ARTIFACT_BYTES) {
      return reply.code(413).send({ error: "artifact_too_large", maxBytes: MAX_ARTIFACT_BYTES });
    }

    const artifactId = `art_${randomUUID()}`;
    const safeName = sanitizeFileName(parsed.data.fileName);
    const ext = path.extname(safeName).slice(0, 16);
    const mimeType = resolveArtifactMimeType(safeName, buffer, parsed.data.mimeType);
    const sha256 = createHash("sha256").update(buffer).digest("hex");
    const safeConvSegment = conversationId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96);
    const storageKey = path.join(safeConvSegment, `${artifactId}${ext}`);
    const fullPath = resolveStoragePath(deps.uploadsRoot, storageKey);
    if (!fullPath) {
      return reply.code(400).send({ error: "invalid_storage_key" });
    }

    fs.mkdirSync(path.dirname(fullPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(fullPath, buffer, { mode: 0o600, flag: "wx" });

    let created: ArtifactRecord;
    try {
      created = deps.store.artifacts.createArtifact({
        id: artifactId,
        workspaceId: ws,
        conversationId,
        originalName: safeName,
        mimeType,
        sizeBytes: buffer.length,
        sha256,
        storageKey,
        uploadedBy: actorIdFromRequest(request)
      });
    } catch (error) {
      fs.rmSync(fullPath, { force: true });
      throw error;
    }

    return reply.code(201).send({
      artifactId: created.id,
      conversationId: created.conversationId,
      fileName: created.originalName,
      mimeType: created.mimeType,
      sizeBytes: created.sizeBytes,
      sha256: created.sha256,
      createdAt: created.createdAt
    });
  });

  secured.get("/api/artifacts/:id/content", async (request, reply) => {
    const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
    const record = deps.store.artifacts.getArtifact(id);
    if (!record || record.workspaceId !== ws) {
      return reply.code(404).send({ error: "artifact_not_found" });
    }
    const opened = openStoredArtifact(deps.uploadsRoot, record.storageKey);
    if (!opened) {
      return reply.code(404).send({ error: "artifact_file_missing" });
    }
    const { fd, realFile, fdStat } = opened;

    let handoff = false;
    try {
      const active = isActiveContentMimeType(record.mimeType);
      const baseMime = (record.mimeType.split(";", 1)[0] ?? "").trim().toLowerCase();
      if (active) {
        reply.header("Content-Security-Policy", "default-src 'none'; sandbox");
      }
      const safeName = record.originalName.replace(/[^\x20-\x7e]|["\\]/g, "_");
      const disposition = active ? "attachment" : "inline";
      reply.header("Content-Type", record.mimeType);
      reply.header("X-Content-Type-Options", "nosniff");
      reply.header("Accept-Ranges", "bytes");
      reply.header("Cache-Control", "private, no-store");
      reply.header("Content-Disposition", `${disposition}; filename="${safeName}"`);

      const total = fdStat.size;
      const range = parseSingleByteRange(request.headers.range, total);
      if (range.kind === "invalid") {
        reply.code(416);
        reply.header("Content-Range", `bytes */${total}`);
        return reply.send();
      }
      if (range.kind === "range") {
        reply.code(206);
        reply.header("Content-Range", `bytes ${range.start}-${range.end}/${total}`);
        reply.header("Content-Length", String(range.end - range.start + 1));
        const stream = fs.createReadStream(realFile, { fd, start: range.start, end: range.end, autoClose: true });
        handoff = true;
        return reply.send(stream);
      }

      const expectedSha256 = record.sha256.trim().toLowerCase();
      const canRevalidate =
        !active &&
        baseMime !== "application/octet-stream" &&
        SHA256_HEX_RE.test(expectedSha256) &&
        record.sizeBytes === total &&
        total <= MAX_ARTIFACT_BYTES;

      if (canRevalidate) {
        let verifiedEtag: string | null = null;
        try {
          const actualSha256 = await computeFdSha256(fd, total);
          const afterStat = fs.fstatSync(fd);
          const stable =
            afterStat.size === fdStat.size &&
            afterStat.mtimeMs === fdStat.mtimeMs &&
            afterStat.ctimeMs === fdStat.ctimeMs;
          if (stable && actualSha256 === expectedSha256) {
            verifiedEtag = `"${actualSha256}"`;
          }
        } catch {
          verifiedEtag = null;
        }
        if (verifiedEtag) {
          reply.header("Cache-Control", "private, no-cache");
          reply.header("ETag", verifiedEtag);
          if (matchesIfNoneMatch(request.headers["if-none-match"], verifiedEtag)) {
            return reply.code(304).send();
          }
        }
      }

      reply.header("Content-Length", String(total));
      if (total === 0) return reply.send(Buffer.alloc(0));
      const stream = fs.createReadStream(realFile, { fd, start: 0, autoClose: true });
      handoff = true;
      return reply.send(stream);
    } finally {
      if (!handoff) {
        try {
          fs.closeSync(fd);
        } catch {
          // Best-effort close on error/304/416/empty response.
        }
      }
    }
  });

  secured.get("/api/artifacts/:id/thumbnail", async (request, reply) => {
    const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
    const record = deps.store.artifacts.getArtifact(id);
    if (!record || record.workspaceId !== ws) {
      return reply.code(404).send({ error: "artifact_not_found" });
    }
    const requested = (request.query as { size?: unknown }).size;
    const size =
      requested === undefined
        ? DEFAULT_ARTIFACT_THUMBNAIL_SIZE
        : ARTIFACT_THUMBNAIL_SIZES.find((candidate) => String(candidate) === requested);
    if (size === undefined) {
      return reply.code(400).send({ error: "invalid_thumbnail_size", allowed: ARTIFACT_THUMBNAIL_SIZES });
    }

    const opened = openStoredArtifact(deps.uploadsRoot, record.storageKey);
    if (!opened) {
      return reply.code(404).send({ error: "artifact_file_missing" });
    }
    let source: Buffer;
    let sha256: string;
    const baseMime = (record.mimeType.split(";", 1)[0] ?? "").trim().toLowerCase();
    try {
      if (!isThumbnailSourceMime(baseMime)) {
        return reply.code(415).send({ error: "thumbnail_unsupported_type" });
      }
      if (!isSipsAvailable()) {
        return reply.code(501).send({ error: "thumbnail_unavailable" });
      }
      const total = opened.fdStat.size;
      if (total > MAX_ARTIFACT_BYTES) {
        return reply.code(413).send({ error: "artifact_too_large", maxBytes: MAX_ARTIFACT_BYTES });
      }
      // Hash and transform the same in-memory bytes, so a later file change cannot slip in.
      source = await readFdBytes(opened.fd);
      sha256 = createHash("sha256").update(source).digest("hex");
      if (source.length !== record.sizeBytes || sha256 !== record.sha256.trim().toLowerCase()) {
        return reply.code(404).send({ error: "artifact_integrity_failed" });
      }
    } finally {
      fs.closeSync(opened.fd);
    }

    // The bytes must really be the declared raster type before an image decoder sees them.
    const magic = detectMagicBinaryMime(source);
    const isHeif = (mime: string | null) => mime === "image/heic" || mime === "image/heif";
    if (magic !== baseMime && !(isHeif(magic) && isHeif(baseMime))) {
      return reply.code(415).send({ error: "thumbnail_unsupported_type" });
    }

    const etag = `"${createHash("sha256").update(`${sha256}:thumb:${size}:${ARTIFACT_THUMBNAIL_SPEC}`).digest("hex")}"`;
    if (matchesIfNoneMatch(request.headers["if-none-match"], etag)) {
      return reply.header("Cache-Control", "private, no-cache").header("ETag", etag).code(304).send();
    }
    try {
      const thumbnail = await getArtifactThumbnail({ source, sha256, baseMime, size });
      reply.header("Cache-Control", "private, no-cache");
      reply.header("ETag", etag);
      reply.header("Content-Type", thumbnail.mimeType);
      reply.header("X-Content-Type-Options", "nosniff");
      reply.header("Content-Disposition", "inline");
      return reply.send(thumbnail.buffer);
    } catch (error) {
      if (!(error instanceof ArtifactThumbnailError)) throw error;
      reply.header("Cache-Control", "private, no-store");
      return reply.code(error.statusCode).send({ error: error.code });
    }
  });
}
