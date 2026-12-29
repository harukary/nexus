import {QueryClient} from "@tanstack/react-query";
import {describe,expect,it,vi} from "vitest";
import {NexusApiClient} from "@nexus/client/client";
import {isScheduledRunDetail} from "@nexus/client/scheduledRuns";
import type {ScheduledRunSummary} from "@nexus/client/types";
import {readLiveActivity} from "../src/utils/liveActivity";

function host(capabilities:Record<string,boolean>){
  const urls:string[]=[];
  const client=new NexusApiClient({origin:"https://host.test",token:"fixture",fetchImpl:vi.fn(async(url:string)=>{
    urls.push(url.replace("https://host.test",""));
    return Response.json(url.endsWith("/api/client/info")?{capabilities}:{jobs:[],tasks:[],history:[]});
  }) as unknown as typeof fetch});
  return {client,urls};
}

describe("live activity view",()=>{
  it("requests compact only from a Host that advertises it, reading the capability once",async()=>{
    for(const [capabilities,suffix] of [[{activityCompact:true},"&view=compact"],[{},""]] as const){
      const h=host(capabilities),cache=new QueryClient();
      try{
        await readLiveActivity(cache,h.client,"server","device");
        await readLiveActivity(cache,h.client,"server","device");
        const live="/api/system/activity?mode=live"+suffix;
        expect(h.urls).toEqual(["/api/client/info",live,live]);
      }finally{cache.clear();}
    }
  });

  it("does not reuse the capability of another Host",async()=>{
    const cache=new QueryClient(),current=host({activityCompact:true}),older=host({});
    try{
      await readLiveActivity(cache,current.client,"current","device");
      await readLiveActivity(cache,older.client,"older","device");
      expect(older.urls).toEqual(["/api/client/info","/api/system/activity?mode=live"]);
    }finally{cache.clear();}
  });

  it("tells a compact run entry from a full one",()=>{
    const compact={id:"run",kind:"scheduled"} as ScheduledRunSummary;
    expect(isScheduledRunDetail(compact)).toBe(false);
    expect(isScheduledRunDetail({...compact,definitionAvailable:false} as ScheduledRunSummary)).toBe(true);
  });
});
