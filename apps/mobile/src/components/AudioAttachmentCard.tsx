import React, { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  type GestureResponderEvent,
  type LayoutChangeEvent
} from "react-native";
import { useAudioPlayer, useAudioPlayerStatus } from "expo-audio";
import { FileAudio, Pause, Play, RotateCcw, Share2 } from "lucide-react-native";
import type { NexusApiClient } from "@nexus/client/client";
import type { ConversationArtifactMeta } from "@nexus/client/types";
import { useI18n } from "../i18n/I18nProvider";
import { previewExists, previewGeneration, writePreview, type PreviewScope } from "../state/previewCache";
import { TABULAR_NUMS, useTheme } from "../theme";
import {
  clampSeekRatio,
  formatAudioTime,
  isPlayableAudioMime,
  MAX_INLINE_AUDIO_BYTES,
  resolveSeekSeconds
} from "../utils/audioMedia";

const TOUCH_SIZE = Platform.OS === "android" ? 48 : 44;

const audioFileCache = new Map<string, { uri: string; generation: number }>();
const inFlightAudioLoads = new Map<string, Promise<string | null>>();
let activePauseCallback: (() => void) | null = null;

function cacheKey(scope: PreviewScope, artifactId: string): string {
  return `${scope.serverId}:${scope.deviceId}:audio:${artifactId}`;
}

function readCachedAudioUri(scope: PreviewScope, artifactId: string): string | null {
  const key = cacheKey(scope, artifactId);
  const entry = audioFileCache.get(key);
  if (!entry) return null;
  if (entry.generation !== previewGeneration(scope.serverId) || !previewExists(entry.uri)) {
    audioFileCache.delete(key);
    return null;
  }
  return entry.uri;
}

function loadAudioUri(
  apiClient: NexusApiClient,
  scope: PreviewScope,
  artifactId: string,
  meta: ConversationArtifactMeta
): Promise<string | null> {
  const cached = readCachedAudioUri(scope, artifactId);
  if (cached) return Promise.resolve(cached);
  const key = cacheKey(scope, artifactId);
  const existing = inFlightAudioLoads.get(key);
  if (existing) return existing;
  const generation = previewGeneration(scope.serverId);
  const url = apiClient.getArtifactContentUrl(artifactId);
  const task = apiClient
    .fetchAuthenticatedBinary(url, { maxBytes: MAX_INLINE_AUDIO_BYTES, fallbackMimeType: meta.mimeType })
    .then((binary) => {
      if (!isPlayableAudioMime(binary.mimeType)) return null;
      const file = writePreview(binary, meta.fileName, scope, generation);
      audioFileCache.set(key, { uri: file.uri, generation });
      return file.uri;
    })
    .catch(() => null)
    .finally(() => {
      inFlightAudioLoads.delete(key);
    });
  inFlightAudioLoads.set(key, task);
  return task;
}

