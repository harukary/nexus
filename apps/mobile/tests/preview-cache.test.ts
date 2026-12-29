import { beforeEach, describe, expect, it, vi } from "vitest";
import { NexusApiClient } from "@nexus/client/client";

type MockFileNode = {
  kind: "file";
  data: Uint8Array;
  lastModified: number;
};

type MockDirNode = {
  kind: "dir";
  entries: Set<string>;
};

const fsStore = new Map<string, MockFileNode | MockDirNode>();
let failNextWrite: ((path: string) => Error | null) | null = null;
let writePartialNext: number | null = null;

const normalizeUri = (parts: Array<string | { uri: string }>): string => {
  const raw = parts
    .map((part) => (typeof part === "string" ? part : part.uri))
    .join("/")
    .replace(/^file:\/\//, "");
  const segments: string[] = [];
  for (const seg of raw.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") segments.pop();
    else segments.push(seg);
  }
  return `file:///${segments.join("/")}`;
};

const parentOf = (uri: string): string => {
  const clean = uri.replace(/\/$/, "");
  const idx = clean.lastIndexOf("/");
  return idx <= "file://".length ? "file:///" : clean.slice(0, idx);
};

const baseNameOf = (uri: string): string => {
  const clean = uri.replace(/\/$/, "");
  return clean.slice(clean.lastIndexOf("/") + 1);
};

function ensureDir(uri: string): MockDirNode {
  const existing = fsStore.get(uri);
  if (existing && existing.kind === "dir") return existing;
  if (uri !== "file:///") {
    const parent = ensureDir(parentOf(uri));
    parent.entries.add(baseNameOf(uri));
  }
  const node: MockDirNode = { kind: "dir", entries: new Set() };
  fsStore.set(uri, node);
  return node;
}

function removeRecursive(uri: string): void {
  const node = fsStore.get(uri);
  if (!node) return;
  if (node.kind === "dir") {
    for (const child of [...node.entries]) {
      removeRecursive(`${uri}/${child}`);
    }
  }
  fsStore.delete(uri);
  const parent = fsStore.get(parentOf(uri));
  if (parent && parent.kind === "dir") {
    parent.entries.delete(baseNameOf(uri));
  }
}

vi.mock("expo-file-system", () => {
  class MockDirectory {
    readonly uri: string;
    constructor(...parts: Array<string | { uri: string }>) {
      this.uri = normalizeUri(parts);
    }
    get name(): string {
      return baseNameOf(this.uri);
    }
    get exists(): boolean {
      return fsStore.get(this.uri)?.kind === "dir";
    }
    create(options?: { intermediates?: boolean; idempotent?: boolean }): void {
      if (this.exists) {
        if (options?.idempotent) return;
        throw new Error(`Directory already exists: ${this.uri}`);
      }
      if (options?.intermediates) {
        ensureDir(this.uri);
        return;
      }
      const parent = fsStore.get(parentOf(this.uri));
      if (!parent || parent.kind !== "dir") {
        throw new Error(`Parent missing: ${parentOf(this.uri)}`);
      }
      parent.entries.add(this.name);
      fsStore.set(this.uri, { kind: "dir", entries: new Set() });
    }
    list(): Array<MockDirectory | MockFile> {
      const node = fsStore.get(this.uri);
      if (!node || node.kind !== "dir") return [];
      const out: Array<MockDirectory | MockFile> = [];
      for (const child of node.entries) {
        const childUri = `${this.uri}/${child}`;
        const childNode = fsStore.get(childUri);
        if (childNode?.kind === "dir") out.push(new MockDirectory(childUri));
        else if (childNode?.kind === "file") out.push(new MockFile(childUri));
      }
      return out;
    }
    delete(): void {
      if (!this.exists) throw new Error(`Directory missing: ${this.uri}`);
      removeRecursive(this.uri);
    }
  }

  class MockFile {
    readonly uri: string;
    constructor(...parts: Array<string | { uri: string }>) {
      this.uri = normalizeUri(parts);
    }
    get name(): string {
      return baseNameOf(this.uri);
    }
    get exists(): boolean {
      return fsStore.get(this.uri)?.kind === "file";
    }
    get size(): number {
      const node = fsStore.get(this.uri);
      return node?.kind === "file" ? node.data.byteLength : 0;
    }
    get modificationTime(): number | null {
      const node = fsStore.get(this.uri);
      return node?.kind === "file" ? node.lastModified : null;
    }
    get lastModified(): number | null {
      return this.modificationTime;
    }
    create(options?: { overwrite?: boolean; intermediates?: boolean }): void {
      if (options?.intermediates) ensureDir(parentOf(this.uri));
      const parent = fsStore.get(parentOf(this.uri));
      if (!parent || parent.kind !== "dir") {
        throw new Error(`Parent missing: ${parentOf(this.uri)}`);
      }
      if (this.exists && !options?.overwrite) {
        throw new Error(`File already exists: ${this.uri}`);
      }
      parent.entries.add(this.name);
      fsStore.set(this.uri, { kind: "file", data: new Uint8Array(0), lastModified: Date.now() });
    }
    writeSync(content: string | Uint8Array | ArrayBuffer, options?: { encoding?: "utf8" | "base64" }): void {
      const err = failNextWrite?.(this.uri);
      if (err) {
        failNextWrite = null;
        throw err;
      }
      let bytes: Uint8Array;
      if (typeof content === "string") {
        bytes = options?.encoding === "base64"
          ? new Uint8Array(Buffer.from(content, "base64"))
          : new Uint8Array(Buffer.from(content, "utf8"));
      } else if (content instanceof ArrayBuffer) {
        bytes = new Uint8Array(content);
      } else {
        bytes = new Uint8Array(content);
      }
      if (writePartialNext !== null) {
        bytes = bytes.subarray(0, writePartialNext);
        writePartialNext = null;
      }
      const parent = ensureDir(parentOf(this.uri));
      parent.entries.add(this.name);
      fsStore.set(this.uri, { kind: "file", data: bytes, lastModified: Date.now() });
    }
    write(content: string | Uint8Array | ArrayBuffer, options?: { encoding?: "utf8" | "base64" }): Promise<void> {
      this.writeSync(content, options);
      return Promise.resolve();
    }
    textSync(): string {
      const node = fsStore.get(this.uri);
      if (!node || node.kind !== "file") throw new Error(`File missing: ${this.uri}`);
      return Buffer.from(node.data).toString("utf8");
    }
    moveSync(destination: MockFile, options?: { overwrite?: boolean }): void {
      const node = fsStore.get(this.uri);
      if (!node || node.kind !== "file") throw new Error(`Source missing: ${this.uri}`);
      if (destination.exists && !options?.overwrite) {
        throw new Error(`Destination exists: ${destination.uri}`);
      }
      const destParent = ensureDir(parentOf(destination.uri));
      destParent.entries.add(destination.name);
      fsStore.set(destination.uri, node);
      removeRecursive(this.uri);
    }
    delete(): void {
      if (!this.exists) throw new Error(`File missing: ${this.uri}`);
      removeRecursive(this.uri);
    }
  }

  return {
    Directory: MockDirectory,
    File: MockFile,
    Paths: {
      cache: new MockDirectory("file:///cache")
    }
  };
});

const SCOPE_A = { serverId: "server-a", deviceId: "dev-1", pairingGeneration: "2026-01-01T00:00:00Z" };

function pngBytes(seed: number, length = 16): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(new ArrayBuffer(length));
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  for (let i = 8; i < length; i += 1) bytes[i] = (seed + i) & 0xff;
  return bytes;
}

