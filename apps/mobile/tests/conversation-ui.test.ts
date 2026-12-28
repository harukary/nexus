import { describe, expect, it } from "vitest";
import { conversationDisplayName } from "../src/utils/conversationName";
import { retainFollowAfterHistory,bottomTimelineOffset, isNearBottom,historyPrefetchDirection,historyRequestLimit,extendVisibleHistory,historyDirections,historyCursor,historyFailed,historyAttemptKey,isLatestViewport,isLatestNavigationReached,resolveTimelineScrollMode,resolveMaintainVisibleContentPosition,shouldClampScrollOffset,resolveFollowScrollOffset,parseCloudReadBoundaryMs,isContentGrowthUnderFollow } from "../src/utils/timelineScroll";
import { contextPercent, formatContextPercent } from "../src/utils/contextUsage";
import type { AiSettingsState, ConversationExecutionContext } from "@nexus/client/types";
import type { ConversationMessage, ConversationSnapshot, ConversationTurn } from "@nexus/client/types";
import {
  applyConversationSync,
  mergeMessages,
  mergeTurns,
  RECENT_MESSAGE_CACHE_LIMIT
} from "@nexus/client/conversationSync";
import {buildTimeline,containsMessage,entryKey,extendTimelineWindow,timelineRefreshCursor,isLiveReply,shareTimelinePage,followAfterScroll} from "@nexus/client/timeline";
import {automatedInputLabel} from "@nexus/client/automatedInput";
import type {TimelineBlock,TimelinePage,TimelinePart} from "@nexus/client/types";

describe("conversationDisplayName", () => {
  it("uses the name the user gave", () => {
    expect(conversationDisplayName({ title: " Release prep ", conversationId: "conv_1" }, "Untitled")).toBe("Release prep");
  });

  it("keeps untitled conversations with a shared ID prefix distinguishable", () => {
    const a = conversationDisplayName({ title: null, conversationId: "1301396537766580111" }, "Untitled");
    const b = conversationDisplayName({ title: "  ", conversationId: "1301396537766580222" }, "Untitled");
    expect(a).toBe("Untitled · 580111");
    expect(b).toBe("Untitled · 580222");
  });
});

describe("composer context usage", () => {
  const settings: AiSettingsState["effective"] = { backend: "codex", model: "model-a", reasoningEffort: "high" };
  const sample: ConversationExecutionContext = { backend: "codex", model: "model-a", reasoningEffort: "high", usedTokens: 43_900, windowTokens: 100_000 };

  it("shows the measured current context, including a real zero", () => {
    expect(formatContextPercent(contextPercent(settings, sample))).toBe("43.9%");
    expect(formatContextPercent(contextPercent(settings, { ...sample, usedTokens: 0 }))).toBe("0.0%");
    expect(formatContextPercent(contextPercent(settings, { ...sample, usedTokens: 1 }))).toBe("<0.1%");
  });

  it("never fabricates a percentage for absent, invalid, or mismatched context", () => {
    for (const value of [null, { ...sample, backend: "claude" as const }, { ...sample, model: "model-b" },
      { ...sample, usedTokens: null }, { ...sample, windowTokens: 0 }, { ...sample, usedTokens: 101_000 }]) {
      expect(formatContextPercent(contextPercent(settings, value))).toBe("—");
    }
    expect(contextPercent(null, sample)).toBeNull();
  });
});