function AudioPlayerControls({
  uri,
  onAccent
}: {
  uri: string;
  onAccent: boolean;
}) {
  const { t } = useI18n();
  const { theme } = useTheme();
  const { colors, radius } = theme;
  const player = useAudioPlayer({ uri }, { updateInterval: 200 });
  const status = useAudioPlayerStatus(player);
  const barWidthRef = useRef(0);
  const [scrubRatio, setScrubRatio] = useState<number | null>(null);
  const finishedHandledRef = useRef(false);

  const pauseSelfRef = useRef<() => void>(() => {});
  pauseSelfRef.current = () => {
    try {
      player.pause();
    } catch {
      // Player may already be released on unmount.
    }
  };

  useEffect(() => {
    const pauseFn = () => pauseSelfRef.current();
    return () => {
      if (activePauseCallback === pauseFn) activePauseCallback = null;
    };
  }, []);

  useEffect(() => {
    if (status.didJustFinish) {
      if (!finishedHandledRef.current) {
        finishedHandledRef.current = true;
        try {
          player.pause();
          void player.seekTo(0);
        } catch {
          // Best-effort rewind at end of clip.
        }
      }
    } else if (status.playing) {
      finishedHandledRef.current = false;
    }
  }, [player, status.didJustFinish, status.playing]);

  const duration = Number.isFinite(status.duration) && status.duration > 0 ? status.duration : 0;
  const currentTime = Number.isFinite(status.currentTime) && status.currentTime > 0 ? status.currentTime : 0;
  const progress = scrubRatio ?? (duration > 0 ? clampSeekRatio(currentTime / duration) : 0);
  const displayTime = scrubRatio !== null ? resolveSeekSeconds(scrubRatio, duration) : currentTime;

  const togglePlayback = () => {
    try {
      if (status.playing) {
        player.pause();
      } else {
        const myPause = () => pauseSelfRef.current();
        if (activePauseCallback && activePauseCallback !== myPause) {
          activePauseCallback();
        }
        activePauseCallback = myPause;
        if (duration > 0 && currentTime >= duration - 0.1) {
          void player.seekTo(0);
        }
        player.play();
      }
    } catch {
      // Ignore playback errors from released native instances.
    }
  };

  const ratioFromEvent = (event: GestureResponderEvent): number => {
    const width = barWidthRef.current;
    if (width <= 0) return 0;
    return clampSeekRatio(event.nativeEvent.locationX / width);
  };

  const onSeekLayout = (event: LayoutChangeEvent) => {
    barWidthRef.current = event.nativeEvent.layout.width;
  };

  const onSeekCommit = (ratio: number) => {
    setScrubRatio(null);
    if (duration <= 0) return;
    try {
      void player.seekTo(resolveSeekSeconds(ratio, duration));
    } catch {
      // Ignore seek errors on unloaded players.
    }
  };

  const lightOnAccent = colors.fg.onAccent.toUpperCase() === "#FFFFFF";
  const onAccentAlpha = (alpha: number) => lightOnAccent ? `rgba(255,255,255,${alpha})` : `rgba(0,0,0,${alpha})`;
  const muted = onAccent ? onAccentAlpha(0.72) : colors.fg.muted;
  const trackBg = onAccent ? onAccentAlpha(0.26) : colors.border.default;
  const fillBg = onAccent ? colors.fg.onAccent : colors.accent.solid;
  const playBg = onAccent ? colors.fg.onAccent : colors.accent.solid;
  const playIconColor = onAccent ? colors.accent.solid : colors.fg.onAccent;

  return (
    <View style={styles.controlsRow}>
      <Pressable
        onPress={togglePlayback}
        accessibilityRole="button"
        accessibilityLabel={status.playing ? t("audioPause") : t("audioPlay")}
        style={({ pressed }) => [
          styles.iconButton,
          styles.playButton,
          { backgroundColor: playBg, borderRadius: radius.pill, opacity: pressed ? 0.8 : 1 }
        ]}
      >
        {status.playing ? <Pause size={18} color={playIconColor} /> : <Play size={18} color={playIconColor} />}
      </Pressable>
      <View style={styles.seekColumn}>
        <View
          onLayout={onSeekLayout}
          onStartShouldSetResponder={() => duration > 0}
          onMoveShouldSetResponder={() => duration > 0}
          onResponderGrant={(event) => setScrubRatio(ratioFromEvent(event))}
          onResponderMove={(event) => setScrubRatio(ratioFromEvent(event))}
          onResponderRelease={(event) => onSeekCommit(ratioFromEvent(event))}
          onResponderTerminate={() => setScrubRatio(null)}
          accessible
          accessibilityRole="adjustable"
          accessibilityLabel={t("audioSeek")}
          accessibilityValue={{
            min: 0,
            max: Math.max(0, Math.round(duration)),
            now: Math.max(0, Math.round(displayTime))
          }}
          style={styles.seekTouchArea}
        >
          <View style={[styles.seekTrack, { backgroundColor: trackBg }]}>
            <View style={[styles.seekFill, { width: `${Math.round(progress * 100)}%`, backgroundColor: fillBg }]} />
          </View>
          {duration > 0 ? (
            <View style={[styles.seekThumb, { left: `${Math.round(progress * 100)}%`, backgroundColor: fillBg }]} />
          ) : null}
        </View>
        <View style={styles.timeRow}>
          <Text style={[styles.timeText, { color: muted }]}>{formatAudioTime(displayTime)}</Text>
          <Text style={[styles.timeText, { color: muted }]}>{formatAudioTime(duration)}</Text>
        </View>
      </View>
    </View>
  );
}

