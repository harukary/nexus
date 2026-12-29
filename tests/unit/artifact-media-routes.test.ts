import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { createTestApp } from "../helpers/createTestApp.js";
import { isMobileOperatorRouteAllowed } from "../../src/server/http/device-auth.js";
import { cleanupExpiredUnreferencedArtifacts, resolveArtifactMimeType } from "../../src/server/http/routes/artifact-routes.js";
import { extractInlineArtifactIds } from "../../src/storage/conversation-repository.js";
import { parseSingleByteRange } from "../../src/server/http/routes/workspace-files-routes.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function setupApp() {
  const ctx = await createTestApp();
  cleanups.push(ctx.close);
  const auth = { authorization: `Bearer ${ctx.env.GATEWAY_AUTH_TOKEN}` };
  const created = await ctx.app.inject({
    method: "POST",
    url: "/api/conversations",
    headers: auth,
    payload: { title: "Media thread" }
  });
  expect(created.statusCode).toBe(201);
  const conversationId = created.json().conversationId as string;
  return { ctx, auth, conversationId };
}

describe("resolveArtifactMimeType", () => {
  it("detects container magic bytes for audio, video, and HEIC/HEIF", () => {
    const wav = Buffer.alloc(16);
    wav.write("RIFF", 0, "ascii");
    wav.write("WAVE", 8, "ascii");
    expect(resolveArtifactMimeType("clip.bin", wav, undefined)).toBe("audio/wav");

    const flac = Buffer.from("fLaC\x00\x00\x00\x22");
    expect(resolveArtifactMimeType("track.bin", flac, undefined)).toBe("audio/flac");

    const ogg = Buffer.from("OggS\x00\x02\x00\x00");
    expect(resolveArtifactMimeType("voice.bin", ogg, undefined)).toBe("audio/ogg");

    const mp3 = Buffer.from("ID3\x04\x00\x00\x00\x00");
    expect(resolveArtifactMimeType("sound.bin", mp3, undefined)).toBe("audio/mpeg");

    const ftyp = (brand: string) => {
      const buf = Buffer.alloc(16);
      buf.write("ftyp", 4, "ascii");
      buf.write(brand, 8, "ascii");
      return buf;
    };
    expect(resolveArtifactMimeType("photo.bin", ftyp("heic"), undefined)).toBe("image/heic");
    expect(resolveArtifactMimeType("photo.bin", ftyp("mif1"), undefined)).toBe("image/heif");
    expect(resolveArtifactMimeType("movie.bin", ftyp("qt  "), undefined)).toBe("video/quicktime");
    expect(resolveArtifactMimeType("voice.bin", ftyp("M4A "), undefined)).toBe("audio/mp4");
    expect(resolveArtifactMimeType("voice.m4a", ftyp("isom"), undefined)).toBe("audio/mp4");
    expect(resolveArtifactMimeType("clip.mp4", ftyp("isom"), undefined)).toBe("video/mp4");
  });

  it("refuses spoofed strict binary types and scriptable client MIME types", () => {
    expect(resolveArtifactMimeType("fake.png", Buffer.from("not a png"), "image/png")).toBe("application/octet-stream");
    expect(resolveArtifactMimeType("fake.pdf", Buffer.from("not a pdf"), "application/pdf")).toBe("application/octet-stream");
    expect(resolveArtifactMimeType("payload.bin", Buffer.from("<script>alert(1)</script>"), "text/html")).toBe("application/octet-stream");
    expect(resolveArtifactMimeType("payload.bin", Buffer.from("<svg/>"), "image/svg+xml")).toBe("application/octet-stream");
  });
});

