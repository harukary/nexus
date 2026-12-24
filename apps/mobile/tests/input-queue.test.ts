import {describe,expect,it,vi} from "vitest";
vi.mock("@react-native-async-storage/async-storage",()=>({default:{}}));
import {NexusApiClient} from "@nexus/client/client";
import type {ConversationQueue,ConversationQueueItem,ConversationSnapshot,ConversationTurn} from "@nexus/client/types";
import {composerActions,inputActions,isFreshThreadCommand,queueControls,queueItemSteerState,canEditQueueItem,canRemoveQueueItem,movedQueueIds} from "@nexus/client/queueUi";
import {applyConversationSync,mergeQueue} from "@nexus/client/conversationSync";
import {createPendingSend,parsePersistedPendingSend,pendingQueueRequest,transitionPendingSend} from "../src/state/localStore";

const settings={backend:"codex",model:"fixture",reasoningEffort:"high",revision:4} as const;
const queueItem=(id:string,status:ConversationQueueItem["status"]="queued"):ConversationQueueItem=>({
  id,conversationId:"conv",requestId:"request-"+id,position:0,revision:0,status,
  input:status==="accepted"||status==="removed"?null:{text:id,fileRefs:[],artifactIds:[]},
  settings,errorCode:null,createdAt:"2026-01-01",updatedAt:"2026-01-01"
});
const queue=(items:ConversationQueueItem[]=[],paused=false,revision=1):ConversationQueue=>({items,paused,revision,pauseReason:paused?"user":null});
const snapshot=(overrides:Partial<ConversationSnapshot>={}):ConversationSnapshot=>({
  conversation:{conversationId:"conv",executionClosedAt:null,archivedAt:null},messages:[],turns:[],
  latestSeq:4,aiSettings:{effective:settings,revision:settings.revision},project:null,interactions:[],turnSteer:true,queue:queue(),
  ...overrides
} as ConversationSnapshot);
const running=(backendKind:ConversationTurn["backendKind"]="codex",current=true):ConversationTurn=>({
  conversationId:"conv",current,backendKind,backendSessionId:"native",turnId:"turn",status:"running",updatedAt:"2026-01-01"
});

describe("fresh Thread command",()=>{
  it("recognizes only standalone reference-free /new, independent of native dispatch readiness",()=>{
    const draft={text:" /new ",fileRefs:[],artifactIds:[]};
    expect(inputActions(snapshot(),draft)).toEqual(["new"]);
    expect(inputActions(snapshot({turns:[running()],recoveryRequired:true}),draft)).toEqual(["new"]);
    expect(inputActions(snapshot({conversation:{...snapshot().conversation,archivedAt:"now"}}),draft)).toEqual([]);
    for(const input of [{...draft,text:"explain /new"},{...draft,text:"/new now"},{...draft,artifactIds:["a"]},{...draft,fileRefs:[{rootId:"primary",path:"x"}]}]){
      expect(isFreshThreadCommand(input)).toBe(false);
      expect(inputActions(snapshot(),input)).not.toContain("new");
    }
  });
  it("retains a scoped fresh creation identity and expected revision across restart",()=>{
    const pending={...createPendingSend({clientRequestId:"fresh",deviceId:"device",draftUpdatedAt:7,text:"/new"}),freshThreadRevision:2};
    expect(parsePersistedPendingSend(JSON.stringify(pending))).toEqual(pending);
    expect(parsePersistedPendingSend(JSON.stringify({...pending,freshThreadRevision:-1}))).toBeNull();
  });
  it("sends only the same idempotent creation body and rejects unrelated successful responses",async()=>{
    const fetchImpl=vi.fn(async(_url:RequestInfo|URL,_init?:RequestInit)=>Response.json({conversation:{conversationId:"child"},sourceArchived:true,requestId:"fresh"}));
    const client=new NexusApiClient({origin:"https://host.test",token:"fixture",fetchImpl});
    await expect(client.createFreshThread("conv",2,"fresh")).resolves.toMatchObject({conversation:{conversationId:"child"},sourceArchived:true});
    expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body))).toEqual({clientRequestId:"fresh",freshFrom:{conversationId:"conv",expectedRevision:2}});
    fetchImpl.mockResolvedValueOnce(Response.json({conversation:{conversationId:"conv"},sourceArchived:true,requestId:"fresh"}));
    await expect(client.createFreshThread("conv",2,"fresh")).rejects.toThrow();
  });
});

