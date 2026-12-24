import type {QueryClient} from "@tanstack/react-query";
import type {HostManagement,SystemActivityResponse} from "@nexus/client/types";
import type {HostConnection} from "../state/authStore";

export const hostManagementKey=(host:HostConnection)=>["host-management",host.profile.serverId,host.profile.deviceId,host.epoch] as const;
export function restartPhase(data:HostManagement|undefined,online:boolean){
  const state=data?.restart.state;
  if(state==="requested"||state==="draining"||state==="restarting"){
    if(!online)return "reconnecting";
    return state;
  }
  return online&&(state==="idle"||state==="failed")?state:"unconfirmed";
}

export function canRestartHost(data:HostManagement|undefined,online:boolean){
  const phase=restartPhase(data,online);
  return Boolean(data&&online&&data.restartSupported!==false&&!data.maintenanceBusy&&(phase==="idle"||phase==="failed"));
}

// Both entry points use the same server-side graceful restart contract.
// A confirmed request is preserved across the expected connection loss; a
// later process observation must never be replaced by an old acknowledgement.
export async function requestHostRestart(cache:QueryClient,host:HostConnection,expectedStartedAt:string,force=false){
  const client=host.client;
  if(!client)throw new Error("Host unavailable");
  const {serverId,deviceId}=host.profile;
  const key=hostManagementKey(host);
  const activityKey=["system-activity",serverId,deviceId];
  const current=await client.getHostManagement();
  if(current.serverId!==serverId||current.startedAt!==expectedStartedAt||!canRestartHost(current,true)){
    throw new Error("Host state changed. Refresh and check before retrying.");
  }
  await Promise.all([cache.cancelQueries({queryKey:key,exact:true}),cache.cancelQueries({queryKey:activityKey,exact:true})]);
  const result=await client.requestRestart(force);
  cache.setQueryData<HostManagement>(key,previous=>
    previous&&(previous.startedAt!==current.startedAt||previous.restart.requestId===result.requestId)?previous:
    {...(previous??current),maintenanceBusy:true,restart:{state:"requested",requestId:result.requestId,failureCode:null}});
  cache.setQueryData<SystemActivityResponse>(activityKey,previous=>
    previous&&previous.startedAt===current.startedAt&&previous.restartRequestId!==result.requestId
      ?{...previous,restartState:"requested",restartRequestId:result.requestId}:previous);
  return result;
}
