import { Directory, File, Paths } from "expo-file-system";
import type { AuthenticatedBinary } from "@nexus/client/types";

const CACHE_NAME = "nexus-previews";
const ICON_CACHE_NAME = "nexus-project-icons";
const INDEX_FILE_NAME = "index.json";
const INDEX_VERSION = 1;
const STALE_TMP_MS = 5 * 60 * 1000;
const BLOB_NAME_RE = /^p-[a-f0-9]{16}-[a-z0-9]+\.[a-z0-9]+$/;

export const PREVIEW_MAX_BYTES = 64 * 1024 * 1024;
export const PREVIEW_MAX_FILES = 64;
export const PREVIEW_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const MAX_ICON_BYTES = 16 * 1024 * 1024;
const MAX_ICON_FILES = 64;
const ICON_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export type PreviewVariant = "thumbnail" | "thumb:512" | "audio" | "full" | "draft" | "file";

export interface PreviewScope {
  serverId: string;
  deviceId: string;
  pairingGeneration?: string;
}

export interface PreviewCacheKeyInput {
  scope: PreviewScope;
  artifactId: string;
  contentDigest?: string | null;
  variant: PreviewVariant;
}

/**
 * Persisted cache index entry. Never stores raw filenames, tokens, origins, or URLs.
 */
export interface PreviewIndexEntry {
  key: string;
  serverId: string;
  deviceId: string;
  pairingGeneration: string;
  artifactId: string;
  contentDigest: string | null;
  variant: PreviewVariant;
  etag: string | null;
  mimeType: string;
  blobName: string;
  sizeBytes: number;
  createdAt: number;
  lastAccessedAt: number;
}

interface HostPreviewIndex {
  version: typeof INDEX_VERSION;
  entries: Record<string, PreviewIndexEntry>;
}

const VALID_VARIANTS = new Set<PreviewVariant>(["thumbnail", "thumb:512", "audio", "full", "draft", "file"]);

const MIME_EXTENSIONS: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/heic": ".heic",
  "image/heif": ".heif",
  "audio/mp4": ".m4a",
  "audio/mpeg": ".mp3",
  "audio/wav": ".wav",
  "audio/ogg": ".ogg",
  "audio/flac": ".flac",
  "audio/aac": ".aac",
  "audio/webm": ".webm",
  "video/mp4": ".mp4",
  "video/quicktime": ".mov",
  "video/webm": ".webm",
  "application/pdf": ".pdf",
  "text/plain": ".txt",
  "text/markdown": ".md",
  "text/csv": ".csv",
  "application/json": ".json"
};

const ALLOWED_EXTENSIONS = new Set([
  ...Object.values(MIME_EXTENSIONS),
  ".jpeg",
  ".bin"
]);

const generations = new Map<string, number>();
const pinnedUris = new Map<string, number>();
const clearListeners = new Set<(serverId: string) => void>();
let blobSequence = 0;

const hostFolder = (serverId: string) => "host-" + encodeURIComponent(serverId);
const root = () => new Directory(Paths.cache, CACHE_NAME);
const iconRoot = () => new Directory(Paths.cache, ICON_CACHE_NAME);
const hostDir = (serverId: string) => new Directory(root(), hostFolder(serverId));

export function previewGeneration(serverId: string): number {
  return generations.get(serverId) ?? 0;
}

export function previewScopeFromProfile(profile: {
  serverId: string;
  deviceId: string;
  pairedAt?: string;
}): PreviewScope {
  return {
    serverId: profile.serverId,
    deviceId: profile.deviceId,
    ...(profile.pairedAt ? { pairingGeneration: profile.pairedAt } : {})
  };
}

export function onHostPreviewsCleared(listener: (serverId: string) => void): () => void {
  clearListeners.add(listener);
  return () => {
    clearListeners.delete(listener);
  };
}

