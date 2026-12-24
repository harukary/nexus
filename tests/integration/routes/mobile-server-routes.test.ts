import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestApp, type TestAppContext } from "../../helpers/createTestApp.js";

const contexts: TestAppContext[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (contexts.length > 0) {
    await contexts.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createSampleGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-mobile-repo-"));
  tempDirs.push(dir);
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "index.ts"), "export const version = 1;\n");
  fs.writeFileSync(path.join(dir, ".env"), "TOP_SECRET=1234\n");
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "T"], { cwd: dir });
  execFileSync("git", ["add", "src/index.ts"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "src", "index.ts"), "export const version = 2;\n");
  return dir;
}

describe("Mobile HTTP API end-to-end contracts (Stages 1, 2, 4)", () => {
  it("pairs a device, enforces operator scope, supports forks/files/git/artifacts, and revokes cleanly", async () => {
    const repoDir = createSampleGitRepo();
    const sendUserMessage = vi.fn(async (input: { message: string }) => ({
      threadId: `thread-${Math.random().toString(36).slice(2, 8)}`,
      turnId: `turn-${input.message.slice(0, 6)}`
    }));
    const ctx = createTestApp({
      backend: {
        listConfiguredBackends: () => ["codex", "claude"],
        sendUserMessage
      }
    });
    contexts.push(ctx);
    const adminHeaders = { authorization: "Bearer test-token" };

    // 1. Register project as admin
    const projRes = await ctx.app.inject({
      method: "POST",
      url: "/api/projects",
      headers: adminHeaders,
      payload: { path: repoDir, name: "Sample Project" }
    });
    expect(projRes.statusCode).toBe(201);
    const projectId = projRes.json().project.id as string;

    // 2. Admin creates pairing request
    const pairReqRes = await ctx.app.inject({
      method: "POST",
      url: "/api/devices/pairing",
      headers: adminHeaders,
      payload: { origin: "https://my-host.tail.ts.net:8445" }
    });
    expect(pairReqRes.statusCode).toBe(201);
    const { serverId, code } = pairReqRes.json();

    // 3. Mobile pairs without auth header
    const pairRes = await ctx.app.inject({
      method: "POST",
      url: "/api/devices/pair",
      payload: { serverId, code, deviceName: "Pixel 7a", platform: "android" }
    });
    expect(pairRes.statusCode).toBe(201);
    const { deviceId, token: deviceToken } = pairRes.json();
    const deviceHeaders = { authorization: `Bearer ${deviceToken}` };

    // 4. Device can read /api/client/info
    const infoRes = await ctx.app.inject({ method: "GET", url: "/api/client/info", headers: deviceHeaders });
    expect(infoRes.statusCode).toBe(200);
    expect(infoRes.json()).toMatchObject({
      serverId,
      apiVersion: "1",
      actor: { kind: "device", deviceId, deviceName: "Pixel 7a" },
      capabilities: { forks: true, files: true, gitDiff: true, artifacts: true }
    });

    const hostStatus=await ctx.app.inject({method:"GET",url:"/api/system/host",headers:deviceHeaders});
    expect(hostStatus.statusCode).toBe(200);
    expect(hostStatus.json()).toMatchObject({serverId,revision:null,restartSupported:false,updateSupported:false,power:{config:{keepAwake:false,displayAwake:false,closedLid:false}}});
    const hostDevices=await ctx.app.inject({method:"GET",url:"/api/system/host/devices",headers:deviceHeaders});
    expect(hostDevices.json()).toMatchObject({currentDeviceId:deviceId,devices:[{id:deviceId,name:"Pixel 7a",platform:"android",revokedAt:null}]});
    expect(hostDevices.body).not.toContain(deviceToken);
    expect((await ctx.app.inject({method:"GET",url:"/api/system/host/devices"})).statusCode).toBe(401);
    expect((await ctx.app.inject({method:"DELETE",url:"/api/system/host/devices/"+deviceId,headers:deviceHeaders,payload:{confirm:false}})).statusCode).toBe(400);
    expect((await ctx.app.inject({method:"POST",url:"/api/system/host/update",headers:deviceHeaders,payload:{expectedRevision:"a".repeat(40),targetRevision:"b".repeat(40),confirm:true}})).statusCode).toBe(409);
    const sharedContextRes = await ctx.app.inject({ method: "GET", url: "/api/context/shared", headers: deviceHeaders });
    expect(sharedContextRes.statusCode).toBe(200);
    const missingSkillRes = await ctx.app.inject({
      method: "PATCH",
      url: "/api/context/shared/skills/not-registered",
      headers: deviceHeaders,
      payload: { expectedRevision: sharedContextRes.json().skills.revision, mode: "manual" },
    });
    expect(missingSkillRes.statusCode).toBe(404);

    // 5. Device is FORBIDDEN on admin endpoints
    expect((await ctx.app.inject({ method: "GET", url: "/api/devices", headers: deviceHeaders })).statusCode).toBe(403);
    expect(
      (
        await ctx.app.inject({
          method: "POST",
          url: "/api/devices/pairing",
          headers: deviceHeaders,
          payload: { origin: "https://evil.ts.net" }
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await ctx.app.inject({
          method: "POST",
          url: "/api/projects",
          headers: deviceHeaders,
          payload: { path: repoDir }
        })
      ).statusCode
    ).toBe(403);

    // 6. Device browses files and explicitly reveals a sensitive fixture.
    const filesRes = await ctx.app.inject({
      method: "GET",
      url: `/api/projects/${projectId}/files`,
      headers: deviceHeaders
    });
    expect(filesRes.statusCode).toBe(200);
    expect(filesRes.json().entries.map((e: { name: string }) => e.name)).toContain("src");
    expect(filesRes.json().entries).toContainEqual(expect.objectContaining({ name: ".env", sensitivity: "sensitive" }));
    expect(filesRes.json().entries.map((e: { name: string }) => e.name)).not.toContain(".git");

    const expanded = await ctx.app.inject({ url: `/api/projects/${projectId}/files?includeHidden=true`, headers: deviceHeaders });
    expect(expanded.json().entries).toContainEqual(expect.objectContaining({ name: ".git", kind: "dir" }));

    const envBlocked = await ctx.app.inject({
      method: "GET",
      url: `/api/projects/${projectId}/files/content?path=.env`,
      headers: deviceHeaders
    });
    expect(envBlocked.statusCode).toBe(403);
    expect(envBlocked.json().error).toBe("sensitive_reveal_required");
    expect(envBlocked.body).not.toContain("TOP_SECRET");
    const reveal = { ...deviceHeaders, "x-nexus-reveal-sensitive": "true" };
    const fileContent = `/api/projects/${projectId}/files/content?path=.env`;
    const download = `/api/projects/${projectId}/files/download?path=.env`;
    expect((await ctx.app.inject({ url: fileContent, headers: { "x-nexus-reveal-sensitive": "true" } })).statusCode).toBe(401);
    expect((await ctx.app.inject({ url: download, headers: deviceHeaders })).statusCode).toBe(403);
    const revealed = await ctx.app.inject({ url: fileContent, headers: reveal });
    expect(revealed.statusCode).toBe(200);
    expect(revealed.headers["cache-control"]).toBe("private, no-store");
    expect(revealed.json().lines[0]).toBe("TOP_SECRET=1234");
    const downloaded = await ctx.app.inject({ url: download, headers: reveal });
    expect(downloaded.statusCode).toBe(200);
    expect(downloaded.headers["cache-control"]).toBe("private, no-store");
    expect(downloaded.headers["content-disposition"]).toMatch(/^attachment/);
    expect(downloaded.body).toBe("TOP_SECRET=1234\n");

    const diffRes = await ctx.app.inject({
      method: "GET",
      url: `/api/projects/${projectId}/git/diff?comparison=working&path=src/index.ts`,
      headers: deviceHeaders
    });
    expect(diffRes.statusCode).toBe(200);
    expect(diffRes.json().files[0].additions).toBe(1);

    // 7. Create conversation, upload artifact, send message with fileRef + artifactId, check send-request, fork!
    const convRes = await ctx.app.inject({
      method: "POST",
      url: "/api/conversations",
      headers: deviceHeaders,
      payload: { projectId, title: "Mobile E2E" }
    });
    expect(convRes.statusCode).toBe(201);
    const convId = convRes.json().conversationId as string;
    ctx.store.host.updateRestartRuntimeState({state:"draining",requestId:"maintenance-test"});
    try{
      const blocked=await ctx.app.inject({method:"POST",url:`/api/conversations/${convId}/messages`,headers:deviceHeaders,payload:{clientRequestId:"maintenance-block",text:"Wait"}});
      expect(blocked.statusCode).toBe(409);
      expect(blocked.json().error).toBe("host_maintenance_in_progress");
      expect(sendUserMessage).not.toHaveBeenCalled();
      const blockedRestart=await ctx.app.inject({method:"POST",url:"/api/system/activity/restart",headers:deviceHeaders,payload:{force:true}});
      expect(blockedRestart.statusCode).toBe(409);
    }finally{ctx.store.host.updateRestartRuntimeState({state:"idle"});}

    const sensitiveRef = await ctx.app.inject({
      method: "POST",
      url: `/api/conversations/${convId}/messages`,
      headers: reveal,
      payload: { clientRequestId: "sensitive-ref", text: "Review", fileRefs: [{ rootId: "primary", path: ".env" }] }
    });
    expect(sensitiveRef.statusCode).toBe(400);
    expect(sendUserMessage).not.toHaveBeenCalled();

    const artRes = await ctx.app.inject({
      method: "POST",
      url: `/api/conversations/${convId}/artifacts`,
      headers: deviceHeaders,
      payload: {
        fileName: "notes.txt",
        mimeType: "text/plain",
        contentBase64: Buffer.from("hello artifact").toString("base64")
      }
    });
    expect(artRes.statusCode).toBe(201);
    const artifactId = artRes.json().artifactId as string;

    const artDl = await ctx.app.inject({
      method: "GET",
      url: `/api/artifacts/${artifactId}/content`,
      headers: { ...deviceHeaders, range: "bytes=0-4" }
    });
    expect(artDl.statusCode).toBe(206);
    expect(artDl.body).toBe("hello");

    const sendRes = await ctx.app.inject({
      method: "POST",
      url: `/api/conversations/${convId}/messages`,
      headers: deviceHeaders,
      payload: {
        clientRequestId: "mob-req-1",
        text: "Review index.ts",
        fileRefs: [{ rootId: "primary", path: "src/index.ts", startLine: 1, endLine: 1 }],
        artifactIds: [artifactId]
      }
    });
    expect(sendRes.statusCode).toBe(202);

    // The backend receives verified reference context; logical history keeps the clean user text.
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    const delivered = sendUserMessage.mock.calls[0]?.[0].message ?? "";
    expect(delivered).toContain("<attached_references>");
    expect(delivered).toContain('path="src/index.ts"');
    expect(delivered).toContain('lines="1-1"');
    expect(delivered).toContain("1: export const version = 2;");
    expect(delivered).toContain(`id="${artifactId}"`);
    expect(delivered).toContain('name="notes.txt"');
    expect(delivered.endsWith("Review index.ts")).toBe(true);
    expect(ctx.store.artifacts.getArtifact(artifactId)?.referenced).toBe(true);
    const storedMessages = (
      await ctx.app.inject({ method: "GET", url: `/api/conversations/${convId}/messages`, headers: deviceHeaders })
    ).json().messages as Array<{ text: string; artifactIds: string[] }>;
    expect(storedMessages.map((m) => m.text)).toEqual(["Review index.ts"]);
    expect(storedMessages[0]?.artifactIds).toEqual([artifactId]);

    // Artifacts of another conversation, unknown IDs, and stale file revisions are rejected before sending.
    const otherConvId = (
      await ctx.app.inject({ method: "POST", url: "/api/conversations", headers: deviceHeaders, payload: { projectId } })
    ).json().conversationId as string;
    const foreignArtifactId = (
      await ctx.app.inject({
        method: "POST",
        url: `/api/conversations/${otherConvId}/artifacts`,
        headers: deviceHeaders,
        payload: { fileName: "other.txt", contentBase64: Buffer.from("other").toString("base64") }
      })
    ).json().artifactId as string;
    for (const [clientRequestId, ids] of [["mob-foreign", [foreignArtifactId]], ["mob-missing", ["art_missing"]]] as const) {
      const rejected = await ctx.app.inject({
        method: "POST",
        url: `/api/conversations/${convId}/messages`,
        headers: deviceHeaders,
        payload: { clientRequestId, text: "Use this", artifactIds: [...ids] }
      });
      expect(rejected.statusCode).toBe(404);
      expect(rejected.json()).toEqual({ error: "artifact_not_found" });
    }
    const staleRef = await ctx.app.inject({
      method: "POST",
      url: `/api/conversations/${convId}/messages`,
      headers: deviceHeaders,
      payload: {
        clientRequestId: "mob-stale",
        text: "Check this",
        fileRefs: [{ rootId: "primary", path: "src/index.ts", revision: "0000000000000000" }]
      }
    });
    expect(staleRef.statusCode).toBe(409);
    expect(staleRef.json()).toEqual({ error: "file_ref_revision_mismatch" });
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    expect(ctx.store.artifacts.getArtifact(foreignArtifactId)?.referenced).toBe(false);

    const statusRes = await ctx.app.inject({
      method: "GET",
      url: `/api/conversations/${convId}/send-requests/mob-req-1`,
      headers: deviceHeaders
    });
    expect(statusRes.statusCode).toBe(200);
    expect(statusRes.json().status).toBe("accepted");

    const snap = (
      await ctx.app.inject({ method: "GET", url: `/api/conversations/${convId}/snapshot`, headers: deviceHeaders })
    ).json();
    const forkRes = await ctx.app.inject({
      method: "POST",
      url: `/api/conversations/${convId}/forks`,
      headers: deviceHeaders,
      payload: {
        boundary: { kind: "latest", expectedSeq: snap.latestSeq },
        intent: { kind: "fork" },
        clientRequestId: "fork-mob-1"
      }
    });
    expect(forkRes.statusCode).toBe(201);
    expect(forkRes.json().copiedMessageCount).toBe(1);

    // 8. Another paired host operator revokes device; open streams close.
    const secondPair=await ctx.app.inject({method:"POST",url:"/api/devices/pairing",headers:adminHeaders,payload:{origin:"https://my-host.tail.ts.net:8445"}});
    expect(secondPair.statusCode).toBe(201);
    const secondDevice=await ctx.app.inject({method:"POST",url:"/api/devices/pair",payload:{serverId,code:secondPair.json().code,deviceName:"Other operator",platform:"ios"}});
    expect(secondDevice.statusCode).toBe(201);
    const secondHeaders={authorization:"Bearer "+secondDevice.json().token};
    const streamPromise = ctx.app.inject({
      method: "GET",
      url: `/api/conversations/${convId}/stream`,
      headers: deviceHeaders
    });
    await new Promise((resolve) => setTimeout(resolve, 100));

    const revokeRes = await ctx.app.inject({
      method: "DELETE",
      url: `/api/system/host/devices/${deviceId}`,
      headers: secondHeaders,
      payload:{confirm:true}
    });
    expect(revokeRes.statusCode).toBe(200);
    expect(revokeRes.json().closedStreams).toBe(1);

    const streamRes = await Promise.race([
      streamPromise,
      new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("stream_not_closed_by_revocation")), 5000))
    ]);
    expect(streamRes.body).toContain(": connected");

    const afterRevoke = await ctx.app.inject({
      method: "GET",
      url: "/api/client/info",
      headers: deviceHeaders
    });
    expect(afterRevoke.statusCode).toBe(401);
    const remainingDevices=await ctx.app.inject({method:"GET",url:"/api/system/host/devices",headers:secondHeaders});
    expect(remainingDevices.json()).toMatchObject({currentDeviceId:secondDevice.json().deviceId});
    expect(remainingDevices.json().devices.find((d:{id:string})=>d.id===deviceId)?.revokedAt).toBeTruthy();

    const artifactAfterRevoke = await ctx.app.inject({
      method: "GET",
      url: `/api/artifacts/${artifactId}/content`,
      headers: deviceHeaders
    });
    expect(artifactAfterRevoke.statusCode).toBe(401);
  });

  it("returns a path-free unauthenticated /health with the persistent serverId", async () => {
    const ctx = createTestApp();
    contexts.push(ctx);
    const response = await ctx.app.inject({ method: "GET", url: "/health" });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body).toMatchObject({
      status: "ok",
      serverId: ctx.store.devices.getOrCreateServerId(),
      apiVersion: "1",
      ok: true
    });
    expect(body).not.toHaveProperty("storage");
    expect(body).not.toHaveProperty("discordGateway");
    expect(response.body).not.toContain("sqlite");
  });

  it("paginates activity history separately from live status", async () => {
    const ctx=createTestApp();contexts.push(ctx);
    for(let i=0;i<35;i++)ctx.store.addEventLog({workspaceId:"default",source:"system",eventType:"system.started",payloadJson:"{}"});
    const headers={authorization:"Bearer test-token"};
    const live=await ctx.app.inject({method:"GET",url:"/api/system/activity?mode=live",headers});
    expect(live.statusCode).toBe(200);
    expect(live.json().history).toEqual([]);
    const first=await ctx.app.inject({method:"GET",url:"/api/system/activity?mode=history",headers});
    expect(first.statusCode).toBe(200);
    expect(first.json().history).toHaveLength(30);
    const second=await ctx.app.inject({method:"GET",url:"/api/system/activity?mode=history&beforeId="+first.json().nextBeforeId,headers});
    expect(second.statusCode).toBe(200);
    expect(second.json().history.length).toBeGreaterThanOrEqual(5);
    expect(second.json().history.every((e:{id:number})=>e.id<first.json().nextBeforeId)).toBe(true);
  });

  it("returns unified usage for all backends in codex -> claude -> antigravity -> opencode order", async () => {
    // Only Codex is configured so no local usage CLI is executed for the other backends.
    const ctx = createTestApp({ backend: { listConfiguredBackends: () => ["codex"] } });
    contexts.push(ctx);
    const response = await ctx.app.inject({
      method: "GET",
      url: "/api/usage",
      headers: { authorization: "Bearer test-token" }
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      fetchedAt: string;
      backends: Array<{ backend: string; configured: boolean; available: boolean; windows: Array<{ label: string; usedPercent: number; resetsAt: string | null }>; error: string | null }>;
    };
    expect(typeof body.fetchedAt).toBe("string");
    expect(body.backends.map((entry) => entry.backend)).toEqual(["codex", "claude", "antigravity", "opencode"]);
    expect(body.backends[0]).toMatchObject({ configured: true, available: true, error: null });
    expect(body.backends[0]?.windows).toEqual([
      { label: "5h", quotaGroupId: "codex", quotaGroupLabel: null, bucketId: null, durationMinutes: 300, usedPercent: 20, resetsAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) }
    ]);
    for (const entry of body.backends.slice(1)) {
      expect(entry).toMatchObject({ configured: false, available: false, windows: [], error: `${entry.backend}_backend_not_configured` });
    }
  });

  it("enforces pair Host header origin binding, reserves queued sends before lock, forwards image localAttachments, and validates magic MIME", async () => {
    const repoDir = createSampleGitRepo();
    let releaseFirstSend!: () => void;
    let firstSendStarted!: () => void;
    const firstSendStartedPromise = new Promise<void>((resolve) => { firstSendStarted = resolve; });
    const sendUserMessage = vi.fn(async (input: { message: string; localAttachments?: Array<{ name: string; mimeType: string; path: string }> }) => {
      if (input.message.includes("HOLD_LOCK")) {
        firstSendStarted();
        await new Promise<void>((resolve) => { releaseFirstSend = resolve; });
      }
      return { threadId: "t-lock", turnId: `turn-${Math.random().toString(36).slice(2, 6)}` };
    });
    const ctx = createTestApp({
      backend: { listConfiguredBackends: () => ["codex"], sendUserMessage, resumeConversation: async () => ({ threadId: "t-lock" }) }
    });
    contexts.push(ctx);
    const adminHeaders = { authorization: "Bearer test-token" };

    // P1-05: Mismatched Host header is rejected even when body.origin is omitted.
    const pairReq = (
      await ctx.app.inject({
        method: "POST",
        url: "/api/devices/pairing",
        headers: adminHeaders,
        payload: { origin: "https://trusted.tail.ts.net:8445" }
      })
    ).json();
    const mismatchHost = await ctx.app.inject({
      method: "POST",
      url: "/api/devices/pair",
      headers: { host: "evil.tail.ts.net:8445" },
      payload: { serverId: pairReq.serverId, code: pairReq.code, deviceName: "Spoof" }
    });
    expect(mismatchHost.statusCode).toBe(409);
    expect(mismatchHost.json().error).toBe("pair_origin_mismatch");

    const okPair = await ctx.app.inject({
      method: "POST",
      url: "/api/devices/pair",
      headers: { host: "trusted.tail.ts.net:8445", "x-forwarded-proto": "https" },
      payload: { serverId: pairReq.serverId, code: pairReq.code, deviceName: "Trusted" }
    });
    expect(okPair.statusCode).toBe(201);
    const deviceHeaders = { authorization: `Bearer ${okPair.json().token}` };

    const projectId = (
      await ctx.app.inject({ method: "POST", url: "/api/projects", headers: adminHeaders, payload: { path: repoDir } })
    ).json().project.id as string;
    const convId = (
      await ctx.app.inject({ method: "POST", url: "/api/conversations", headers: deviceHeaders, payload: { projectId } })
    ).json().conversationId as string;

    // P1-09: Spoofed PNG upload downgrades to application/octet-stream while real PNG bytes keep image/png.
    const fakePng = await ctx.app.inject({
      method: "POST",
      url: `/api/conversations/${convId}/artifacts`,
      headers: deviceHeaders,
      payload: { fileName: "spoof.png", mimeType: "image/png", contentBase64: Buffer.from("<html>not png</html>").toString("base64") }
    });
    expect(fakePng.statusCode).toBe(201);
    expect(fakePng.json().mimeType).toBe("application/octet-stream");

    const realPngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    const realPng = await ctx.app.inject({
      method: "POST",
      url: `/api/conversations/${convId}/artifacts`,
      headers: deviceHeaders,
      payload: { fileName: "shot.png", mimeType: "image/png", contentBase64: realPngBytes.toString("base64") }
    });
    expect(realPng.statusCode).toBe(201);
    expect(realPng.json().mimeType).toBe("image/png");
    const pngId = realPng.json().artifactId as string;

    // P0-02: While send #1 holds the conversation lock, send #2 is already visible as "reserved".
    const firstPromise = ctx.app.inject({
      method: "POST",
      url: `/api/conversations/${convId}/messages`,
      headers: deviceHeaders,
      payload: { clientRequestId: "lock-1", text: "HOLD_LOCK" }
    });
    await firstSendStartedPromise;

    const secondPromise = ctx.app.inject({
      method: "POST",
      url: `/api/conversations/${convId}/messages`,
      headers: deviceHeaders,
      payload: { clientRequestId: "lock-2", text: "Queued with image", artifactIds: [pngId] }
    });
    // Wait a tick for secondPromise to hit reserveSend before waiting on the lock.
    await new Promise((r) => setTimeout(r, 25));
    const statusWhileQueued = await ctx.app.inject({
      method: "GET",
      url: `/api/conversations/${convId}/send-requests/lock-2`,
      headers: deviceHeaders
    });
    expect(statusWhileQueued.statusCode).toBe(200);
    expect(statusWhileQueued.json().status).toBe("reserved");

    releaseFirstSend();
    const [r1, r2] = await Promise.all([firstPromise, secondPromise]);
    expect(r1.statusCode).toBe(202);
    expect(r2.statusCode).toBe(202);

    // P0-04: Validated image localAttachments reach sendUserMessage.
    const secondCall = sendUserMessage.mock.calls[1]?.[0];
    expect(secondCall?.localAttachments).toHaveLength(1);
    expect(secondCall?.localAttachments?.[0]).toMatchObject({ name: "shot.png", mimeType: "image/png" });
  });
});
