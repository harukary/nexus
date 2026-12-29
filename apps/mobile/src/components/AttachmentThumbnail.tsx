import React, { useEffect, useState } from "react";
import { ActivityIndicator, Image, Pressable, StyleSheet, Text, View } from "react-native";
import { Paperclip } from "lucide-react-native";
import type { NexusApiClient } from "@nexus/client/client";
import type { ConversationArtifactMeta } from "@nexus/client/types";
import {
  buildPreviewCacheKey,
  pinPreview,
  previewGeneration,
  writeIndexedPreviewBase64,
  type PreviewCacheKeyInput,
  type PreviewScope
} from "../state/previewCache";
import {
  invalidatePreviewEntry,
  loadImagePreview,
  markPreviewSessionVerified,
  originalPreviewUri,
  readSessionVerifiedPreviewUri,
  type ImagePreview
} from "../state/previewLoader";
import { useTheme } from "../theme";

const PREVIEWABLE_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif"
]);

/** Animated GIF keeps its original; the Host only resizes static raster images. */
const HOST_THUMBNAIL_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);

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
  contentBase64: string,
  options?: { contentDigest?: string | null; etag?: string | null }
): string | null {
  if (!isPreviewableImageMime(mimeType)) return null;
  const estimated = estimateBase64Bytes(contentBase64);
  if (estimated <= 0 || estimated > MAX_INLINE_IMAGE_BYTES) return null;
  try {
    const generation = previewGeneration(scope.serverId);
    const keyInput: PreviewCacheKeyInput = {
      scope,
      artifactId,
      contentDigest: options?.contentDigest ?? null,
      variant: "thumbnail"
    };
    const file = writeIndexedPreviewBase64({
      ...keyInput,
      contentBase64,
      fileName,
      mimeType: mimeType!,
      etag: options?.etag ?? null,
      generation
    });
    markPreviewSessionVerified(keyInput, file.uri, generation);
    return file.uri;
  } catch {
    return null;
  }
}

export function AttachmentThumbnail({
  apiClient,
  scope,
  artifactId,
  contentDigest,
  meta,
  displayName,
  onAccent,
  compact,
  hostThumbnails,
  onOpen
}: {
  apiClient: NexusApiClient | null;
  scope: PreviewScope | null;
  artifactId: string;
  contentDigest?: string | null;
  meta?: ConversationArtifactMeta;
  displayName: string;
  onAccent: boolean;
  compact: boolean;
  /** `capabilities.artifactThumbnails`; `undefined` while the Host has not answered yet. */
  hostThumbnails: boolean | undefined;
  onOpen: (title: string, cachedUri?: string) => void;
}) {
  const { theme } = useTheme();
  const { colors, radius } = theme;
  const serverId = scope?.serverId ?? null;
  const deviceId = scope?.deviceId ?? null;
  const pairingGeneration = scope?.pairingGeneration;
  const keyInput: Omit<PreviewCacheKeyInput, "variant"> | null =
    serverId && deviceId
      ? {
          scope: {
            serverId,
            deviceId,
            ...(pairingGeneration !== undefined ? { pairingGeneration } : {})
          },
          artifactId,
          contentDigest: contentDigest ?? null
        }
      : null;
  const targetKey = keyInput ? buildPreviewCacheKey({ ...keyInput, variant: "thumbnail" }) : "";
  const canPreview = Boolean(apiClient && keyInput && isPreviewableImageMeta(meta));
  const thumbnailEligible =
    meta !== undefined && HOST_THUMBNAIL_MIMES.has((meta.mimeType.split(";", 1)[0] ?? "").trim().toLowerCase());
  const useThumbnail = thumbnailEligible ? hostThumbnails : false;
  const [brokenThumbnail, setBrokenThumbnail] = useState<string | null>(null);
  const wantsThumbnail = useThumbnail === true && brokenThumbnail !== targetKey;
  const readCached = (variant: ImagePreview["variant"]): ImagePreview | null => {
    const uri = canPreview && keyInput ? readSessionVerifiedPreviewUri({ ...keyInput, variant }) : null;
    return uri ? { uri, variant } : null;
  };
  // An original already verified this session (for example just uploaded) needs no request.
  const cached = (wantsThumbnail ? readCached("thumb:512") : null) ?? readCached("thumbnail");
  const cachedUri = cached?.uri ?? null;
  const [loaded, setLoaded] = useState<{ key: string; preview: ImagePreview | null } | null>(null);
  const current = loaded?.key === targetKey ? loaded : null;
  const preview = cached ?? current?.preview ?? null;
  const uri = preview?.uri ?? null;
  const failed = Boolean(current && !current.preview);
  const waitingForHost = useThumbnail === undefined;

  useEffect(() => {
    if (!uri) return;
    return pinPreview(uri);
  }, [uri]);

  useEffect(() => {
    if (!canPreview || !apiClient || !serverId || !deviceId || !meta || cachedUri || waitingForHost) return;
    let mounted = true;
    const generation = previewGeneration(serverId);
    void loadImagePreview({
      apiClient,
      keyInput: {
        scope: {
          serverId,
          deviceId,
          ...(pairingGeneration !== undefined ? { pairingGeneration } : {})
        },
        artifactId,
        contentDigest: contentDigest ?? null
      },
      useThumbnail: wantsThumbnail,
      fileName: meta.fileName,
      maxBytes: MAX_INLINE_IMAGE_BYTES,
      // A thumbnail's type can differ from the source, so only the original may inherit it.
      ...(wantsThumbnail ? {} : { fallbackMimeType: meta.mimeType }),
      isAllowedMime: isPreviewableImageMime
    }).then((resolved) => {
      if (!mounted || generation !== previewGeneration(serverId)) return;
      setLoaded({ key: targetKey, preview: resolved });
    });
    return () => {
      mounted = false;
    };
  }, [apiClient, artifactId, cachedUri, canPreview, contentDigest, deviceId, meta, pairingGeneration, serverId, targetKey, waitingForHost, wantsThumbnail]);

  if (canPreview && !failed) {
    const frameSize = compact ? styles.thumbCompact : styles.thumbSingle;
    const lightOnAccent = colors.fg.onAccent.toUpperCase() === "#FFFFFF";
    const onAccentAlpha = (alpha: number) => lightOnAccent ? `rgba(255,255,255,${alpha})` : `rgba(0,0,0,${alpha})`;
    const borderColor = onAccent ? onAccentAlpha(0.22) : colors.border.subtle;
    const placeholderBg = onAccent ? onAccentAlpha(0.12) : colors.bg.subtle;
    const spinnerColor = onAccent ? colors.fg.onAccent : colors.fg.secondary;
    return (
      <Pressable
        // The full-screen viewer, zoom and share always use the original, never the resized copy.
        onPress={() => onOpen(displayName, originalPreviewUri(preview))}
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
            onError={() => {
              if (keyInput && preview) invalidatePreviewEntry({ ...keyInput, variant: preview.variant });
              if (preview?.variant === "thumb:512") {
                setBrokenThumbnail(targetKey);
                setLoaded(null);
              } else {
                setLoaded({ key: targetKey, preview: null });
              }
            }}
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
