import {describe,expect,it} from "vitest";
import type {BackendUsageSummary} from "@nexus/client/types";
import {aggregateUsageRows,usageEntryForDisplay,usageRowForDisplay} from "../src/utils/usageGroups";
import {usageEntryFromQuery,usageQueryKey} from "../src/utils/usageQueries";

const at="2026-12-16T07:00:00Z",now=Date.parse(at);
const sample:BackendUsageSummary={backend:"codex",accountScopeId:"verified-fixture",available:true,fetchedAt:at,error:null,
  windows:[{label:"5h",usedPercent:20,resetsAt:"2026-12-16T10:00:00Z",resetsText:"10:00"}]};
const ok={data:{backends:[sample]},isError:false,error:null,fetchStatus:"idle"};
const failure=(kind:string)=>({...ok,isError:true,error:Object.assign(new Error("Fixture"),{kind})});
const display=(q:Parameters<typeof usageEntryFromQuery>[1],then=now,connected=true)=>usageEntryForDisplay(usageEntryFromQuery("codex",q,connected),then);
const row=(q:Parameters<typeof usageEntryFromQuery>[1],then=now)=>{
  const entry=usageEntryFromQuery("codex",q,true);
  return usageRowForDisplay(aggregateUsageRows([{hostId:"host",hostName:"Host",entries:entry?[entry]:[],stale:false}])[0]!,then);
};
describe("Mobile quota observation",()=>{
  it("reads only the requested provider and never borrows another provider's value",()=>{
    expect(usageEntryFromQuery("claude",ok,true)).toBeUndefined();
    expect(display(ok)?.windows[0]?.usedPercent).toBe(20);
    expect(display(ok,now,false)).toBeUndefined();
    expect(display(undefined)).toBeUndefined();
  });

  it.each(["unauthenticated","forbidden","not_found","tls"])("drops previous observations for a definitive %s read failure",kind=>{
    expect(display(failure(kind))).toMatchObject({available:false,windows:[],fetchedAt:null});
    expect(row(failure(kind))).toMatchObject({available:false,unavailable:true,accountScoped:false,group:{fiveHour:null}});
  });

  it("shows only bounded, account-scoped fallback in both presentations",()=>{
    expect(display(failure("network"),now+899999)?.windows[0]?.usedPercent).toBe(20);
    expect(row(failure("network"),now+899999).group.fiveHour?.usedPercent).toBe(20);
    const oldSettings=display(failure("network"),now+900000);
    const oldProvider=row(failure("network"),now+900000);
    expect(oldSettings).toMatchObject({available:false,windows:[{usedPercent:null,resetsAt:null}]});
    expect(oldProvider).toMatchObject({available:false,group:{fiveHour:{usedPercent:null,resetsAt:null}}});
    const data={backends:[{...sample,accountScopeId:undefined}]};
    expect(display({...failure("network"),data})?.windows[0]?.usedPercent).toBeNull();
    expect(row({...failure("network"),data}).group.fiveHour?.usedPercent).toBeNull();
  });

  it("treats paused reads and server-reported fallback as stale, not as live",()=>{
    const paused={...ok,fetchStatus:"paused"};
    expect(display(paused)).toMatchObject({available:true,error:"usage_refresh_failed"});
    expect(row(paused,now+900000)).toMatchObject({available:false,stale:true});
    const fallback={...ok,data:{backends:[{...sample,error:"codex_usage_unavailable"}]}};
    expect(display(fallback,now+900000)?.available).toBe(false);
  });

  it("distinguishes a confirmed no-window provider from missing or changed account data",()=>{
    const openCode:BackendUsageSummary={...sample,backend:"opencode",windows:[]};
    const noWindows=usageEntryFromQuery("opencode",{...ok,data:{backends:[openCode]}},true);
    expect(usageEntryForDisplay(noWindows,now)).toMatchObject({available:true,windows:[],error:null});
    const changed={...ok,data:{backends:[{...sample,available:false,windows:[],error:"codex_usage_account_changed"}]}};
    expect(display(changed)).toMatchObject({available:false,windows:[]});
  });

  it("uses separate query identities across device and pairing generations",()=>{
    const host={profile:{serverId:"host",deviceId:"device",origin:"https://example.test",displayName:"Host"},epoch:2,client:null};
    expect(new Set([
      usageQueryKey(host,"codex"),
      usageQueryKey({...host,epoch:3},"codex"),
      usageQueryKey({...host,profile:{...host.profile,deviceId:"other"}},"codex"),
      usageQueryKey(host,"opencode")
    ].map(key=>JSON.stringify(key))).size).toBe(4);
  });
});
