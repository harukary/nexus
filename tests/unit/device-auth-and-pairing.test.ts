import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SqliteStore } from "../../src/storage/sqlite.js";
import { applyTestMigrations } from "../helpers/migrations.js";
import {
  DeviceStreamRegistry,
  isMobileGoalActionAllowed,
  isMobileOperatorRouteAllowed
} from "../../src/server/http/device-auth.js";
import { isAllowedPairingOrigin, PairAttemptLimiter } from "../../src/server/http/routes/device-routes.js";
import {
  chooseServePort,
  computeReedSolomonEcc,
  encodeQrMatrix,
  inspectTailscaleServeState,
  qrFormatBits,
  renderTerminalQr,
  resolveLocalPairingOrigin
} from "../../scripts/cli/ops/pair-tool.mjs";

const tempDirs: string[] = [];

function createTempStore(): SqliteStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-device-"));
  tempDirs.push(dir);
  const store = new SqliteStore(path.join(dir, "test.sqlite"));
  applyTestMigrations(store);
  return store;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("DeviceRepository, pairing, route allowlist, and Tailscale inspection", () => {
  it("persists serverId, pairs once atomically, rejects reuse/expiry/mismatch, and revokes tokens", () => {
    const store = createTempStore();
    const s1 = store.devices.getOrCreateServerId();
    const s2 = store.devices.getOrCreateServerId();
    expect(s1).toBe(s2);
    expect(s1.startsWith("srv_")).toBe(true);

    const req = store.devices.createPairingRequest({ origin: "https://host.tail.ts.net:8445" });
    expect(req.code.length).toBeGreaterThanOrEqual(24);
    expect(JSON.parse(req.qrPayload)).toMatchObject({
      v: 1,
      type: "nexus-pair",
      serverId: s1,
      origin: "https://host.tail.ts.net:8445",
      code: req.code
    });

    // Wrong serverId rejected
    expect(
      store.devices.consumePairingCode({
        serverId: "srv_wrong",
        code: req.code,
        deviceName: "iPhone"
      })
    ).toEqual({ ok: false, reason: "server_mismatch" });

    // Valid consume issues 256-bit Bearer token once
    const paired = store.devices.consumePairingCode({
      serverId: s1,
      code: req.code,
      deviceName: "iPhone 12",
      platform: "ios"
    });
    expect(paired.ok).toBe(true);
    if (!paired.ok) return;
    expect(paired.token.startsWith("nx_dev_")).toBe(true);
    expect(paired.token.length).toBe(7 + 64);

    // Reuse rejected
    expect(
      store.devices.consumePairingCode({
        serverId: s1,
        code: req.code,
        deviceName: "Clone"
      })
    ).toEqual({ ok: false, reason: "already_used" });

    // Verify token works until revoked
    const verified = store.devices.verifyDeviceToken(paired.token);
    expect(verified?.id).toBe(paired.device.id);
    expect(store.devices.revokeDevice(paired.device.id)).toBe(true);
    expect(store.devices.verifyDeviceToken(paired.token)).toBeNull();
  });

  it("enforces strict mobile_operator route allowlist and rejects admin APIs", () => {
    expect(isMobileOperatorRouteAllowed("GET", "/api/client/info")).toBe(true);
    expect(isMobileOperatorRouteAllowed("DELETE", "/api/devices/me")).toBe(true);
    expect(isMobileOperatorRouteAllowed("GET", "/api/conversations")).toBe(true);
    expect(isMobileOperatorRouteAllowed("DELETE", "/api/conversations/c1")).toBe(true);
    expect(isMobileOperatorRouteAllowed("GET", "/api/conversations/c1/sync")).toBe(true);
    expect(isMobileOperatorRouteAllowed("POST", "/api/conversations/c1/forks")).toBe(true);
    expect(isMobileOperatorRouteAllowed("GET", "/api/projects/p1/git/diff")).toBe(true);
    expect(isMobileOperatorRouteAllowed("GET", "/api/artifacts/art_1/content")).toBe(true);
    expect(isMobileOperatorRouteAllowed("GET", "/api/artifacts/art_1/thumbnail")).toBe(true);
    expect(isMobileOperatorRouteAllowed("POST", "/api/artifacts/art_1/thumbnail")).toBe(false);
    expect(isMobileOperatorRouteAllowed("POST", "/api/goals/current")).toBe(true);
    expect(isMobileOperatorRouteAllowed("GET", "/api/system/activity")).toBe(true);
    expect(isMobileOperatorRouteAllowed("GET", "/api/system/activity/tasks/t1")).toBe(true);
    expect(isMobileOperatorRouteAllowed("GET","/api/system/activity/runs")).toBe(true);
    expect(isMobileOperatorRouteAllowed("GET","/api/system/activity/runs/r1")).toBe(true);
    expect(isMobileOperatorRouteAllowed("POST","/api/system/activity/runs/r1/cancel")).toBe(false);
    expect(isMobileOperatorRouteAllowed("GET", "/api/system/activity/tasks/t1/logs")).toBe(true);
    expect(isMobileOperatorRouteAllowed("POST", "/api/system/activity/tasks/t1/cancel")).toBe(true);
    expect(isMobileOperatorRouteAllowed("GET", "/api/tasks/t1")).toBe(false);
    expect(isMobileOperatorRouteAllowed("POST", "/api/system/activity/restart")).toBe(true);
    expect(isMobileOperatorRouteAllowed("POST", "/api/system/activity/review")).toBe(false);
    expect(isMobileOperatorRouteAllowed("GET", "/api/automation/definitions")).toBe(true);
    expect(isMobileOperatorRouteAllowed("PATCH", "/api/automation/definitions/job_1")).toBe(true);
    expect(isMobileOperatorRouteAllowed("POST", "/api/automation/definitions/job_1/run")).toBe(true);
    expect(isMobileOperatorRouteAllowed("POST", "/api/automation/definitions")).toBe(true);
    expect(isMobileOperatorRouteAllowed("PUT", "/api/automation/definitions/job_1")).toBe(false);
    expect(isMobileOperatorRouteAllowed("GET", "/api/automation/runs/run_1")).toBe(false);
    for(const [method,url] of [
      ["GET","/api/system/activity/jobs"],["POST","/api/system/activity/jobs"],
      ...["GET","PUT","PATCH","DELETE"].map(method=>[method,"/api/system/activity/jobs/job_1"] as const),
      ["POST","/api/system/activity/jobs/job_1/test"],["POST","/api/system/activity/jobs/job_1/run"]
    ] as const)expect(isMobileOperatorRouteAllowed(method,url)).toBe(false);
    expect(isMobileOperatorRouteAllowed("POST", "/api/cron/jobs")).toBe(false);
    expect(isMobileOperatorRouteAllowed("PUT", "/api/cron/jobs/job_1")).toBe(false);

    // Admin routes MUST be denied
    expect(isMobileOperatorRouteAllowed("GET", "/api/devices")).toBe(false);
    expect(isMobileOperatorRouteAllowed("POST", "/api/devices/pairing")).toBe(false);
    expect(isMobileOperatorRouteAllowed("DELETE", "/api/devices/dev_123")).toBe(false);
    expect(isMobileOperatorRouteAllowed("POST", "/api/system/restart")).toBe(false);
    expect(isMobileOperatorRouteAllowed("GET", "/api/sqlite/tables")).toBe(false);
    expect(isMobileOperatorRouteAllowed("GET", "/api/settings")).toBe(false);
    expect(isMobileOperatorRouteAllowed("POST", "/api/channels/discord/thread/create")).toBe(false);
  });

  it("matches only exact Mobile P0 route templates", () => {
    const allowed: Array<[string, string]> = [
      ["GET", "/api/conversations/models"],
      ["POST", "/api/conversations"],
      ["GET", "/api/conversations/c1"],
      ["PATCH", "/api/conversations/c1"],
      ["DELETE", "/api/conversations/c1"],
      ["GET", "/api/conversations/c1/snapshot"],
      ["GET", "/api/conversations/c1/messages?limit=20"],
      ["POST", "/api/conversations/c1/messages"],
      ["GET", "/api/conversations/c1/events"],
      ["GET", "/api/conversations/c1/stream"],
      ["PATCH", "/api/conversations/c1/settings"],
      ["GET", "/api/conversations/c1/interactions/history?kind=approval"],
      ["POST", "/api/conversations/c1/interactions/req_1/resolve"],
      ["POST", "/api/conversations/c1/turns/t1/abort"],
      ["GET", "/api/conversations/c1/branches"],
      ["GET", "/api/conversations/c1/send-requests/cr_1"],
      ["POST", "/api/conversations/c1/artifacts"],
      ["POST", "/api/projects"],
      ["PATCH", "/api/projects/p1"],
      ["DELETE", "/api/projects/p1"],
      ["GET", "/api/projects/p1/files/search"],
      ["GET", "/api/projects/p1/git/commits"],
      ["GET", "/api/usage"],
      ["GET", "/api/provider-management"],
      ["GET", "/api/provider-management/opencode/login-options"],
      ["GET", "/api/provider-management/operations"],
      ["POST", "/api/provider-management/codex/operations"],
      ["GET", "/api/provider-management/operations/op1"],
      ["POST", "/api/provider-management/operations/op1/code"],
      ["DELETE", "/api/provider-management/operations/op1"],
      ["GET", "/api/opencode/usage"]
    ];
    for (const [method, pathname] of allowed) {
      expect(isMobileOperatorRouteAllowed(method, pathname), `${method} ${pathname}`).toBe(true);
    }

    const denied: Array<[string, string]> = [
      ["GET", "/api/conversations/foo/admin"],
      ["POST", "/api/conversations/foo/admin"],
      ["DELETE", "/api/conversations/c1/messages"],
      ["POST", "/api/conversations/c1/settings"],
      ["GET", "/api/conversations/c1/messages/extra"],
      ["GET", "/api/conversations/../system/restart"],
      ["GET", "/api/conversations/c1/../../devices"],
      ["GET", "/api/projects/p1/unknown"],
      ["GET", "/api/projects/p1/git/log"],
      ["GET", "/api/artifacts/a1"],
      ["POST", "/api/goals/agent"],
      ["GET", "/api/goals/current"],
      ["DELETE", "/api/devices/me/extra"]
    ];
    for (const [method, pathname] of denied) {
      expect(isMobileOperatorRouteAllowed(method, pathname), `${method} ${pathname}`).toBe(false);
    }
  });

  it("allows only show/start/pause/resume/cancel goal actions for devices", () => {
    for (const action of ["show", "start", "pause", "resume", "cancel"]) {
      expect(isMobileGoalActionAllowed(action)).toBe(true);
    }
    for (const action of ["complete", "block", "tasks", "unknown"]) {
      expect(isMobileGoalActionAllowed(action)).toBe(false);
    }
  });

  it("does not burn a valid code's attempts on unknown codes and enforces origin binding", () => {
    const store = createTempStore();
    const serverId = store.devices.getOrCreateServerId();
    const req = store.devices.createPairingRequest({ origin: "https://host.tail.ts.net:8445", maxAttempts: 3 });

    for (let i = 0; i < 10; i += 1) {
      expect(
        store.devices.consumePairingCode({ serverId, code: `wrong-${i}`, deviceName: "Attacker" })
      ).toEqual({ ok: false, reason: "invalid_code" });
    }

    expect(
      store.devices.consumePairingCode({
        serverId,
        code: req.code,
        deviceName: "Phone",
        requestOrigin: "https://other.tail.ts.net"
      })
    ).toEqual({ ok: false, reason: "origin_mismatch" });

    const paired = store.devices.consumePairingCode({
      serverId,
      code: req.code,
      deviceName: "Phone",
      requestOrigin: "https://HOST.tail.ts.net:8445/"
    });
    expect(paired.ok).toBe(true);
  });

  it("clamps pairing TTL to 5 minutes and prunes requests expired for over an hour", () => {
    const store = createTempStore();
    const before = Date.now();
    const req = store.devices.createPairingRequest({ origin: "https://host.tail.ts.net", ttlMs: 60 * 60_000 });
    expect(Date.parse(req.expiresAt) - before).toBeLessThanOrEqual(5 * 60_000 + 1000);

    expect(store.devices.pruneExpiredPairingRequests(Date.now() + 2 * 60 * 60_000)).toBe(1);
    expect(
      store.devices.consumePairingCode({ serverId: req.serverId, code: req.code, deviceName: "Late" })
    ).toEqual({ ok: false, reason: "invalid_code" });
  });

  it("accepts only configured loopback origins for local pairing", () => {
    expect(resolveLocalPairingOrigin("http://127.0.0.1:18889/")).toBe("http://127.0.0.1:18889");
    expect(resolveLocalPairingOrigin("http://localhost:18889")).toBe("http://localhost:18889");
    for (const origin of [
      "https://host.tail.ts.net", "http://192.168.1.10:18889",
      "http://user:password@localhost:18889", "http://localhost:18889/path",
      "http://localhost:18889?token=secret", "http://localhost:18889/#fragment",
      "file:///tmp"
    ]) {
      expect(() => resolveLocalPairingOrigin(origin)).toThrow();
    }
  });

  it("validates pairing origins and bounds the per-IP limiter map", () => {
    expect(isAllowedPairingOrigin("https://host.tail.ts.net:8445")).toBe(true);
    expect(isAllowedPairingOrigin("http://127.0.0.1:18889")).toBe(true);
    expect(isAllowedPairingOrigin("http://localhost:18889")).toBe(true);
    expect(isAllowedPairingOrigin("http://host.tail.ts.net")).toBe(false);
    expect(isAllowedPairingOrigin("http://192.168.1.10:18889")).toBe(false);
    expect(isAllowedPairingOrigin("ftp://host")).toBe(false);
    expect(isAllowedPairingOrigin("https://user:pw@host")).toBe(false);
    expect(isAllowedPairingOrigin("https://host/path")).toBe(false);

    const limiter = new PairAttemptLimiter();
    const t0 = 1_000_000;
    for (let i = 0; i < 20; i += 1) {
      expect(limiter.tryAttempt("10.0.0.1", t0)).toBe(true);
    }
    expect(limiter.tryAttempt("10.0.0.1", t0)).toBe(false);
    for (let i = 0; i < 50; i += 1) {
      limiter.tryAttempt(`10.0.1.${i}`, t0);
    }
    expect(limiter.trackedIpCount()).toBe(51);
    // After the window passes, the next attempt prunes every stale key.
    expect(limiter.tryAttempt("10.0.9.9", t0 + 120_000)).toBe(true);
    expect(limiter.trackedIpCount()).toBe(1);
  });

  it("closes all open SSE streams for a revoked device immediately", () => {
    const reg = new DeviceStreamRegistry();
    const close1 = vi.fn();
    const close2 = vi.fn();
    const closeOther = vi.fn();
    const unreg1 = reg.register("dev_1", close1);
    reg.register("dev_1", close2);
    reg.register("dev_2", closeOther);

    expect(reg.activeStreamCount("dev_1")).toBe(2);
    unreg1();
    expect(reg.activeStreamCount("dev_1")).toBe(1);

    const closedCount = reg.revokeDeviceStreams("dev_1");
    expect(closedCount).toBe(1);
    expect(close1).not.toHaveBeenCalled();
    expect(close2).toHaveBeenCalledTimes(1);
    expect(closeOther).not.toHaveBeenCalled();
    expect(reg.activeStreamCount("dev_1")).toBe(0);
    expect(reg.activeStreamCount("dev_2")).toBe(1);
  });

  it("inspects existing Tailscale Serve mappings non-destructively and picks an unused HTTPS port", () => {
    const statusJson = {
      BackendState: "Running",
      Self: { DNSName: "example-host.example.ts.net." }
    };
    const serveJson = {
      TCP: { "443": { HTTPS: true }, "8443": { HTTPS: true }, "8444": { HTTPS: true } },
      Web: {
        "example-host.example.ts.net:443": {
          Handlers: {
            "/": { Proxy: "http://127.0.0.1:18768" }
          }
        },
        "example-host.example.ts.net:8443": {
          Handlers: { "/": { Proxy: "http://127.0.0.1:4327" } }
        }
      }
    };

    const inspected = inspectTailscaleServeState({ statusJson, serveJson, localPort: 18889 });
    expect(inspected.connected).toBe(true);
    expect(inspected.existingOrigin).toBeNull();
    expect(inspected.suggestedPort).toBe(8445);
    expect(inspected.suggestedOrigin).toBe("https://example-host.example.ts.net:8445");
    expect(chooseServePort(new Set([443, 8443, 8444]))).toBe(8445);

  });

  it("computes QR Reed-Solomon ECC for the canonical HELLO WORLD 1-M vector", () => {
    const data = [32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17];
    expect(computeReedSolomonEcc(data, 10)).toEqual([196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
  });

  it("encodes a pairing payload into a structurally valid QR matrix and half-block rendering", () => {
    const payload = JSON.stringify({
      v: 1,
      type: "nexus-pair",
      serverId: "srv_0b7f2b8e-5c1a-4a7e-9f3d-2c6b1e8a9d40",
      origin: "https://example-host.example.ts.net:8445",
      code: "AbCdEfGhIjKlMnOpQrStUvWxYz012345"
    });
    const qr = encodeQrMatrix(payload);
    expect(qr.version).toBeGreaterThanOrEqual(1);
    expect(qr.version).toBeLessThanOrEqual(10);
    expect(qr.size).toBe(qr.version * 4 + 17);
    expect(qr.modules).toHaveLength(qr.size);
    for (const row of qr.modules) expect(row).toHaveLength(qr.size);

    const m = qr.modules;
    const size = qr.size;
    // Finder patterns: 7x7 dark ring, light ring, 3x3 dark core at three corners.
    const finderOk = (ox: number, oy: number) => {
      for (let dy = 0; dy < 7; dy += 1) {
        for (let dx = 0; dx < 7; dx += 1) {
          const dist = Math.max(Math.abs(dx - 3), Math.abs(dy - 3));
          if (m[oy + dy]![ox + dx] !== (dist !== 2)) return false;
        }
      }
      return true;
    };
    expect(finderOk(0, 0)).toBe(true);
    expect(finderOk(size - 7, 0)).toBe(true);
    expect(finderOk(0, size - 7)).toBe(true);
    // Timing patterns alternate between the finders.
    for (let i = 8; i < size - 8; i += 1) {
      expect(m[6]![i]).toBe(i % 2 === 0);
      expect(m[i]![6]).toBe(i % 2 === 0);
    }
    // Dark module.
    expect(m[size - 8]![8]).toBe(true);

    // Both format-information copies decode to the chosen ECC level and mask.
    const expected = qrFormatBits(qr.ecl, qr.mask);
    let copy1 = 0;
    const bitAt = (x: number, y: number) => (m[y]![x] ? 1 : 0);
    const copy1Coords: Array<[number, number]> = [
      [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
      [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]
    ];
    copy1Coords.forEach(([x, y], i) => {
      copy1 |= bitAt(x, y) << i;
    });
    let copy2 = 0;
    for (let i = 0; i < 8; i += 1) copy2 |= bitAt(size - 1 - i, 8) << i;
    for (let i = 8; i < 15; i += 1) copy2 |= bitAt(8, size - 15 + i) << i;
    expect(copy1).toBe(expected);
    expect(copy2).toBe(expected);

    const rendered = renderTerminalQr(payload);
    const lines = rendered.split("\n");
    const full = size + 8;
    expect(lines).toHaveLength(Math.ceil(full / 2));
    for (const line of lines) {
      expect([...line]).toHaveLength(full);
      expect(/^[ █▀▄]+$/.test(line)).toBe(true);
    }
    // Default (dark terminal): quiet zone rows are fully filled light modules.
    expect(lines[0]).toBe("█".repeat(full));
    // Light-terminal rendering inverts the glyph fill.
    expect(renderTerminalQr(payload, { darkTerminal: false }).split("\n")[0]).toBe(" ".repeat(full));

    expect(() => encodeQrMatrix("x".repeat(400))).toThrow(/too long/);
  });
});