describe("parseSingleByteRange", () => {
  it("parses valid, suffix, open-ended, and invalid byte ranges", () => {
    expect(parseSingleByteRange(undefined, 100)).toEqual({ kind: "none" });
    expect(parseSingleByteRange("items=0-5", 100)).toEqual({ kind: "none" });
    expect(parseSingleByteRange("bytes=0-9", 100)).toEqual({ kind: "range", start: 0, end: 9 });
    expect(parseSingleByteRange("bytes=90-", 100)).toEqual({ kind: "range", start: 90, end: 99 });
    expect(parseSingleByteRange("bytes=-10", 100)).toEqual({ kind: "range", start: 90, end: 99 });
    expect(parseSingleByteRange("bytes=100-120", 100)).toEqual({ kind: "invalid" });
    expect(parseSingleByteRange("bytes=50-10", 100)).toEqual({ kind: "invalid" });
    expect(parseSingleByteRange("bytes=-0", 100)).toEqual({ kind: "invalid" });
    expect(parseSingleByteRange("bytes=0-0", 0)).toEqual({ kind: "invalid" });
  });
});

describe("artifact streaming Range and assistant artifact routes", () => {
  it("streams full, partial (206), and unsatisfiable (416) ranges and blocks symlink escapes", async () => {
    const { ctx, auth, conversationId } = await setupApp();
    const payload = Buffer.alloc(64);
    payload.write("RIFF", 0, "ascii");
    payload.writeUInt32LE(56, 4);
    payload.write("WAVE", 8, "ascii");
    for (let i = 12; i < payload.length; i += 1) payload[i] = i;

    const upload = await ctx.app.inject({
      method: "POST",
      url: `/api/conversations/${conversationId}/artifacts`,
      headers: auth,
      payload: {
        fileName: "sample.wav",
        contentBase64: payload.toString("base64")
      }
    });
    expect(upload.statusCode).toBe(201);
    const { artifactId, mimeType } = upload.json() as { artifactId: string; mimeType: string };
    expect(mimeType).toBe("audio/wav");

    const full = await ctx.app.inject({
      method: "GET",
      url: `/api/artifacts/${artifactId}/content`,
      headers: auth
    });
    expect(full.statusCode).toBe(200);
    expect(full.headers["accept-ranges"]).toBe("bytes");
    expect(full.headers["x-content-type-options"]).toBe("nosniff");
    expect(full.headers["content-type"]).toBe("audio/wav");
    expect(Buffer.from(full.rawPayload)).toEqual(payload);

    const partial = await ctx.app.inject({
      method: "GET",
      url: `/api/artifacts/${artifactId}/content`,
      headers: { ...auth, range: "bytes=8-19" }
    });
    expect(partial.statusCode).toBe(206);
    expect(partial.headers["content-range"]).toBe("bytes 8-19/64");
    expect(partial.headers["content-length"]).toBe("12");
    expect(Buffer.from(partial.rawPayload)).toEqual(payload.subarray(8, 20));

    const badRange = await ctx.app.inject({
      method: "GET",
      url: `/api/artifacts/${artifactId}/content`,
      headers: { ...auth, range: "bytes=999-1000" }
    });
    expect(badRange.statusCode).toBe(416);
    expect(badRange.headers["content-range"]).toBe("bytes */64");

    // Replace stored file with symlink to verify realpath escape rejection.
    const record = ctx.store.artifacts.getArtifact(artifactId)!;
    const uploadsRoot = path.join(ctx.env.NEXUS_HOME, "data", "uploads");
    const targetPath = path.join(uploadsRoot, record.storageKey);
    const outsideFile = path.join(ctx.env.NEXUS_HOME, "secret.txt");
    fs.writeFileSync(outsideFile, "top-secret");
    fs.rmSync(targetPath);
    fs.symlinkSync(outsideFile, targetPath);

    const escaped = await ctx.app.inject({
      method: "GET",
      url: `/api/artifacts/${artifactId}/content`,
      headers: auth
    });
    expect(escaped.statusCode).toBe(404);
  });

  it("attaches verified artifacts to assistant messages idempotently, retains them on cleanup, and enforces local-admin auth", async () => {
    const { ctx, auth, conversationId } = await setupApp();
    const other = await ctx.app.inject({
      method: "POST",
      url: "/api/conversations",
      headers: auth,
      payload: { title: "Other thread" }
    });
    const otherConvId = other.json().conversationId as string;

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00]);
    const upload = await ctx.app.inject({
      method: "POST",
      url: `/api/conversations/${conversationId}/artifacts`,
      headers: auth,
      payload: { fileName: "chart.png", contentBase64: pngBytes.toString("base64") }
    });
    const artifactId = upload.json().artifactId as string;

    // Cross-conversation artifact cannot be attached to another thread.
    const cross = await ctx.app.inject({
      method: "POST",
      url: `/api/conversations/${otherConvId}/assistant-artifacts`,
      headers: auth,
      remoteAddress: "127.0.0.1",
      payload: { clientRequestId: "req-cross", artifactIds: [artifactId] }
    });
    expect(cross.statusCode).toBe(404);

    // Paired mobile device route allowlist never permits assistant-artifacts.
    expect(isMobileOperatorRouteAllowed("POST", `/api/conversations/${conversationId}/assistant-artifacts`)).toBe(false);
    const deviceAuth = await ctx.app.inject({
      method: "POST",
      url: `/api/conversations/${conversationId}/assistant-artifacts`,
      headers: { authorization: "Bearer invalid-device" },
      remoteAddress: "127.0.0.1",
      payload: { clientRequestId: "req-unauth", artifactIds: [artifactId] }
    });
    expect(deviceAuth.statusCode).toBe(401);

    // Non-loopback remote address is rejected even with admin auth.
    const remote = await ctx.app.inject({
      method: "POST",
      url: `/api/conversations/${conversationId}/assistant-artifacts`,
      headers: auth,
      remoteAddress: "100.64.0.99",
      payload: { clientRequestId: "req-remote", artifactIds: [artifactId] }
    });
    expect(remote.statusCode).toBe(403);

    // Loopback admin attaches artifact cleanly and projects metadata into message/timeline DTOs.
    const attach = await ctx.app.inject({
      method: "POST",
      url: `/api/conversations/${conversationId}/assistant-artifacts`,
      headers: auth,
      remoteAddress: "127.0.0.1",
      payload: { clientRequestId: "req-1", artifactIds: [artifactId], caption: "Rendered chart" }
    });
    expect(attach.statusCode).toBe(201);
    const body = attach.json();
    expect(body.replayed).toBe(false);
    expect(body.message).toMatchObject({
      direction: "outbound",
      kind: "assistant",
      phase: "final",
      text: "Rendered chart",
      artifactIds: [artifactId],
      artifacts: [
        {
          id: artifactId,
          fileName: "chart.png",
          mimeType: "image/png",
          sizeBytes: pngBytes.length
        }
      ]
    });

    // Idempotent replay returns same message without creating duplicates.
    const replay = await ctx.app.inject({
      method: "POST",
      url: `/api/conversations/${conversationId}/assistant-artifacts`,
      headers: auth,
      remoteAddress: "127.0.0.1",
      payload: { clientRequestId: "req-1", artifactIds: [artifactId], caption: "Rendered chart" }
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json().replayed).toBe(true);
    expect(replay.json().message.messageId).toBe(body.message.messageId);

    // Referenced artifact survives unreferenced cleanup even when older than cutoff.
    const uploadsRoot = path.join(ctx.env.NEXUS_HOME, "data", "uploads");
    const removed = cleanupExpiredUnreferencedArtifacts(ctx.store, uploadsRoot, -60_000);
    expect(removed).toBe(0);
    expect(ctx.store.artifacts.getArtifact(artifactId)).not.toBeNull();
  });

  it("extracts inline nexus-artifact IDs outside code blocks and links valid same-thread uploads on upsertOutput", async () => {
    const { ctx, auth, conversationId } = await setupApp();
    const other = await ctx.app.inject({
      method: "POST",
      url: "/api/conversations",
      headers: auth,
      payload: { title: "Other thread 2" }
    });
    const otherConvId = other.json().conversationId as string;

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00]);
    const ownUpload = await ctx.app.inject({
      method: "POST",
      url: `/api/conversations/${conversationId}/artifacts`,
      headers: auth,
      payload: { fileName: "inline.png", contentBase64: pngBytes.toString("base64") }
    });
    const foreignUpload = await ctx.app.inject({
      method: "POST",
      url: `/api/conversations/${otherConvId}/artifacts`,
      headers: auth,
      payload: { fileName: "foreign.png", contentBase64: pngBytes.toString("base64") }
    });
    const ownId = ownUpload.json().artifactId as string;
    const foreignId = foreignUpload.json().artifactId as string;

    const text = [
      "Here is the chart:",
      `![Chart](nexus-artifact:${ownId})`,
      `![Cross](nexus-artifact:${foreignId})`,
      `Inline code example: \`![x](nexus-artifact:${foreignId})\``,
      "```markdown",
      `![Fenced](nexus-artifact:${foreignId})`,
      "```",
      `![Duplicate](nexus-artifact:${ownId})`
    ].join("\n");

    expect(extractInlineArtifactIds(text)).toEqual([ownId, foreignId]);

    const conv = ctx.store.conversations.get("default", conversationId)!;
    const message = ctx.store.conversations.upsertOutput({
      workspaceId: "default",
      conversationId,
      generation: conv.generation,
      backendKind: "codex",
      backendSessionId: "sess-inline",
      turnId: null,
      itemKey: "final-inline-1",
      phase: "final",
      text,
      mediaUrls: [],
      sourceKey: "src-inline-1"
    });
    expect(message).not.toBeNull();
    // Only the same-conversation upload is attached; foreign/cross-thread IDs are ignored safely.
    expect(message!.artifactIds).toEqual([ownId]);

    // Abandoned draft uploads stay unreferenced and remain eligible for cleanup.
    const unusedUpload = await ctx.app.inject({
      method: "POST",
      url: `/api/conversations/${conversationId}/artifacts`,
      headers: auth,
      payload: { fileName: "draft-v1.png", contentBase64: pngBytes.toString("base64") }
    });
    const unusedId = unusedUpload.json().artifactId as string;
    const uploadsRoot = path.join(ctx.env.NEXUS_HOME, "data", "uploads");
    // Both the abandoned draft upload and the unattached foreign-thread upload are cleaned up; ownId is retained.
    expect(cleanupExpiredUnreferencedArtifacts(ctx.store, uploadsRoot, -60_000)).toBe(2);
    expect(ctx.store.artifacts.getArtifact(unusedId)).toBeNull();
    expect(ctx.store.artifacts.getArtifact(foreignId)).toBeNull();
    expect(ctx.store.artifacts.getArtifact(ownId)).not.toBeNull();
  });

  it("revalidates verified non-Range artifacts with strong ETag and private, no-cache", async () => {
    const { ctx, auth, conversationId } = await setupApp();
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xde, 0xad, 0xbe, 0xef]);
    const upload = await ctx.app.inject({
      method: "POST",
      url: `/api/conversations/${conversationId}/artifacts`,
      headers: auth,
      payload: { fileName: "image.png", contentBase64: pngBytes.toString("base64") }
    });
    expect(upload.statusCode).toBe(201);
    const { artifactId, sha256 } = upload.json() as { artifactId: string; sha256: string };
    const expectedEtag = `"${sha256}"`;

    // 200 with strong ETag and Cache-Control: private, no-cache (never immutable).
    const first = await ctx.app.inject({
      method: "GET",
      url: `/api/artifacts/${artifactId}/content`,
      headers: auth
    });
    expect(first.statusCode).toBe(200);
    expect(first.headers["cache-control"]).toBe("private, no-cache");
    expect(first.headers["cache-control"]).not.toContain("immutable");
    expect(first.headers.etag).toBe(expectedEtag);
    expect(first.headers["x-content-type-options"]).toBe("nosniff");
    expect(Buffer.from(first.rawPayload)).toEqual(pngBytes);

    // 304 on matching If-None-Match (exact, weak, list, wildcard).
    for (const inm of [expectedEtag, `W/${expectedEtag}`, `"other", ${expectedEtag}`, "*"]) {
      const notModified = await ctx.app.inject({
        method: "GET",
        url: `/api/artifacts/${artifactId}/content`,
        headers: { ...auth, "if-none-match": inm }
      });
      expect(notModified.statusCode).toBe(304);
      expect(notModified.headers.etag).toBe(expectedEtag);
      expect(notModified.headers["cache-control"]).toBe("private, no-cache");
      expect(notModified.rawPayload.length).toBe(0);
      expect(notModified.headers["content-length"]).toBeUndefined();
    }

    // 200 on mismatched If-None-Match.
    const mismatch = await ctx.app.inject({
      method: "GET",
      url: `/api/artifacts/${artifactId}/content`,
      headers: { ...auth, "if-none-match": `"${"0".repeat(64)}"` }
    });
    expect(mismatch.statusCode).toBe(200);
    expect(mismatch.headers.etag).toBe(expectedEtag);
    expect(Buffer.from(mismatch.rawPayload)).toEqual(pngBytes);

    // Range 206 and 416 stay unchanged (and keep no-store without ETag) even with matching If-None-Match.
    const partial = await ctx.app.inject({
      method: "GET",
      url: `/api/artifacts/${artifactId}/content`,
      headers: { ...auth, "if-none-match": expectedEtag, range: "bytes=0-3" }
    });
    expect(partial.statusCode).toBe(206);
    expect(partial.headers["cache-control"]).toBe("private, no-store");
    expect(partial.headers.etag).toBeUndefined();
    expect(Buffer.from(partial.rawPayload)).toEqual(pngBytes.subarray(0, 4));

    const badRange = await ctx.app.inject({
      method: "GET",
      url: `/api/artifacts/${artifactId}/content`,
      headers: { ...auth, "if-none-match": expectedEtag, range: "bytes=99-120" }
    });
    expect(badRange.statusCode).toBe(416);
    expect(badRange.headers["cache-control"]).toBe("private, no-store");
    expect(badRange.headers.etag).toBeUndefined();

    // Paired device token gets 200/304 on allowed artifact GET, 403 on disallowed routes, and 401 once revoked.
    const pairReq = ctx.store.devices.createPairingRequest({ origin: "http://127.0.0.1:0" });
    const paired = ctx.store.devices.consumePairingCode({
      serverId: pairReq.serverId,
      code: pairReq.code,
      deviceName: "Test phone",
      platform: "ios"
    });
    expect(paired.ok).toBe(true);
    if (!paired.ok) throw new Error("pairing failed");
    const deviceAuth = { authorization: `Bearer ${paired.token}` };
    const devNotModified = await ctx.app.inject({
      method: "GET",
      url: `/api/artifacts/${artifactId}/content`,
      headers: { ...deviceAuth, "if-none-match": expectedEtag }
    });
    expect(devNotModified.statusCode).toBe(304);

    const devForbidden = await ctx.app.inject({
      method: "POST",
      url: `/api/conversations/${conversationId}/assistant-artifacts`,
      headers: { ...deviceAuth, "if-none-match": expectedEtag },
      remoteAddress: "127.0.0.1",
      payload: { clientRequestId: "req-dev-forbid", artifactIds: [artifactId] }
    });
    expect(devForbidden.statusCode).toBe(403);

    ctx.store.devices.revokeDevice(paired.device.id);
    const devRevoked = await ctx.app.inject({
      method: "GET",
      url: `/api/artifacts/${artifactId}/content`,
      headers: { ...deviceAuth, "if-none-match": expectedEtag }
    });
    expect(devRevoked.statusCode).toBe(401);

    // Unauthenticated / missing / wrong-workspace / symlink escape never return 304.
    const unauth = await ctx.app.inject({
      method: "GET",
      url: `/api/artifacts/${artifactId}/content`,
      headers: { "if-none-match": expectedEtag }
    });
    expect(unauth.statusCode).toBe(401);

    const missing = await ctx.app.inject({
      method: "GET",
      url: `/api/artifacts/art_missing/content`,
      headers: { ...auth, "if-none-match": "*" }
    });
    expect(missing.statusCode).toBe(404);

    // Move artifact to another workspace to verify workspace guard returns 404 before ETag/304.
    const db = (ctx.store as unknown as { db: DatabaseSync }).db;
    db.prepare("UPDATE artifacts SET workspace_id = ? WHERE id = ?").run("other-ws", artifactId);
    const wrongWs = await ctx.app.inject({
      method: "GET",
      url: `/api/artifacts/${artifactId}/content`,
      headers: { ...auth, "if-none-match": expectedEtag }
    });
    expect(wrongWs.statusCode).toBe(404);
    db.prepare("UPDATE artifacts SET workspace_id = ? WHERE id = ?").run("default", artifactId);

    // Symlink escape returns 404 even with wildcard If-None-Match.
    const record = ctx.store.artifacts.getArtifact(artifactId)!;
    const uploadsRoot = path.join(ctx.env.NEXUS_HOME, "data", "uploads");
    const targetPath = path.join(uploadsRoot, record.storageKey);
    const outsideFile = path.join(ctx.env.NEXUS_HOME, "outside-etag.txt");
    fs.writeFileSync(outsideFile, pngBytes);
    fs.rmSync(targetPath);
    fs.symlinkSync(outsideFile, targetPath);
    const symlinkRes = await ctx.app.inject({
      method: "GET",
      url: `/api/artifacts/${artifactId}/content`,
      headers: { ...auth, "if-none-match": "*" }
    });
    expect(symlinkRes.statusCode).toBe(404);
  });

  it("keeps private, no-store and skips ETag/304 for active, opaque, and unverified artifacts", async () => {
    const { ctx, auth, conversationId } = await setupApp();
    const db = (ctx.store as unknown as { db: DatabaseSync }).db;
    const uploadsRoot = path.join(ctx.env.NEXUS_HOME, "data", "uploads");

    // 1. Active content (SVG detected naturally; HTML forced via DB row mime_type)
    for (const [fileName, content, storedMime, expectedMime] of [
      ["page.html", Buffer.from("<h1>hi</h1>"), "text/html; charset=utf-8", "text/html"],
      ["icon.svg", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'), null, "image/svg+xml"]
    ] as const) {
      const upload = await ctx.app.inject({
        method: "POST",
        url: `/api/conversations/${conversationId}/artifacts`,
        headers: auth,
        payload: { fileName, contentBase64: content.toString("base64") }
      });
      const { artifactId, sha256, mimeType } = upload.json() as { artifactId: string; sha256: string; mimeType: string };
      if (storedMime) {
        db.prepare("UPDATE artifacts SET mime_type = ? WHERE id = ?").run(storedMime, artifactId);
      } else {
        expect(mimeType).toContain(expectedMime);
      }
      const res = await ctx.app.inject({
        method: "GET",
        url: `/api/artifacts/${artifactId}/content`,
        headers: { ...auth, "if-none-match": `"${sha256}"` }
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers["cache-control"]).toBe("private, no-store");
      expect(res.headers.etag).toBeUndefined();
      expect(res.headers["content-security-policy"]).toBe("default-src 'none'; sandbox");
      expect(res.headers["content-disposition"]).toContain("attachment");
    }

    // 2. application/octet-stream (spoofed PNG rejected by magic bytes)
    const spoofUpload = await ctx.app.inject({
      method: "POST",
      url: `/api/conversations/${conversationId}/artifacts`,
      headers: auth,
      payload: { fileName: "fake.png", mimeType: "image/png", contentBase64: Buffer.from("not-png").toString("base64") }
    });
    const spoof = spoofUpload.json() as { artifactId: string; sha256: string; mimeType: string };
    expect(spoof.mimeType).toBe("application/octet-stream");
    const spoofRes = await ctx.app.inject({
      method: "GET",
      url: `/api/artifacts/${spoof.artifactId}/content`,
      headers: { ...auth, "if-none-match": `"${spoof.sha256}"` }
    });
    expect(spoofRes.statusCode).toBe(200);
    expect(spoofRes.headers["cache-control"]).toBe("private, no-store");
    expect(spoofRes.headers.etag).toBeUndefined();

    // 3. Tampered file on disk (same size, different bytes -> SHA-256 mismatch)
    const textBody = Buffer.from("A".repeat(2048));
    const textUpload = await ctx.app.inject({
      method: "POST",
      url: `/api/conversations/${conversationId}/artifacts`,
      headers: auth,
      payload: { fileName: "notes.txt", contentBase64: textBody.toString("base64") }
    });
    const textArt = textUpload.json() as { artifactId: string; sha256: string };
    const textEtag = `"${textArt.sha256}"`;

    // Verify clean interaction with compression.ts (strong ETag skips re-encoding).
    const compressible = await ctx.app.inject({
      method: "GET",
      url: `/api/artifacts/${textArt.artifactId}/content`,
      headers: { ...auth, "accept-encoding": "gzip, br" }
    });
    expect(compressible.statusCode).toBe(200);
    expect(compressible.headers.etag).toBe(textEtag);
    expect(compressible.headers["cache-control"]).toBe("private, no-cache");
    expect(compressible.headers["content-encoding"]).toBeUndefined();
    expect(Buffer.from(compressible.rawPayload)).toEqual(textBody);

    // Mutate file contents on disk (same length) so SHA-256 no longer matches DB record.
    const textRecord = ctx.store.artifacts.getArtifact(textArt.artifactId)!;
    fs.writeFileSync(path.join(uploadsRoot, textRecord.storageKey), Buffer.from("B".repeat(2048)));
    const tampered = await ctx.app.inject({
      method: "GET",
      url: `/api/artifacts/${textArt.artifactId}/content`,
      headers: { ...auth, "if-none-match": textEtag }
    });
    expect(tampered.statusCode).toBe(200);
    expect(tampered.headers["cache-control"]).toBe("private, no-store");
    expect(tampered.headers.etag).toBeUndefined();

    // 4. Invalid DB sha256 falls back to no-store without ETag.
    fs.writeFileSync(path.join(uploadsRoot, textRecord.storageKey), textBody);
    db.prepare("UPDATE artifacts SET sha256 = ? WHERE id = ?").run("not-a-sha256", textArt.artifactId);
    const badDigest = await ctx.app.inject({
      method: "GET",
      url: `/api/artifacts/${textArt.artifactId}/content`,
      headers: { ...auth, "if-none-match": "*" }
    });
    expect(badDigest.statusCode).toBe(200);
    expect(badDigest.headers["cache-control"]).toBe("private, no-store");
    expect(badDigest.headers.etag).toBeUndefined();

    // 5. Size mismatch falls back to no-store without ETag.
    db.prepare("UPDATE artifacts SET sha256 = ?, size_bytes = ? WHERE id = ?").run(textArt.sha256, 123, textArt.artifactId);
    const badSize = await ctx.app.inject({
      method: "GET",
      url: `/api/artifacts/${textArt.artifactId}/content`,
      headers: { ...auth, "if-none-match": textEtag }
    });
    expect(badSize.statusCode).toBe(200);
    expect(badSize.headers["cache-control"]).toBe("private, no-store");
    expect(badSize.headers.etag).toBeUndefined();
  });
});
