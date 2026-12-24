import type { HostStatus, WorkspaceScope } from "../shared/bridge";

/** Local selection and edit drafts belong to an exact paired workspace. */
export function workspaceFileScopeKey(host: Pick<HostStatus, "serverId" | "deviceId">, scope: WorkspaceScope): string {
  const target = scope.kind === "shared-skill" ? [scope.packageId]
    : scope.kind === "thread" ? [scope.threadId, scope.rootId]
    : scope.kind === "project" ? [scope.projectId, scope.rootId]
    : [scope.projectId, scope.rootId, scope.skillName];
  return JSON.stringify([host.serverId, host.deviceId, scope.kind, ...target]);
}

/** The query owns data. Only a transport failure can retain last-known data. */
export function workspaceRead<T>(online: boolean, query: {data?: T; error: unknown; isSuccess: boolean}) {
  const network = query.error instanceof Error && "kind" in query.error && query.error.kind === "network";
  const data = !query.error || network ? query.data : undefined;
  return {
    data,
    stale: data !== undefined && (!online || network),
    current: online && query.isSuccess && !query.error && data !== undefined
  };
}