describe("timeline scroll position", () => {
  const metrics = { contentHeight: 3000, viewportHeight: 800 };

  it("calculates the bottom offset for explicit latest-content navigation", () => {
    expect(bottomTimelineOffset(metrics)).toBe(2200);
    expect(bottomTimelineOffset({ contentHeight: 300, viewportHeight: 800 })).toBe(0);
  });

  it("prefetches in the direction of movement before reaching an edge",()=>{
    expect(historyPrefetchDirection(metrics,900,1000)).toBe("older");
    expect(historyPrefetchDirection(metrics,1500,1400)).toBe("newer");
    expect(historyPrefetchDirection({contentHeight:10000,viewportHeight:800},4000,4100)).toBeNull();
    expect(historyPrefetchDirection(metrics,900,900)).toBeNull();
    expect(historyPrefetchDirection({contentHeight:0,viewportHeight:0},0,1)).toBeNull();
  });
  it("fills an undersized viewport even when native scrolling cannot move",()=>{
    expect(historyDirections({contentHeight:250,viewportHeight:800},0,null,[])).toEqual(["older","newer"]);
    expect(historyDirections({contentHeight:0,viewportHeight:800},0,null,[])).toEqual([]);
  });
  it("re-evaluates the approached edge after a completed fetch or layout change",()=>{
    expect(historyDirections(metrics,0,"older",[])).toEqual(["older"]);
    expect(historyDirections({contentHeight:6000,viewportHeight:800},3100,"older",[])).toEqual([]);
    expect(historyDirections(metrics,2000,"newer",[])).toEqual(["newer"]);
    expect(historyDirections(metrics,900,null,["older","newer"])).toEqual(["older","newer"]);
  });
  it("keys deferred attempts by the current cursor, safe limit and visible IDs",()=>{
    const a=historyAttemptKey("older",42,5,[44,43]);
    expect(a).toBe(historyAttemptKey("older",42,5,[43,44]));
    expect(a).not.toBe(historyAttemptKey("older",42,3,[43,44]));
    expect(a).not.toBe(historyAttemptKey("older",42,5,[45,44]));
    expect(a).not.toBe(historyAttemptKey("older",41,5,[43,44]));
  });
  it("preserves latest follow on history merge only while the reader is following",()=>{
    const latest={hasMoreNewer:false} as TimelinePage,older={hasMoreNewer:true} as TimelinePage;
    expect(retainFollowAfterHistory(true,true,latest)).toBe(true);
    expect(retainFollowAfterHistory(false,true,latest)).toBe(false);
    expect(retainFollowAfterHistory(true,false,latest)).toBe(false);
    expect(retainFollowAfterHistory(true,true,older)).toBe(false);
  });
  it("does not treat the top of a long conversation as the bottom", () => {
    expect(isNearBottom(metrics, 0)).toBe(false);
    expect(isNearBottom(metrics, 2150)).toBe(true);
  });
  it("classifies scroll ownership modes deterministically", () => {
    expect(resolveTimelineScrollMode({ hasScrollTarget: true, latestJumping: true, anchorWindow: false, followEnabled: true, atBottom: true })).toBe("jumping_anchor");
    expect(resolveTimelineScrollMode({ hasScrollTarget: false, latestJumping: true, anchorWindow: false, followEnabled: true, atBottom: true })).toBe("jumping_latest");
    expect(resolveTimelineScrollMode({ hasScrollTarget: false, latestJumping: false, anchorWindow: false, followEnabled: true, atBottom: true })).toBe("following_live");
    expect(resolveTimelineScrollMode({ hasScrollTarget: false, latestJumping: false, anchorWindow: true, followEnabled: true, atBottom: true })).toBe("reading_history");
    expect(resolveTimelineScrollMode({ hasScrollTarget: false, latestJumping: false, anchorWindow: false, followEnabled: false, atBottom: true })).toBe("reading_history");
    expect(resolveTimelineScrollMode({ hasScrollTarget: false, latestJumping: false, anchorWindow: false, followEnabled: true, atBottom: false })).toBe("reading_history");
  });
  it("disables maintainVisibleContentPosition during live follow, jumps, and Android keyboard transitions", () => {
    expect(resolveMaintainVisibleContentPosition({ platform: "android", mode: "following_live", timelineLength: 10, hasMoreOlder: true, keyboardVisible: false })).toBeUndefined();
    expect(resolveMaintainVisibleContentPosition({ platform: "android", mode: "jumping_anchor", timelineLength: 10, hasMoreOlder: true, keyboardVisible: false })).toBeUndefined();
    expect(resolveMaintainVisibleContentPosition({ platform: "android", mode: "jumping_latest", timelineLength: 10, hasMoreOlder: true, keyboardVisible: false })).toBeUndefined();
    expect(resolveMaintainVisibleContentPosition({ platform: "android", mode: "reading_history", timelineLength: 10, hasMoreOlder: true, keyboardVisible: true })).toBeUndefined();
    expect(resolveMaintainVisibleContentPosition({ platform: "android", mode: "reading_history", timelineLength: 10, hasMoreOlder: false, keyboardVisible: false })).toBeUndefined();
    expect(resolveMaintainVisibleContentPosition({ platform: "android", mode: "reading_history", timelineLength: 0, hasMoreOlder: true, keyboardVisible: false })).toBeUndefined();
    expect(resolveMaintainVisibleContentPosition({ platform: "android", mode: "reading_history", timelineLength: 10, hasMoreOlder: true, keyboardVisible: false })).toEqual({ minIndexForVisible: 0 });
    expect(resolveMaintainVisibleContentPosition({ platform: "ios", mode: "reading_history", timelineLength: 1, hasMoreOlder: false, keyboardVisible: true })).toEqual({ minIndexForVisible: 0 });
    expect(resolveMaintainVisibleContentPosition({ platform: "ios", mode: "following_live", timelineLength: 10, hasMoreOlder: true, keyboardVisible: false })).toBeUndefined();
  });
  it("clamps out-of-bounds scroll offsets after viewport growth and follows live output without racing user drags", () => {
    expect(shouldClampScrollOffset({ contentHeight: 1200, viewportHeight: 800 }, 650)).toBe(400);
    expect(shouldClampScrollOffset({ contentHeight: 1200, viewportHeight: 800 }, -20)).toBe(0);
    expect(shouldClampScrollOffset({ contentHeight: 1200, viewportHeight: 800 }, 400)).toBeNull();
    expect(shouldClampScrollOffset({ contentHeight: 0, viewportHeight: 800 }, 200)).toBeNull();
    // Following at bottom scrolls to the new end.
    expect(resolveFollowScrollOffset({ metrics: { contentHeight: 1500, viewportHeight: 700 }, currentY: 500, hasMoreNewer: false, followEnabled: true, atBottom: true, userScrolling: false, blocked: false })).toBe(800);
    // Blocked or actively dragging suppresses programmatic scroll.
    expect(resolveFollowScrollOffset({ metrics: { contentHeight: 1500, viewportHeight: 700 }, currentY: 500, hasMoreNewer: false, followEnabled: true, atBottom: true, userScrolling: true, blocked: false })).toBeNull();
    expect(resolveFollowScrollOffset({ metrics: { contentHeight: 1500, viewportHeight: 700 }, currentY: 500, hasMoreNewer: false, followEnabled: true, atBottom: true, userScrolling: false, blocked: true })).toBeNull();
    // Out-of-bounds offset after keyboard close clamps even when not following live.
    expect(resolveFollowScrollOffset({ metrics: { contentHeight: 1200, viewportHeight: 800 }, currentY: 650, hasMoreNewer: false, followEnabled: false, atBottom: false, userScrolling: false, blocked: false })).toBe(400);
  });
  it("expands SQLite second-precision timestamps to cover truncated milliseconds when syncing cloud reads", () => {
    const secondStart = Date.parse("2026-12-20T04:35:12.000Z");
    expect(parseCloudReadBoundaryMs(["2026-12-20 04:35:12"])).toBe(secondStart + 999);
    // Exact ISO millisecond timestamp is preserved without adding extra headroom.
    expect(parseCloudReadBoundaryMs(["2026-12-20T04:35:12.345Z"])).toBe(secondStart + 345);
    // Picks the latest valid timestamp across conversation and turns.
    expect(parseCloudReadBoundaryMs([null, "invalid", "2026-12-20 04:35:10", "2026-12-20T04:35:13.200Z"])).toBe(Date.parse("2026-12-20T04:35:13.200Z"));
    expect(parseCloudReadBoundaryMs([undefined, null, ""])).toBeNull();
  });
});

