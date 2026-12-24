import { describe, expect, it } from "vitest";
import type { NavigationConversation } from "@nexus/client/types";
import { classifyThreadActivity, replyReadSnapshot, threadAttentionReason } from "@nexus/client/threadActivity";
import { activityCount, activityQuery, activityTarget, threadSections, threadSectionsForDisplay } from "../src/utils/threadActivity";
import { conversationRouteParams } from "../src/utils/conversationNavigation";
import type { HostConnection } from "../src/state/authStore";

const row = (conversationId: string, fields: Partial<NavigationConversation> = {}): NavigationConversation => ({
  conversationId, title: null, project: null, createdAt: "2026-12-12", archivedAt: null,
  latestSeq: 8, activityBucket: "unread", ...fields
});
const approval = row("a",{activityBucket:"needs_attention",pendingApprovalCount:1,pendingQuestionCount:1});
const question = row("q",{activityBucket:"needs_attention",pendingQuestionCount:1});
const failure = row("f",{activityBucket:"needs_attention",hasFailedTurn:true});
const running = row("r",{activityBucket:"running"});
const page = (...conversations: NavigationConversation[]) => ({isSuccess:true,data:{conversations,nextCursor:null}});

describe("Thread activity",()=>{
  it("uses the host's exclusive bucket and only applies local read state to replies",()=>{
    expect(classifyThreadActivity(approval,true)).toBe("attention");
    expect(classifyThreadActivity(running,true)).toBe("running");
    expect(classifyThreadActivity(row("read"),false)).toBeNull();
    expect(classifyThreadActivity(row("idle",{activityBucket:null}),true)).toBeNull();
    expect([approval,question,failure,running].map(threadAttentionReason)).toEqual(["approval","question","failed",null]);
  });
  it("keeps attention, new replies and running distinct, excluding archived and system rows",()=>{
    const fresh=row("new");
    const result=threadSections("air",true,page(running,approval,row("seen"),fresh,question,row("system:ops"),failure,row("old",{archivedAt:"2026-12-11"})),
      (host,id)=>host==="air"&&id==="seen"?8:7);
    expect(result).toEqual({attention:[approval,question,failure],unread:[fresh],running:[running]});
  });
  it("freezes a unique read boundary for just the displayed reply threads",()=>{
    const fresh=row("new");
    const snapshot=replyReadSnapshot([fresh, row("new",{latestSeq:4}), row("other"),
      approval, question, failure, running, row("system:ops"), row("archive",{archivedAt:"yesterday"}),
      row("none",{latestSeq:undefined}), row("bad",{latestSeq:Infinity}), row("fraction",{latestSeq:1.1})]);
    expect([...snapshot]).toEqual([["new",8],["other",8]]);
    fresh.latestSeq=9;
    const next=threadSections("air",true,page(fresh,row("other"),approval,running,row("arrived")),
      (_host,id)=>snapshot.get(id)??0);
    expect(next?.unread.map(r=>r.conversationId)).toEqual(["new","arrived"]);
    expect(next?.attention).toEqual([approval]);
    expect(next?.running).toEqual([running]);
  });
  it("distinguishes unpaired, pending and stale queries from confirmed zero",()=>{
    expect(threadSections("air",false,page(),()=>0)).toBeNull();
    expect(threadSections("air",true,{isSuccess:false},()=>0)).toBeNull();
    expect(threadSections("air",true,{...page(approval),isSuccess:false},()=>0)).toBeNull();
    expect(threadSections("air",true,{...page(),fetchStatus:"paused"},()=>0)).toBeNull();
    expect(activityCount(0,true)).toBe("—");
    expect(activityCount(0,false)).toBe("0");
    expect(activityCount(2,true)).toBe("2+");
    expect(threadSections("air",true,page(),()=>0)).toEqual({attention:[],unread:[],running:[]});
  });
  it("retains same-host rows for display without claiming a confirmed count",()=>{
    const stale={...page(approval),isSuccess:false};
    expect(threadSections("air",true,stale,()=>0)).toBeNull();
    expect(threadSectionsForDisplay("air",true,stale,()=>0)?.attention).toEqual([approval]);
    expect(threadSectionsForDisplay("air",false,stale,()=>0)).toBeNull();
    expect(threadSectionsForDisplay("air",true,{},()=>0)).toBeNull();
    expect(threadSectionsForDisplay("air",true,{...stale,error:Object.assign(new Error("denied"),{kind:"forbidden"})},()=>0)).toBeNull();
    expect(threadSectionsForDisplay("air",true,{...stale,error:Object.assign(new Error("offline"),{kind:"network"})},()=>0)?.attention).toEqual([approval]);
  });
  it("binds read state, routes and cache to the correct host; durable anchors win over activity hints",()=>{
    const read=(host:string)=>host==="air"?8:0;
    expect(threadSections("air",true,page(row("same")),read)?.unread).toHaveLength(0);
    expect(threadSections("mini",true,page(row("same")),read)?.unread).toHaveLength(1);
    expect(conversationRouteParams(activityTarget("mini",question))).toEqual({serverId:"mini",id:"q",focus:"interaction"});
    expect(conversationRouteParams(activityTarget("air",failure))).toEqual({serverId:"air",id:"f",focus:"latest"});
    expect(conversationRouteParams({...activityTarget("mini",approval),anchorMessageId:32})).toEqual({serverId:"mini",id:"a",anchor:"32"});
    const host={profile:{serverId:"mini",deviceId:"device-B"},client:null} as HostConnection;
    expect(activityQuery(host,true)).toMatchObject({enabled:false,queryKey:["conversations","mini","device-B","activity-index"]});
  });
});
