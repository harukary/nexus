import { useQueries } from "@tanstack/react-query";
import { botListBadge, botListRows } from "@nexus/client/bots";
import { useAuth } from "../../state/authStore";
import { botKey } from "./botQueryKeys";

/** Decisions only. Tab badges also need the list for unread and mute state. */
export function useBotNeedsYouCounts(enabled = true) {
  const { hosts } = useAuth();
  const queries = useQueries({
    queries: hosts.map(host => ({
      queryKey: [...botKey(host), "needs-you"],
      enabled: Boolean(host.client && enabled),
      queryFn: ({ signal }: { signal: AbortSignal }) => host.client!.listBotNeedsYou(undefined, signal),
      retry: false,
      staleTime: 15_000,
      refetchInterval: enabled ? 30_000 : false as const
    }))
  });
  return { hosts, queries, totalCount: queries.reduce((sum, query) => sum + (query.data?.totalCount ?? 0), 0) };
}

export function useBotNeedsYou(enabled = true) {
  const { hosts, queries, totalCount } = useBotNeedsYouCounts(enabled);
  const lists = useQueries({
    queries: hosts.map(host => ({
      queryKey: [...botKey(host), "list"],
      enabled: Boolean(host.client && enabled),
      queryFn: ({ signal }: { signal: AbortSignal }) => host.client!.listBots(signal),
      retry: false,
      staleTime: 15_000,
      refetchInterval: enabled ? 30_000 : false as const
    }))
  });
  const rows = hosts.map((host, i) => host.client ? botListRows(lists[i]?.data?.bots ?? [], queries[i]?.data?.items) : []);
  return { hosts, queries, lists, rows, badge: botListBadge(rows.flat()), totalCount };
}
