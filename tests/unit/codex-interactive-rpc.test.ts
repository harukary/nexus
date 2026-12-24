import { describe, expect, it, vi } from "vitest";
import { StdioAppServerClient } from "../../src/backends/appserver/client.js";
import { createCodexBackendAdapter } from "../../src/backends/adapters/codex.js";

function setup() {
  const onApprovalRequest = vi.fn();
  const onQuestionRequest = vi.fn();
  const client = new StdioAppServerClient({command:"unused",args:[],onApprovalRequest,onQuestionRequest});
  const internals = client as any;
  internals.ensureStarted = vi.fn(async () => {});
  const write = vi.fn();
  internals.writeResponse = write.mockResolvedValue(undefined);
  return {client,receive:(message: unknown)=>internals.handleIncomingMessage(message),write,onApprovalRequest,onQuestionRequest};
}

describe("Codex interactive server RPCs", () => {
  it.each(["accept", "decline"] as const)("responds to permission approval with the native grant profile (%s)", async (decision) => {
    const {client,receive,write,onApprovalRequest} = setup();
    const profile = {network:{enabled:true},fileSystem:{read:null,write:["/tmp/example"]}};
    receive({id:43,method:"item/permissions/requestApproval",params:{threadId:"thread",turnId:"turn",permissions:profile}});
    expect(onApprovalRequest).toHaveBeenCalledWith(expect.objectContaining({method:"permission",requestKey:expect.stringMatching(/^codex-approval:/)}));
    const requestKey=onApprovalRequest.mock.calls[0]![0].requestKey as string;
    await client.submitApproval({requestKey,decision});
    expect(write).toHaveBeenCalledExactlyOnceWith({id:43,result:{permissions:decision==="accept"?profile:{},scope:"turn"}});
    await expect(client.submitApproval({requestKey,decision})).rejects.toThrow("context not found");
  });

  it("scopes approval keys to a native request lifetime rather than a reusable RPC ID",async()=>{
    const first=setup(),second=setup();
    const request={id:43,method:"item/permissions/requestApproval",params:{threadId:"thread",turnId:"turn",permissions:{network:{enabled:true}}}};
    try{
      first.receive(request);first.receive(request);second.receive(request);
      const key=first.onApprovalRequest.mock.calls[0]![0].requestKey;
      expect(first.onApprovalRequest.mock.calls[1]![0].requestKey).toBe(key);
      expect(second.onApprovalRequest.mock.calls[0]![0].requestKey).not.toBe(key);
      await first.client.submitApproval({requestKey:key,decision:"decline"});
      first.receive(request);
      expect(first.onApprovalRequest.mock.calls[2]![0].requestKey).not.toBe(key);
    }finally{await first.client.close();await second.client.close();}
  });

  it("publishes questions through the adapter and replies using native question IDs", async () => {
    const {client,receive,write,onQuestionRequest} = setup();
    const adapter = createCodexBackendAdapter(client);
    receive({id:42,method:"item/tool/requestUserInput",params:{threadId:"thread",questions:[
      {id:"branch",header:"Branch",question:"Which branch?",isOther:true,options:[{label:"Main",description:"Main branch"}]},
      {id:"details",header:"Details",question:"Any details?",isOther:false,options:null}
    ]}});
    expect(adapter.getCapabilities!().requestUserInput).toBe(true);
    const pending = await adapter.listPendingQuestions!();
    expect(pending).toHaveLength(1);
    expect(onQuestionRequest).toHaveBeenCalledWith(expect.objectContaining({backendKind:"codex",requestId:pending[0]!.id}));
    await expect(adapter.replyQuestion!({requestId:pending[0]!.id,answers:[["Main"],["Custom text"]]})).resolves.toBe(true);
    expect(write).toHaveBeenCalledExactlyOnceWith({id:42,result:{answers:{branch:{answers:["Main"]},details:{answers:["Custom text"]}}}});
    expect(await adapter.listPendingQuestions!()).toEqual([]);
  });

  it("keeps a question answerable if its notification callback fails", async () => {
    const {client,receive,write,onQuestionRequest} = setup();
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    onQuestionRequest.mockImplementation(() => { throw new Error("database locked"); });
    try {
      expect(() => receive({id:42,method:"item/tool/requestUserInput",params:{threadId:"thread",questions:[
        {id:"q",header:"Choice",question:"Which?",options:[{label:"A",description:"First"}]}
      ]}})).not.toThrow();
      expect(warning).toHaveBeenCalledWith("app-server question event handler error",
        expect.objectContaining({message:"database locked"}));
      const pending = await client.listPendingQuestions();
      expect(pending).toHaveLength(1);
      expect(await client.replyQuestion({requestId:pending[0]!.id,answers:[["A"]]})).toBe(true);
      expect(write).toHaveBeenCalledExactlyOnceWith({id:42,result:{answers:{q:{answers:["A"]}}}});
    } finally {
      warning.mockRestore();
      await client.close();
    }
  });

  it("can cancel a pending question and scopes native IDs to the client instance", async () => {
    const first = setup();
    const second = setup();
    const request={id:1,method:"item/tool/requestUserInput",params:{threadId:"thread",questions:[{id:"q",header:"Q",question:"Continue?",options:[{label:"Yes",description:"Continue"}]}]}};
    first.receive(request);second.receive(request);
    const firstId=(await first.client.listPendingQuestions())[0]!.id;
    const secondId=(await second.client.listPendingQuestions())[0]!.id;
    expect(firstId).not.toBe(secondId);
    expect(await first.client.replyQuestion({requestId:secondId,answers:[["Yes"]]})).toBe(false);
    expect(await first.client.rejectQuestion({requestId:firstId})).toBe(true);
    expect(first.write).toHaveBeenCalledExactlyOnceWith({id:1,result:{answers:{}}});
  });

  it("keeps duplicate RPCs stable and gives a reused ID a new identity after process close", async () => {
    const {client,receive} = setup();
    const request={id:1,method:"item/tool/requestUserInput",params:{threadId:"thread",questions:[{id:"q",header:"Q",question:"Continue?",options:[{label:"Yes",description:"Continue"}]}]}};
    receive(request);
    const firstId=(await client.listPendingQuestions())[0]!.id;
    receive(request);
    expect((await client.listPendingQuestions())[0]!.id).toBe(firstId);
    expect(client.getHealth().busy).toBe(true);
    (client as any).process={kill:vi.fn()};
    await client.close();
    expect(await client.listPendingQuestions()).toEqual([]);
    receive(request);
    expect((await client.listPendingQuestions())[0]!.id).not.toBe(firstId);
  });

  it("does not report an interaction resolved until the response write succeeds", async () => {
    const {client,receive} = setup();
    const internal=client as any;
    let callback!: (error?:Error|null)=>void;
    internal.writeResponse=StdioAppServerClient.prototype["writeResponse"].bind(client);
    internal.writeJson=vi.fn((_value:unknown,done:(error?:Error|null)=>void)=>{callback=done;});
    receive({id:42,method:"item/tool/requestUserInput",params:{threadId:"thread",questions:[
      {id:"q",header:"Q",question:"Continue?",options:[{label:"Yes",description:"Continue"}]}
    ]}});
    const requestId=(await client.listPendingQuestions())[0]!.id;
    let settled=false;
    const pending=client.replyQuestion({requestId,answers:[["Yes"]]}).finally(()=>{settled=true;});
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(await client.listPendingQuestions()).toEqual([]);
    const rejected=expect(pending).rejects.toThrow("stream closed");
    callback(new Error("stream closed"));
    await rejected;
    expect(await client.replyQuestion({requestId,answers:[["Yes"]]})).toBe(false);
    expect(internal.writeJson).toHaveBeenCalledTimes(1);
  });

  it("checks a dispatch guard after native session setup and before turn/start", async () => {
    const {client}=setup();
    const internals=client as any;
    internals.getOrCreateThread=vi.fn(async()=>"thread");
    internals.request=vi.fn();
    await expect(client.sendUserMessage({workspaceId:"default",conversationId:"conversation",message:"continue",
      beforeDispatch:()=>{throw new Error("goal paused");}
    })).rejects.toThrow("goal paused");
    expect(internals.request).not.toHaveBeenCalled();
  });
});