describe("queue input controls",()=>{
  it("defaults to send when idle and queue otherwise without an action selector",()=>{
    expect(composerActions(snapshot(),false)).toEqual(["send"]);
    expect(composerActions(snapshot({turns:[running()]}),false)).toEqual(["queue"]);
    expect(composerActions(snapshot({turns:[running("opencode")]}),false)).toEqual(["queue"]);
    expect(composerActions(snapshot({turns:[running()],turnSteer:false}),false)).toEqual(["queue"]);
    expect(composerActions(snapshot({turns:[running()]}),true)).toEqual(["queue"]);
    expect(composerActions(snapshot({turns:[running("codex",false)]}),false)).toEqual(["send"]);
    expect(composerActions(snapshot({queue:queue([queueItem("a")])}),false)).toEqual(["queue"]);
    expect(composerActions(snapshot({queue:queue([queueItem("a","failed")],true)}),false)).toEqual(["queue"]);
    expect(composerActions(snapshot({goal:{id:"g",status:"waiting",objective:"fixture"}}),false)).toEqual(["queue"]);
    expect(composerActions(snapshot({interactions:[{kind:"approval",status:"pending",current:true} as any],turns:[running()]}),false)).toEqual(["queue"]);
    expect(composerActions(snapshot({recoveryRequired:true}),false)).toEqual([]);
    expect(composerActions(snapshot({conversation:{...snapshot().conversation,archivedAt:"2026-01-01"}}),false)).toEqual([]);
    expect(composerActions(snapshot({queue:undefined,turnSteer:undefined,turns:[running()]}),false)).toEqual([]);
  });

  it("evaluates queue item steer eligibility and running-model differences",()=>{
    const item=queueItem("a");
    expect(queueItemSteerState(snapshot({turns:[running()]}),item)).toEqual({canSteer:true,reason:null,settingsDiffer:false});
    expect(queueItemSteerState(snapshot({turns:[{...running(),requestedModel:"other",requestedEffort:"high"}]}),item))
      .toEqual({canSteer:true,reason:null,settingsDiffer:true});
    expect(queueItemSteerState(snapshot({turns:[{...running(),requestedModel:"fixture",requestedEffort:"low"}]}),item))
      .toEqual({canSteer:true,reason:null,settingsDiffer:true});
    expect(queueItemSteerState(snapshot(),item)).toEqual({canSteer:false,reason:"not_running",settingsDiffer:false});
    expect(queueItemSteerState(snapshot({turns:[running("opencode")]}),item)).toEqual({canSteer:false,reason:"backend_mismatch",settingsDiffer:false});
    expect(queueItemSteerState(snapshot({turns:[running()],turnSteer:false}),item)).toEqual({canSteer:false,reason:"unsupported",settingsDiffer:false});
    expect(queueItemSteerState(snapshot({turns:[running()],interactions:[{kind:"approval",status:"pending",current:true} as any]}),item))
      .toEqual({canSteer:false,reason:"interaction",settingsDiffer:false});
    expect(queueItemSteerState(snapshot({turns:[running()]}),{...item,input:{text:"a",fileRefs:[],artifactIds:["att"]}}))
      .toEqual({canSteer:false,reason:"attachments",settingsDiffer:false});
    expect(queueItemSteerState(snapshot({turns:[running()],queue:queue([queueItem("d","dispatching")])}),item))
      .toEqual({canSteer:false,reason:"busy",settingsDiffer:false});
    expect(queueItemSteerState(snapshot({turns:[running()]}),queueItem("f","failed")))
      .toEqual({canSteer:false,reason:"not_queued",settingsDiffer:false});
    expect(queueItemSteerState(snapshot({turns:[running()],recoveryRequired:true}),item))
      .toEqual({canSteer:false,reason:"recovery_required",settingsDiffer:false});
    expect(queueItemSteerState(snapshot({turns:[running()],conversation:{...snapshot().conversation,archivedAt:"2026-01-01"}}),item))
      .toEqual({canSteer:false,reason:"archived",settingsDiffer:false});
  });

  it("uses only authoritative ordered ids and blocks mutations during dispatch or unresolved acceptance",()=>{
    const a=queueItem("a"),b=queueItem("b"),c=queueItem("c");
    const original=queue([a,b,c]);
    expect(movedQueueIds(original,"b",-1)).toEqual(["b","a","c"]);
    expect(movedQueueIds(original,"b",1)).toEqual(["a","c","b"]);
    expect(movedQueueIds(original,"a",-1)).toBeNull();
    expect(movedQueueIds(original,"missing",1)).toBeNull();
    expect(original.items.map(item=>item.id)).toEqual(["a","b","c"]);
    expect(queueControls(queue([queueItem("d","dispatching")]),false,false)).toMatchObject({busy:true,canPause:false,canClear:false,canReorder:false});
    const unknown=queueItem("u","uncertain");
    expect(queueControls(queue([unknown],true),false,false)).toMatchObject({canResume:false,canClear:false,canReorder:false});
    expect(canEditQueueItem(unknown)).toBe(false);
    expect(canRemoveQueueItem(unknown)).toBe(false);
    expect(canEditQueueItem(queueItem("f","failed"))).toBe(true);
    expect(queueControls(queue([queueItem("f","failed")],true),false,false).canResume).toBe(false);
    expect(queueControls(queue([a],true),false,false).canResume).toBe(true);
  });

  it("does not replace a confirmed queue with older mutation or incremental sync responses",()=>{
    const newer=queue([queueItem("new")],true,7),older=queue([queueItem("old")],false,6);
    expect(mergeQueue(newer,older)).toBe(newer);
    expect(mergeQueue(older,newer)).toBe(newer);
    expect(mergeQueue(newer,undefined)).toBe(newer);
    const current=snapshot({queue:newer,latestSeq:10});
    const delta={...snapshot({queue:older}),resetRequired:false as const,cursor:9,latestSeq:9,hasMore:false};
    expect(applyConversationSync(current,delta)).toMatchObject({queue:newer,latestSeq:10});
    expect(applyConversationSync(current,{...delta,cursor:11,latestSeq:11})).toMatchObject({queue:newer,latestSeq:11});
  });
});

