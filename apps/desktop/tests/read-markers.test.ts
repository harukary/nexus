import {describe,expect,it} from "vitest";
import type {NavigationConversation} from "@nexus/client/types";
import {advanceReadMarkers,isUnread,readKey,visibleReplyReads} from "../src/renderer/readMarkers";

const air={serverId:"air",deviceId:"one",name:"Air"};
const mini={serverId:"mini",deviceId:"two",name:"Mini"};
const row=(conversationId:string,latestSeq:number,details:Partial<NavigationConversation>={}):NavigationConversation=>({
  conversationId,latestSeq,activityBucket:"unread",title:null,project:null,createdAt:"2026-12-16",archivedAt:null,...details
});
const sources=[
  {host:air,confirmed:true,conversations:[row("shared",12),row("seen",13),row("run",9,{activityBucket:"running"}),
    row("approval",4,{activityBucket:"needs_attention",pendingApprovalCount:1}),row("archive",2,{archivedAt:"yesterday"}),row("system:ops",9)]},
  {host:mini,confirmed:true,conversations:[row("shared",8)]}
];

describe("Desktop explicit reply reads",()=>{
  it("limits a filtered view to its host/device and skips already-read or non-reply activity",()=>{
    const reads={[readKey(air,"seen")]:13};
    const batch=visibleReplyReads(sources.slice(0,1),reads);
    expect(batch).toEqual({count:1,names:["Air"],updates:{[readKey(air,"shared")]:12}});
    const after=advanceReadMarkers(reads,batch.updates);
    expect(isUnread(air,row("shared",12),after)).toBe(false);
    expect(isUnread(mini,row("shared",8),after)).toBe(true);
    expect(isUnread({...air,deviceId:"replacement"},row("shared",12),after)).toBe(true);
    expect(after[readKey(air,"seen")]).toBe(13);
  });
  it("never sweeps retained offline replies, even in an all-hosts list",()=>{
    const batch=visibleReplyReads([sources[0]!,{...sources[1]!,confirmed:false}],{});
    expect(batch.names).toEqual(["Air"]);
    expect(batch.count).toBe(2);
    expect(batch.updates[readKey(mini,"shared")]).toBeUndefined();
    expect(visibleReplyReads(sources.map(s=>({...s,confirmed:false})),{}).count).toBe(0);
  });
  it("freezes both host boundaries and never moves a newer marker backward",()=>{
    const reads={[readKey(air,"seen")]:18};
    const batch=visibleReplyReads(sources,reads);
    expect(batch.names).toEqual(["Air","Mini"]);
    expect(batch.count).toBe(2);
    const current={...reads,[readKey(mini,"shared")]:15};
    const after=advanceReadMarkers(current,batch.updates);
    expect(after[readKey(mini,"shared")]).toBe(15);
    expect(isUnread(air,row("shared",13),after)).toBe(true);
    expect(isUnread(air,row("new",1),after)).toBe(true);
    expect(advanceReadMarkers(after,batch.updates)).toBe(after);
    expect(advanceReadMarkers(after,{bad:Infinity,invalid:1.5,zero:0})).toBe(after);
  });
});