function message(messageId: number, text = `message ${messageId}`): ConversationMessage {
  return {
    messageId,conversationId:"conv",inContext:true,turnId:`turn-${messageId}`,
    direction:messageId%2 ? "inbound" : "outbound",kind:messageId%2 ? "user" : "assistant",
    phase:"final",text,mediaUrls:[],fileRefs:[],artifactIds:[],sourceConversationId:null,
    sourceMessageId:null,committedSeq:messageId,revision:1,
    createdAt:`2026-01-01T00:00:${String(messageId%60).padStart(2,"0")}Z`,
    updatedAt:`2026-01-01T00:00:${String(messageId%60).padStart(2,"0")}Z`
  };
}

function turn(turnId: string, status: ConversationTurn["status"]): ConversationTurn {
  return {
    conversationId:"conv",current:true,backendKind:"codex",backendSessionId:"session",
    turnId,status,updatedAt:"2026-01-01T00:00:00Z"
  };
}

describe("input-block timeline",()=>{
  const msg=(id:number,kind:string,phase="final"):TimelinePart=>({kind:"message",message:{...message(id),turnId:"shared",
    direction:kind==="user"?"inbound":"outbound",kind,phase}});
  const work=(firstId:number,lastId:number):TimelinePart=>({kind:"work",firstId,lastId,count:lastId-firstId+1,activeCount:0,revision:lastId-firstId+1});
  const block=(id:number,lastId:number,parts:TimelinePart[],running=false):TimelineBlock=>({id,lastId,backend:"antigravity",parts,running});
  const page=(blocks:TimelineBlock[],hasMoreOlder=false,hasMoreNewer=false,latestSeq=10):TimelinePage=>({blocks,hasMoreOlder,hasMoreNewer,latestSeq});
  it("observes leaving latest while an older page is in flight, without depending on request state",()=>{
    const current=page([block(10,10,[msg(10,"user")])],true,false);
    const metrics={contentHeight:3000,viewportHeight:800};
    expect(isLatestViewport(current,metrics,2200)).toBe(true);
    expect(isLatestViewport(current,metrics,1100)).toBe(false);
    expect(isLatestViewport({...current,hasMoreNewer:true},metrics,2200)).toBe(false);
    expect(isLatestViewport(current,{contentHeight:0,viewportHeight:800},0)).toBe(false);
    expect(isLatestViewport(current,{contentHeight:250,viewportHeight:800},0)).toBe(true);
  });
  it("does not confirm an explicit latest jump at an estimated end that has grown",()=>{
    const current=page([block(24,25,[msg(24,"user"),msg(25,"assistant")])],true,false);
    const estimated={contentHeight:2200,viewportHeight:800};
    expect(isLatestNavigationReached(current,estimated,1400)).toBe(true);
    const measured={contentHeight:2700,viewportHeight:800};
    expect(isLatestNavigationReached(current,measured,1400)).toBe(false);
    expect(isLatestViewport(current,measured,1855)).toBe(true);
    expect(isLatestNavigationReached(current,measured,1855)).toBe(false);
    expect(isLatestNavigationReached(current,measured,1900)).toBe(true);
    expect(isLatestNavigationReached({...current,hasMoreNewer:true},measured,1900)).toBe(false);
  });
  it("keeps a failed request tied to its exact cursor instead of poisoning later windows",()=>{
    const initial=page([block(10,10,[msg(10,"user")])],true,true);
    const other=page([block(20,20,[msg(20,"user")])],true,true);
    expect(historyFailed(initial,{older:10},"older")).toBe(true);
    expect(historyFailed(other,{older:10},"older")).toBe(false);
    expect(historyFailed(initial,{older:10},"newer")).toBe(false);
    expect(historyCursor({...initial,hasMoreOlder:false},"older")).toBeUndefined();
  });
  it("preserves visible input blocks when shifting the bounded window in either direction",()=>{
    const current=page(Array.from({length:20},(_,i)=>block(i+11,i+11,[msg(i+11,"user")])),true,true);
    const older=page(Array.from({length:5},(_,i)=>block(i+6,i+6,[msg(i+6,"user")])),true,true);
    const newer=page(Array.from({length:5},(_,i)=>block(i+31,i+31,[msg(i+31,"user")])),true,false);
    expect(extendVisibleHistory(current,older,"older",[11,12])?.blocks[0]?.id).toBe(6);
    expect(extendVisibleHistory(current,older,"older",[30])).toBeNull();
    expect(extendVisibleHistory(current,newer,"newer",[28,29])?.blocks.at(-1)?.id).toBe(35);
    expect(extendVisibleHistory(current,newer,"newer",[11])).toBeNull();
    expect(historyRequestLimit(current,"older",[11,12])).toBe(5);
    expect(historyRequestLimit(current,"older",[28,29])).toBe(1);
    expect(historyRequestLimit(current,"newer",[11])).toBe(0);
    expect(historyRequestLimit(current,"newer",[28,29])).toBe(5);
  });
  it("keeps a thousand calls compact and preserves chronological commentary, tools, final and error",()=>{
    const entries=buildTimeline([block(1,1005,[msg(1,"user"),msg(2,"assistant","intermediate"),
      work(3,1002),msg(1003,"assistant","intermediate"),msg(1004,"assistant"),msg(1005,"error")])]);
    expect(entries.map(entry=>[entry.kind,entry.firstId,entry.lastId])).toEqual([
      ["user",1,1],["work",2,1003],["assistant",1004,1004],["assistant",1005,1005]
    ]);
    const log=entries[1]!;
    expect(log.kind==="work"&&log.count).toBe(1002);
    expect(log.kind==="work"&&log.parts.map(part=>part.kind)).toEqual(["message","work","message"]);
    expect(containsMessage(log,700)).toBe(true);
    expect(entryKey(log)).toBe("work:2");
  });
  it("keeps inputs the Host wrote apart from the user's own",()=>{
    const wake=msg(3,"user") as Extract<TimelinePart,{kind:"message"}>;
    const automated:TimelinePart={...wake,message:{...wake.message,automated:"bot_wake"}};
    expect(buildTimeline([block(1,2,[msg(1,"user"),msg(2,"assistant")]),block(3,4,[automated,msg(4,"assistant")])])
      .map(entry=>[entry.kind,entry.firstId])).toEqual([["user",1],["assistant",2],["automated",3],["assistant",4]]);
  });
  it("does not move output across a steer input sharing the native turn",()=>{
    const first=block(1,3,[msg(1,"user"),msg(2,"assistant","intermediate"),work(3,3)]);
    const second=block(4,7,[msg(4,"user"),work(5,6),msg(7,"assistant")]);
    expect(buildTimeline([first,second]).map(entry=>[entry.kind,entry.firstId,entry.lastId]))
      .toEqual([["user",1,1],["work",2,3],["user",4,4],["work",5,6],["assistant",7,7]]);
  });
  it("keeps running commentary in the work log and promotes only a trailing response on completion",()=>{
    const active=block(1,3,[msg(1,"user"),work(2,2),msg(3,"assistant","streaming")],true);
    expect(buildTimeline([active]).map(entry=>entry.kind)).toEqual(["user","work"]);
    const completed=block(1,3,[msg(1,"user"),work(2,2),msg(3,"assistant")]);
    expect(buildTimeline([completed]).map(entry=>entry.kind)).toEqual(["user","work","assistant"]);
    const intermediate=block(1,3,[msg(1,"user"),msg(2,"assistant","intermediate"),msg(3,"error")]);
    expect(buildTimeline([intermediate]).map(entry=>entry.kind)).toEqual(["user","work","assistant"]);
  });
  it("keeps finalized assistant artifact replies visible in the main feed while nesting commentary",()=>{
    const withArt=(id:number,phase="final"):TimelinePart=>({
      kind:"message",
      message:{...(msg(id,"assistant",phase) as Extract<TimelinePart,{kind:"message"}>).message,artifactIds:[`art_${id}`]}
    });
    const closed=block(1,6,[msg(1,"user"),work(2,2),msg(3,"assistant","intermediate"),withArt(4),withArt(5),msg(6,"assistant")]);
    expect(buildTimeline([closed]).map(entry=>[entry.kind,entry.firstId,entry.lastId])).toEqual([
      ["user",1,1],["work",2,3],["assistant",4,4],["assistant",5,5],["assistant",6,6]
    ]);
    const running=block(1,5,[msg(1,"user"),work(2,2),withArt(3),work(4,4),msg(5,"assistant","intermediate")],true);
    expect(buildTimeline([running]).map(entry=>[entry.kind,entry.firstId,entry.lastId])).toEqual([
      ["user",1,1],["work",2,2],["assistant",3,3],["work",4,5]
    ]);
  });
  it("does not hide errors or interrupted partial output",()=>{
    const entries=buildTimeline([block(1,6,[msg(1,"user"),work(2,2),msg(3,"error"),work(4,4),
      msg(5,"assistant","partial"),msg(6,"error")])]);
    expect(entries.map(entry=>[entry.kind,entry.firstId])).toEqual([
      ["user",1],["work",2],["assistant",3],["work",4],["assistant",5],["assistant",6]
    ]);
  });
  it("loads whole older/newer blocks and refreshes the mounted range rather than trimming by message count",()=>{
    const a=block(1,1000,[msg(1,"user"),work(2,1000)]);
    const b=block(1001,1002,[msg(1001,"user"),msg(1002,"assistant")]);
    const c=block(1003,1004,[msg(1003,"user"),msg(1004,"assistant")]);
    const initial=page([b],true,true,10);
    const earlier=extendTimelineWindow(initial,page([a],false,true,11),"older");
    expect(earlier.blocks.map(value=>value.id)).toEqual([1,1001]);
    expect(earlier.latestSeq).toBe(10);
    expect(timelineRefreshCursor(earlier)).toEqual({from:1,through:1001});
    const joined=extendTimelineWindow(earlier,page([c],true,false,12),"newer");
    expect(joined.blocks.map(value=>value.id)).toEqual([1,1001,1003]);
    expect(joined.hasMoreOlder).toBe(false);
    expect(joined.hasMoreNewer).toBe(false);
    expect(timelineRefreshCursor(joined)).toEqual({from:1});
  });
});