function indexUriFor(serverId: string): string {
  return `file:///cache/nexus-previews/host-${encodeURIComponent(serverId)}/index.json`;
}

function readRawIndex(serverId: string): { version: number; entries: Record<string, Record<string, unknown>> } | null {
  const node = fsStore.get(indexUriFor(serverId));
  if (!node || node.kind !== "file") return null;
  return JSON.parse(Buffer.from(node.data).toString("utf8")) as {
    version: number;
    entries: Record<string, Record<string, unknown>>;
  };
}

describe("previewCache (D1)", () => {
  beforeEach(() => {
    fsStore.clear();
    ensureDir("file:///cache");
    failNextWrite = null;
    writePartialNext = null;
    vi.useRealTimers();
    vi.resetModules();
  });

  it("persists an opaque index with no raw filenames or tokens and isolates all 6 key fields", async () => {
    const cache = await import("../src/state/previewCache");
    const secretFileName = "confidential-passport-scan.png";
    const bytesA = pngBytes(1);
    const bytesB = pngBytes(2);

    const fileA = cache.writeIndexedPreview({
      scope: SCOPE_A,
      artifactId: "art-1",
      contentDigest: "a".repeat(64),
      variant: "thumbnail",
      binary: { bytes: bytesA, mimeType: "image/png", sizeBytes: bytesA.byteLength, etag: `"${"a".repeat(64)}"` },
      fileName: secretFileName
    });

    // Raw filename must never appear in the blob path or persisted index.
    expect(fileA.uri).not.toContain("confidential");
    expect(fileA.uri).not.toContain("passport");
    const rawIndex = Buffer.from((fsStore.get(indexUriFor(SCOPE_A.serverId)) as MockFileNode).data).toString("utf8");
    expect(rawIndex).not.toContain("confidential");
    expect(rawIndex).not.toContain("passport");
    expect(rawIndex).not.toContain("nx_dev_");
    expect(rawIndex).not.toContain("https://");

    // Different values for each of the 6 key dimensions must remain isolated.
    const variants: Array<Parameters<typeof cache.buildPreviewCacheKey>[0]> = [
      { scope: { ...SCOPE_A, serverId: "server-b" }, artifactId: "art-1", contentDigest: "a".repeat(64), variant: "thumbnail" },
      { scope: { ...SCOPE_A, deviceId: "dev-2" }, artifactId: "art-1", contentDigest: "a".repeat(64), variant: "thumbnail" },
      { scope: { ...SCOPE_A, pairingGeneration: "2026-02-02T00:00:00Z" }, artifactId: "art-1", contentDigest: "a".repeat(64), variant: "thumbnail" },
      { scope: SCOPE_A, artifactId: "art-2", contentDigest: "a".repeat(64), variant: "thumbnail" },
      { scope: SCOPE_A, artifactId: "art-1", contentDigest: "b".repeat(64), variant: "thumbnail" },
      { scope: SCOPE_A, artifactId: "art-1", contentDigest: null, variant: "thumbnail" },
      { scope: SCOPE_A, artifactId: "art-1", contentDigest: "a".repeat(64), variant: "audio" }
    ];
    const baseKey = cache.buildPreviewCacheKey({
      scope: SCOPE_A,
      artifactId: "art-1",
      contentDigest: "a".repeat(64),
      variant: "thumbnail"
    });
    for (const candidate of variants) {
      expect(cache.buildPreviewCacheKey(candidate)).not.toBe(baseKey);
      expect(cache.readIndexedPreview(candidate)).toBeNull();
    }

    // Writing a different digest or unknown digest must not overwrite the original entry.
    cache.writeIndexedPreview({
      scope: SCOPE_A,
      artifactId: "art-1",
      contentDigest: null,
      variant: "thumbnail",
      binary: { bytes: bytesB, mimeType: "image/png", sizeBytes: bytesB.byteLength },
      fileName: "other.png"
    });
    expect(cache.readIndexedPreview({
      scope: SCOPE_A,
      artifactId: "art-1",
      contentDigest: "a".repeat(64),
      variant: "thumbnail"
    })?.uri).toBe(fileA.uri);
  });

  it("enforces 64-entry count limit, LRU eviction, 24h TTL, and preserves pinned entries", async () => {
    vi.useFakeTimers();
    const baseTime = new Date("2026-12-01T00:00:00Z").getTime();
    vi.setSystemTime(baseTime);

    const cache = await import("../src/state/previewCache");
    expect(cache.PREVIEW_MAX_FILES).toBe(64);
    expect(cache.PREVIEW_MAX_BYTES).toBe(64 * 1024 * 1024);
    expect(cache.PREVIEW_MAX_AGE_MS).toBe(24 * 60 * 60 * 1000);

    const uris = new Map<string, string>();
    for (let i = 0; i < 64; i += 1) {
      vi.setSystemTime(baseTime + i * 10);
      const id = `art-${i}`;
      const file = cache.writeIndexedPreview({
        scope: SCOPE_A,
        artifactId: id,
        variant: "thumbnail",
        binary: { bytes: pngBytes(i), mimeType: "image/png", sizeBytes: 16 },
        fileName: `${id}.png`
      });
      uris.set(id, file.uri);
    }

    // Pin art-0 (oldest) and touch art-1 so art-2 becomes the LRU eviction victim.
    const unpinZero = cache.pinPreview(uris.get("art-0")!);
    vi.setSystemTime(baseTime + 1000);
    cache.touchIndexedPreview({ scope: SCOPE_A, artifactId: "art-1", variant: "thumbnail" });

    vi.setSystemTime(baseTime + 2000);
    cache.writeIndexedPreview({
      scope: SCOPE_A,
      artifactId: "art-64",
      variant: "thumbnail",
      binary: { bytes: pngBytes(64), mimeType: "image/png", sizeBytes: 16 },
      fileName: "art-64.png"
    });

    expect(cache.readIndexedPreview({ scope: SCOPE_A, artifactId: "art-0", variant: "thumbnail" })).not.toBeNull();
    expect(cache.readIndexedPreview({ scope: SCOPE_A, artifactId: "art-1", variant: "thumbnail" })).not.toBeNull();
    expect(cache.readIndexedPreview({ scope: SCOPE_A, artifactId: "art-2", variant: "thumbnail" })).toBeNull();
    expect(cache.readIndexedPreview({ scope: SCOPE_A, artifactId: "art-64", variant: "thumbnail" })).not.toBeNull();
    unpinZero();

    // Advance past 24h TTL: entries expire and are cleaned up on read.
    vi.setSystemTime(baseTime + 24 * 60 * 60 * 1000 + 5000);
    expect(cache.readIndexedPreview({ scope: SCOPE_A, artifactId: "art-64", variant: "thumbnail" })).toBeNull();
  });

  it("enforces total 64 MiB byte cap across entries", async () => {
    const cache = await import("../src/state/previewCache");
    const chunk = new Uint8Array(25 * 1024 * 1024);
    cache.writeIndexedPreview({
      scope: SCOPE_A,
      artifactId: "big-1",
      variant: "full",
      binary: { bytes: chunk, mimeType: "application/octet-stream", sizeBytes: chunk.byteLength },
      fileName: "big1.bin"
    });
    cache.writeIndexedPreview({
      scope: SCOPE_A,
      artifactId: "big-2",
      variant: "full",
      binary: { bytes: chunk, mimeType: "application/octet-stream", sizeBytes: chunk.byteLength },
      fileName: "big2.bin"
    });
    cache.writeIndexedPreview({
      scope: SCOPE_A,
      artifactId: "big-3",
      variant: "full",
      binary: { bytes: chunk, mimeType: "application/octet-stream", sizeBytes: chunk.byteLength },
      fileName: "big3.bin"
    });

    // Total 75 MiB exceeds 64 MiB cap, so oldest (big-1) must be evicted.
    expect(cache.readIndexedPreview({ scope: SCOPE_A, artifactId: "big-1", variant: "full" })).toBeNull();
    expect(cache.readIndexedPreview({ scope: SCOPE_A, artifactId: "big-2", variant: "full" })).not.toBeNull();
    expect(cache.readIndexedPreview({ scope: SCOPE_A, artifactId: "big-3", variant: "full" })).not.toBeNull();
  });

  it("publishes index entry only after file write completes and cleans up failed writes", async () => {
    const cache = await import("../src/state/previewCache");
    const keyInput = { scope: SCOPE_A, artifactId: "art-fail", variant: "thumbnail" as const };
    const bytes = pngBytes(7, 32);

    // 1. Write throws -> no index entry, no leftover temp file.
    failNextWrite = () => new Error("disk full");
    expect(() =>
      cache.writeIndexedPreview({
        ...keyInput,
        binary: { bytes, mimeType: "image/png", sizeBytes: bytes.byteLength },
        fileName: "a.png"
      })
    ).toThrow("disk full");
    expect(cache.readIndexedPreview(keyInput)).toBeNull();
    expect(readRawIndex(SCOPE_A.serverId)).toBeNull();

    // 2. Partial write -> size check fails, temp deleted, index not published.
    writePartialNext = 10;
    expect(() =>
      cache.writeIndexedPreview({
        ...keyInput,
        binary: { bytes, mimeType: "image/png", sizeBytes: bytes.byteLength },
        fileName: "a.png"
      })
    ).toThrow("Preview write size validation failed");
    expect(cache.readIndexedPreview(keyInput)).toBeNull();
    const hostPath = `file:///cache/nexus-previews/host-${encodeURIComponent(SCOPE_A.serverId)}`;
    const hostNode = fsStore.get(hostPath) as MockDirNode | undefined;
    expect([...(hostNode?.entries ?? [])]).toEqual([]);
  });

  it("falls back cleanly when index JSON is corrupted or blob is missing/altered", async () => {
    const cache = await import("../src/state/previewCache");
    const keyInput = { scope: SCOPE_A, artifactId: "art-corrupt", variant: "thumbnail" as const };
    const file = cache.writeIndexedPreview({
      ...keyInput,
      binary: { bytes: pngBytes(9, 20), mimeType: "image/png", sizeBytes: 20 },
      fileName: "ok.png"
    });

    // Mutate blob size to simulate corruption.
    const node = fsStore.get(file.uri) as MockFileNode;
    node.data = new Uint8Array(5);
    expect(cache.readIndexedPreview(keyInput)).toBeNull();
    expect(fsStore.has(file.uri)).toBe(false);

    // Re-create then delete blob directly.
    const file2 = cache.writeIndexedPreview({
      ...keyInput,
      binary: { bytes: pngBytes(9, 20), mimeType: "image/png", sizeBytes: 20 },
      fileName: "ok.png"
    });
    fsStore.delete(file2.uri);
    expect(cache.readIndexedPreview(keyInput)).toBeNull();

    // Corrupt index.json with invalid JSON.
    fsStore.set(indexUriFor(SCOPE_A.serverId), {
      kind: "file",
      data: new Uint8Array(Buffer.from("{not-valid-json")),
      lastModified: Date.now()
    });
    expect(cache.readIndexedPreview(keyInput)).toBeNull();
    const rewritten = cache.writeIndexedPreview({
      ...keyInput,
      binary: { bytes: pngBytes(10, 20), mimeType: "image/png", sizeBytes: 20 },
      fileName: "recovered.png"
    });
    expect(cache.readIndexedPreview(keyInput)?.uri).toBe(rewritten.uri);
  });

  it("clears host previews on revocation/re-pairing without affecting other hosts", async () => {
    const cache = await import("../src/state/previewCache");
    const scopeB = { serverId: "server-b", deviceId: "dev-b", pairingGeneration: "2026-01-01T00:00:00Z" };
    const inputA = { scope: SCOPE_A, artifactId: "art-a", variant: "thumbnail" as const };
    const inputB = { scope: scopeB, artifactId: "art-b", variant: "thumbnail" as const };

    cache.writeIndexedPreview({
      ...inputA,
      binary: { bytes: pngBytes(1), mimeType: "image/png", sizeBytes: 16 },
      fileName: "a.png"
    });
    cache.writeIndexedPreview({
      ...inputB,
      binary: { bytes: pngBytes(2), mimeType: "image/png", sizeBytes: 16 },
      fileName: "b.png"
    });

    const genBefore = cache.previewGeneration(SCOPE_A.serverId);
    cache.clearHostPreviews(SCOPE_A.serverId);

    expect(cache.previewGeneration(SCOPE_A.serverId)).toBe(genBefore + 1);
    expect(cache.readIndexedPreview(inputA)).toBeNull();
    expect(cache.readIndexedPreview(inputB)).not.toBeNull();
  });
});

