import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export type DevicePlatform = "ios" | "android" | "other";

export interface DeviceRecord {
  id: string;
  name: string;
  platform: DevicePlatform | null;
  scope: "mobile_operator";
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface CreatedPairingRequest {
  id: string;
  code: string;
  serverId: string;
  origin: string;
  expiresAt: string;
  qrPayload: string;
}

export type ConsumePairingResult =
  | { ok: true; device: DeviceRecord; token: string }
  | {
      ok: false;
      reason: "server_mismatch" | "invalid_code" | "expired" | "already_used" | "too_many_attempts" | "origin_mismatch";
    };

export const PAIRING_MIN_TTL_MS = 30_000;
export const PAIRING_MAX_TTL_MS = 5 * 60_000;
const PAIRING_RETENTION_AFTER_EXPIRY_MS = 60 * 60_000;

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function normalizeOrigin(value: string): string {
  return value.trim().replace(/\/+$/, "").toLowerCase();
}

export class DeviceRepository {
  constructor(private readonly db: DatabaseSync) {}

  private transaction<T>(operation: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getOrCreateServerId(): string {
    const existing = this.db
      .prepare("SELECT server_id AS serverId FROM server_identity WHERE id = 1")
      .get() as { serverId: string } | undefined;
    if (existing?.serverId) {
      return existing.serverId;
    }
    const created = `srv_${randomUUID()}`;
    this.db
      .prepare("INSERT OR IGNORE INTO server_identity(id, server_id) VALUES (1, ?)")
      .run(created);
    const readBack = this.db
      .prepare("SELECT server_id AS serverId FROM server_identity WHERE id = 1")
      .get() as { serverId: string };
    return readBack.serverId;
  }

  createPairingRequest(input: {
    origin: string;
    ttlMs?: number;
    maxAttempts?: number;
  }): CreatedPairingRequest {
    const ttlMs = Math.max(PAIRING_MIN_TTL_MS, Math.min(PAIRING_MAX_TTL_MS, input.ttlMs ?? PAIRING_MAX_TTL_MS));
    const maxAttempts = Math.max(1, Math.min(20, input.maxAttempts ?? 5));
    this.pruneExpiredPairingRequests();
    const serverId = this.getOrCreateServerId();
    const id = `pair_${randomUUID()}`;
    // 192 bits of entropy -> base64url (32 chars), never stored raw in DB
    const code = randomBytes(24).toString("base64url");
    const codeHash = sha256Hex(code);
    const expiresAt = new Date(Date.now() + ttlMs).toISOString();

    this.db
      .prepare(
        `INSERT INTO pairing_requests (id, code_hash, server_id, origin, expires_at, max_attempts)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(id, codeHash, serverId, input.origin, expiresAt, maxAttempts);

    const qrPayload = JSON.stringify({
      v: 1,
      type: "nexus-pair",
      serverId,
      origin: input.origin,
      code
    });

    return { id, code, serverId, origin: input.origin, expiresAt, qrPayload };
  }

  /** Deletes pairing requests that expired more than one hour ago. Returns the deleted row count. */
  pruneExpiredPairingRequests(now: number = Date.now()): number {
    const cutoff = new Date(now - PAIRING_RETENTION_AFTER_EXPIRY_MS).toISOString();
    const result = this.db.prepare("DELETE FROM pairing_requests WHERE expires_at < ?").run(cutoff);
    return Number(result.changes);
  }

  /**
   * Unknown codes are rejected without touching other pending requests, so a guessing client
   * cannot exhaust a legitimate code's attempt budget. Brute force is bounded by the 192-bit
   * code entropy and the per-IP limiter in the pairing route.
   */
  consumePairingCode(input: {
    serverId: string;
    code: string;
    deviceName: string;
    platform?: DevicePlatform;
    requestOrigin?: string;
  }): ConsumePairingResult {
    return this.transaction(() => {
      const actualServerId = this.getOrCreateServerId();
      if (input.serverId.trim() !== actualServerId) {
        return { ok: false, reason: "server_mismatch" };
      }

      const codeHash = sha256Hex(input.code.trim());
      const row = this.db
        .prepare(
          `SELECT id, server_id AS serverId, origin, expires_at AS expiresAt,
                  consumed_at AS consumedAt, attempts, max_attempts AS maxAttempts
           FROM pairing_requests
           WHERE code_hash = ?`
        )
        .get(codeHash) as
        | {
            id: string;
            serverId: string;
            origin: string;
            expiresAt: string;
            consumedAt: string | null;
            attempts: number;
            maxAttempts: number;
          }
        | undefined;

      if (!row) {
        return { ok: false, reason: "invalid_code" };
      }

      if (row.consumedAt !== null) {
        return { ok: false, reason: "already_used" };
      }

      if (row.attempts >= row.maxAttempts) {
        return { ok: false, reason: "too_many_attempts" };
      }

      if (Date.parse(row.expiresAt) <= Date.now()) {
        return { ok: false, reason: "expired" };
      }

      if (input.requestOrigin !== undefined && normalizeOrigin(input.requestOrigin) !== normalizeOrigin(row.origin)) {
        // The code holder is talking to a different origin than the one the code was issued for.
        this.db.prepare("UPDATE pairing_requests SET attempts = attempts + 1 WHERE id = ?").run(row.id);
        return { ok: false, reason: "origin_mismatch" };
      }

      const consumed = this.db
        .prepare(
          `UPDATE pairing_requests
           SET consumed_at = CURRENT_TIMESTAMP, attempts = attempts + 1
           WHERE id = ? AND consumed_at IS NULL`
        )
        .run(row.id);
      if (consumed.changes !== 1) {
        return { ok: false, reason: "already_used" };
      }

      const deviceId = `dev_${randomUUID()}`;
      // 256-bit random Bearer token returned once and stored hashed only
      const rawToken = `nx_dev_${randomBytes(32).toString("hex")}`;
      const tokenHash = sha256Hex(rawToken);
      const cleanName = input.deviceName.trim().slice(0, 120) || "Mobile Device";

      this.db
        .prepare(
          `INSERT INTO devices (id, name, platform, token_hash, scope, last_used_at)
           VALUES (?, ?, ?, ?, 'mobile_operator', CURRENT_TIMESTAMP)`
        )
        .run(deviceId, cleanName, input.platform ?? null, tokenHash);

      const device = this.getDevice(deviceId)!;
      return { ok: true, device, token: rawToken };
    });
  }

  verifyDeviceToken(rawToken: string): DeviceRecord | null {
    if (!rawToken || !rawToken.startsWith("nx_dev_")) {
      return null;
    }
    const tokenHash = sha256Hex(rawToken);
    const row = this.db
      .prepare(
        `SELECT id, name, platform, scope, created_at AS createdAt,
                last_used_at AS lastUsedAt, revoked_at AS revokedAt
         FROM devices
         WHERE token_hash = ? AND revoked_at IS NULL`
      )
      .get(tokenHash) as Record<string, unknown> | undefined;
    if (!row) {
      return null;
    }
    this.db
      .prepare("UPDATE devices SET last_used_at = CURRENT_TIMESTAMP WHERE id = ?")
      .run(String(row.id));
    return this.mapDevice(row);
  }

  getDevice(deviceId: string): DeviceRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, name, platform, scope, created_at AS createdAt,
                last_used_at AS lastUsedAt, revoked_at AS revokedAt
         FROM devices WHERE id = ?`
      )
      .get(deviceId) as Record<string, unknown> | undefined;
    return row ? this.mapDevice(row) : null;
  }

  listDevices(): DeviceRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, name, platform, scope, created_at AS createdAt,
                last_used_at AS lastUsedAt, revoked_at AS revokedAt
         FROM devices
         ORDER BY revoked_at IS NOT NULL ASC, created_at DESC`
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapDevice(row));
  }

  revokeDevice(deviceId: string): boolean {
    const result = this.db
      .prepare(
        `UPDATE devices
         SET revoked_at = COALESCE(revoked_at, CURRENT_TIMESTAMP)
         WHERE id = ?`
      )
      .run(deviceId);
    return Number(result.changes) > 0;
  }

  private mapDevice(row: Record<string, unknown>): DeviceRecord {
    return {
      id: String(row.id),
      name: String(row.name),
      platform: row.platform != null ? (String(row.platform) as DevicePlatform) : null,
      scope: "mobile_operator",
      createdAt: String(row.createdAt),
      lastUsedAt: row.lastUsedAt != null ? String(row.lastUsedAt) : null,
      revokedAt: row.revokedAt != null ? String(row.revokedAt) : null
    };
  }
}
