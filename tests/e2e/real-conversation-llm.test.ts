import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {afterEach,describe,expect,it,vi} from "vitest";
import {StdioAppServerClient} from "../../src/backends/appserver/client.js";
import {createCodexBackendAdapter} from "../../src/backends/adapters/codex.js";
import {CodexAssistantStream} from "../../src/backends/codex/assistant-stream.js";
import {ConversationEventProjector} from "../../src/conversations/events.js";
import {loadResolvedEnv} from "../../src/server/runtime-env-setup.js";
import {safeChildEnvironment} from "../../src/config/child-env.js";
import {createTestApp,type TestAppContext} from "../helpers/createTestApp.js";

const liveIt=process.env.REAL_CONVERSATION_LLM_E2E==="1" ? it : it.skip;

describe("real conversation service with a Codex backend",()=>{
  let ctx:TestAppContext|undefined;
  let client:StdioAppServerClient|undefined;
  let isolatedRoot:string|undefined;
  afterEach(async()=>{
    await ctx?.close();
    await client?.close();
    if (isolatedRoot) fs.rmSync(isolatedRoot,{recursive:true,force:true});
    vi.restoreAllMocks();
  });

  liveIt("deduplicates sends, resumes the native session after restart, replays events, and retains history",async()=>{
    const workspace=fs.mkdtempSync(path.join(os.tmpdir(),"nexus-live-conversation-"));
    isolatedRoot=workspace;
    const {env}=loadResolvedEnv();
    // Use the selected installation's actual native executable and login
    // home, not the retired repository-local installation layout.
    const binary=env.CODEX_COMMAND;
    if(path.isAbsolute(binary))expect(fs.existsSync(binary)).toBe(true);
    // Enough text to exercise multiple real streaming checkpoints in the same turn.
    const marker=Array.from({length:24},()=>"NEXUS_CONVERSATION_HTTP_E2E_OK").join(" ");
    const nativeStream=vi.spyOn(CodexAssistantStream.prototype,"observe");
    let projector:ConversationEventProjector|undefined;
    client=new StdioAppServerClient({
      command:binary,args:["app-server"],cwd:workspace,
      env:{...safeChildEnvironment(),CODEX_HOME:env.CODEX_HOME,CODEX_DISABLE_TELEMETRY:"1"},
      resolveThreadId:({workspaceId,conversationId})=>ctx?.store.getBackendSession({workspaceId,conversationId,backendKind:"codex"})?.backendSessionId??null,
      threadStartDeveloperInstructions:"Do not use tools. Respond with only the exact marker requested in the user message.",
      onStreamEvent:(event)=>projector?.onBackendEvent({
        backend:"codex",method:event.method,payloadJson:event.payloadJson
      })
    });
    const backend=createCodexBackendAdapter(client);
    ctx=createTestApp({
      backend:{
        sendUserMessage:(input)=>backend.sendUserMessage({...input,overrides:{
          ...input.overrides,cwd:workspace,approvalPolicy:"never",sandboxMode:"read-only"
        }}),
        resumeConversation:(input)=>backend.resumeConversation(input),
        waitUntilThreadIdle:(input)=>backend.waitUntilThreadIdle(input),
        getActiveTurn:(input)=>backend.getActiveTurn?.(input) ?? Promise.resolve(null),
        getThreadRunState:(input)=>backend.getThreadRunState!(input),
        clearConversationBinding:(input)=>backend.clearConversationBinding!(input),
        listConfiguredBackends:()=>["codex"]
      },
      onConversationSendAccepted:(result)=>projector?.onAccepted(result)
    });
    projector=new ConversationEventProjector(ctx.store,"default",workspace);
    const auth={authorization:"Bearer test-token"};
    const create=await ctx.app.inject({method:"POST",url:"/api/conversations",headers:auth,payload:{}});
    expect(create.statusCode).toBe(201);
    const id=create.json().conversationId as string;
    const base="/api/conversations/"+encodeURIComponent(id);
    const input={clientRequestId:"real-codex-e2e-1",text:`Reply exactly with ${marker} and no other text.`};
    const accepted=await ctx.app.inject({method:"POST",url:base+"/messages",headers:auth,payload:input});
    expect(accepted.statusCode).toBe(202);
    expect(accepted.json().status).toBe("accepted");
    const retried=await ctx.app.inject({method:"POST",url:base+"/messages",headers:auth,payload:input});
    expect(retried.json()).toEqual(accepted.json());

    await vi.waitFor(()=>{
      const messages=ctx!.store.conversations.listMessages("default",id,100);
      expect(messages.some((message)=>message.kind==="assistant" &&
        message.text.trim()===marker && message.phase==="final")).toBe(true);
      expect(ctx!.store.conversations.listTurns("default",id,10))
        .toEqual([expect.objectContaining({status:"completed"})]);
    },{timeout:180_000,interval:750});
    const snapshot=await ctx.app.inject({method:"GET",url:base+"/snapshot",headers:auth});
    expect(snapshot.statusCode).toBe(200);
    expect(snapshot.json().messages).toEqual([
      expect.objectContaining({kind:"user",text:input.text}),
      expect.objectContaining({kind:"assistant",text:marker,phase:"final"})
    ]);
    const cursor=snapshot.json().latestSeq as number;
    expect(cursor).toBeGreaterThanOrEqual(3);
    const events=await ctx.app.inject({method:"GET",url:base+"/events?after=0",headers:auth});
    expect(events.statusCode).toBe(200);
    expect(events.json().events.map((event:{type:string})=>event.type)).toContain("turn.completed");

    // Count actual native fragments and SQLite event rows, not token estimates or disk I/O.
    const nativeDeltas=nativeStream.mock.calls.filter(([method])=>method==="item/agentMessage/delta").length;
    const assistant=ctx.store.conversations.listMessages("default",id,100).find(message=>message.kind==="assistant")!;
    const persisted=ctx.store.conversations.listEvents("default",id,0,1024).filter(event=>
      event.type==="message.upserted" && event.payload.messageId===assistant.messageId);
    const checkpoints=persisted.filter(event=>event.payload.phase==="streaming" || event.payload.phase==="delta").length;
    const finalWrites=persisted.filter(event=>event.payload.phase==="final").length;
    console.info("Native Codex stream measurement",{nativeDeltas,checkpoints,finalWrites});
    expect(nativeDeltas).toBeGreaterThan(0);
    expect(checkpoints).toBeGreaterThan(0);
    expect(checkpoints).toBeLessThanOrEqual(nativeDeltas);
    expect(finalWrites).toBe(1);

    const url=await ctx.app.listen({host:"127.0.0.1",port:0});
    const controller=new AbortController();
    try {
      const response=await fetch(url+base+"/stream?after=0",{
        headers:auth,signal:controller.signal
      });
      expect(response.status).toBe(200);
      const reader=response.body!.getReader();
      let replay="";
      for (let i=0;i<1024 && !replay.includes("event: turn.completed");i++) {
        const next=await reader.read();
        if (next.done) break;
        replay+=new TextDecoder().decode(next.value);
      }
      expect(replay).toContain("event: message.upserted");
      expect(replay).toContain("event: turn.completed");
      await reader.cancel();
    } finally {
      controller.abort();
    }

    // Resume through normal Thread send after restarting only the isolated native process.
    // No explicit legacy resume, implicit target selection, or kick is required.
    expect((await client.restart()).processStarted).toBe(true);
    const continuationMarker="NEXUS_CONTINUATION_OK";
    const continuation={clientRequestId:"real-codex-e2e-2",text:"Reply exactly with "+continuationMarker+" and no other text."};
    const continued=await ctx.app.inject({method:"POST",url:base+"/messages",headers:auth,payload:continuation});
    expect(continued.statusCode,continued.body).toBe(202);
    expect(continued.json()).toMatchObject({status:"accepted",threadId:accepted.json().threadId});
    expect(continued.json().turnId).not.toBe(accepted.json().turnId);
    await vi.waitFor(()=>{
      expect(ctx!.store.conversations.listMessages("default",id,100)).toEqual([
        expect.objectContaining({kind:"user",text:input.text}),
        expect.objectContaining({kind:"assistant",text:marker,phase:"final"}),
        expect.objectContaining({kind:"user",text:continuation.text}),
        expect.objectContaining({kind:"assistant",text:continuationMarker,phase:"final"})
      ]);
      expect(ctx!.store.conversations.listTurns("default",id,10)).toEqual([
        expect.objectContaining({status:"completed"}),expect.objectContaining({status:"completed"})
      ]);
    },{timeout:90_000,interval:750});
    expect(ctx.store.conversations.get("default",id)).toMatchObject({generation:0,executionHeadSessionId:accepted.json().threadId});

    const archived=await ctx.app.inject({method:"PATCH",url:base,headers:auth,payload:{expectedRevision:0,archived:true}});
    expect(archived.statusCode,archived.body).toBe(200);
    const after=await ctx.app.inject({method:"GET",url:base+"/snapshot",headers:auth});
    expect(after.json().conversation.archivedAt).toBeTruthy();
    expect(after.json().conversation).not.toHaveProperty("generation");
    expect(after.json().messages).toHaveLength(4);
    expect(after.json().latestSeq).toBeGreaterThan(cursor);
  },210_000);
});
