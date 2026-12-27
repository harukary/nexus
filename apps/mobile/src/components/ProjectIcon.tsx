import React, { useEffect, useState } from "react";
import { Image, StyleSheet } from "react-native";
import { NexusApiError, type NexusApiClient } from "@nexus/client/client";
import { isProjectIconPath, PROJECT_ICON_MAX_BYTES } from "@nexus/client/projectIcon";
import {
  previewExists,
  previewGeneration,
  readProjectIconPreview,
  writeProjectIconPreview,
  type PreviewScope
} from "../state/previewCache";
import { useTheme } from "../theme";

const IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const TRANSIENT_FAILURE_TTL_MS = 60_000;
const iconCache = new Map<string, { uri: string; generation: number }>();
const diskMissCache = new Map<string, number>();
const failureCache = new Map<string, { generation: number; expiresAt: number }>();
const legacyHosts = new Set<string>();
const inFlight = new Map<string, Promise<string | null>>();

function keyOf(serverId: string, deviceId: string, projectId: string, rootId: string, iconPath: string): string {
  return `${serverId}:${deviceId}:proj-icon:${projectId}:${rootId}:${iconPath}`;
}

function readCached(key: string, scope: PreviewScope, projectId: string, rootId: string, iconPath: string): string | null {
  const generation = previewGeneration(scope.serverId);
  const entry = iconCache.get(key);
  if (entry) {
    if (entry.generation === generation && previewExists(entry.uri)) {
      return entry.uri;
    }
    iconCache.delete(key);
  }
  if (isFailedRecently(key, scope.serverId) || diskMissCache.get(key) === generation) {
    return null;
  }
  const persisted = readProjectIconPreview(scope, projectId, rootId, iconPath);
  if (persisted) {
    diskMissCache.delete(key);
    iconCache.set(key, { uri: persisted, generation });
    return persisted;
  }
  diskMissCache.set(key, generation);
  return null;
}

function isFailedRecently(key: string, serverId: string): boolean {
  const entry = failureCache.get(key);
  if (!entry) return false;
  if (entry.generation !== previewGeneration(serverId) || Date.now() >= entry.expiresAt) {
    failureCache.delete(key);
    return false;
  }
  return true;
}

function recordFailure(key: string, generation: number, error: unknown): void {
  const permanent =
    error instanceof NexusApiError &&
    (error.kind === "limit" || error.kind === "not_found" || error.kind === "forbidden" || error.kind === "validation");
  failureCache.set(key, {
    generation,
    expiresAt: permanent ? Number.POSITIVE_INFINITY : Date.now() + TRANSIENT_FAILURE_TTL_MS
  });
}

async function downloadIconBinary(
  client: NexusApiClient,
  serverId: string,
  projectId: string,
  rootId: string,
  iconPath: string
) {
  if (!legacyHosts.has(serverId)) {
    try {
      return await client.fetchAuthenticatedBinary(client.getProjectIconUrl(projectId, iconPath), {
        maxBytes: PROJECT_ICON_MAX_BYTES
      });
    } catch (error) {
      if (!(error instanceof NexusApiError && error.statusCode === 404)) throw error;
    }
  }
  // Older hosts lack GET /api/projects/:id/icon; try the raw file once.
  const binary = await client.fetchAuthenticatedBinary(
    client.getFileDownloadUrl({ kind: "project", projectId, rootId }, iconPath),
    { maxBytes: PROJECT_ICON_MAX_BYTES }
  );
  legacyHosts.add(serverId);
  return binary;
}

function fetchIconUri(
  client: NexusApiClient,
  serverId: string,
  deviceId: string,
  projectId: string,
  rootId: string,
  iconPath: string
): Promise<string | null> {
  const scope: PreviewScope = { serverId, deviceId };
  const key = keyOf(serverId, deviceId, projectId, rootId, iconPath);
  const cached = readCached(key, scope, projectId, rootId, iconPath);
  if (cached) return Promise.resolve(cached);
  if (isFailedRecently(key, serverId)) return Promise.resolve(null);
  const existing = inFlight.get(key);
  if (existing) return existing;
  const generation = previewGeneration(serverId);
  const task = downloadIconBinary(client, serverId, projectId, rootId, iconPath)
    .then((binary) => {
      const baseMime = (binary.mimeType.split(";", 1)[0] ?? "").trim().toLowerCase();
      if (!IMAGE_MIMES.has(baseMime)) {
        failureCache.set(key, { generation, expiresAt: Number.POSITIVE_INFINITY });
        return null;
      }
      const file = writeProjectIconPreview(binary, scope, projectId, rootId, iconPath, generation);
      diskMissCache.delete(key);
      failureCache.delete(key);
      iconCache.set(key, { uri: file.uri, generation });
      return file.uri;
    })
    .catch((error) => {
      recordFailure(key, generation, error);
      return null;
    })
    .finally(() => {
      inFlight.delete(key);
    });
  inFlight.set(key, task);
  return task;
}

export function clearProjectIconMemoryCache(): void {
  iconCache.clear();
  diskMissCache.clear();
  failureCache.clear();
  legacyHosts.clear();
  inFlight.clear();
}

export function ProjectIcon({
  client,
  scope,
  projectId,
  rootId,
  iconPath,
  size = 20,
  fallback = null
}: {
  client: NexusApiClient | null;
  scope: PreviewScope | null;
  projectId: string;
  rootId: string | null | undefined;
  iconPath: string | null | undefined;
  size?: number;
  fallback?: React.ReactNode;
}) {
  const { theme } = useTheme();
  const serverId = scope?.serverId ?? "";
  const deviceId = scope?.deviceId ?? "";
  const valid = Boolean(client && serverId && deviceId && rootId && isProjectIconPath(iconPath));
  const key = valid && rootId && iconPath ? keyOf(serverId, deviceId, projectId, rootId, iconPath) : "";
  const cachedUri =
    valid && rootId && iconPath
      ? readCached(key, { serverId, deviceId }, projectId, rootId, iconPath)
      : null;
  const [loaded, setLoaded] = useState<{ key: string; uri: string | null } | null>(null);
  const currentUri = cachedUri ?? (loaded?.key === key ? loaded.uri : null);

  useEffect(() => {
    if (!valid || !client || !rootId || !iconPath || cachedUri) return;
    if (isFailedRecently(key, serverId)) return;
    let active = true;
    void fetchIconUri(client, serverId, deviceId, projectId, rootId, iconPath).then((uri) => {
      if (active) setLoaded({ key, uri });
    });
    return () => {
      active = false;
    };
  }, [cachedUri, client, deviceId, iconPath, key, projectId, rootId, serverId, valid]);

  if (!valid || !currentUri) return fallback ? <>{fallback}</> : null;
  const borderRadius = Math.max(4, Math.round(size * 0.25));
  return (
    <Image
      source={{ uri: currentUri }}
      resizeMode="cover"
      accessibilityIgnoresInvertColors
      style={[
        styles.icon,
        {
          width: size,
          height: size,
          borderRadius,
          borderColor: theme.colors.border.subtle
        }
      ]}
      onError={() => {
        if (key) {
          iconCache.delete(key);
          failureCache.set(key, {
            generation: previewGeneration(serverId),
            expiresAt: Number.POSITIVE_INFINITY
          });
        }
        setLoaded({ key, uri: null });
      }}
    />
  );
}

const styles = StyleSheet.create({
  icon: {
    borderWidth: StyleSheet.hairlineWidth,
    flexShrink: 0
  }
});
