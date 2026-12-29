import type {QueryClient} from "@tanstack/react-query";
import type {NexusApiClient} from "@nexus/client/client";
import {CLIENT_INFO_STALE_MS} from "./pollingPolicy";

/** Older Hosts reject `view=compact`, so it is sent only after the Host advertised it.
 * Shares the client-info cache with the header, which keeps the capability current.
 */
export async function readLiveActivity(cache:QueryClient,client:NexusApiClient,serverId:string,deviceId:string,signal?:AbortSignal){
  const info=await cache.ensureQueryData({queryKey:["client-info",serverId,deviceId],staleTime:CLIENT_INFO_STALE_MS,
    queryFn:({signal})=>client.getClientInfo(signal)});
  return client.getSystemActivity(signal,{compact:info.capabilities.activityCompact===true});
}
