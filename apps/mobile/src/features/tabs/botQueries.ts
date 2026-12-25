import { useQueries } from "@tanstack/react-query";
import { useAuth, type HostConnection } from "../../state/authStore";

export const botKey = (host: HostConnection) => ["bots", host.profile.serverId, host.profile.deviceId] as const;

/** One Needs you query per host, shared by the tab badge and the Bots screen. */
export function useBotNeedsYou(enabled = true) {
  const { hosts } = useAuth();
  const queries = useQueries({
    queries: hosts.map(host => ({
      queryKey: [...botKey(host), "needs-you"],
      enabled: Boolean(host.client && enabled),
      queryFn: ({ signal }: { signal: AbortSignal }) => host.client!.listBotNeedsYou(undefined, signal),
      retry: false,
      refetchInterval: enabled ? 30_000 : false as const
    }))
  });
  return { hosts, queries, totalCount: queries.reduce((sum, query) => sum + (query.data?.totalCount ?? 0), 0) };
}