describe("conversation live cache", () => {
  it("merges revised records by stable identity and keeps the recent cache bounded", () => {
    const currentMessages=Array.from({length:5000},(_,index)=>message(index+1));
    const snapshot={
      conversation:{conversationId:"conv"},messages:currentMessages,
      turns:[turn("turn-5000","running")],latestSeq:5000,aiSettings:{},project:null,interactions:[]
    } as unknown as ConversationSnapshot;
    const result=applyConversationSync(snapshot,{
      resetRequired:false,cursor:5002,latestSeq:5002,hasMore:false,
      conversation:snapshot.conversation,messages:[message(5000,"revised"),message(5001)],
      turns:[turn("turn-5000","completed")],aiSettings:snapshot.aiSettings,
      project:null,interactions:[]
    });
    expect(result.messages).toHaveLength(RECENT_MESSAGE_CACHE_LIMIT);
    expect(result.messages.at(-2)?.text).toBe("revised");
    expect(result.messages.at(-1)?.messageId).toBe(5001);
    expect(result.turns.find((value)=>value.turnId==="turn-5000")?.status).toBe("completed");
    expect(result.latestSeq).toBe(5002);
  });

  it("keeps historical page merging deterministic without duplicating messages or turns", () => {
    expect(mergeMessages([message(2),message(3)],[message(1),message(2,"new")]).map((value)=>[value.messageId,value.text]))
      .toEqual([[1,"message 1"],[2,"new"],[3,"message 3"]]);
    expect(mergeTurns([turn("a","running")],[turn("a","completed"),turn("b","running")]).map((value)=>[value.turnId,value.status]))
      .toEqual([["a","completed"],["b","running"]]);
  });
});

