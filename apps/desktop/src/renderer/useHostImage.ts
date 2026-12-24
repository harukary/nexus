import { useEffect, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { unwrap, type HostStatus, type WorkspaceScope } from "../shared/bridge";

type Binary = { bytes: Uint8Array; mimeType: string; sizeBytes: number };
const INLINE = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

/** Object URL for bytes fetched through Main; revoked when replaced or unmounted. */
export function useBlobUrl(binary: Binary | undefined, types: ReadonlySet<string> = INLINE) {
  const url = useMemo(() => {
    const mime = binary?.mimeType.split(";", 1)[0]!.trim().toLowerCase() ?? "";
    return binary && binary.bytes.byteLength && types.has(mime) ? URL.createObjectURL(new Blob([new Uint8Array(binary.bytes)], { type: mime })) : null;
  }, [binary]);
  useEffect(() => () => { if (url) URL.revokeObjectURL(url); }, [url]);
  return url;
}

/** Attachment bytes are immutable per ID, so they are read once per device. */
export function useArtifact(host: HostStatus, artifactId: string) {
  return useQuery({
    queryKey: ["host", host.serverId, host.deviceId, "artifact", artifactId],
    enabled: host.state === "connected",
    queryFn: () => window.nexus.fetchArtifact(host.serverId, host.deviceId, artifactId).then(unwrap),
    staleTime: Infinity, gcTime: 60000, retry: false
  });
}

export function useWorkspaceImage(host: HostStatus, scope: WorkspaceScope | null, path: string | null | undefined) {
  const query = useQuery({
    queryKey: ["host", host.serverId, host.deviceId, "workspace", scope, "binary", path],
    enabled: host.state === "connected" && !!scope && !!path,
    queryFn: () => window.nexus.call(host.serverId, "readWorkspaceBinary", scope!, path!).then(unwrap),
    staleTime: 5 * 60000, retry: false
  });
  return { ...query, url: useBlobUrl(query.data) };
}
