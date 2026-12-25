import { useState } from "react";
import { File, FileAudio, FileText, FileVideo, X } from "lucide-react";
import type { HostStatus } from "../shared/bridge";
import { Modal } from "./Modal";
import { ZoomableImage } from "./ZoomableImage";
import { useArtifact, useBlobUrl } from "./useHostImage";

const size = (bytes: number) => bytes < 1024 * 1024 ? Math.max(1, Math.round(bytes / 1024)) + " KB" : (bytes / 1048576).toFixed(1) + " MB";

/** An attached file before it is sent: thumbnail for images, typed tile otherwise. */
export function AttachmentChip({ host, artifactId, name, remove, disabled }: { host: HostStatus; artifactId: string; name: string; remove?: () => void; disabled?: boolean }) {
  const artifact = useArtifact(host, artifactId);
  const url = useBlobUrl(artifact.data);
  const [open, setOpen] = useState(false);
  const mime = artifact.data?.mimeType ?? "";
  const Icon = mime.startsWith("video/") ? FileVideo : mime.startsWith("audio/") ? FileAudio : mime.startsWith("text/") || mime === "application/pdf" ? FileText : File;
  return <span className="attachment-chip">
    {url ? <button className="attachment-thumb" aria-label={"Preview " + name} title={name} onClick={() => setOpen(true)}><img src={url} alt="" /></button>
      : <span className="attachment-thumb" aria-hidden="true"><Icon size={20} /></span>}
    <span className="attachment-label"><span title={name}>{name}</span>{artifact.data && <small>{size(artifact.data.sizeBytes)}</small>}</span>
    {remove && <button className="icon-button" aria-label={"Remove " + name} disabled={disabled} onClick={remove}><X size={13} /></button>}
    {open && url && <Modal title={name} wide close={() => setOpen(false)}><div className="artifact-modal-body"><ZoomableImage src={url} alt={name} /></div></Modal>}
  </span>;
}
