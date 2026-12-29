import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { Platform } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as SecureStore from "expo-secure-store";
import { NexusApiClient, validateServerOrigin } from "@nexus/client/client";
import { resolveHostIndex } from "../utils/hostSelection";
export { parsePairingQrPayload } from "@nexus/client/pairing";

export interface ServerProfile {
  serverId: string;
  origin: string;
  displayName: string;
  deviceId: string;
  deviceName: string;
  pairedAt: string;
}

const PROFILES_KEY = "nexus.server.profiles.v1";
const ACTIVE_SERVER_KEY = "nexus.server.active.v1";
const tokenKeyFor = (serverId: string) => `nexus.device.token.${serverId.replace(/[^a-zA-Z0-9._-]/g, "_")}`;

async function saveSecureToken(serverId: string, token: string): Promise<void> {
  if (Platform.OS === "web") {
    await AsyncStorage.setItem(tokenKeyFor(serverId), token);
    return;
  }
  await SecureStore.setItemAsync(tokenKeyFor(serverId), token);
}

async function loadSecureToken(serverId: string): Promise<string | null> {
  if (Platform.OS === "web") {
    return AsyncStorage.getItem(tokenKeyFor(serverId));
  }
  return SecureStore.getItemAsync(tokenKeyFor(serverId));
}

async function deleteSecureToken(serverId: string): Promise<void> {
  if (Platform.OS === "web") {
    await AsyncStorage.removeItem(tokenKeyFor(serverId));
    return;
  }
  await SecureStore.deleteItemAsync(tokenKeyFor(serverId));
}

export type AuthStatus = "loading" | "unpaired" | "paired" | "revoked";

export interface HostConnection {
  profile: ServerProfile;
  client: NexusApiClient | null;
  token: string | null;
  epoch: number;
}

