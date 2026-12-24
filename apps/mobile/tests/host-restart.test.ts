import {describe,expect,it,vi} from "vitest";
import {QueryClient} from "@tanstack/react-query";
import type {HostManagement,SystemActivityResponse} from "@nexus/client/types";
import type {HostConnection} from "../src/state/authStore";
import {canRestartHost,hostManagementKey,requestHostRestart,restartPhase} from "../src/utils/hostRestart";

const snapshot=(patch:Partial<HostManagement>={}):HostManagement=>({
  serverId:"air",startedAt:"2026-01-01T00:00:00Z",maintenanceBusy:false,restartSupported:true,
  restart:{state:"idle",requestId:null,failureCode:null},...patch
} as HostManagement);
const fixture=(current=snapshot())=>{
  const requestRestart=vi.fn(async (_force:boolean)=>({status:"accepted",requestId:"r1"}));
  const getHostManagement=vi.fn(async()=>current);
  const host={profile:{serverId:"air",deviceId:"phone"},epoch:1,client:{getHostManagement,requestRestart}} as unknown as HostConnection;
  const cache=new QueryClient();
  cache.setQueryData(hostManagementKey(host),current);
  cache.setQueryData(["system-activity","air","phone"],{startedAt:current.startedAt,restartState:"idle",restartRequestId:null} as SystemActivityResponse);
  return {host,cache,requestRestart,getHostManagement};
};
describe("mobile host restart",()=>{
  it("permits only confirmed idle or failed hosts with a supported restart",()=>{
    expect(canRestartHost(snapshot(),true)).toBe(true);
    expect(canRestartHost(snapshot(),false)).toBe(false);
    expect(canRestartHost(snapshot({maintenanceBusy:true}),true)).toBe(false);
    expect(canRestartHost(snapshot({restartSupported:false}),true)).toBe(false);
    expect(canRestartHost(snapshot({restart:{state:"unknown",requestId:null,failureCode:null}}),true)).toBe(false);
    for(const state of ["requested","draining","restarting"]){
      const data=snapshot({restart:{state,requestId:"r1",failureCode:null}});
      expect(canRestartHost(data,true)).toBe(false);
      expect(restartPhase(data,true)).toBe(state);
      expect(restartPhase(data,false)).toBe("reconnecting");
    }
  });
  it("requests graceful restart for the captured host and retains its acknowledgement",async()=>{
    const {host,cache,requestRestart}=fixture();
    await requestHostRestart(cache,host,snapshot().startedAt);
    expect(requestRestart).toHaveBeenCalledExactlyOnceWith(false);
    expect(cache.getQueryData<HostManagement>(hostManagementKey(host))?.restart).toEqual({state:"requested",requestId:"r1",failureCode:null});
    expect(cache.getQueryData<SystemActivityResponse>(["system-activity","air","phone"])?.restartRequestId).toBe("r1");
    expect(cache.getQueryData(["host-management","mini","phone",1])).toBeUndefined();
  });
  it("refuses a stale process or active maintenance rather than sending another request",async()=>{
    const a=fixture(snapshot({startedAt:"later"}));
    await expect(requestHostRestart(a.cache,a.host,snapshot().startedAt)).rejects.toThrow("Host state changed");
    expect(a.requestRestart).not.toHaveBeenCalled();
    const b=fixture(snapshot({maintenanceBusy:true}));
    await expect(requestHostRestart(b.cache,b.host,snapshot().startedAt)).rejects.toThrow("Host state changed");
    expect(b.requestRestart).not.toHaveBeenCalled();
  });
  it("does not overwrite a newer process or an already observed acknowledgement",async()=>{
    const {host,cache,requestRestart}=fixture();
    const newer=snapshot({startedAt:"later"});
    requestRestart.mockImplementationOnce(async()=>{cache.setQueryData(hostManagementKey(host),newer);return {status:"accepted",requestId:"r1"};});
    await requestHostRestart(cache,host,snapshot().startedAt);
    expect(cache.getQueryData(hostManagementKey(host))).toEqual(newer);
    const b=fixture();
    const draining=snapshot({maintenanceBusy:true,restart:{state:"draining",requestId:"r1",failureCode:null}});
    b.requestRestart.mockImplementationOnce(async()=>{b.cache.setQueryData(hostManagementKey(b.host),draining);return {status:"accepted",requestId:"r1"};});
    await requestHostRestart(b.cache,b.host,snapshot().startedAt);
    expect(b.cache.getQueryData(hostManagementKey(b.host))).toEqual(draining);
  });
  it("does not claim acceptance if the request response is lost",async()=>{
    const {host,cache,requestRestart}=fixture();
    requestRestart.mockRejectedValueOnce(new Error("disconnected"));
    await expect(requestHostRestart(cache,host,snapshot().startedAt)).rejects.toThrow("disconnected");
    expect(cache.getQueryData<HostManagement>(hostManagementKey(host))?.restart.state).toBe("idle");
  });
});
