import { describe, expect, it } from "vitest";
import { compareNewest, mergeProjectOrder, moveProject, resourceKey, reorderDestination, sortBySavedOrder } from "@nexus/client/projectOrder";
import { aggregateUsageRows, groupUsageWindows, groupUsageRowsByProvider, usageRowForDisplay } from "../src/utils/usageGroups";
import type { BackendUsageSummary, UsageWindow } from "@nexus/client/types";
import { resolveHostIndex } from "../src/utils/hostSelection";

describe("shared host selection",()=>{
  const air={profile:{serverId:"a"},client:{}},mini={profile:{serverId:"b"},client:null};
  it("defaults to the first host, retains the chosen identity even while disconnected, and falls back if removed",()=>{
    expect(resolveHostIndex([air,mini],null)).toBe(0);
    expect(resolveHostIndex([air,mini],"b")).toBe(1);
    expect(resolveHostIndex([mini,air],"b")).toBe(0);
    expect(resolveHostIndex([air],"b")).toBe(0);
    expect(resolveHostIndex([],"b")).toBe(-1);
  });
});

describe("stable multi-host project ordering",()=>{
  it("keeps identical project IDs on distinct hosts independent",()=>{
    const a=resourceKey("air","project-1"),b=resourceKey("mini","project-1");
    expect(a).not.toBe(b);
    expect(mergeProjectOrder([b,a],[a,b])).toEqual([b,a]);
    const c=resourceKey("air","project-2");
    expect(mergeProjectOrder([b,a],[c,a])).toEqual([b,a,c]);
    expect(moveProject([b,a,c],c,b)).toEqual([c,b,a]);
  });
  it("maps drag distance to a bounded destination in either direction",()=>{
    expect(reorderDestination(2,25,48,8)).toBe(3);
    expect(reorderDestination(2,-25,48,8)).toBe(1);
    expect(reorderDestination(2,1000,48,8)).toBe(7);
    expect(reorderDestination(2,-1000,48,8)).toBe(0);
    expect(reorderDestination(2,10,48,8)).toBe(2);
  });
  it("never lets new activity or pinning reorder conversations",()=>{
    const a={createdAt:"2026-12-01",conversationId:"a",updatedAt:"2026-12-03",pinned:true};
    const b={createdAt:"2026-12-02",conversationId:"b",updatedAt:"2026-12-02",pinned:false};
    expect([a,b].sort(compareNewest)).toEqual([b,a]);
  });
  it("keeps new Threads above a saved order and later-loaded older ones below",()=>{
    expect(sortBySavedOrder(["new","c","b","old"],["b","c"],id=>id)).toEqual(["new","b","c","old"]);
    expect(sortBySavedOrder(["b","a"],["gone"],id=>id)).toEqual(["b","a"]);
  });
});
const quota=(label:string,usedPercent:number|null):UsageWindow=>({label,usedPercent,resetsAt:null});
describe("multi-host quota aggregation",()=>{
  const make=(accountScopeId:string|undefined,percent:number,fetchedAt:string):BackendUsageSummary=>({backend:"codex",available:true,windows:[quota("5h",percent),quota("7d",30)],fetchedAt,error:null,...(accountScopeId?{accountScopeId}:{})});
  const host=(hostId:string,entry:BackendUsageSummary,stale=false)=>({hostId,hostName:hostId,entries:[entry],stale});
  it("deduplicates a proven same scope using the newest live sample, never sums percentages",()=>{
    const old=make("same",20,"2026-12-03T00:00:00Z"),fresh=make("same",35,"2026-12-03T01:00:00Z");
    const rows=aggregateUsageRows([host("air",old),host("mini",fresh)]).filter(r=>r.backend==="codex");
    expect(rows).toHaveLength(1);
    expect(rows[0].group.fiveHour?.usedPercent).toBe(35);
    expect(rows[0].hostNames).toEqual(["air","mini"]);
    const stale=aggregateUsageRows([host("air",old),host("mini",fresh,true)]).find(r=>r.backend==="codex");
    expect(stale?.group.fiveHour?.usedPercent).toBe(20);
  });
  it("preserves the layout but masks expired or unscoped cached quota values",()=>{
    const at="2026-12-03T00:00:00Z", now=Date.parse(at);
    const scoped=aggregateUsageRows([host("air",make("account",20,at),true)]).find(r=>r.backend==="codex")!;
    expect(usageRowForDisplay(scoped,now+60_000).group.fiveHour?.usedPercent).toBe(20);
    const expired=usageRowForDisplay(scoped,now+15*60_000);
    expect(expired.available).toBe(false);
    expect(expired.group.fiveHour?.usedPercent).toBeNull();
    expect(expired.group.fiveHour?.label).toBe("5h");
    const unscoped=aggregateUsageRows([host("air",make(undefined,20,at),true)]).find(r=>r.backend==="codex")!;
    expect(usageRowForDisplay(unscoped,now+60_000).group.weekly?.usedPercent).toBeNull();
  });
  it("keeps unknown and different accounts separate even if usage is identical",()=>{
    const rows=aggregateUsageRows([host("air",make(undefined,20,"2026-12-03")),host("mini",make(undefined,20,"2026-12-03")),host("third",make("different",20,"2026-12-03"))]).filter(r=>r.backend==="codex");
    expect(rows).toHaveLength(3);
  });
});

