import { useEffect, useState } from "react";
import { Download, ExternalLink, FileAudio, FileText, FileVideo, Loader2, Maximize2, RotateCcw } from "lucide-react";
import type { ConversationArtifactMeta, ConversationMessage } from "@nexus/client/types";
import { unwrap, type HostStatus } from "../shared/bridge";
import { Modal } from "./Modal";
import { ZoomableImage } from "./ZoomableImage";

const INLINE_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const INLINE_AUDIO_MIMES = new Set(["audio/mpeg", "audio/mp4", "audio/aac", "audio/wav", "audio/ogg", "audio/webm", "audio/flac"]);
const INLINE_VIDEO_MIMES = new Set(["video/mp4", "video/quicktime", "video/webm"]);
export const MAX_INLINE_ARTIFACT_BYTES = 25 * 1024 * 1024;

export type ArtifactPresentationKind = "image" | "audio" | "video" | "file";

export function baseMimeType(mimeType: string | undefined): string {
  return (mimeType?.split(";", 1)[0] ?? "").trim().toLowerCase();
}

export function classifyArtifactKind(meta: Pick<ConversationArtifactMeta, "mimeType" | "sizeBytes"> | undefined): ArtifactPresentationKind {
  if (!meta || meta.sizeBytes <= 0 || meta.sizeBytes > MAX_INLINE_ARTIFACT_BYTES) return "file";
  const base = baseMimeType(meta.mimeType);
  if (INLINE_IMAGE_MIMES.has(base)) return "image";
  if (INLINE_AUDIO_MIMES.has(base)) return "audio";
  if (INLINE_VIDEO_MIMES.has(base)) return "video";
  return "file";
}

