import { useEffect, useState } from "react";
import { Download, MessageSquarePlus } from "lucide-react";
import { Message } from "./Markdown";
import type { FileContentResponse } from "@nexus/client/types";
import { unwrap, type HostStatus, type WorkspaceScope } from "../shared/bridge";
import { CopyText } from "./Markdown";
import { HtmlPreview } from "./HtmlPreview";
import { AskBar, useLineSelection, type Ask } from "./lineSelection";
import { useBlobUrl, useWorkspaceImage } from "./useHostImage";
import { ZoomableImage } from "./ZoomableImage";

const AUDIO = new Set(["audio/mpeg", "audio/mp4", "audio/aac", "audio/wav", "audio/ogg", "audio/webm", "audio/flac"]);
const VIDEO = new Set(["video/mp4", "video/quicktime", "video/webm"]);
const PDF = new Set(["application/pdf"]);
const MEDIA = /\.(pdf|png|jpe?g|webp|gif|mp3|m4a|aac|wav|ogg|flac|mp4|mov|webm)$/i;

function SaveFile({ host, scope, path }: { host: HostStatus; scope: WorkspaceScope; path: string }) {
  const [error, setError] = useState("");
  return <><button className="secondary" disabled={host.state !== "connected"} onClick={() => { setError(""); void window.nexus.saveWorkspaceFile(host.serverId, scope, path).then(unwrap).catch(e => setError((e as Error).message)); }}><Download size={14} />Save a copy…</button>{error && <p className="error" role="alert">{error}</p>}</>;
}

/** Images, audio and video render in place; other binaries can be saved. */
export function BinaryFile({ host, scope, path, sizeBytes }: { host: HostStatus; scope: WorkspaceScope; path: string; sizeBytes: number }) {
  const previewable = MEDIA.test(path) && sizeBytes <= 25 * 1024 * 1024;
  const file = useWorkspaceImage(host, previewable ? scope : null, previewable ? path : null);
  const audio = useBlobUrl(file.data, AUDIO), video = useBlobUrl(file.data, VIDEO);
  // Blob type comes from the allowlist, so the frame can only ever show a PDF.
  const pdf = useBlobUrl(file.data, PDF);
  useEffect(() => { if (pdf) void window.nexus.namePreview(pdf, path.split("/").at(-1)!); }, [pdf, path]);
  return <div className="binary-file">
    <div className="binary-actions"><SaveFile host={host} scope={scope} path={path} /></div>
    {pdf ? <iframe className="pdf-preview" src={pdf+"#navpanes=0"} title={path} /> : file.url ? <ZoomableImage key={path} src={file.url} alt={path} /> : audio ? <audio controls src={audio} /> : video ? <video className="artifact-modal-media" controls src={video} />
      : <p className="meta">{file.isLoading ? "Loading preview…" : file.isError ? "Preview unavailable" : "Binary file"} · {sizeBytes.toLocaleString()} bytes</p>}
  </div>;
}

export function TextFile({ host, scope, path, data, ask, askTarget }: { host: HostStatus; scope: WorkspaceScope; path: string; data: FileContentResponse; ask?: Ask; askTarget?: string }) {
  const markdown = /\.(md|markdown)$/i.test(path), html = /\.html?$/i.test(path);
  const [rendered, setRendered] = useState(markdown);
  const selection = useLineSelection(path + ":" + data.revision + ":" + data.startLine);
  const reference = (lines?: { start: number; end: number }) => ask?.({ kind: "file", rootId: data.rootId, path, revision: data.revision, ...(lines ? { startLine: lines.start, endLine: lines.end } : {}) });
  const text = data.lines.join("\n");
  return <>
    <div className="inline-actions file-actions">
      {(markdown || html) && <div className="ui-segmented"><button aria-pressed={rendered} onClick={() => setRendered(true)}>{html ? "Preview" : "Render"}</button><button aria-pressed={!rendered} onClick={() => setRendered(false)}>Source</button></div>}
      <span className="meta">Lines {data.startLine}–{data.endLine} of {data.totalLines}</span>
      <CopyText text={text} label="Copy shown lines" compact />
      {ask && <button className="icon-button" aria-label="Ask AI about this file" title={askTarget ? "Ask AI · adds to “" + askTarget + "”" : "Ask AI about this file"} onClick={() => reference()}><MessageSquarePlus size={14} /></button>}
    </div>
    {rendered && markdown ? <div className="rendered-file"><Message text={text} /></div> : rendered && html ? <HtmlPreview raw={text} streaming={false} />
      : <pre className="file-preview numbered">{data.lines.map((line, index) => {
        const number = data.startLine + index;
        return <div key={number} className={"code-line" + (selection.has(number) ? " selected-line" : "")}>
          <button className="line-number" aria-label={"Select line " + number} aria-pressed={selection.has(number)} disabled={!ask} onClick={e => selection.pick(number, e.shiftKey)}>{number}</button>
          <code>{line || " "}</code>
        </div>;
      })}</pre>}
    {ask && selection.range && !rendered && <AskBar range={selection.range} clear={selection.clear} ask={() => reference(selection.range!)} />}
  </>;
}