export function pinPreview(uri: string): () => void {
  pinnedUris.set(uri, (pinnedUris.get(uri) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = (pinnedUris.get(uri) ?? 0) - 1;
    if (next <= 0) pinnedUris.delete(uri);
    else pinnedUris.set(uri, next);
  };
}

function isPinned(uri: string): boolean {
  return (pinnedUris.get(uri) ?? 0) > 0;
}

function normalizeDigest(digest: string | null | undefined): string | null {
  if (!digest) return null;
  const cleaned = digest.trim().replace(/^W\//, "").replace(/^"|"$/g, "").toLowerCase();
  if (!cleaned) return null;
  return /^[a-f0-9]{16,128}$/.test(cleaned) ? cleaned : null;
}

export function buildPreviewCacheKey(input: PreviewCacheKeyInput): string {
  const pairingGeneration = input.scope.pairingGeneration ?? "";
  const digest = normalizeDigest(input.contentDigest);
  return JSON.stringify([
    input.scope.serverId,
    input.scope.deviceId,
    pairingGeneration,
    input.artifactId,
    digest ? `sha256:${digest}` : "unverified",
    input.variant
  ]);
}

function hashKey(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x85ebca6b) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

function safeExtension(fileName: string, mimeType?: string): string {
  const baseMime = (mimeType ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (MIME_EXTENSIONS[baseMime]) return MIME_EXTENSIONS[baseMime];
  const dot = fileName.lastIndexOf(".");
  const ext = dot >= 0 ? fileName.slice(dot).toLowerCase() : "";
  return ALLOWED_EXTENSIONS.has(ext) ? ext : ".bin";
}

function iconExtension(iconPath: string, mimeType?: string): string {
  const mime = (mimeType ?? "").split(";", 1)[0]?.trim().toLowerCase();
  if (mime === "image/png") return ".png";
  if (mime === "image/jpeg") return ".jpg";
  if (mime === "image/webp") return ".webp";
  if (mime === "image/gif") return ".gif";
  const dot = iconPath.lastIndexOf(".");
  const ext = dot >= 0 ? iconPath.slice(dot).toLowerCase() : "";
  return ext === ".png" || ext === ".jpg" || ext === ".jpeg" || ext === ".webp" || ext === ".gif" ? ext : ".png";
}

function iconFileBase(scope: PreviewScope, projectId: string, rootId: string, iconPath: string): string {
  return `icon-${hashKey(`${scope.serverId}:${scope.deviceId}:${scope.pairingGeneration ?? ""}:${projectId}:${rootId}:${iconPath}`)}`;
}

function isValidIndexEntry(entry: unknown): entry is PreviewIndexEntry {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  const e = entry as Record<string, unknown>;
  return (
    typeof e.key === "string" &&
    typeof e.serverId === "string" &&
    typeof e.deviceId === "string" &&
    typeof e.pairingGeneration === "string" &&
    typeof e.artifactId === "string" &&
    (e.contentDigest === null || typeof e.contentDigest === "string") &&
    typeof e.variant === "string" &&
    VALID_VARIANTS.has(e.variant as PreviewVariant) &&
    (e.etag === null || typeof e.etag === "string") &&
    typeof e.mimeType === "string" &&
    typeof e.blobName === "string" &&
    BLOB_NAME_RE.test(e.blobName) &&
    typeof e.sizeBytes === "number" &&
    Number.isFinite(e.sizeBytes) &&
    e.sizeBytes > 0 &&
    typeof e.createdAt === "number" &&
    Number.isFinite(e.createdAt) &&
    typeof e.lastAccessedAt === "number" &&
    Number.isFinite(e.lastAccessedAt)
  );
}

function readHostIndex(dir: Directory): HostPreviewIndex {
  try {
    const indexFile = new File(dir, INDEX_FILE_NAME);
    if (!indexFile.exists) return { version: INDEX_VERSION, entries: {} };
    const parsed = JSON.parse(indexFile.textSync()) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { version: INDEX_VERSION, entries: {} };
    }
    const obj = parsed as Record<string, unknown>;
    if (obj.version !== INDEX_VERSION || !obj.entries || typeof obj.entries !== "object" || Array.isArray(obj.entries)) {
      return { version: INDEX_VERSION, entries: {} };
    }
    const entries: Record<string, PreviewIndexEntry> = {};
    for (const [k, v] of Object.entries(obj.entries as Record<string, unknown>)) {
      if (isValidIndexEntry(v) && v.key === k) {
        entries[k] = v;
      }
    }
    return { version: INDEX_VERSION, entries };
  } catch {
    return { version: INDEX_VERSION, entries: {} };
  }
}

function writeHostIndex(dir: Directory, index: HostPreviewIndex): void {
  dir.create({ intermediates: true, idempotent: true });
  const tmpName = `.tmp-index-${Date.now()}-${(++blobSequence).toString(36)}.json`;
  const tmpFile = new File(dir, tmpName);
  const finalFile = new File(dir, INDEX_FILE_NAME);
  try {
    tmpFile.create({ overwrite: true });
    tmpFile.writeSync(JSON.stringify(index));
    tmpFile.moveSync(finalFile, { overwrite: true });
  } catch (error) {
    try {
      if (tmpFile.exists) tmpFile.delete();
    } catch {
      // Best-effort cleanup of temp index file.
    }
    throw error;
  }
}

function safeDelete(file: File): void {
  try {
    if (file.exists) file.delete();
  } catch {
    // OS cache cleanup is best effort.
  }
}

function fileTimestamp(file: File): number {
  return file.lastModified ?? file.modificationTime ?? 0;
}

function isIndexedBlobValid(dir: Directory, entry: PreviewIndexEntry, now: number): File | null {
  if (!BLOB_NAME_RE.test(entry.blobName)) return null;
  if (entry.sizeBytes <= 0 || entry.sizeBytes > PREVIEW_MAX_BYTES) return null;
  if (now - entry.createdAt >= PREVIEW_MAX_AGE_MS) return null;
  const file = new File(dir, entry.blobName);
  if (!file.exists) return null;
  const size = file.size ?? 0;
  if (size <= 0 || size !== entry.sizeBytes || size > PREVIEW_MAX_BYTES) return null;
  return file;
}

function pruneDirectory(cache: Directory, keepUri: string, maxFiles: number, maxBytes: number, maxAgeMs: number): void {
  if (!cache.exists) return;
  const now = Date.now();
  const entries: File[] = [];
  for (const host of cache.list()) {
    if (!(host instanceof Directory)) continue;
    for (const entry of host.list()) {
      if (entry instanceof File) entries.push(entry);
    }
  }
  entries.sort((a, b) =>
    a.uri === keepUri ? -1 : b.uri === keepUri ? 1 : fileTimestamp(b) - fileTimestamp(a)
  );
  let bytes = 0;
  let count = 0;
  for (const entry of entries) {
    const size = entry.size ?? 0;
    const age = now - (fileTimestamp(entry) || now);
    const keep = entry.uri === keepUri || isPinned(entry.uri);
    const valid = size > 0 && age < maxAgeMs;
    if (keep || (valid && count < maxFiles && bytes + size <= maxBytes)) {
      bytes += size;
      count++;
    } else {
      safeDelete(entry);
    }
  }
}

interface PruneCandidate {
  kind: "indexed" | "adhoc";
  dir: Directory;
  file: File;
  sizeBytes: number;
  lastAccessedAt: number;
  pinned: boolean;
  index?: HostPreviewIndex;
  entryKey?: string;
}

export function prunePreviews(keepKey?: string): void {
  const cache = root();
  if (!cache.exists) return;
  const now = Date.now();
  const dirtyHosts = new Map<Directory, HostPreviewIndex>();
  const candidates: PruneCandidate[] = [];

  for (const host of cache.list()) {
    if (!(host instanceof Directory)) continue;
    const index = readHostIndex(host);
    const referencedBlobs = new Set<string>();
    let indexDirty = false;

    for (const [key, entry] of Object.entries(index.entries)) {
      const file = isIndexedBlobValid(host, entry, now);
      if (!file) {
        if (BLOB_NAME_RE.test(entry.blobName)) {
          const maybeFile = new File(host, entry.blobName);
          if (!isPinned(maybeFile.uri)) safeDelete(maybeFile);
        }
        delete index.entries[key];
        indexDirty = true;
        continue;
      }
      referencedBlobs.add(entry.blobName);
      candidates.push({
        kind: "indexed",
        dir: host,
        file,
        sizeBytes: entry.sizeBytes,
        lastAccessedAt: entry.lastAccessedAt,
        pinned: key === keepKey || isPinned(file.uri),
        index,
        entryKey: key
      });
    }

    // Handle orphaned blob files, stale temp files, and unmanaged ad-hoc files.
    for (const item of host.list()) {
      if (!(item instanceof File)) continue;
      if (item.name === INDEX_FILE_NAME) continue;
      if (item.name.startsWith(".tmp-")) {
        const ts = fileTimestamp(item);
        if (ts > 0 && now - ts >= STALE_TMP_MS) {
          safeDelete(item);
        }
        continue;
      }
      if (referencedBlobs.has(item.name)) continue;
      if (item.name.startsWith("p-") && BLOB_NAME_RE.test(item.name)) {
        if (!isPinned(item.uri)) safeDelete(item);
        continue;
      }
      const size = item.size ?? 0;
      const ts = fileTimestamp(item) || now;
      if (size <= 0 || size > PREVIEW_MAX_BYTES || now - ts >= PREVIEW_MAX_AGE_MS) {
        if (!isPinned(item.uri)) safeDelete(item);
        continue;
      }
      candidates.push({
        kind: "adhoc",
        dir: host,
        file: item,
        sizeBytes: size,
        lastAccessedAt: ts,
        pinned: isPinned(item.uri)
      });
    }

    if (indexDirty) dirtyHosts.set(host, index);
  }

  // Keep pinned entries first, then most recently accessed entries within limits.
  candidates.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return b.lastAccessedAt - a.lastAccessedAt;
  });

  let count = 0;
  let bytes = 0;
  for (const item of candidates) {
    if (item.pinned || (count < PREVIEW_MAX_FILES && bytes + item.sizeBytes <= PREVIEW_MAX_BYTES)) {
      count += 1;
      bytes += item.sizeBytes;
      continue;
    }
    safeDelete(item.file);
    if (item.kind === "indexed" && item.index && item.entryKey) {
      delete item.index.entries[item.entryKey];
      dirtyHosts.set(item.dir, item.index);
    }
  }

  for (const [dir, index] of dirtyHosts) {
    try {
      writeHostIndex(dir, index);
    } catch {
      // Best-effort index persistence during eviction.
    }
  }
}

