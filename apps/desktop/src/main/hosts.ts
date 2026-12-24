import { readFile, writeFile, rename, mkdir, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { NexusApiClient, NexusApiError, validateServerOrigin } from "@nexus/client/client";
import { parsePairingQrPayload } from "@nexus/client/pairing";
import type { ClientInfo } from "@nexus/client/types";
import type { HostProfile, HostStatus } from "../shared/bridge";

export interface Protector {
  available(): Promise<boolean>;
  encrypt(text: string): Promise<Buffer>;
  decrypt(bytes: Buffer): Promise<string>;
}
// macOS credential storage can wait indefinitely for local authorization.
const CREDENTIAL_TIMEOUT_MS = 30_000;
export class CredentialStorageError extends Error {
  constructor() {
    super("OS credential storage is unavailable. Unlock or authorize the system Keychain, then reopen Nexus Desktop and try again.");
    this.name = "CredentialStorageError";
  }
}

async function credentialOperation<T>(operation: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(operation),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new CredentialStorageError()), CREDENTIAL_TIMEOUT_MS); })
    ]);
  } catch {
    throw new CredentialStorageError();
  } finally {
    clearTimeout(timer);
  }
}

type StoredHost = HostProfile & { credential: string };
type Session = { profile: HostProfile; client: NexusApiClient; token: string; info: ClientInfo };

export function canonicalOrigin(value: string): string {
  const url = new URL(value);
  if (url.pathname !== "/" || url.search || url.hash) throw new Error("Enter a server origin, not a URL path.");
  return validateServerOrigin(value, { allowLoopbackHttp: true });
}

function validProfile(raw: unknown): raw is StoredHost {
  if (!raw || typeof raw !== "object") return false;
  const value = raw as Record<string, unknown>;
  if (!["serverId", "origin", "deviceId", "name", "credential"].every(k => typeof value[k] === "string" && (value[k] as string).length > 0)) return false;
  try { return canonicalOrigin(value.origin as string) === value.origin; } catch { return false; }
}