describe("automated input label",()=>{
  const ja=(value:string)=>value,en=(_ja:string,value:string)=>value;
  const wake=(...lines:string[])=>({automated:"bot_wake" as const,text:["<bot_wake>","Nexus is waking you with the events below.",...lines,"</bot_wake>"].join("\n")});
  it("names what woke the Bot",()=>{
    expect(automatedInputLabel(wake('- Work thread conv_1 "原因 \\"調査\\"": turn completed','  reply in that turn: "- event: {}"'),ja)).toBe('自動通知 · 原因 "調査" 完了');
    expect(automatedInputLabel(wake('- event: {"checkId":"c","check":"health","observation":"DOWN"}'),en)).toBe("Update · health: DOWN");
    expect(automatedInputLabel(wake("- The operator answered ask ask_1 about thread conv_1",'  question: "Which?"','  answer: "読み取りのみ"'),ja)).toBe("自動通知 · 回答: 読み取りのみ");
  });
  it("counts further events once and falls back when the wording is unknown",()=>{
    const down='- event: {"check":"health","observation":"DOWN"}',up='- event: {"check":"health","observation":"OK"}';
    expect(automatedInputLabel(wake(down,down,up),ja)).toBe("自動通知 · health: DOWN ほか1件");
    expect(automatedInputLabel(wake("- event: not json","- something new"),ja)).toBe("自動通知");
  });
  it("labels automations, tasks and goals",()=>{
    expect(automatedInputLabel({automated:"automation",text:"[CRON RUN CONTRACT]\ncron_job_id: 1\ncron_job_name: 朝の確認\n\n[CRON TASK]\nx"},ja)).toBe("オートメーション · 朝の確認");
    expect(automatedInputLabel({automated:"task",text:"The background task failed.\n- id: 1\n- status: failed"},en)).toBe("Background task · failed");
    expect(automatedInputLabel({automated:"goal",text:"Continue"},ja)).toBe("Goalの継続");
  });
});

