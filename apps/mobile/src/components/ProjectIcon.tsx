import React, { useEffect, useState } from "react";
import { Image, StyleSheet } from "react-native";
import type { NexusApiClient } from "@nexus/client/client";
import { previewExists, previewGeneration, writePreview, type PreviewScope } from "../state/previewCache";
import { useTheme } from "../theme";
import { isProjectIconPath, PROJECT_ICON_MAX_BYTES, projectIconFileName } from "@nexus/client/projectIcon";

const IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const iconCache = new Map<string, { uri: string; generation: number }>();
const inFlight = new Map<string, Promise<string | null>>();

function keyOf(scope: PreviewScope, projectId: string, rootId: string, iconPath: string): string {
  return `${scope.serverId}:${scope.deviceId}:proj-icon:${projectId}:${rootId}:${iconPath}`;
}

function readCached(key: string, serverId: string): string | null {
  const entry = iconCache.get(key);
  if (!entry) return null;
  if (entry.generation !== previewGeneration(serverId) || !previewExists(entry.uri)) {
    iconCache.delete(key);
    return null;
  }
  return entry.uri;
}

function fetchIconUri(
  client: NexusApiClient,
  scope: PreviewScope,
  projectId: string,
  rootId: string,
  iconPath: string
): Promise<string | null> {
  const key = keyOf(scope, projectId, rootId, iconPath);
  const cached = readCached(key, scope.serverId);
  if (cached) return Promise.resolve(cached);
  const existing = inFlight.get(key);
  if (existing) return existing;
  const generation = previewGeneration(scope.serverId);
  const url = client.getFileDownloadUrl({ kind: "project", projectId, rootId }, iconPath);
  const task = client
    .fetchAuthenticatedBinary(url, { maxBytes: PROJECT_ICON_MAX_BYTES })
    .then((binary) => {
      const baseMime = (binary.mimeType.split(";", 1)[0] ?? "").trim().toLowerCase();
      if (!IMAGE_MIMES.has(baseMime)) return null;
      const file = writePreview(binary, projectIconFileName(iconPath), scope, generation);
      iconCache.set(key, { uri: file.uri, generation });
      return file.uri;
    })
    .catch(() => null)
    .finally(() => {
      inFlight.delete(key);
    });
  inFlight.set(key, task);
  return task;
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
  const valid = Boolean(client && scope && rootId && isProjectIconPath(iconPath));
  const key = valid && scope && rootId && iconPath ? keyOf(scope, projectId, rootId, iconPath) : "";
  const cachedUri = valid && scope ? readCached(key, scope.serverId) : null;
  const [loaded, setLoaded] = useState<{ key: string; uri: string | null } | null>(null);
  const currentUri = cachedUri ?? (loaded?.key === key ? loaded.uri : null);

  useEffect(() => {
    if (!valid || !client || !scope || !rootId || !iconPath || cachedUri) return;
    let active = true;
    void fetchIconUri(client, scope, projectId, rootId, iconPath).then((uri) => {
      if (active) setLoaded({ key, uri });
    });
    return () => {
      active = false;
    };
  }, [cachedUri, client, iconPath, key, projectId, rootId, scope, valid]);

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
      onError={() => setLoaded({ key, uri: null })}
    />
  );
}

const styles = StyleSheet.create({
  icon: {
    borderWidth: StyleSheet.hairlineWidth,
    flexShrink: 0
  }
});
