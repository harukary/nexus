import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { BackendKind } from "../../../backends/port.js";
import type { SqliteStore } from "../../../storage/sqlite.js";
import { PAIRING_MAX_TTL_MS, PAIRING_MIN_TTL_MS } from "../../../storage/device-repository.js";
import { getRequestActor, type DeviceStreamRegistry } from "../device-auth.js";
import { sendJsonWithWeakETag } from "../etag.js";
import { isSipsAvailable } from "../../../projects/sips.js";

const pairConsumeSchema = z
  .object({
    serverId: z.string().trim().min(1).max(128),
    code: z.string().trim().min(1).max(256),
    deviceName: z.string().trim().min(1).max(120),
    platform: z.enum(["ios", "android", "other"]).optional(),
    origin: z.string().trim().min(1).max(512).optional()
  })
  .strict();

/**
 * Pairing origins must be HTTPS. Plain HTTP is accepted only for loopback hosts so local
 * tests can pair without TLS; a tailnet or LAN origin over HTTP is rejected.
 */
export function isAllowedPairingOrigin(raw: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;
  if (parsed.pathname !== "/" && parsed.pathname !== "") return false;
  if (parsed.protocol === "https:") return true;
  if (parsed.protocol === "http:") {
    return parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
  }
  return false;
}

const pairingCreateSchema = z
  .object({
    origin: z
      .string()
      .trim()
      .max(512)
      .transform((value) => value.replace(/\/+$/, ""))
      .refine(isAllowedPairingOrigin, {
        message: "origin must be https:// (http:// only for 127.0.0.1 or localhost)"
      }),
    ttlMs: z.number().int().min(PAIRING_MIN_TTL_MS).max(PAIRING_MAX_TTL_MS).optional()
  })
  .strict();

const PAIR_WINDOW_MS = 60_000;
const PAIR_MAX_PER_WINDOW = 20;
const PAIR_PRUNE_INTERVAL_MS = 60_000;

/**
 * Sliding-window limiter per remote IP. Stale IP keys are pruned at most once per interval so
 * the map stays bounded by the number of IPs seen within the last window.
 */
export class PairAttemptLimiter {
  private readonly attemptsByIp = new Map<string, number[]>();
  private lastPrunedAt = 0;

  /** Records an attempt and returns false when the IP exceeded its window budget. */
  tryAttempt(ip: string, now: number = Date.now()): boolean {
    if (now - this.lastPrunedAt >= PAIR_PRUNE_INTERVAL_MS) {
      this.prune(now);
    }
    const history = (this.attemptsByIp.get(ip) ?? []).filter((ts) => now - ts < PAIR_WINDOW_MS);
    if (history.length >= PAIR_MAX_PER_WINDOW) {
      this.attemptsByIp.set(ip, history);
      return false;
    }
    history.push(now);
    this.attemptsByIp.set(ip, history);
    return true;
  }

  prune(now: number = Date.now()): void {
    this.lastPrunedAt = now;
    for (const [ip, history] of this.attemptsByIp) {
      const fresh = history.filter((ts) => now - ts < PAIR_WINDOW_MS);
      if (fresh.length === 0) {
        this.attemptsByIp.delete(ip);
      } else if (fresh.length !== history.length) {
        this.attemptsByIp.set(ip, fresh);
      }
    }
  }

  trackedIpCount(): number {
    return this.attemptsByIp.size;
  }
}

export function registerPublicDeviceRoutes(
  app: FastifyInstance,
  deps: {
    store: SqliteStore;
  }
): void {
  const limiter = new PairAttemptLimiter();

  // Public, non-secret server identity (also embedded in every pairing QR). `nexusctl pair`
  // compares the value fetched through the HTTPS origin with the local one before issuing a code.
  app.get("/api/devices/server-identity", async () => ({
    serverId: deps.store.devices.getOrCreateServerId()
  }));

  app.post("/api/devices/pair", async (request, reply) => {
    const ip = request.ip || "local";
    if (!limiter.tryAttempt(ip)) {
      return reply.code(429).send({ error: "pair_rate_limited" });
    }
    const parsed = pairConsumeSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "validation_error", issues: parsed.error.issues });
    }

    const headerValue = (raw: string | string[] | undefined): string | null => {
      if (typeof raw === "string") return raw.split(",", 1)[0]?.trim() || null;
      if (Array.isArray(raw) && raw[0]) return raw[0].split(",", 1)[0]?.trim() || null;
      return null;
    };
    const forwardedHost = headerValue(request.headers["x-forwarded-host"]);
    const rawHost = forwardedHost ?? headerValue(request.headers.host);
    // Ignore Fastify's synthetic light-my-request default host ("localhost:80") when no explicit host header was sent.
    const observedHost = rawHost && rawHost.toLowerCase() !== "localhost:80" ? rawHost : null;
    const observedProto =
      headerValue(request.headers["x-forwarded-proto"]) ??
      (observedHost && !/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(observedHost) ? "https" : request.protocol || "http");
    const observedOrigin = observedHost ? `${observedProto}://${observedHost}` : undefined;
    // Enforce origin binding from the actual request host when present, and also validate explicit body.origin.
    const effectiveOrigin = parsed.data.origin ?? observedOrigin;
    if (parsed.data.origin && observedOrigin) {
      try {
        if (new URL(parsed.data.origin).host.toLowerCase() !== new URL(observedOrigin).host.toLowerCase()) {
          return reply.code(409).send({ error: "pair_origin_mismatch" });
        }
      } catch {
        return reply.code(400).send({ error: "validation_error" });
      }
    }

    const result = deps.store.devices.consumePairingCode({
      serverId: parsed.data.serverId,
      code: parsed.data.code,
      deviceName: parsed.data.deviceName,
      ...(parsed.data.platform ? { platform: parsed.data.platform } : {}),
      ...(effectiveOrigin ? { requestOrigin: effectiveOrigin } : {})
    });

    if (!result.ok) {
      const statusMap: Record<typeof result.reason, { code: number; error: string }> = {
        server_mismatch: { code: 409, error: "server_id_mismatch" },
        origin_mismatch: { code: 409, error: "pair_origin_mismatch" },
        invalid_code: { code: 401, error: "pair_code_invalid" },
        expired: { code: 410, error: "pair_code_expired" },
        already_used: { code: 409, error: "pair_code_used" },
        too_many_attempts: { code: 429, error: "pair_rate_limited" }
      };
      const mapped = statusMap[result.reason];
      return reply.code(mapped.code).send({ error: mapped.error });
    }

    return reply.code(201).send({
      deviceId: result.device.id,
      deviceName: result.device.name,
      platform: result.device.platform,
      serverId: deps.store.devices.getOrCreateServerId(),
      token: result.token,
      createdAt: result.device.createdAt
    });
  });
}

