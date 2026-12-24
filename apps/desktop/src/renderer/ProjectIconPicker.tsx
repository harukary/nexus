import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUp, ChevronRight, Folder, Image } from "lucide-react";
import type { ProjectSummary } from "@nexus/client/types";
import { isProjectIconPath } from "@nexus/client/projectIcon";
import { unwrap, type HostStatus } from "../shared/bridge";
import { ProjectIcon } from "./ProjectIcon";

/** Picks an image inside the project's primary folder, as on mobile. */
export function ProjectIconPicker({ host, project }: { host: HostStatus; project: ProjectSummary }) {
  const qc = useQueryClient();
  const rootId = project.roots.find(root => root.isPrimary)?.rootId;
  const [open, setOpen] = useState(false), [directory, setDirectory] = useState(""), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const list = useQuery({
    queryKey: ["host", host.serverId, host.deviceId, "project-icon", project.id, rootId, directory],
    enabled: open && !!rootId && host.state === "connected",
    queryFn: () => window.nexus.call(host.serverId, "listWorkspaceFiles", { kind: "project", projectId: project.id, rootId: rootId! }, directory).then(unwrap)
  });
  const save = async (iconPath: string | null) => {
    setBusy(true); setError("");
    try {
      unwrap(await window.nexus.call(host.serverId, "setProjectIcon", project.id, iconPath));
      await qc.invalidateQueries({ queryKey: ["host", host.serverId, host.deviceId, "projects"] });
      setOpen(false);
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const entries = (list.data?.entries ?? []).filter(entry => entry.kind === "dir" || isProjectIconPath(entry.path))
    .sort((a, b) => a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "dir" ? -1 : 1);
  return <div className="icon-picker">
    <div className="inline-actions"><span className="icon-preview"><ProjectIcon host={host} project={project} size={28} /></span>
      <button className="secondary" disabled={!rootId || host.state !== "connected" || busy} aria-expanded={open} onClick={() => setOpen(v => !v)}>Change icon</button>
      {project.iconPath && <button className="secondary" disabled={busy} onClick={() => void save(null)}>Reset</button>}
    </div>
    {open && <div className="file-list" aria-label="Project images">
      <p className="meta">Choose a PNG, JPEG, WebP or GIF image in this project.</p>
      {directory && <button className="file-row" onClick={() => setDirectory(directory.includes("/") ? directory.slice(0, directory.lastIndexOf("/")) : "")}><ArrowUp size={15} /><span>Up one folder</span></button>}
      {entries.map(entry => <button key={entry.path} className="file-row" disabled={busy} aria-current={entry.path === project.iconPath || undefined} onClick={() => entry.kind === "dir" ? setDirectory(entry.path) : void save(entry.path)}>
        {entry.kind === "dir" ? <Folder size={15} /> : <Image size={15} />}<span>{entry.name}</span>{entry.kind === "dir" && <ChevronRight size={14} />}
      </button>)}
      {list.isLoading && <p className="meta">Loading…</p>}
      {list.isError && <p className="error">Unable to list project files.</p>}
      {list.isSuccess && !entries.length && <p className="meta">No folders or PNG, JPEG, WebP or GIF images here.</p>}
    </div>}
    {error && <p className="error" role="alert">{error}</p>}
  </div>;
}
