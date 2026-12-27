import React, { useEffect, useState } from "react";
import { ActivityIndicator, Image, Pressable, StyleSheet, Text, View } from "react-native";
import { Paperclip } from "lucide-react-native";
import type { NexusApiClient } from "@nexus/client/client";
import type { ConversationArtifactMeta } from "@nexus/client/types";
import { previewExists, previewGeneration, writePreview, writePreviewBase64, type PreviewScope } from "../state/previewCache";
import { useTheme } from "../theme";

const PREVIEWABLE_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif"
]);

export const MAX_INLINE_IMAGE_BYTES = 15 * 1024 * 1024;

export function isPreviewableImageMime(mimeType: string | undefined): boolean {
  if (!mimeType) return false;
  const baseMime = (mimeType.split(";", 1)[0] ?? "").trim().toLowerCase();
  return PREVIEWABLE_IMAGE_MIMES.has(baseMime);
}

export function isPreviewableImageMeta(meta: ConversationArtifactMeta | undefined): meta is ConversationArtifactMeta {
  if (!meta) return false;
  return isPreviewableImageMime(meta.mimeType) && meta.sizeBytes > 0 && meta.sizeBytes <= MAX_INLINE_IMAGE_BYTES;
}

function estimateBase64Bytes(base64: string): number {
  const clean = base64.replace(/\s+/g, "");
  if (!clean.length) return 0;
  const padding = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

export function seedThumbnailCacheFromBase64(
  scope: PreviewScope,
  artifactId: string,
  fileName: string,
  mimeType: string | undefined,
  contentBase64: string
): string | null {
  if (!isPreviewableImageMime(mimeType)) return null;
  const estimated = estimateBase64Bytes(contentBase64);
  if (estimated <= 0 || estimated > MAX_INLINE_IMAGE_BYTES) return null;
  try {
    const generation = previewGeneration(scope.serverId);
    const file = writePreviewBase64(contentBase64, fileName, scope, generation);
    thumbnailCache.set(cacheKey(scope, artifactId), { uri: file.uri, generation });
    return file.uri;
  } catch {
    return null;
  }
}

const thumbnailCache = new Map<string, { uri: string; generation: number }>();
const inFlightLoads = new Map<string, Promise<string | null>>();

function cacheKey(scope: PreviewScope, artifactId: string): string {
  return `${scope.serverId}:${scope.deviceId}:${artifactId}`;
}

function readCachedUri(scope: PreviewScope, artifactId: string): string | null {
  const key = cacheKey(scope, artifactId);
  const entry = thumbnailCache.get(key);
  if (!entry) return null;
  if (entry.generation !== previewGeneration(scope.serverId) || !previewExists(entry.uri)) {
    thumbnailCache.delete(key);
    return null;
  }
  return entry.uri;
}

function loadThumbnailUri(
  apiClient: NexusApiClient,
  scope: PreviewScope,
  artifactId: string,
  meta: ConversationArtifactMeta
): Promise<string | null> {
  const cached = readCachedUri(scope, artifactId);
  if (cached) return Promise.resolve(cached);
  const key = cacheKey(scope, artifactId);
  const existing = inFlightLoads.get(key);
  if (existing) return existing;
  const generation = previewGeneration(scope.serverId);
  const url = apiClient.getArtifactContentUrl(artifactId);
  const task = apiClient
    .fetchAuthenticatedBinary(url, { maxBytes: MAX_INLINE_IMAGE_BYTES, fallbackMimeType: meta.mimeType })
    .then((binary) => {
      const baseMime = (binary.mimeType.split(";", 1)[0] ?? "").trim().toLowerCase();
      if (!PREVIEWABLE_IMAGE_MIMES.has(baseMime)) return null;
      const file = writePreview(binary, meta.fileName, scope, generation);
      thumbnailCache.set(key, { uri: file.uri, generation });
      return file.uri;
    })
    .catch(() => null)
    .finally(() => {
      inFlightLoads.delete(key);
    });
  inFlightLoads.set(key, task);
  return task;
}

export function AttachmentThumbnail({
  apiClient,
  scope,
  artifactId,
  meta,
  displayName,
  onAccent,
  compact,
  onOpen
}: {
  apiClient: NexusApiClient | null;
  scope: PreviewScope | null;
  artifactId: string;
  meta?: ConversationArtifactMeta;
  displayName: string;
  onAccent: boolean;
  compact: boolean;
  onOpen: (title: string, cachedUri?: string) => void;
}) {
  const { theme } = useTheme();
  const { colors, radius } = theme;
  const serverId = scope?.serverId ?? null;
  const deviceId = scope?.deviceId ?? null;
  const targetKey = serverId && deviceId ? `${serverId}:${deviceId}:${artifactId}` : "";
  const canPreview = Boolean(apiClient && serverId && deviceId && isPreviewableImageMeta(meta));
  const cachedUri = canPreview && serverId && deviceId ? readCachedUri({ serverId, deviceId }, artifactId) : null;
  const [loaded, setLoaded] = useState<{ key: string; uri: string | null; failed: boolean } | null>(null);
  const current = loaded?.key === targetKey ? loaded : null;
  const uri = cachedUri ?? current?.uri ?? null;
  const failed = Boolean(current?.failed);

  useEffect(() => {
    if (!canPreview || !apiClient || !serverId || !deviceId || !meta || cachedUri) return;
    let mounted = true;
    void loadThumbnailUri(apiClient, { serverId, deviceId }, artifactId, meta).then((resolved) => {
      if (!mounted) return;
      setLoaded({ key: targetKey, uri: resolved, failed: !resolved });
    });
    return () => {
      mounted = false;
    };
  }, [apiClient, artifactId, cachedUri, canPreview, deviceId, meta, serverId, targetKey]);

  if (canPreview && !failed) {
    const frameSize = compact ? styles.thumbCompact : styles.thumbSingle;
    const lightOnAccent = colors.fg.onAccent.toUpperCase() === "#FFFFFF";
    const onAccentAlpha = (alpha: number) => lightOnAccent ? `rgba(255,255,255,${alpha})` : `rgba(0,0,0,${alpha})`;
    const borderColor = onAccent ? onAccentAlpha(0.22) : colors.border.subtle;
    const placeholderBg = onAccent ? onAccentAlpha(0.12) : colors.bg.subtle;
    const spinnerColor = onAccent ? colors.fg.onAccent : colors.fg.secondary;
    return (
      <Pressable
        onPress={() => onOpen(displayName, uri ?? undefined)}
        accessibilityRole="imagebutton"
        accessibilityLabel={displayName}
        style={({ pressed }) => [
          frameSize,
          styles.thumbFrame,
          { borderColor, backgroundColor: placeholderBg, opacity: pressed ? 0.82 : 1 }
        ]}
      >
        {uri ? (
          <Image
            source={{ uri }}
            resizeMode="cover"
            style={styles.thumbImage}
            accessibilityLabel={displayName}
            onError={() => setLoaded({ key: targetKey, uri: null, failed: true })}
          />
        ) : (
          <View style={styles.thumbLoading}>
            <ActivityIndicator size="small" color={spinnerColor} />
          </View>
        )}
      </Pressable>
    );
  }

  const fg = onAccent ? colors.fg.onAccent : colors.fg.secondary;
  return (
    <Pressable
      onPress={() => onOpen(displayName)}
      accessibilityRole="button"
      accessibilityLabel={displayName}
      style={[
        styles.attachmentChip,
        {
          borderColor: onAccent ? colors.fg.onAccent : colors.border.default,
          borderRadius: radius.pill
        }
      ]}
    >
      <Paperclip size={12} color={fg} />
      <Text numberOfLines={1} ellipsizeMode="middle" style={{ color: fg, fontSize: 11, fontWeight: "600", maxWidth: 160 }}>
        {displayName}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  thumbFrame: {
    borderRadius: 10,
    borderWidth: 1,
    overflow: "hidden"
  },
  thumbSingle: {
    width: 148,
    height: 112
  },
  thumbCompact: {
    width: 76,
    height: 76
  },
  thumbImage: {
    width: "100%",
    height: "100%"
  },
  thumbLoading: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center"
  },
  attachmentChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderWidth: 1
  }
});