describe("queue registration recovery",()=>{
  const record=createPendingSend({clientRequestId:"stable-request",text:"review",fileRefs:[{rootId:"primary",path:"guide.md",revision:"abc"}],
    artifactIds:["attachment"],queue:{deviceId:"device",expectedSettings:settings,draftUpdatedAt:10}});
  it("persists the exact queue request across restart and never changes its identity or selection",()=>{
    const uncertain=transitionPendingSend(record,"uncertain","offline");
    const restored=parsePersistedPendingSend(JSON.stringify(uncertain))!;
    expect(restored).toEqual(uncertain);
    expect(pendingQueueRequest(restored)).toEqual({clientRequestId:"stable-request",expectedSettings:settings,
      input:{text:"review",fileRefs:record.fileRefs,artifactIds:["attachment"]}});
    expect(parsePersistedPendingSend(JSON.stringify({...record,queue:{...record.queue,expectedGeneration:1}}))).toMatchObject({replayBlocked:true});
    expect(parsePersistedPendingSend(JSON.stringify({...record,queue:{...record.queue,expectedSettings:{...settings,backend:"unknown"}}}))).toBeNull();
  });
  it("uses read-only receipt lookup and exact idempotent retry, rejects a malformed success response",async()=>{
    const item={...queueItem("a","accepted"),requestId:record.clientRequestId};
    const receipt={item,queue:queue([],false,7)};
    const fetchImpl=vi.fn(async(_url:RequestInfo|URL,_init?:RequestInit)=>Response.json(receipt));
    const client=new NexusApiClient({origin:"https://host.test",token:"fixture",fetchImpl});
    await expect(client.getQueueRequest("conv",record.clientRequestId)).resolves.toEqual(receipt);
    expect(fetchImpl.mock.calls[0]?.[1]?.method).toBe("GET");
    expect(new URL(String(fetchImpl.mock.calls[0]?.[0])).pathname).toBe("/api/conversations/conv/queue/requests/stable-request");
    const request=pendingQueueRequest(record);
    expect(await client.enqueueInput("conv",request)).toEqual(receipt);
    expect(JSON.parse(String(fetchImpl.mock.calls[1]?.[1]?.body))).toEqual(request);
    expect(new URL(String(fetchImpl.mock.calls[1]?.[0])).pathname).toBe("/api/conversations/conv/queue");
    await client.mutateQueue("conv",{action:"reorder",expectedRevision:7,itemIds:["a","b"]});
    expect(fetchImpl.mock.calls[2]?.[1]?.method).toBe("PATCH");
    expect(JSON.parse(String(fetchImpl.mock.calls[2]?.[1]?.body))).toEqual({action:"reorder",expectedRevision:7,itemIds:["a","b"]});
    fetchImpl.mockResolvedValueOnce(Response.json({item:{...item,conversationId:"different"}}));
    await expect(client.enqueueInput("conv",request)).rejects.toMatchObject({kind:"uncertain"});
    fetchImpl.mockResolvedValueOnce(Response.json({error:"queue_request_not_found"},{status:404}));
    await expect(client.getQueueRequest("conv",record.clientRequestId)).rejects.toMatchObject({code:"queue_request_not_found"});
    expect(fetchImpl.mock.calls).toHaveLength(5);
  });
});
