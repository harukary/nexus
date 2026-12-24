import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ExternalLink, FolderOpen } from "lucide-react";
import { unwrap, type HostStatus, type WorkspaceScope } from "../shared/bridge";

/** Shown only when the host's file is also a file on this Mac. */
export function LocalFileActions({ host, scope, path }: { host: HostStatus; scope: WorkspaceScope; path: string }) {
  const [error, setError] = useState("");
  const local = useQuery({
    queryKey: ["host", host.serverId, host.deviceId, "workspace", scope, "local", path],
    enabled: host.state === "connected",
    queryFn: () => window.nexus.localWorkspaceFile(host.serverId, scope, path, "check").then(unwrap),
    retry: false
  });
  if (!local.data?.available) return null;
  const run = (action: "open" | "reveal") => { setError(""); void window.nexus.localWorkspaceFile(host.serverId, scope, path, action).then(unwrap).catch(e => setError((e as Error).message)); };
  return <>
    {local.data.openable && <button className="icon-button" title="Open in default app (on this Mac)" aria-label="Open in default app" onClick={() => run("open")}><ExternalLink size={15} /></button>}
    <button className="icon-button" title="Show in Finder (on this Mac)" aria-label="Show in Finder" onClick={() => run("reveal")}><FolderOpen size={15} /></button>
    {error && <span className="error" role="alert">{error}</span>}
  </>;
}