describe("previewLoader cold-start revalidation & races (D1)", () => {
  beforeEach(() => {
    fsStore.clear();
    ensureDir("file:///cache");
    failNextWrite = null;
    writePartialNext = null;
    vi.resetModules();
  });

  it("deduplicates in-flight loads and rejects stale results after clearHostPreviews", async () => {
    const cache = await import("../src/state/previewCache");
    const loader = await import("../src/state/previewLoader");
    const keyInput = { scope: SCOPE_A, artifactId: "art-race", variant: "thumbnail" as const };
    let release!: (res: Response) => void;
    const fetchImpl = vi.fn(() => new Promise<Response>((resolve) => { release = resolve; }));
    const client = new NexusApiClient({
      origin: "https://host.test",
      token: "nx_dev_test",
      fetchImpl: fetchImpl as unknown as typeof fetch
    });

    const p1 = loader.loadVerifiedPreviewUri({
      apiClient: client,
      keyInput,
      fileName: "race.png",
      maxBytes: 1024,
      isAllowedMime: (m) => m === "image/png"
    });
    const p2 = loader.loadVerifiedPreviewUri({
      apiClient: client,
      keyInput,
      fileName: "race.png",
      maxBytes: 1024,
      isAllowedMime: (m) => m === "image/png"
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    // Revoke/re-pair while request is in flight.
    cache.clearHostPreviews(SCOPE_A.serverId);
    release(new Response(pngBytes(3), { status: 200, headers: { "content-type": "image/png", etag: '"v1"' } }));

    expect(await p1).toBeNull();
    expect(await p2).toBeNull();
    expect(cache.readIndexedPreview(keyInput)).toBeNull();
    expect(loader.readSessionVerifiedPreviewUri(keyInput)).toBeNull();
  });

  it("revalidates persisted entries on cold start: 304 reuses, 200 updates, 401/403/404 rejects & deletes", async () => {
    const keyInput = { scope: SCOPE_A, artifactId: "art-cold", variant: "thumbnail" as const };
    const etagV1 = `"${"1".repeat(64)}"`;
    const etagV2 = `"${"2".repeat(64)}"`;

    // Session 1: fetch and persist to disk.
    let cache = await import("../src/state/previewCache");
    let loader = await import("../src/state/previewLoader");
    const initialFetch = vi.fn(async () =>
      new Response(pngBytes(11), { status: 200, headers: { "content-type": "image/png", etag: etagV1 } })
    );
    const client1 = new NexusApiClient({
      origin: "https://host.test",
      token: "nx_dev_test",
      fetchImpl: initialFetch as unknown as typeof fetch
    });
    const uriV1 = await loader.loadVerifiedPreviewUri({
      apiClient: client1,
      keyInput,
      fileName: "cold.png",
      maxBytes: 1024,
      isAllowedMime: (m) => m === "image/png"
    });
    expect(uriV1).toBeTruthy();

    // Cold start (module reset clears in-memory sessionVerified; mock filesystem persists).
    vi.resetModules();
    cache = await import("../src/state/previewCache");
    loader = await import("../src/state/previewLoader");
    expect(loader.readSessionVerifiedPreviewUri(keyInput)).toBeNull();
    expect(cache.readIndexedPreview(keyInput)?.uri).toBe(uriV1);

    // 304 Not Modified reuses persisted file and sends If-None-Match.
    const revalidate304 = vi.fn(async (_url: string, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string> | undefined;
      expect(headers?.["If-None-Match"]).toBe(etagV1);
      return new Response(null, { status: 304, headers: { etag: etagV1 } });
    });
    const uri304 = await loader.loadVerifiedPreviewUri({
      apiClient: new NexusApiClient({ origin: "https://host.test", token: "nx_dev_test", fetchImpl: revalidate304 as unknown as typeof fetch }),
      keyInput,
      fileName: "cold.png",
      maxBytes: 1024,
      isAllowedMime: (m) => m === "image/png"
    });
    expect(uri304).toBe(uriV1);
    expect(revalidate304).toHaveBeenCalledTimes(1);
    expect(loader.readSessionVerifiedPreviewUri(keyInput)).toBe(uriV1);

    // Next cold start with transient network failure must NOT display unverified disk file.
    vi.resetModules();
    cache = await import("../src/state/previewCache");
    loader = await import("../src/state/previewLoader");
    const offlineFetch = vi.fn(async () => { throw new Error("offline"); });
    expect(await loader.loadVerifiedPreviewUri({
      apiClient: new NexusApiClient({ origin: "https://host.test", token: "nx_dev_test", fetchImpl: offlineFetch as unknown as typeof fetch }),
      keyInput,
      fileName: "cold.png",
      maxBytes: 1024,
      isAllowedMime: (m) => m === "image/png"
    })).toBeNull();
    expect(cache.readIndexedPreview(keyInput)?.uri).toBe(uriV1);

    // 200 OK replaces persisted blob and etag.
    const fetch200 = vi.fn(async () =>
      new Response(pngBytes(22, 24), { status: 200, headers: { "content-type": "image/png", etag: etagV2 } })
    );
    const uriV2 = await loader.loadVerifiedPreviewUri({
      apiClient: new NexusApiClient({ origin: "https://host.test", token: "nx_dev_test", fetchImpl: fetch200 as unknown as typeof fetch }),
      keyInput,
      fileName: "cold.png",
      maxBytes: 1024,
      isAllowedMime: (m) => m === "image/png"
    });
    expect(uriV2).toBeTruthy();
    expect(uriV2).not.toBe(uriV1);
    expect(cache.readIndexedPreview(keyInput)?.entry.etag).toBe(etagV2);

    // 401, 403, and 404 each reject display and delete persisted disk entry.
    for (const status of [401, 403, 404] as const) {
      vi.resetModules();
      const { NexusApiClient: ReloadedClient } = await import("@nexus/client/client");
      cache = await import("../src/state/previewCache");
      loader = await import("../src/state/previewLoader");
      cache.writeIndexedPreview({
        ...keyInput,
        binary: { bytes: pngBytes(33), mimeType: "image/png", sizeBytes: 16, etag: etagV2 },
        fileName: "cold.png"
      });
      const onUnauthorized = vi.fn();
      const rejectFetch = vi.fn(async () => new Response("denied", { status }));
      const resolved = await loader.loadVerifiedPreviewUri({
        apiClient: new ReloadedClient({
          origin: "https://host.test",
          token: "nx_dev_test",
          onUnauthorized,
          fetchImpl: rejectFetch as unknown as typeof fetch
        }),
        keyInput,
        fileName: "cold.png",
        maxBytes: 1024,
        isAllowedMime: (m) => m === "image/png"
      });
      expect(resolved).toBeNull();
      expect(cache.readIndexedPreview(keyInput)).toBeNull();
      expect(onUnauthorized).toHaveBeenCalledTimes(status === 401 ? 1 : 0);
    }
  });

  it("refetches unconditionally when 304 arrives after disk file vanished mid-flight", async () => {
    const cache = await import("../src/state/previewCache");
    const loader = await import("../src/state/previewLoader");
    const keyInput = { scope: SCOPE_A, artifactId: "art-vanish", variant: "thumbnail" as const };
    const seeded = cache.writeIndexedPreview({
      ...keyInput,
      binary: { bytes: pngBytes(5), mimeType: "image/png", sizeBytes: 16, etag: '"v1"' },
      fileName: "vanish.png"
    });

    const fetchImpl = vi
      .fn()
      .mockImplementationOnce(async () => {
        fsStore.delete(seeded.uri);
        return new Response(null, { status: 304, headers: { etag: '"v1"' } });
      })
      .mockImplementationOnce(async () =>
        new Response(pngBytes(6, 20), { status: 200, headers: { "content-type": "image/png", etag: '"v2"' } })
      );

    const uri = await loader.loadVerifiedPreviewUri({
      apiClient: new NexusApiClient({
        origin: "https://host.test",
        token: "nx_dev_test",
        fetchImpl: fetchImpl as unknown as typeof fetch
      }),
      keyInput,
      fileName: "vanish.png",
      maxBytes: 1024,
      isAllowedMime: (m) => m === "image/png"
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(uri).toBeTruthy();
    expect(uri).not.toBe(seeded.uri);
  });
});

describe("NexusApiClient.revalidateAuthenticatedBinary", () => {
  it("handles 304, 200 with etag, 401 callback, and blocks cross-origin/redirects", async () => {
    const onUnauthorized = vi.fn();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 304, headers: { etag: '"abc"' } }))
      .mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "image/png", etag: '"def"' } }))
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(new Response(null, { status: 302 }));

    const client = new NexusApiClient({
      origin: "https://host.test",
      token: "nx_dev_valid",
      onUnauthorized,
      fetchImpl: fetchMock as unknown as typeof fetch
    });

    await expect(client.revalidateAuthenticatedBinary("/api/artifacts/a1/content", { ifNoneMatch: '"abc"' }))
      .resolves.toEqual({ status: "not_modified", etag: '"abc"' });
    await expect(client.revalidateAuthenticatedBinary("/api/artifacts/a1/content", { ifNoneMatch: '"old"' }))
      .resolves.toEqual({
        status: "ok",
        binary: { bytes: new Uint8Array([1, 2, 3]), mimeType: "image/png", sizeBytes: 3, etag: '"def"' }
      });
    await expect(client.revalidateAuthenticatedBinary("/api/artifacts/a1/content"))
      .rejects.toMatchObject({ statusCode: 401 });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    await expect(client.revalidateAuthenticatedBinary("/api/artifacts/a1/content"))
      .rejects.toMatchObject({ kind: "tls", code: "redirect_blocked" });
    await expect(client.revalidateAuthenticatedBinary("https://evil.example/a1"))
      .rejects.toMatchObject({ kind: "forbidden" });
  });
});

