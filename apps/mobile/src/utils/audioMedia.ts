import type { ConversationArtifactMeta } from "@nexus/client/types";

export const INLINE_AUDIO_MIME_TYPES = new Set([
  "audio/mpeg",
  "audio/mp4",
  "audio/aac",
  "audio/wav",
  "audio/ogg",
  "audio/webm",
  "audio/flac"
]);

export const MAX_INLINE_AUDIO_BYTES = 25 * 1024 * 1024;

export function isPlayableAudioMime(mimeType: string | undefined): boolean {
  if (!mimeType) return false;
  const baseMime = (mimeType.split(";", 1)[0] ?? "").trim().toLowerCase();
  return INLINE_AUDIO_MIME_TYPES.has(baseMime);
}

export function isPlayableAudioMeta(meta: ConversationArtifactMeta | undefined): meta is ConversationArtifactMeta {
  if (!meta) return false;
  return isPlayableAudioMime(meta.mimeType) && meta.sizeBytes > 0 && meta.sizeBytes <= MAX_INLINE_AUDIO_BYTES;
}

export function formatAudioTime(seconds: number | undefined): string {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return "0:00";
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const paddedSecs = String(secs).padStart(2, "0");
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${paddedSecs}`;
  }
  return `${minutes}:${paddedSecs}`;
}

export function clampSeekRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return 0;
  return Math.max(0, Math.min(1, ratio));
}

export function resolveSeekSeconds(ratio: number, duration: number): number {
  if (!Number.isFinite(duration) || duration <= 0) return 0;
  return clampSeekRatio(ratio) * duration;
}