export function registerSecuredDeviceRoutes(
  secured: FastifyInstance,
  deps: {
    store: SqliteStore;
    streamRegistry: DeviceStreamRegistry;
    defaultBackend: BackendKind;
    listConfiguredBackends: () => BackendKind[];
    serverVersion: string;
    enabledFeatures: () => Record<string, boolean>;
  }
): void {
  secured.get("/api/client/info", async (request, reply) => {
    const actor = getRequestActor(request);
    return sendJsonWithWeakETag(request, reply, {
      serverId: deps.store.devices.getOrCreateServerId(),
      apiVersion: "1",
      serverVersion: deps.serverVersion,
      actor:
        actor?.kind === "device"
          ? { kind: "device", deviceId: actor.deviceId, deviceName: actor.deviceName }
          : { kind: "admin" },
      backends: {
        configured: deps.listConfiguredBackends(),
        default: deps.defaultBackend
      },
      capabilities: {
        forks: true,
        handoff: true,
        files: true,
        pages: true,
        gitDiff: true,
        artifacts: true,
        goals: true,
        usage: true,
        push: false,
        queue: true,
        reviewComments: false,
        worktreeCreate: true,
        messageSearch: true,
        projectIcon: true,
        activityCompact: true,
        artifactThumbnails: isSipsAvailable()
      },
      features: deps.enabledFeatures()
    });
  });

  secured.post("/api/devices/pairing", async (request, reply) => {
    const actor = getRequestActor(request);
    if (actor?.kind === "device") {
      return reply.code(403).send({ error: "admin_required" });
    }
    const parsed = pairingCreateSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "validation_error", issues: parsed.error.issues });
    }
    const created = deps.store.devices.createPairingRequest({
      origin: parsed.data.origin,
      ...(parsed.data.ttlMs !== undefined ? { ttlMs: parsed.data.ttlMs } : {})
    });
    return reply.code(201).send(created);
  });

  // Host operators may inspect paired devices. Keep the legacy admin
  // endpoint unchanged; never expose token hashes or pairing codes.
  secured.get("/api/system/host/devices",async(request,reply)=>{
    const actor=getRequestActor(request);
    return reply.header("Cache-Control","no-store").send({
      currentDeviceId:actor?.kind==="device"?actor.deviceId:null,
      devices:deps.store.devices.listDevices()
    });
  });
  secured.delete("/api/system/host/devices/:id",async(request,reply)=>{
    const {id}=z.object({id:z.string().min(1).max(128)}).parse(request.params);
    const parsed=z.object({confirm:z.literal(true)}).strict().safeParse(request.body);
    if(!parsed.success)return reply.code(400).send({error:"device_revocation_confirmation_required"});
    if(!deps.store.devices.revokeDevice(id))return reply.code(404).send({error:"device_not_found"});
    const closedStreams=deps.streamRegistry.revokeDeviceStreams(id);
    return {status:"revoked",deviceId:id,closedStreams};
  });
  secured.get("/api/devices", async (request, reply) => {
    const actor = getRequestActor(request);
    if (actor?.kind === "device") {
      return reply.code(403).send({ error: "admin_required" });
    }
    return { devices: deps.store.devices.listDevices() };
  });

  secured.delete("/api/devices/:id", async (request, reply) => {
    const actor = getRequestActor(request);
    if (actor?.kind === "device") {
      return reply.code(403).send({ error: "admin_required" });
    }
    const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
    if (id === "me") {
      return reply.code(400).send({ error: "use_device_token_for_me" });
    }
    const ok = deps.store.devices.revokeDevice(id);
    if (!ok) {
      return reply.code(404).send({ error: "device_not_found" });
    }
    const closedStreams = deps.streamRegistry.revokeDeviceStreams(id);
    return { status: "revoked", deviceId: id, closedStreams };
  });

  secured.delete("/api/devices/me", async (request, reply) => {
    const actor = getRequestActor(request);
    if (!actor || actor.kind !== "device") {
      return reply.code(400).send({ error: "device_token_required" });
    }
    deps.store.devices.revokeDevice(actor.deviceId);
    const closedStreams = deps.streamRegistry.revokeDeviceStreams(actor.deviceId);
    return { status: "revoked", deviceId: actor.deviceId, closedStreams };
  });
}
