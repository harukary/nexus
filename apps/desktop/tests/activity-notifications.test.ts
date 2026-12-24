import { describe, it, expect } from "vitest";
import type { NavigationConversation } from "@nexus/client/types";
import { activityTransitions } from "../src/main/activity-notifications";

function row(id:string,status:"running"|"completed"|"failed",seq:number,questions=0,approvals=0):NavigationConversation{
  return {conversationId:id,title:"private title",createdAt:"2026-01-01",project:null,archivedAt:null,activeTurn:{status},latestSeq:seq,pendingApprovalCount:approvals,pendingQuestionCount:questions};
}
describe("Desktop activity notifications",()=>{
  it("baselines existing history and notifies only observed completions or new attention",()=>{
    const initial=activityTransitions(undefined,[row("old","completed",7),row("a","running",1),row("b","running",3,1)]);
    expect(initial.notices).toEqual([]);
    const changed=activityTransitions(initial.next,[row("old","completed",7),row("a","completed",2),row("b","running",4,2),row("c","failed",1)]);
    expect(changed.notices).toEqual([{threadId:"a",kind:"completed"},{threadId:"b",kind:"attention"},{threadId:"c",kind:"attention"}]);
    expect(activityTransitions(changed.next,[row("a","completed",2),row("b","running",4,2),row("c","failed",1)]).notices).toEqual([]);
    expect(activityTransitions(undefined,[row("a","completed",2),row("b","running",4,2)]).notices).toEqual([]);
    const stale=activityTransitions(changed.next,[row("a","running",1)]);
    expect(activityTransitions(stale.next,[row("a","completed",2)]).notices).toEqual([]);
    expect(activityTransitions(undefined,[row("system:review:x","running",1)]).next.rows.size).toBe(0);
  });
  it("uses durable terminal events to catch fast completions without replaying historic or duplicate activity",()=>{
    const terminal=(id:string,status:"completed"|"failed",seq:number,terminalTurnSeq:number)=>({...row(id,status,seq),terminalTurnSeq});
    const initial=activityTransitions(undefined,[terminal("existing","completed",8,7)],10);
    expect(initial.notices).toEqual([]);
    const changed=activityTransitions(initial.next,[
      terminal("existing","completed",13,12),
      terminal("new","completed",15,14),
      terminal("restored","completed",16,5),
      terminal("failure","failed",17,17),
    ],17);
    expect(changed.notices).toEqual([{threadId:"existing",kind:"completed"},{threadId:"new",kind:"completed"},{threadId:"failure",kind:"attention"}]);
    expect(activityTransitions(changed.next,[terminal("existing","completed",18,12),terminal("failure","failed",17,17)],18).notices).toEqual([]);
    // A row can include a terminal event that arrived after the server sampled
    // its cursor. Do not advance past the event or notify twice.
    const ahead=activityTransitions(changed.next,[terminal("new","completed",20,20)],19);
    expect(ahead.notices).toEqual([]);
    expect(activityTransitions(ahead.next,[terminal("new","completed",20,20)],20).notices).toEqual([{threadId:"new",kind:"completed"}]);
    expect(activityTransitions(changed.next,[terminal("new","completed",2,2)],2).notices).toEqual([]);
  });
});
