import type { BackendKind, BackendUsageSummary } from "@nexus/client/types";
import type { HostConnection } from "../state/authStore";

type UsageIdentity = { profile: Pick<HostConnection["profile"], "serverId" | "deviceId">; epoch: number };
type UsageHost = UsageIdentity & Pick<HostConnection, "client">;
export function usageQueryKey(host: UsageIdentity | undefined, backend: BackendKind) {
  return ["usage-unified", host?.profile.serverId, host?.profile.deviceId, backend, host?.epoch] as const;
}

export function usageQueryOptions(host: UsageHost | undefined, backend: BackendKind, enabled: boolean) {
  return {
    queryKey: usageQueryKey(host,backend),
    enabled: Boolean(host?.client && enabled),
    queryFn: ({ signal }: { signal: AbortSignal }) => host!.client!.getUnifiedUsage([backend], signal),
    staleTime: 60_000,
  };
}

type UsageQuery = {
  data?: { backends: BackendUsageSummary[] };
  isError: boolean;
  error: unknown;
  fetchStatus: string;
};

/** Interpret the exact provider's query once for Providers and AI Settings. */
export function usageEntryFromQuery(backend:BackendKind, query:UsageQuery|undefined, connected:boolean):BackendUsageSummary|undefined{
  if(!connected || !query)return undefined;
  const unavailable:BackendUsageSummary={backend,available:false,windows:[],fetchedAt:null,error:"usage_refresh_failed"};
  const transportError=query.error instanceof Error&&"kind" in query.error&&query.error.kind==="network";
  if(query.isError&&!transportError)return unavailable;
  const entry=query.data?.backends.find(value=>value.backend===backend);
  if(!entry)return query.isError||query.fetchStatus==="paused"?unavailable:undefined;
  return query.isError||query.fetchStatus==="paused"?{...entry,error:"usage_refresh_failed"}:entry;
}