export function AudioAttachmentCard({
  apiClient,
  scope,
  artifactId,
  meta,
  displayName,
  onAccent,
  onShare
}: {
  apiClient: NexusApiClient | null;
  scope: PreviewScope | null;
  artifactId: string;
  meta: ConversationArtifactMeta;
  displayName: string;
  onAccent: boolean;
  onShare: (title: string, cachedUri?: string) => void;
}) {
  const { t } = useI18n();
  const { theme } = useTheme();
  const { colors, radius } = theme;
  const [attempt, setAttempt] = useState(0);
  const serverId = scope?.serverId ?? null;
  const deviceId = scope?.deviceId ?? null;
  const targetKey = serverId && deviceId ? `${serverId}:${deviceId}:${artifactId}:${attempt}` : "";
  const cachedUri = serverId && deviceId ? readCachedAudioUri({ serverId, deviceId }, artifactId) : null;
  const [loaded, setLoaded] = useState<{ key: string; uri: string | null; failed: boolean } | null>(null);
  const current = loaded?.key === targetKey ? loaded : null;
  const uri = cachedUri ?? current?.uri ?? null;
  const failed = Boolean(current?.failed);

  useEffect(() => {
    if (!apiClient || !serverId || !deviceId || cachedUri) return;
    let mounted = true;
    void loadAudioUri(apiClient, { serverId, deviceId }, artifactId, meta).then((resolved) => {
      if (!mounted) return;
      setLoaded({ key: targetKey, uri: resolved, failed: !resolved });
    });
    return () => {
      mounted = false;
    };
  }, [apiClient, artifactId, cachedUri, deviceId, meta, serverId, targetKey]);

  const lightOnAccent = colors.fg.onAccent.toUpperCase() === "#FFFFFF";
  const onAccentAlpha = (alpha: number) => lightOnAccent ? `rgba(255,255,255,${alpha})` : `rgba(0,0,0,${alpha})`;
  const cardBg = onAccent ? onAccentAlpha(0.12) : colors.bg.subtle;
  const borderColor = onAccent ? onAccentAlpha(0.24) : colors.border.default;
  const fg = onAccent ? colors.fg.onAccent : colors.fg.primary;
  const muted = onAccent ? onAccentAlpha(0.75) : colors.fg.secondary;

  return (
    <View style={[styles.card, { backgroundColor: cardBg, borderColor, borderRadius: radius.md }]}>
      <View style={[styles.headerRow, { borderBottomColor: borderColor }]}>
        <FileAudio size={15} color={muted} />
        <Text numberOfLines={1} style={[styles.title, { color: fg }]}>
          {displayName}
        </Text>
        <Pressable
          onPress={() => onShare(displayName, uri ?? undefined)}
          accessibilityRole="button"
          accessibilityLabel={t("audioShare", { name: displayName })}
          style={({ pressed }) => [styles.iconButton, { opacity: pressed ? 0.72 : 1 }]}
        >
          <Share2 size={16} color={muted} />
        </Pressable>
      </View>
      <View style={styles.controlsSlot}>
        {uri ? (
          <AudioPlayerControls uri={uri} onAccent={onAccent} />
        ) : failed ? (
          <View style={styles.stateRow}>
            <Text style={[styles.stateText, { color: muted }]}>{t("audioUnavailable")}</Text>
            <Pressable
              onPress={() => {
                setLoaded(null);
                setAttempt((n) => n + 1);
              }}
              accessibilityRole="button"
              accessibilityLabel={t("audioRetry")}
              style={({ pressed }) => [styles.iconButton, { opacity: pressed ? 0.72 : 1 }]}
            >
              <RotateCcw size={16} color={muted} />
            </Pressable>
          </View>
        ) : (
          <View style={styles.stateRow} accessibilityLabel={t("audioLoading")}>
            <ActivityIndicator size="small" color={muted} />
          </View>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    width: "100%",
    maxWidth: 360,
    borderWidth: 1,
    overflow: "hidden"
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    minHeight: TOUCH_SIZE,
    paddingLeft: 12,
    paddingRight: 2,
    borderBottomWidth: StyleSheet.hairlineWidth
  },
  title: {
    flex: 1,
    fontSize: 13,
    fontWeight: "600"
  },
  controlsSlot: {
    height: TOUCH_SIZE + 16,
    justifyContent: "center",
    paddingHorizontal: 8
  },
  controlsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8
  },
  iconButton: {
    width: TOUCH_SIZE,
    height: TOUCH_SIZE,
    alignItems: "center",
    justifyContent: "center"
  },
  playButton: {
    flexShrink: 0
  },
  seekColumn: {
    flex: 1,
    justifyContent: "center"
  },
  seekTouchArea: {
    height: TOUCH_SIZE - 14,
    justifyContent: "center",
    position: "relative"
  },
  seekTrack: {
    height: 4,
    borderRadius: 2,
    overflow: "hidden"
  },
  seekFill: {
    height: "100%",
    borderRadius: 2
  },
  seekThumb: {
    position: "absolute",
    width: 10,
    height: 10,
    borderRadius: 5,
    marginLeft: -5,
    top: (TOUCH_SIZE - 14) / 2 - 5
  },
  timeRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    marginTop: 2
  },
  timeText: {
    fontSize: 11,
    minWidth: 34,
    fontVariant: [...TABULAR_NUMS]
  },
  stateRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 4
  },
  stateText: {
    fontSize: 12
  }
});