describe("streaming stability",()=>{
  const msg=(id:number,phase="final",text="x"):TimelinePart=>({kind:"message",message:{messageId:id,conversationId:"c",inContext:true,turnId:"t",
    direction:id===1?"inbound":"outbound",kind:id===1?"user":"assistant",phase,text,fileRefs:[],artifactIds:[],mediaUrls:[],
    sourceConversationId:null,sourceMessageId:null,committedSeq:id,revision:0,createdAt:"",updatedAt:""}});
  const block=(id:number,parts:TimelinePart[],running=false):TimelineBlock=>({id,lastId:id+parts.length-1,running,backend:null,parts});
  const page=(blocks:TimelineBlock[],latestSeq=1):TimelinePage=>({blocks,latestSeq,hasMoreOlder:false,hasMoreNewer:false});

  it("draws only the reply still being written without its label and actions",()=>{
    const live=(phase:string,running:boolean)=>buildTimeline([block(1,[msg(1),msg(2,phase)],running)]).map(isLiveReply);
    expect(live("partial",true)).toEqual([false,true]);
    expect(live("partial",false)).toEqual([false,false]);
    expect(live("final",false)).toEqual([false,false]);
  });

  it("keeps unchanged messages identical across a re-read, also when the window slides",()=>{
    const first=page([block(1,[msg(1),msg(2)]),block(11,[msg(11),msg(12,"partial","a")],true)]);
    const reread=structuredClone(first);
    expect(shareTimelinePage(first,reread)).toBe(first);
    const grown=structuredClone(first);
    grown.latestSeq=2;(grown.blocks[1]!.parts[1] as Extract<TimelinePart,{kind:"message"}>).message.text="ab";
    grown.blocks.shift();grown.blocks.push(block(21,[msg(21)]));
    const shared=shareTimelinePage(first,grown);
    expect(shared).toEqual(grown);
    expect(shared.blocks[0]!.parts[0]).toBe(first.blocks[1]!.parts[0]);
    expect(shared.blocks[0]!.parts[1]).not.toBe(first.blocks[1]!.parts[1]);
    // A moved watermark alone still publishes a new page over the same blocks.
    const newer=shareTimelinePage(first,{...structuredClone(first),latestSeq:3});
    expect(newer).not.toBe(first);
    expect(newer.blocks).toBe(first.blocks);
  });

  it("leaves follow only when the reader moves up",()=>{
    // Content grew before the event of our own scroll arrived.
    expect(followAfterScroll(true,500,500,200)).toBe(true);
    expect(followAfterScroll(true,500,470,30)).toBe(false);
    // Stays detached near the end until moving down or reaching it.
    expect(followAfterScroll(false,470,470,30)).toBe(false);
    expect(followAfterScroll(false,470,480,20)).toBe(true);
    expect(followAfterScroll(false,470,500,0)).toBe(true);
    expect(followAfterScroll(false,100,200,900)).toBe(false);
  });

  it("does not drop native follow for growth that outran its scroll event",()=>{
    const state={metrics:{contentHeight:2000,viewportHeight:600},previousY:1200,offsetY:1200,hasMoreNewer:false,followEnabled:true,atBottom:true,userScrolling:false};
    expect(isContentGrowthUnderFollow(state)).toBe(true);
    expect(isContentGrowthUnderFollow({...state,offsetY:1100})).toBe(false);
    expect(isContentGrowthUnderFollow({...state,userScrolling:true})).toBe(false);
    expect(isContentGrowthUnderFollow({...state,atBottom:false})).toBe(false);
    expect(isContentGrowthUnderFollow({...state,followEnabled:false})).toBe(false);
    expect(isContentGrowthUnderFollow({...state,hasMoreNewer:true})).toBe(false);
  });
});