export function readIndexedPreview(input: PreviewCacheKeyInput): { entry: PreviewIndexEntry; uri: string } | null {
  try {
    const dir = hostDir(input.scope.serverId);
    if (!dir.exists) return null;
    const key = buildPreviewCacheKey(input);
    const index = readHostIndex(dir);
    const entry = index.entries[key];
    if (!entry) return null;

    const expectedGen = input.scope.pairingGeneration ?? "";
    const expectedDigest = normalizeDigest(input.contentDigest);
    if (
      entry.serverId !== input.scope.serverId ||
      entry.deviceId !== input.scope.deviceId ||
      entry.pairingGeneration !== expectedGen ||
      entry.artifactId !== input.artifactId ||
      entry.contentDigest !== expectedDigest ||
      entry.variant !== input.variant
    ) {
      delete index.entries[key];
      writeHostIndex(dir, index);
      return null;
    }

    const file = isIndexedBlobValid(dir, entry, Date.now());
    if (!file) {
      if (BLOB_NAME_RE.test(entry.blobName)) {
        safeDelete(new File(dir, entry.blobName));
      }
      delete index.entries[key];
      writeHostIndex(dir, index);
      return null;
    }
    return { entry, uri: file.uri };
  } catch {
    return null;
  }
}

export function touchIndexedPreview(input: PreviewCacheKeyInput, etag?: string | null): void {
  try {
    const dir = hostDir(input.scope.serverId);
    if (!dir.exists) return;
    const key = buildPreviewCacheKey(input);
    const index = readHostIndex(dir);
    const entry = index.entries[key];
    if (!entry) return;
    entry.lastAccessedAt = Date.now();
    if (etag !== undefined) {
      entry.etag = etag;
    }
    writeHostIndex(dir, index);
  } catch {
    // Best-effort LRU update.
  }
}