describe("loadImagePreview Host thumbnails (D3)", () => {
  beforeEach(() => {
    fsStore.clear();
    ensureDir("file:///cache");
    failNextWrite = null;
    writePartialNext = null;
    vi.resetModules();
  });

  const THUMB_URL = "https://host.test/api/artifacts/art-d3/thumbnail?size=512";
  const ORIGINAL_URL = "https://host.test/api/artifacts/art-d3/content";

  async function session(respond: (url: string, ifNoneMatch: string | undefined) => Response) {
    vi.resetModules();
    const cache = await import("../src/state/previewCache");
    const loader = await import("../src/state/previewLoader");
    const { NexusApiClient: ReloadedClient } = await import("@nexus/client/client");
    const calls: Array<[string, string | undefined]> = [];
    const client = new ReloadedClient({
      origin: "https://host.test",
      token: "nx_dev_test",
      fetchImpl: (async (url: string, init?: RequestInit) => {
        const ifNoneMatch = (init?.headers as Record<string, string> | undefined)?.["If-None-Match"];
        calls.push([url, ifNoneMatch]);
        return respond(url, ifNoneMatch);
      }) as unknown as typeof fetch
    });
    const load = (useThumbnail: boolean) =>
      loader.loadImagePreview({
        apiClient: client,
        keyInput: { scope: SCOPE_A, artifactId: "art-d3" },
        useThumbnail,
        fileName: "photo.png",
        maxBytes: 1024,
        isAllowedMime: (mime) => mime === "image/png"
      });
    return { cache, loader, calls, load };
  }

  const ok = (seed: number, etag: string) =>
    new Response(pngBytes(seed), { status: 200, headers: { "content-type": "image/png", etag } });
  const entryFor = (variant: "thumbnail" | "thumb:512") => ({ scope: SCOPE_A, artifactId: "art-d3", variant });

  it("requests the original only when the Host has no thumbnail capability", async () => {
    const { calls, load, loader } = await session(() => ok(1, '"o"'));
    const preview = await load(false);
    expect(calls).toEqual([[ORIGINAL_URL, undefined]]);
    expect(preview?.variant).toBe("thumbnail");
    expect(loader.originalPreviewUri(preview)).toBe(preview?.uri);
  });

  it("caches the thumbnail apart from the original and keeps it out of the full-screen viewer", async () => {
    const { calls, load, loader, cache } = await session((url) => (url === THUMB_URL ? ok(2, '"t"') : ok(1, '"o"')));
    const original = await load(false);
    const thumb = await load(true);
    expect(calls.map(([url]) => url)).toEqual([ORIGINAL_URL, THUMB_URL]);
    expect(thumb?.variant).toBe("thumb:512");
    expect(thumb?.uri).not.toBe(original?.uri);
    expect(cache.readIndexedPreview(entryFor("thumbnail"))?.uri).toBe(original?.uri);
    expect(cache.readIndexedPreview(entryFor("thumb:512"))?.uri).toBe(thumb?.uri);
    expect(loader.originalPreviewUri(thumb)).toBeUndefined();
  });

  it("revalidates a persisted thumbnail on cold start and deletes it on 401/403/404", async () => {
    const first = await session(() => ok(2, '"t"'));
    const uri = (await first.load(true))!.uri;

    const second = await session(() => new Response(null, { status: 304, headers: { etag: '"t"' } }));
    expect(await second.load(true)).toEqual({ uri, variant: "thumb:512" });
    expect(second.calls).toEqual([[THUMB_URL, '"t"']]);

    for (const status of [401, 403, 404]) {
      const seeded = await session(() => ok(2, '"t"'));
      await seeded.load(true);
      const denied = await session(() => new Response(null, { status }));
      expect(await denied.load(true)).toBeNull();
      expect(denied.cache.readIndexedPreview(entryFor("thumb:512"))).toBeNull();
    }
  });

  it.each([404, 415, 501])("falls back to the original exactly once on a %i thumbnail response", async (status) => {
    const { calls, load } = await session((url) =>
      url === THUMB_URL ? new Response(null, { status }) : ok(1, '"o"')
    );
    expect((await load(true))?.variant).toBe("thumbnail");
    expect(calls.map(([url]) => url)).toEqual([THUMB_URL, ORIGINAL_URL]);
  });

  it("stops after both requests fail", async () => {
    const { calls, load } = await session(() => new Response(null, { status: 500 }));
    expect(await load(true)).toBeNull();
    expect(calls).toHaveLength(2);
  });

  it("does not fall back once the Host connection was cleared", async () => {
    let clear = () => {};
    const { calls, load, cache } = await session(() => {
      clear();
      return ok(2, '"t"');
    });
    clear = () => cache.clearHostPreviews(SCOPE_A.serverId);
    expect(await load(true)).toBeNull();
    expect(calls).toHaveLength(1);
  });
});
