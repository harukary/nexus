import {describe,expect,it,vi} from "vitest";
import {NexusApiClient,NexusApiError,isDefiniteSubmissionRejection,sendReceiptDisposition} from "@nexus/client/client";
import {applyConversationSync,mergeConversationSnapshot} from "@nexus/client/conversationSync";
import {extendTimelineWindow,TIMELINE_WINDOW_LIMIT} from "@nexus/client/timeline";
import {acceptedReceipt,malformedReceipts,snapshotMerges,staleDelta,submissionRejections,timelinePage,forkMessage,question,interactionSnapshot,forkReceipt} from "../../packages/client/test-fixtures/thread-contract";
import {canForkMessage,canResolveInteraction,interactionViewKey,confirmForkReceipt} from "@nexus/client/threadActions";

describe("shared Thread contract",()=>{
  it.each(submissionRejections)("classifies only definite first-submission rejection: $kind $code",({kind,status,code,definite})=>{
    expect(isDefiniteSubmissionRejection(new NexusApiError(kind,"fixture",status,code))).toBe(definite);
  });
  it.each(malformedReceipts)("rejects a malformed or unrelated status receipt (%j)",async body=>{
    const client=new NexusApiClient({origin:"https://example.com",fetchImpl:async()=>Response.json(body)});
    await expect(client.getSendRequest("thread","request")).rejects.toMatchObject({kind:"uncertain"});
  });
  it("reads the exact receipt without retrying a missing receipt",async()=>{
    const respond=vi.fn<()=>Promise<Response>>().mockResolvedValueOnce(Response.json({error:"send_request_not_found"},{status:404}))
      .mockResolvedValueOnce(Response.json(acceptedReceipt));
    const methods:string[]=[];
    const client=new NexusApiClient({origin:"https://example.com",fetchImpl:async(_input,options)=>{
      methods.push(options?.method??"GET");return respond();
    }});
    await expect(client.getSendRequest("thread","request")).rejects.toMatchObject({kind:"not_found"});
    expect(respond).toHaveBeenCalledTimes(1);
    const receipt=await client.getSendRequest("thread","request");
    expect(sendReceiptDisposition(receipt)).toBe("accepted");
    expect(sendReceiptDisposition({...receipt,status:"uncertain",abandoned:true})).toBe("abandoned");
    expect(methods).toEqual(["GET","GET"]);
  });
  it("never accepts an unrelated or malformed successful send response",async()=>{
    const client=new NexusApiClient({origin:"https://example.com",fetchImpl:async()=>Response.json({status:"accepted",conversationId:"other"})});
    await expect(client.sendMessage("thread",{clientRequestId:"request",text:"fixture"})).rejects.toMatchObject({kind:"uncertain"});
  });
  it.each(snapshotMerges)("merges snapshot and Queue at cache commit: $name",({current,incoming,expected})=>{
    const result=mergeConversationSnapshot(current,incoming);
    expect([result.latestSeq,result.queue?.revision]).toEqual(expected);
  });
  it("ignores a delayed delta from a different Thread",()=>{
    const current=snapshotMerges[0]!.current;
    expect(applyConversationSync(current,staleDelta)).toBe(current);
  });
  it("allows only the current Thread's committed fork boundaries",()=>{
    const s=interactionSnapshot;
    expect(canForkMessage(s,forkMessage)).toBe(true);
    expect(canForkMessage(s,{...forkMessage,conversationId:"foreign"})).toBe(false);
    expect(canForkMessage(s,{...forkMessage,inContext:false})).toBe(false);
    expect(canForkMessage(s,{...forkMessage,phase:"unconfirmed"})).toBe(false);
    expect(canForkMessage(s,{...forkMessage,committedSeq:null,phase:"partial"})).toBe(false);
  });
  it("binds a question decision and view state to its exact identity and revision",()=>{
    const body={kind:"question",decision:"answer",expectedRevision:4,answers:[["choice"]]} as const;
    const request={...body,answers:[["choice"]]};
    expect(canResolveInteraction(interactionSnapshot,"question",request)).toBe(true);
    expect(canResolveInteraction(interactionSnapshot,"question",{...request,expectedRevision:3})).toBe(false);
    expect(canResolveInteraction(interactionSnapshot,"other",request)).toBe(false);
    expect(canResolveInteraction({...interactionSnapshot,interactions:[{...question,current:false}]},"question",request)).toBe(false);
    expect(canResolveInteraction({...interactionSnapshot,interactions:[{...question,status:"forwarding"}]},"question",request)).toBe(false);
    expect(canResolveInteraction({...interactionSnapshot,interactions:[{...question,actionable:false}]},"question",request)).toBe(false);
    expect(interactionViewKey(question)).not.toBe(interactionViewKey({...question,revision:5}));
  });
  it("does not mistake unrelated or incomplete child data for a confirmed fork",()=>{
    expect(confirmForkReceipt("thread",forkReceipt)).toBe(forkReceipt);
    expect(()=>confirmForkReceipt("other",forkReceipt)).toThrow("Invalid fork receipt");
    expect(()=>confirmForkReceipt("thread",{...forkReceipt,conversation:{...forkReceipt.conversation,conversationId:"thread"}})).toThrow();
    expect(()=>confirmForkReceipt("thread",{...forkReceipt,sendInput:undefined})).toThrow();
    expect(()=>confirmForkReceipt("thread",{...forkReceipt,sendResult:{status:"accepted",conversationId:"other"}})).toThrow();
  });
  it("bounds whole input blocks and exposes both evicted directions",()=>{
    const initial=timelinePage(11,TIMELINE_WINDOW_LIMIT);
    const older=extendTimelineWindow(initial,timelinePage(6,5),"older");
    expect(older.blocks.map(b=>b.id)).toEqual(Array.from({length:20},(_,i)=>6+i));
    expect(older.hasMoreNewer).toBe(true);
    const newer=extendTimelineWindow(older,timelinePage(26,5),"newer");
    expect(newer.blocks.map(b=>b.id)).toEqual(initial.blocks.map(b=>b.id));
    expect(newer.hasMoreOlder).toBe(true);
  });
});