export function deleteIndexedPreview(input: PreviewCacheKeyInput): void {
  try {
    const dir = hostDir(input.scope.serverId);
    if (!dir.exists) return;
    const key = buildPreviewCacheKey(input);
    const index = readHostIndex(dir);
    const entry = index.entries[key];
    if (!entry) return;
    delete index.entries[key];
    writeHostIndex(dir, index);
    if (BLOB_NAME_RE.test(entry.blobName)) {
      const file = new File(dir, entry.blobName);
      if (!isPinned(file.uri)) safeDelete(file);
    }
  } catch {
    // Best-effort invalidation.
  }
}

function writeIndexedBlobAndPublish(
  input: PreviewCacheKeyInput & {
    fileName: string;
    mimeType: string;
    etag?: string | null;
    generation?: number;
    expectedBytes?: number;
    writeContent: (tmpFile: File) => void;
  }
): File {
  const generation = input.generation ?? previewGeneration(input.scope.serverId);
  if (generation !== previewGeneration(input.scope.serverId)) {
    throw new Error("Host connection changed");
  }
  const key = buildPreviewCacheKey(input);
  const dir = hostDir(input.scope.serverId);
  dir.create({ intermediates: true, idempotent: true });

  const ext = safeExtension(input.fileName, input.mimeType);
  const seq = `${Date.now().toString(36)}${(++blobSequence).toString(36)}`;
  const blobName = `p-${hashKey(key)}-${seq}${ext}`;
  const tmpFile = new File(dir, `.tmp-${blobName}`);
  const finalFile = new File(dir, blobName);

  let writtenSize = 0;
  try {
    tmpFile.create({ overwrite: true });
    input.writeContent(tmpFile);
    writtenSize = tmpFile.size ?? 0;
    if (
      writtenSize <= 0 ||
      writtenSize > PREVIEW_MAX_BYTES ||
      (input.expectedBytes !== undefined && writtenSize !== input.expectedBytes)
    ) {
      throw new Error("Preview write size validation failed");
    }
    tmpFile.moveSync(finalFile, { overwrite: true });
  } catch (error) {
    safeDelete(tmpFile);
    safeDelete(finalFile);
    throw error;
  }

  // Re-verify generation right before publishing the index entry.
  if (generation !== previewGeneration(input.scope.serverId)) {
    safeDelete(finalFile);
    throw new Error("Host connection changed");
  }

  const now = Date.now();
  const baseMime = (input.mimeType.split(";", 1)[0] ?? "").trim().toLowerCase() || "application/octet-stream";
  const index = readHostIndex(dir);
  const previous = index.entries[key];
  index.entries[key] = {
    key,
    serverId: input.scope.serverId,
    deviceId: input.scope.deviceId,
    pairingGeneration: input.scope.pairingGeneration ?? "",
    artifactId: input.artifactId,
    contentDigest: normalizeDigest(input.contentDigest),
    variant: input.variant,
    etag: input.etag ?? null,
    mimeType: baseMime,
    blobName,
    sizeBytes: writtenSize,
    createdAt: now,
    lastAccessedAt: now
  };

  try {
    writeHostIndex(dir, index);
  } catch (error) {
    safeDelete(finalFile);
    throw error;
  }

  if (previous && previous.blobName !== blobName && BLOB_NAME_RE.test(previous.blobName)) {
    const oldFile = new File(dir, previous.blobName);
    if (!isPinned(oldFile.uri)) safeDelete(oldFile);
  }

  prunePreviews(key);
  return finalFile;
}