export class HostRegistry {
  private entries = new Map<string, StoredHost>();
  private sessions = new Map<string, Session>();
  private statuses = new Map<string, HostStatus>();
  private mutations: Promise<unknown> = Promise.resolve();
  constructor(private readonly filename: string, private readonly protector: Protector) {}
  async load() {
    let text: string;
    try { text = await readFile(this.filename, "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    const data: unknown = JSON.parse(text);
    if (!Array.isArray(data) || !data.every(validProfile) || new Set(data.map(x => x.serverId)).size !== data.length) throw new Error("Invalid host registry.");
    for (const item of data) {
      this.entries.set(item.serverId, item);
      this.statuses.set(item.serverId, { ...this.publicProfile(item), state: "unverified" });
    }
  }
  private publicProfile(record: HostProfile): HostProfile {
    const { serverId, origin, deviceId, name } = record;
    return { serverId, origin, deviceId, name };
  }
  list(): HostStatus[] { return [...this.statuses.values()]; }
  private async persist() {
    await mkdir(dirname(this.filename), { recursive: true, mode: 0o700 });
    const temporary = this.filename + "." + randomUUID() + ".tmp";
    try {
      await writeFile(temporary, JSON.stringify([...this.entries.values()]), { mode: 0o600, flag: "wx" });
      await rename(temporary, this.filename);
    } finally { await unlink(temporary).catch(() => {}); }
  }
  private mutate<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.mutations.then(fn, fn);
    this.mutations = next.catch(() => {});
    return next;
  }
  private authenticated(profile: HostProfile, token: string): NexusApiClient {
    const client=new NexusApiClient({
      origin: profile.origin, token, allowLoopbackHttp: true,
      onUnauthorized: () => {
        if (this.sessions.get(profile.serverId)?.client !== client) return;
        this.sessions.delete(profile.serverId);
        this.statuses.set(profile.serverId, { ...profile, state: "revoked" });
      }
    });
    return client;
  }
  private async verify(profile: HostProfile, token: string) {
    const client = this.authenticated(profile, token);
    // Confirm the public identity before sending the stored device credential.
    if((await client.getServerIdentity()).serverId!==profile.serverId)throw new NexusApiError("forbidden","Server identity mismatch");
    const info = await client.getClientInfo();
    if (info.serverId !== profile.serverId || info.actor.kind !== "device" || info.actor.deviceId !== profile.deviceId) {
      throw new NexusApiError("forbidden", "Server identity mismatch");
    }
    if (info.apiVersion !== "1") throw new NexusApiError("unsupported", "Incompatible server API");
    return { profile, client, token, info };
  }
  private checking = new Map<string, Promise<HostStatus>>();
  check(serverId: string): Promise<HostStatus> {
    const existing = this.checking.get(serverId);
    if (existing) return existing;
    const check = this.verifyStored(serverId).finally(() => {
      if (this.checking.get(serverId) === check) this.checking.delete(serverId);
    });
    this.checking.set(serverId, check);
    return check;
  }
  private async verifyStored(serverId: string): Promise<HostStatus> {
    const record = this.entries.get(serverId);
    if (!record) throw new Error("Host not registered.");
    const profile = this.publicProfile(record);
    const update = (status: HostStatus) => {
      if (this.entries.get(serverId) !== record) throw new Error("Host changed during connection.");
      this.statuses.set(serverId, status);
      return status;
    };
    let token: string;
    try {
      if (!await credentialOperation(() => this.protector.available())) {
        const status=update({ ...profile, state: "locked" });
        this.sessions.delete(serverId);
        return status;
      }
      const stored = JSON.parse(await credentialOperation(() => this.protector.decrypt(Buffer.from(record.credential, "base64"))));
      if (stored.serverId !== profile.serverId || stored.origin !== profile.origin || stored.deviceId !== profile.deviceId || typeof stored.token !== "string") throw new Error("Credential binding mismatch");
      token = stored.token;
    } catch {
      const status=update({ ...profile, state: "locked" });
      this.sessions.delete(serverId);
      return status;
    }
    try {
      const session = await this.verify(profile, token);
      if (this.entries.get(serverId) !== record) throw new Error("Host changed during connection.");
      this.sessions.set(serverId, session);
      return update({ ...profile, state: "connected", info: session.info });
    } catch (error) {
      if (this.entries.get(serverId) !== record) throw error;
      this.sessions.delete(serverId);
      const kind = error instanceof NexusApiError ? error.kind : "";
      const previous=this.statuses.get(serverId);
      const info=kind==="network"&&previous?.deviceId===profile.deviceId?previous.info:undefined;
      return update({ ...profile, state: kind === "unauthenticated" ? "revoked" : kind === "unsupported" || kind === "forbidden" || kind === "tls" ? "incompatible" : "offline", ...(info?{info}:{}) });
    }
  }
  observeFailure(session:Session,error:unknown){
    const {serverId}=session.profile;
    if(this.sessions.get(serverId)!==session||!(error instanceof NexusApiError))return;
    if(error.kind!=="network"&&error.kind!=="tls"&&error.kind!=="unauthenticated")return;
    this.sessions.delete(serverId);
    this.statuses.set(serverId,{...session.profile,state:error.kind==="unauthenticated"?"revoked":error.kind==="tls"?"incompatible":"offline",...(error.kind==="network"?{info:session.info}:{})});
  }
  async session(serverId: string): Promise<Session> {
    const current = this.sessions.get(serverId);
    if (current) return current;
    const status = await this.check(serverId);
    const session = this.sessions.get(serverId);
    if (status.state !== "connected" || !session) throw new NexusApiError(status.state==="offline"&&status.info?"network":"unavailable", "Host is not connected");
    return session;
  }
  pair(payload: string, name: string): Promise<HostStatus> {
    return this.mutate(async () => {
      if (typeof payload !== "string" || payload.length > 4096 || typeof name !== "string" || name.trim().length === 0 || name.length > 120) throw new Error("Invalid pairing input.");
      const parsed = parsePairingQrPayload(payload);
      if (!parsed || canonicalOrigin(JSON.parse(payload).origin) !== parsed.origin) throw new Error("Invalid pairing payload.");
      if (this.entries.has(parsed.serverId)) throw new Error("This server is already registered.");
      if (!await credentialOperation(() => this.protector.available())) throw new CredentialStorageError();
      const publicClient = new NexusApiClient({ origin: parsed.origin, allowLoopbackHttp: true });
      if((await publicClient.getServerIdentity()).serverId!==parsed.serverId)throw new NexusApiError("forbidden","Server identity mismatch");
      const pair = await publicClient.pairDevice({ serverId: parsed.serverId, code: parsed.code, origin: parsed.origin, deviceName: name.trim(), platform: "other" });
      if (pair.serverId !== parsed.serverId || !pair.deviceId || !pair.token) throw new Error("Pairing response invalid.");
      const profile = { serverId: pair.serverId, origin: parsed.origin, deviceId: pair.deviceId, name: name.trim() };
      const client = this.authenticated(profile, pair.token);
      try {
        const session = await this.verify(profile, pair.token);
        const credential = (await credentialOperation(() => this.protector.encrypt(JSON.stringify({ ...profile, token: pair.token })))).toString("base64");
        this.entries.set(profile.serverId, { ...profile, credential });
        try { await this.persist(); } catch (error) { this.entries.delete(profile.serverId); throw error; }
        this.sessions.set(profile.serverId, session);
        const status: HostStatus = { ...profile, state: "connected", info: session.info };
        this.statuses.set(profile.serverId, status);
        return status;
      } catch (error) {
        await client.revokeSelf().catch(() => {});
        throw error;
      }
    });
  }
  disconnect(serverId: string): Promise<void> {
    return this.mutate(async () => {
      const record = this.entries.get(serverId);
      if (!record) throw new Error("Host not registered.");
      // Confirm server-side revocation before discarding local credentials.
      if (this.statuses.get(serverId)?.state !== "revoked") {
        const session = await this.session(serverId);
        await session.client.revokeSelf();
      }
      this.sessions.delete(serverId);
      this.entries.delete(serverId);
      try { await this.persist(); }
      catch (error) { this.entries.set(serverId, record); this.statuses.set(serverId, { ...this.publicProfile(record), state: "revoked" }); throw error; }
      this.statuses.delete(serverId);
    });
  }
}