export function formatByteSize(bytes: number | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function useArtifactBlobUrl(
  host: HostStatus,
  artifactId: string,
  expectedKind: ArtifactPresentationKind,
  enabled: boolean
): { url: string | null; status: "idle" | "loading" | "ready" | "error"; retry: () => void } {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{ key: string; url: string | null; status: "loading" | "ready" | "error" } | null>(null);
  const key = `${host.serverId}:${host.deviceId}:${artifactId}:${attempt}`;

  useEffect(() => {
    if (!enabled || host.state !== "connected") return;
    let active = true;
    let objectUrl: string | null = null;
    setState({ key, url: null, status: "loading" });
    void window.nexus
      .fetchArtifact(host.serverId, host.deviceId, artifactId)
      .then(unwrap)
      .then((binary) => {
        if (!active) return;
        const mime = baseMimeType(binary.mimeType);
        const allowed =
          expectedKind === "image"
            ? INLINE_IMAGE_MIMES.has(mime)
            : expectedKind === "audio"
              ? INLINE_AUDIO_MIMES.has(mime)
              : expectedKind === "video"
                ? INLINE_VIDEO_MIMES.has(mime)
                : false;
        if (!allowed || binary.bytes.byteLength === 0) {
          setState({ key, url: null, status: "error" });
          return;
        }
        const blob = new Blob([new Uint8Array(binary.bytes)], { type: mime });
        objectUrl = URL.createObjectURL(blob);
        setState({ key, url: objectUrl, status: "ready" });
      })
      .catch(() => {
        if (active) setState({ key, url: null, status: "error" });
      });
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [artifactId, enabled, expectedKind, host.deviceId, host.serverId, host.state, key]);

  if (!enabled) return { url: null, status: "idle", retry: () => setAttempt((n) => n + 1) };
  if (state?.key !== key) return { url: null, status: "loading", retry: () => setAttempt((n) => n + 1) };
  return { url: state.url, status: state.status, retry: () => setAttempt((n) => n + 1) };
}

function SaveArtifactButton({ host, artifactId, fileName }: { host: HostStatus; artifactId: string; fileName: string }) {
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const save = async () => {
    if (saving) return;
    setSaving(true);
    setFailed(false);
    try {
      await window.nexus.saveArtifact(host.serverId, host.deviceId, artifactId, fileName).then(unwrap);
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  };
  return (
    <button
      type="button"
      className="icon-button artifact-action-button"
      aria-label={failed ? `Retry saving ${fileName}` : `Save ${fileName}`}
      title={failed ? "Save failed — click to retry" : "Save"}
      disabled={saving || host.state !== "connected"}
      onClick={() => void save()}
    >
      {saving ? <Loader2 size={14} className="spin" /> : failed ? <RotateCcw size={14} /> : <Download size={14} />}
    </button>
  );
}

function ArtifactItem({
  host,
  artifactId,
  meta,
  fallbackName
}: {
  host: HostStatus;
  artifactId: string;
  meta?: ConversationArtifactMeta;
  fallbackName: string;
}) {
  const fileName = meta?.fileName ?? fallbackName;
  const sizeLabel = formatByteSize(meta?.sizeBytes);
  const kind = classifyArtifactKind(meta);
  const [expanded, setExpanded] = useState(false);
  const { url, status, retry } = useArtifactBlobUrl(host, artifactId, kind, kind !== "file");

  if (kind === "image") {
    return (
      <div className="artifact-card artifact-image-card" data-artifact-kind="image">
        <div className="artifact-image-slot">
          {status === "ready" && url ? (
            <button
              type="button"
              className="artifact-image-button"
              aria-label={`Expand ${fileName}`}
              title={fileName}
              onClick={() => setExpanded(true)}
            >
              <img src={url} alt={fileName} />
            </button>
          ) : status === "error" ? (
            <div className="artifact-slot-state">
              <span>Preview unavailable</span>
              <button type="button" className="icon-button" aria-label={`Retry loading ${fileName}`} title="Retry" onClick={retry}>
                <RotateCcw size={14} />
              </button>
            </div>
          ) : (
            <div className="artifact-slot-state" aria-label="Loading image">
              <Loader2 size={16} className="spin" />
            </div>
          )}
        </div>
        <div className="artifact-card-footer">
          <span className="artifact-name" title={fileName}>{fileName}</span>
          {sizeLabel && <span className="artifact-meta">{sizeLabel}</span>}
          <div className="artifact-actions">
            {status === "ready" && url && (
              <button
                type="button"
                className="icon-button artifact-action-button"
                aria-label={`Expand ${fileName}`}
                title="Expand"
                onClick={() => setExpanded(true)}
              >
                <Maximize2 size={14} />
              </button>
            )}
            <SaveArtifactButton host={host} artifactId={artifactId} fileName={fileName} />
          </div>
        </div>
        {expanded && url && (
          <Modal title={fileName} wide close={() => setExpanded(false)}>
            <div className="artifact-modal-body">
              <ZoomableImage src={url} alt={fileName} />
              <div className="artifact-modal-actions">
                <SaveArtifactButton host={host} artifactId={artifactId} fileName={fileName} />
              </div>
            </div>
          </Modal>
        )}
      </div>
    );
  }

  if (kind === "audio") {
    return (
      <div className="artifact-card artifact-audio-card" data-artifact-kind="audio">
        <div className="artifact-card-header">
          <FileAudio size={15} className="artifact-type-icon" />
          <span className="artifact-name" title={fileName}>{fileName}</span>
          {sizeLabel && <span className="artifact-meta">{sizeLabel}</span>}
          <div className="artifact-actions">
            <SaveArtifactButton host={host} artifactId={artifactId} fileName={fileName} />
          </div>
        </div>
        <div className="artifact-audio-slot">
          {status === "ready" && url ? (
            <audio className="artifact-audio-player" controls preload="metadata" src={url} aria-label={fileName} />
          ) : status === "error" ? (
            <div className="artifact-slot-state artifact-slot-inline">
              <span>Audio unavailable</span>
              <button type="button" className="icon-button" aria-label={`Retry loading ${fileName}`} title="Retry" onClick={retry}>
                <RotateCcw size={14} />
              </button>
            </div>
          ) : (
            <div className="artifact-slot-state artifact-slot-inline" aria-label="Loading audio">
              <Loader2 size={15} className="spin" />
            </div>
          )}
        </div>
      </div>
    );
  }

  if (kind === "video") {
    return (
      <div className="artifact-card artifact-video-card" data-artifact-kind="video">
        <div className="artifact-video-slot">
          {status === "ready" && url ? (
            <video className="artifact-video-player" controls preload="metadata" src={url} aria-label={fileName} />
          ) : status === "error" ? (
            <div className="artifact-slot-state">
              <span>Video unavailable</span>
              <button type="button" className="icon-button" aria-label={`Retry loading ${fileName}`} title="Retry" onClick={retry}>
                <RotateCcw size={14} />
              </button>
            </div>
          ) : (
            <div className="artifact-slot-state" aria-label="Loading video">
              <Loader2 size={16} className="spin" />
            </div>
          )}
        </div>
        <div className="artifact-card-footer">
          <FileVideo size={14} className="artifact-type-icon" />
          <span className="artifact-name" title={fileName}>{fileName}</span>
          {sizeLabel && <span className="artifact-meta">{sizeLabel}</span>}
          <div className="artifact-actions">
            {status === "ready" && url && (
              <button
                type="button"
                className="icon-button artifact-action-button"
                aria-label={`Expand ${fileName}`}
                title="Expand"
                onClick={() => setExpanded(true)}
              >
                <Maximize2 size={14} />
              </button>
            )}
            <SaveArtifactButton host={host} artifactId={artifactId} fileName={fileName} />
          </div>
        </div>
        {expanded && url && (
          <Modal title={fileName} wide close={() => setExpanded(false)}>
            <div className="artifact-modal-body">
              <video className="artifact-modal-media" controls src={url} aria-label={fileName} />
              <div className="artifact-modal-actions">
                <SaveArtifactButton host={host} artifactId={artifactId} fileName={fileName} />
              </div>
            </div>
          </Modal>
        )}
      </div>
    );
  }

  return (
    <div className="artifact-file-chip" data-artifact-kind="file">
      <FileText size={14} className="artifact-type-icon" />
      <span className="artifact-name" title={fileName}>{fileName}</span>
      {sizeLabel && <span className="artifact-meta">{sizeLabel}</span>}
      <SaveArtifactButton host={host} artifactId={artifactId} fileName={fileName} />
    </div>
  );
}

function ExternalMediaChip({ url, index }: { url: string; index: number }) {
  const [failed, setFailed] = useState(false);
  if (!/^https:\/\//i.test(url)) return null;
  let label = `Media link ${index + 1}`;
  try {
    const parsed = new URL(url);
    const tail = parsed.pathname.split("/").filter(Boolean).pop();
    label = tail ? decodeURIComponent(tail) : parsed.host;
  } catch {
    // Keep fallback label.
  }
  return (
    <button
      type="button"
      className="artifact-file-chip artifact-external-link"
      aria-label={`Open external media ${label}`}
      title={failed ? "Could not open link" : url}
      onClick={() => {
        setFailed(false);
        void window.nexus.openExternal(url).then(unwrap).catch(() => setFailed(true));
      }}
    >
      <ExternalLink size={13} className="artifact-type-icon" />
      <span className="artifact-name">{label}</span>
    </button>
  );
}

export function InlineArtifact({
  host,
  message,
  artifactId,
  alt,
  names = {}
}: {
  host: HostStatus;
  message: ConversationMessage;
  artifactId: string;
  alt?: string;
  names?: Record<string, string>;
}) {
  if (!message.artifactIds?.includes(artifactId)) return null;
  const meta = (message.artifacts ?? []).find((item) => item.id === artifactId);
  const fallbackName = alt?.trim() || names[artifactId] || `Attachment ${artifactId.slice(-8)}`;
  return (
    <div className="message-artifact-inline" data-testid="inline-artifact">
      <ArtifactItem host={host} artifactId={artifactId} meta={meta} fallbackName={fallbackName} />
    </div>
  );
}

export function MessageArtifacts({
  host,
  message,
  names = {},
  excludeIds
}: {
  host: HostStatus;
  message: ConversationMessage;
  names?: Record<string, string>;
  excludeIds?: ReadonlySet<string>;
}) {
  const ids = (message.artifactIds ?? []).filter((id) => !excludeIds?.has(id));
  const mediaUrls = (message.mediaUrls ?? []).filter((url) => /^https:\/\//i.test(url));
  if (ids.length === 0 && mediaUrls.length === 0) return null;
  const metaById = new Map((message.artifacts ?? []).map((item) => [item.id, item]));
  return (
    <div className="message-artifacts" data-testid="message-artifacts">
      {ids.map((id) => (
        <ArtifactItem
          key={id}
          host={host}
          artifactId={id}
          meta={metaById.get(id)}
          fallbackName={names[id] ?? `Attachment ${id.slice(-8)}`}
        />
      ))}
      {mediaUrls.map((url, index) => (
        <ExternalMediaChip key={`${index}:${url}`} url={url} index={index} />
      ))}
    </div>
  );
}