export function writeIndexedPreview(
  input: PreviewCacheKeyInput & {
    binary: AuthenticatedBinary;
    fileName: string;
    etag?: string | null;
    generation?: number;
  }
): File {
  return writeIndexedBlobAndPublish({
    ...input,
    mimeType: input.binary.mimeType,
    etag: input.etag !== undefined ? input.etag : (input.binary.etag ?? null),
    expectedBytes: input.binary.bytes.byteLength,
    writeContent: (tmpFile) => {
      tmpFile.writeSync(input.binary.bytes);
    }
  });
}

export function writeIndexedPreviewBase64(
  input: PreviewCacheKeyInput & {
    contentBase64: string;
    fileName: string;
    mimeType: string;
    etag?: string | null;
    generation?: number;
  }
): File {
  return writeIndexedBlobAndPublish({
    ...input,
    writeContent: (tmpFile) => {
      tmpFile.writeSync(input.contentBase64, { encoding: "base64" });
    }
  });
}

function createAdhocPreviewFile(fileName: string, scope: PreviewScope, generation: number): { tmp: File; final: File } {
  if (generation !== previewGeneration(scope.serverId)) throw new Error("Host connection changed");
  const dir = hostDir(scope.serverId);
  dir.create({ intermediates: true, idempotent: true });
  const ext = safeExtension(fileName);
  const seq = `${Date.now().toString(36)}-${(++blobSequence).toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const finalName = `a-${hashKey(`${scope.serverId}:${scope.deviceId}:${seq}`)}-${seq}${ext}`;
  const tmp = new File(dir, `.tmp-${finalName}`);
  const final = new File(dir, finalName);
  tmp.create({ overwrite: true });
  return { tmp, final };
}

export function writePreview(
  binary: AuthenticatedBinary,
  fileName: string,
  scope: PreviewScope,
  generation = previewGeneration(scope.serverId)
): File {
  const { tmp, final } = createAdhocPreviewFile(fileName, scope, generation);
  try {
    tmp.writeSync(binary.bytes);
    tmp.moveSync(final, { overwrite: true });
  } catch (error) {
    safeDelete(tmp);
    safeDelete(final);
    throw error;
  }
  if (generation !== previewGeneration(scope.serverId)) {
    safeDelete(final);
    throw new Error("Host connection changed");
  }
  prunePreviews();
  return final;
}

export function writePreviewBase64(
  contentBase64: string,
  fileName: string,
  scope: PreviewScope,
  generation = previewGeneration(scope.serverId)
): File {
  const { tmp, final } = createAdhocPreviewFile(fileName, scope, generation);
  try {
    tmp.writeSync(contentBase64, { encoding: "base64" });
    tmp.moveSync(final, { overwrite: true });
  } catch (error) {
    safeDelete(tmp);
    safeDelete(final);
    throw error;
  }
  if (generation !== previewGeneration(scope.serverId)) {
    safeDelete(final);
    throw new Error("Host connection changed");
  }
  prunePreviews();
  return final;
}

export function readProjectIconPreview(scope: PreviewScope, projectId: string, rootId: string, iconPath: string): string | null {
  try {
    const dir = new Directory(iconRoot(), hostFolder(scope.serverId));
    if (!dir.exists) return null;
    const prefix = iconFileBase(scope, projectId, rootId, iconPath) + ".";
    const now = Date.now();
    for (const entry of dir.list()) {
      if (!(entry instanceof File) || !entry.name.startsWith(prefix)) continue;
      const age = now - (fileTimestamp(entry) || now);
      if ((entry.size ?? 0) > 0 && age < ICON_MAX_AGE_MS) return entry.uri;
    }
    return null;
  } catch {
    return null;
  }
}

export function writeProjectIconPreview(
  binary: AuthenticatedBinary,
  scope: PreviewScope,
  projectId: string,
  rootId: string,
  iconPath: string,
  generation = previewGeneration(scope.serverId)
): File {
  if (generation !== previewGeneration(scope.serverId)) throw new Error("Host connection changed");
  const dir = new Directory(iconRoot(), hostFolder(scope.serverId));
  dir.create({ intermediates: true, idempotent: true });
  const prefix = iconFileBase(scope, projectId, rootId, iconPath) + ".";
  const fileName = prefix + iconExtension(iconPath, binary.mimeType).slice(1);
  // Remove any stale extension variant for the same icon key.
  for (const entry of dir.list()) {
    if (entry instanceof File && entry.name.startsWith(prefix) && entry.name !== fileName) {
      safeDelete(entry);
    }
  }
  const file = new File(dir, fileName);
  file.create({ overwrite: true });
  file.writeSync(binary.bytes);
  pruneDirectory(iconRoot(), file.uri, MAX_ICON_FILES, MAX_ICON_BYTES, ICON_MAX_AGE_MS);
  return file;
}

export function clearHostPreviews(serverId: string): void {
  generations.set(serverId, previewGeneration(serverId) + 1);
  for (const listener of clearListeners) {
    try {
      listener(serverId);
    } catch {
      // Listener errors must not prevent clearing disk previews.
    }
  }
  try {
    const dir = hostDir(serverId);
    const prefix = dir.uri;
    for (const uri of [...pinnedUris.keys()]) {
      if (uri.startsWith(prefix)) pinnedUris.delete(uri);
    }
  } catch {
    // Best-effort pin cleanup.
  }
  for (const base of [root(), iconRoot()]) {
    try {
      const dir = new Directory(base, hostFolder(serverId));
      if (dir.exists) dir.delete();
    } catch {
      // OS cache cleanup is best effort.
    }
  }
  clearLegacyPreviews();
}

export function clearLegacyPreviews(): void {
  try {
    for (const entry of Paths.cache.list()) {
      if (entry instanceof File && entry.name.startsWith("nexus-binary-")) {
        entry.delete();
      }
    }
  } catch {
    // Cache directory can be absent.
  }
}

export function previewExists(uri: string): boolean {
  try {
    return new File(uri).exists;
  } catch {
    return false;
  }
}
