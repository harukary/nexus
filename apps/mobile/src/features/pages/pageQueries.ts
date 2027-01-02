import { useQueries } from "@tanstack/react-query";
import { router } from "expo-router";
import type { PageLocation } from "@nexus/client/types";
import type { HostConnection } from "../../state/authStore";
import { CLIENT_INFO_POLL_MS, CLIENT_INFO_STALE_MS } from "../../utils/pollingPolicy";

export const PAGES_POLL_MS = 30_000;
export const pagesKey = (serverId: string, deviceId: string) => ["pages", serverId, deviceId] as const;

export function openPage(serverId: string, page: PageLocation, title?: string): void {
  router.push({ pathname: "/page", params: { serverId, projectId: page.projectId, rootId: page.rootId, path: page.path, ...(title ? { title } : {}) } });
}

export function openPageFolders(target: { serverId?: string; projectId?: string } = {}): void {
  router.push({ pathname: "/page-folders", params: target });
}

export type HostPagesState = "ready" | "loading" | "unsupported" | "unreachable";

/** Separates a host that cannot be reached from one that simply has no pages. */
export function useHostPages(hosts: HostConnection[], active: boolean) {
  const info = useQueries({ queries: hosts.map(({ profile, client }) => ({
    queryKey: ["client-info", profile.serverId, profile.deviceId],
    enabled: Boolean(client && active),
    queryFn: ({ signal }: { signal: AbortSignal }) => client!.getClientInfo(signal),
    staleTime: CLIENT_INFO_STALE_MS,
    refetchInterval: active ? CLIENT_INFO_POLL_MS : false as const
  })) });
  const pages = useQueries({ queries: hosts.map(({ profile, client }, index) => ({
    queryKey: [...pagesKey(profile.serverId, profile.deviceId), "all"],
    enabled: Boolean(client && active && info[index]?.data?.capabilities.pages),
    queryFn: ({ signal }: { signal: AbortSignal }) => client!.listPages(signal),
    refetchInterval: active ? PAGES_POLL_MS : false as const,
    retry: false
  })) });
  return hosts.map((host, index) => {
    const capability = info[index], query = pages[index];
    const state: HostPagesState = !host.client || capability?.isError || query?.isError ? "unreachable"
      : capability?.data && !capability.data.capabilities.pages ? "unsupported"
      : query?.data ? "ready" : "loading";
    return { host, state, projects: query?.data?.projects ?? [], refetch: () => Promise.all([capability?.refetch(), capability?.data?.capabilities.pages ? query?.refetch() : undefined]) };
  });
}