interface AuthContextValue {
  status: AuthStatus;
  profiles: ServerProfile[];
  hosts: HostConnection[];
  activeProfile: ServerProfile | null;
  activeToken: string | null;
  apiClient: NexusApiClient | null;
  pairAndSave: (input: { origin: string; serverId: string; code: string; deviceName: string }) => Promise<ServerProfile>;
  selectProfile: (serverId: string) => Promise<void>;
  renameProfile: (serverId: string, name: string) => Promise<void>;
  disconnectProfile: (serverId: string, callServerRevoke?: boolean) => Promise<void>;
  markRevoked: (expectedServerId?: string, expectedEpoch?: number) => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children, onClearCaches }: {
  children: React.ReactNode;
  onClearCaches?: (serverId: string) => void|Promise<void>;
}) {
  const [loading, setLoading] = useState(true);
  const [hosts, setHosts] = useState<HostConnection[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const hostsRef = useRef<HostConnection[]>([]);
  const epochRef = useRef(0);
  const queueRef = useRef<Promise<unknown>>(Promise.resolve());
  const cacheCallback = useRef(onClearCaches);
  cacheCallback.current = onClearCaches;

  // All credential writes are serialized, including delayed 401 callbacks.
  const serial = useCallback(<T,>(fn: () => Promise<T>): Promise<T> => {
    const result = queueRef.current.then(fn);
    queueRef.current = result.catch(() => undefined);
    return result;
  }, []);
  const publish = useCallback((next: HostConnection[]) => {
    hostsRef.current = next;
    setHosts(next);
  }, []);
  const persist = useCallback(async (next: HostConnection[]) => {
    await AsyncStorage.setItem(PROFILES_KEY, JSON.stringify(next.map(h => h.profile)));
    publish(next);
  }, [publish]);

  const markRevoked = useCallback(async (serverId?: string, epoch?: number) => {
    if (!serverId) return;
    await serial(async () => {
      const current = hostsRef.current.find(h => h.profile.serverId === serverId);
      if (!current?.token || (epoch !== undefined && current.epoch !== epoch)) return;
      current.client?.clearResponseCache();
      await deleteSecureToken(serverId);
      publish(hostsRef.current.map(h => h === current ? { ...h, client: null, token: null, epoch: ++epochRef.current } : h));
      await cacheCallback.current?.(serverId);
    });
  }, [serial, publish]);

  const connection = useCallback((profile: ServerProfile, token: string | null): HostConnection => {
    const epoch = ++epochRef.current;
    return { profile, token, epoch, client: token ? new NexusApiClient({
      origin: profile.origin, token, allowLoopbackHttp: true,
      conditionalGet: { serverId: profile.serverId, deviceId: profile.deviceId, authGeneration: epoch },
      onUnauthorized: () => void markRevoked(profile.serverId, epoch).catch(()=>undefined)
    }) : null };
  }, [markRevoked]);

  useEffect(() => {
    let live = true;
    void serial(async () => {
      try {
        const [raw, saved] = await Promise.all([AsyncStorage.getItem(PROFILES_KEY), AsyncStorage.getItem(ACTIVE_SERVER_KEY)]);
        const profiles = raw ? JSON.parse(raw) as ServerProfile[] : [];
        const next = await Promise.all(profiles.map(async profile => connection(profile, await loadSecureToken(profile.serverId))));
        for(const host of next)if(!host.token)await Promise.resolve(cacheCallback.current?.(host.profile.serverId)).catch(()=>undefined);
        if (!live) return;
        publish(next);
        setActiveId(next.some(h => h.profile.serverId === saved) ? saved : next[0]?.profile.serverId ?? null);
      } finally {
        if (live) setLoading(false);
      }
    }).catch(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [connection, publish, serial]);

  const pairAndSave = useCallback(async (input: { origin: string; serverId: string; code: string; deviceName: string }) => {
    const origin = validateServerOrigin(input.origin, { allowLoopbackHttp: true });
    const unauth = new NexusApiClient({ origin, allowLoopbackHttp: true });
    const result = await unauth.pairDevice({ ...input, origin, platform: Platform.OS === "ios" ? "ios" : Platform.OS === "android" ? "android" : "other" });
    return serial(async () => {
      const previous = hostsRef.current.find(h => h.profile.serverId === result.serverId);
      const profile: ServerProfile = {
        serverId: result.serverId, origin,
        displayName: previous?.profile.displayName ?? new URL(origin).host,
        deviceId: result.deviceId, deviceName: result.deviceName, pairedAt: result.createdAt
      };
      previous?.client?.clearResponseCache();
      if(previous)publish(hostsRef.current.map(h=>h===previous?{...h,client:null,token:null,epoch:++epochRef.current}:h));
      await cacheCallback.current?.(profile.serverId);
      await saveSecureToken(profile.serverId, result.token);
      const next = connection(profile, result.token);
      await persist(previous ? hostsRef.current.map(h => h.profile.serverId === profile.serverId ? next : h) : [...hostsRef.current, next]);
      await AsyncStorage.setItem(ACTIVE_SERVER_KEY, profile.serverId);
      setActiveId(profile.serverId);
      return profile;
    });
  }, [serial, connection, persist, publish]);

  const selectProfile = useCallback((serverId: string) => serial(async () => {
    if (!hostsRef.current.some(h => h.profile.serverId === serverId)) return;
    await AsyncStorage.setItem(ACTIVE_SERVER_KEY, serverId);
    setActiveId(serverId);
  }), [serial]);

  const renameProfile = useCallback((serverId: string, name: string) => serial(async () => {
    const displayName = name.trim();
    if (!displayName) return;
    await persist(hostsRef.current.map(h => h.profile.serverId === serverId ? { ...h, profile: { ...h.profile, displayName } } : h));
  }), [serial, persist]);

  const disconnectProfile = useCallback((serverId: string, callServerRevoke = true) => serial(async () => {
    const host = hostsRef.current.find(h => h.profile.serverId === serverId);
    if (!host) return;
    if (callServerRevoke && host.client) {
      // Do not silently claim a remote revocation succeeded when the host is unreachable.
      await host.client.revokeSelf();
    }
    host.client?.clearResponseCache();
    await deleteSecureToken(serverId);
    const remaining = hostsRef.current.filter(h => h.profile.serverId !== serverId);
    await persist(remaining);
    await cacheCallback.current?.(serverId);
    setActiveId(id => id === serverId ? remaining[0]?.profile.serverId ?? null : id);
  }), [serial, persist]);

  const active = hosts[resolveHostIndex(hosts,activeId)] ?? null;
  const value: AuthContextValue = {
    status: loading ? "loading" : !hosts.length ? "unpaired" : hosts.every(h => !h.token) ? "revoked" : "paired",
    hosts, profiles: hosts.map(h => h.profile),
    activeProfile: active?.profile ?? null, activeToken: active?.token ?? null, apiClient: active?.client ?? null,
    pairAndSave, selectProfile, renameProfile, disconnectProfile, markRevoked
  };
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

/** Bind a detail screen or mutation sheet to its originating host, independent of other navigation. */
export function HostScope({ serverId, children }: { serverId: string; children: React.ReactNode }) {
  const auth = useAuth();
  const host = auth.hosts.find(h => h.profile.serverId === serverId);
  const revoke = useCallback((_id?: string, _epoch?: number) => auth.markRevoked(serverId, host?.epoch), [auth.markRevoked, serverId, host?.epoch]);
  return <AuthContext.Provider key={JSON.stringify([serverId,host?.profile.deviceId,host?.epoch])} value={{
    ...auth, activeProfile: host?.profile ?? null, activeToken: host?.token ?? null,
    apiClient: host?.client ?? null, markRevoked: revoke
  }}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside AuthProvider");
  return ctx;
}