describe("provider usage periods",()=>{
  it("recognizes actual Codex and Claude window labels",()=>{
    expect(groupUsageWindows("codex",[quota("5h",0),quota("7d",33)])).toEqual([{name:"",fiveHour:quota("5h",0),weekly:quota("7d",33),other:[]}]);
    expect(groupUsageWindows("claude",[quota("session",15),quota("week",44)])).toEqual([{name:"",fiveHour:quota("session",15),weekly:quota("week",44),other:[]}]);
  });
  it("preserves Antigravity quota groups separately",()=>{
    const groups=groupUsageWindows("antigravity",[quota("Gemini Models 5h",20),quota("Gemini Models weekly",30),quota("Claude/GPT 7d",44)]);
    expect(groups).toEqual([{name:"Gemini Models",fiveHour:quota("Gemini Models 5h",20),weekly:quota("Gemini Models weekly",30),other:[]},{name:"Claude/GPT",fiveHour:null,weekly:quota("Claude/GPT 7d",44),other:[]}]);
  });
  it("presents each backend once without merging Antigravity model groups or host scopes", () => {
    const entry: BackendUsageSummary = {
      backend: "antigravity", available: true, fetchedAt: "2026-12-03T00:00:00Z", error: null,
      windows: [quota("Gemini Models 5h", 20), quota("Gemini Models weekly", 73), quota("Claude/GPT 7d", 51)],
    };
    const rows = aggregateUsageRows([
      { hostId: "air", hostName: "Air", entries: [entry], stale: false },
      { hostId: "mini", hostName: "Mini", entries: [entry], stale: true },
    ]);
    const providers = groupUsageRowsByProvider(rows);
    expect(providers.map(p => p.backend)).toEqual(["codex", "claude", "antigravity", "opencode"]);
    const antigravity = providers.find(p => p.backend === "antigravity")!;
    expect(antigravity.rows).toEqual(rows.filter(r => r.backend === "antigravity"));
    expect(antigravity.rows.map(r => [r.group.name, r.hostNames, r.stale, r.group.weekly?.usedPercent])).toEqual([
      ["Gemini Models", ["Air"], false, 73],
      ["Claude/GPT", ["Air"], false, 51],
      ["Gemini Models", ["Mini"], true, 73],
      ["Claude/GPT", ["Mini"], true, 51],
    ]);
    expect(groupUsageRowsByProvider([])).toEqual([]);
  });
  it("groups explicit native IDs independently of display labels",()=>{
    const a={...quota("5h",25),quotaGroupId:"a",quotaGroupLabel:"Shared",durationMinutes:300};
    const b={...quota("5h",80),quotaGroupId:"b",quotaGroupLabel:"Shared",durationMinutes:300};
    const week={...quota("other label",40),quotaGroupId:"b",quotaGroupLabel:"Shared",durationMinutes:10080};
    expect(groupUsageWindows("codex",[a,b,week])).toEqual([
      {id:"a",name:"Shared",fiveHour:a,weekly:null,other:[]},
      {id:"b",name:"Shared",fiveHour:b,weekly:week,other:[]},
    ]);
  });
  it("never invents a missing percentage or recasts another period as weekly",()=>{
    expect(groupUsageWindows("opencode",[])).toEqual([{name:"",fiveHour:null,weekly:null,other:[]}]);
    expect(groupUsageWindows("codex",[quota("30d",90)])).toEqual([{name:"",fiveHour:null,weekly:null,other:[quota("30d",90)]}]);
  });
});
