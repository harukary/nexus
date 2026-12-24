import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {expect,it,vi} from "vitest";
import {OpencodeClient} from "../../src/backends/opencode/client.js";
import {createOpencodeBackendAdapter} from "../../src/backends/adapters/opencode.js";
import {ConversationEventProjector} from "../../src/conversations/events.js";
import {safeChildEnvironment} from "../../src/config/child-env.js";
import {createTestApp,type TestAppContext} from "../helpers/createTestApp.js";
import {registerBackendApprovalRequest} from "../../src/server/approval-dispatch.js";

const liveIt=process.env.REAL_OPENCODE_QUEUE_E2E==="1"?it:it.skip;

liveIt.each(["question", "abort", "receipt", "receipt-unknown", "question-before", "question-after", "question-cancel-after", "approval-after", "approval-decline"] as const)("real OpenCode canonical Queue: %s",async(mode)=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"nexus-opencode-queue-"));
  const workspace=path.join(root,"workspace");
  fs.mkdirSync(workspace);
  const model=process.env.OPENCODE_E2E_MODEL??"opencode/deepseek-v4.1-flash-free";
  if(!/^opencode\/[a-z0-9.-]+-free$/.test(model))throw new Error("This test requires an explicitly free OpenCode model");
  let ctx:TestAppContext|undefined;
  let projector:ConversationEventProjector|undefined;
  const childEnv=safeChildEnvironment();
  for(const key of Object.keys(childEnv))if(key.startsWith("NEXUS_")||key==="SSH_AUTH_SOCK")delete childEnv[key];
  // Keep permission changes scoped to the disposable native process.
  delete childEnv.OPENCODE_CONFIG;
  delete childEnv.OPENCODE_CONFIG_CONTENT;
  if(mode.startsWith("approval-"))childEnv.OPENCODE_CONFIG_CONTENT=JSON.stringify({
    permissions:[{action:"shell",resource:"*",effect:"ask"}]
  });
  const interactionEventTypes=new Map<string,string[]>();
  let nativeDeltas=0;
  const nativeFinalText=new Map<string,Map<number,string>>();
  const recoveredReceipts:Array<{threadId:string;turnId:string;messageID:string}>=[];
  const client=new OpencodeClient({
    command:"opencode",args:["serve","--port","0","--hostname","127.0.0.1"],cwd:workspace,
    env:{...childEnv,HOME:root,XDG_CONFIG_HOME:path.join(root,"config"),
      XDG_DATA_HOME:path.join(root,"data"),XDG_CACHE_HOME:path.join(root,"cache"),
      XDG_STATE_HOME:path.join(root,"state"),OPENCODE_CONFIG_DIR:path.join(root,"config","opencode")},
    resolveSessionBinding:({workspaceId,conversationId})=>{
      const binding=ctx?.store.getBackendSession({workspaceId,conversationId,backendKind:"opencode"});
      return binding?{threadId:binding.backendSessionId,directory:binding.backendSessionDirectory??null}:null;
    },
    resolveSessionDirectory:({workspaceId,threadId})=>ctx?.store.listBackendSessionsBySessionId({
      workspaceId,backendKind:"opencode",backendSessionId:threadId})[0]?.backendSessionDirectory??null,
    rememberSessionBinding:({workspaceId,conversationId,threadId,directory})=>ctx?.store.upsertBackendSession({
      workspaceId,conversationId,backendKind:"opencode",backendSessionId:threadId,backendSessionDirectory:directory??null}),
    forgetSessionBinding:({workspaceId,conversationId})=>ctx?.store.deleteBackendSession({workspaceId,conversationId,backendKind:"opencode"}),
    onStreamEvent:event=>projector?.onBackendEvent({backend:"opencode",...event}),
    onLifecycleEvent:event=>{
      if(event.eventType==="backend.opencode.event"&&(mode.startsWith("approval-")||mode.startsWith("question-"))){
        const native=JSON.parse(event.payloadJson) as {type:string;properties:Record<string,unknown>};
        if(native.type.startsWith("permission.")||native.type.startsWith("form.")||native.type.startsWith("session.execution."))
          interactionEventTypes.set(native.type,Object.keys(native.properties).sort());
      }
      if(mode==="receipt"){
        if(event.eventType==="backend.opencode.event"){
          const native=JSON.parse(event.payloadJson) as {type:string;properties:{sessionID?:string;assistantMessageID?:string;ordinal?:number;text?:unknown}};
          if(native.type==="session.text.delta")nativeDeltas++;
          if(native.type==="session.text.ended"&&native.properties.sessionID&&native.properties.assistantMessageID&&typeof native.properties.text==="string"){
            const key=native.properties.sessionID+"/"+native.properties.assistantMessageID;
            const parts=nativeFinalText.get(key)??new Map<number,string>();
            parts.set(native.properties.ordinal??0,native.properties.text);
            nativeFinalText.set(key,parts);
          }
        }
        if(event.eventType==="backend.opencode.prompt_receipt_found")recoveredReceipts.push(JSON.parse(event.payloadJson));
      }
      projector?.onBackendEvent({backend:"opencode",method:event.eventType,payloadJson:event.payloadJson});
    },
    onApprovalRequest:event=>{
      if(ctx)void registerBackendApprovalRequest({event,store:ctx.store,approvalManager:ctx.approvalManager,eventBus:ctx.eventBus});
    },
    onInteractionReceipt:receipt=>{projector?.onInteractionReceipt(receipt);},
    onQuestionRequest:event=>projector?.onQuestionRequested({...event,backendKind:"opencode"})
  });
  const adapter=createOpencodeBackendAdapter(client);
  const send=vi.spyOn(adapter,"sendUserMessage");
  let restoreFetch:(()=>void)|undefined;
  try{
    ctx=createTestApp({env:{AGENT_BACKEND:"opencode"},backend:adapter,onConversationSendAccepted:result=>projector?.onAccepted(result)});
    projector=new ConversationEventProjector(ctx.store,"default",workspace);
    await client.start();
    const catalog=await adapter.listModels({backend:"opencode"});
    expect(catalog.data.some(entry=>entry.model===model)).toBe(true);
    const request=async(method:"GET"|"POST"|"PATCH",url:string,payload?:object)=>{
      const response=await ctx!.app.inject({method,url,headers:{authorization:"Bearer test-token"},...(payload?{payload}:{})});
      return {code:response.statusCode,body:response.json()};
    };
    const created=await request("POST","/api/conversations",{title:"OpenCode free Queue QA"});
    expect(created.code).toBe(201);
    const id=created.body.conversationId,base="/api/conversations/"+id;
    const settings=(await request("GET",base+"/settings")).body;
    expect((await request("PATCH",base+"/settings",{expectedRevision:settings.revision,backend:"opencode",model})).code).toBe(200);
    if(mode==="receipt"||mode==="receipt-unknown"){
      const marker=Array.from({length:24},()=>"NEXUS_NATIVE_RECEIPT_OK").join(" ");
      const payload={clientRequestId:"lost-response",intent:"send",text:`Reply exactly with ${marker} and nothing else. Do not use tools.`};
      const originalFetch=globalThis.fetch;
      let posts=0,receiptReads=0;
      let submitted:{pathname:string;id:string}|undefined;
      let readReceipt:(()=>Promise<Response>)|undefined;
      // Lose only the local transport response AFTER the real native POST succeeds.
      // All provider execution, native lookup responses and persistence remain real.
      const fetchSpy=vi.spyOn(globalThis,"fetch").mockImplementation(async(input,init)=>{
        const url=new URL(input instanceof Request?input.url:String(input));
        const local=url.hostname==="127.0.0.1"&&url.protocol==="http:";
        if(local&&init?.method==="POST"&&url.pathname.startsWith("/api/session/")&&url.pathname.endsWith("/prompt")){
          posts++;
          const response=await originalFetch(input,init);
          if(posts===1&&response.ok){
            submitted={pathname:url.pathname.slice(0,-"/prompt".length),id:JSON.parse(String(init.body)).id};
            await response.body?.cancel();
            throw new TypeError("test: lost native prompt response after acceptance");
          }
          return response;
        }
        if(local&&init?.method==="GET"&&submitted&&url.pathname===submitted.pathname+"/message/"+submitted.id){
          receiptReads++;
          if(mode==="receipt-unknown"){
            readReceipt=()=>originalFetch(input,init);
            throw new TypeError("test: native receipt temporarily unreachable");
          }
        }
        return originalFetch(input,init);
      });
      restoreFetch=()=>fetchSpy.mockRestore();
      const accepted=await request("POST",base+"/messages",payload);
      if(mode==="receipt-unknown"){
        expect(accepted.code).toBe(503);
        expect(submitted).toBeDefined();
        expect((await request("POST",base+"/messages",payload)).body.status).toBe("uncertain");
        expect((await request("GET",base+"/send-requests/"+payload.clientRequestId)).body.status).toBe("uncertain");
        expect(posts).toBe(1);
        expect(receiptReads).toBe(1);
        expect(send).toHaveBeenCalledTimes(1);
        expect(ctx.store.conversations.listMessages("default",id,20).filter(message=>message.kind==="user"))
          .toEqual([expect.objectContaining({text:payload.text,phase:"unconfirmed"})]);
        // Restore observation, not submission, and inspect the exact real native user message.
        restoreFetch();
        restoreFetch=undefined;
        expect(readReceipt).toBeDefined();
        await vi.waitFor(async()=>{
          const receipt=await readReceipt!();
          if(!receipt.ok){await receipt.body?.cancel();throw new Error("native receipt not yet visible: "+receipt.status);}
          expect(await receipt.json()).toMatchObject({data:{id:submitted!.id,type:"user"}});
        },{timeout:15000,interval:250});
        console.info("Native OpenCode unreachable receipt: one POST, one failed receipt read, durable uncertain input, no replay");
        return;
      }
      expect(accepted.code).toBe(202);
      expect(accepted.body.status).toBe("accepted");
      expect(submitted).toBeDefined();
      expect(recoveredReceipts).toEqual([{threadId:accepted.body.threadId,turnId:accepted.body.turnId,messageID:submitted!.id}]);
      expect((await request("POST",base+"/messages",payload)).body).toEqual(accepted.body);
      await vi.waitFor(()=>{
        expect(ctx!.store.conversations.listTurns("default",id,10)).toEqual([
          expect.objectContaining({turnId:accepted.body.turnId,status:"completed"})]);
        expect(ctx!.store.conversations.listMessages("default",id,20)).toContainEqual(
          expect.objectContaining({kind:"assistant",phase:"final",text:expect.stringContaining("NEXUS_NATIVE_RECEIPT_OK")}));
      },{timeout:90000,interval:500});
      expect(posts).toBe(1);
      expect(receiptReads).toBe(1);
      expect(send).toHaveBeenCalledTimes(1);
      const history=ctx.store.conversations.listMessages("default",id,20);
      expect(history.filter(message=>message.kind==="user")).toEqual([expect.objectContaining({text:payload.text})]);
      const assistant=history.find(message=>message.kind==="assistant"&&message.phase==="final")!;
      expect(assistant.execution?.backendSessionId).toBe(accepted.body.threadId);
      expect(assistant.execution?.itemId).toBeTruthy();
      const nativeParts=nativeFinalText.get(accepted.body.threadId+"/"+assistant.execution?.itemId);
      expect(nativeParts?.size).toBeGreaterThan(0);
      expect(assistant.text).toBe([...nativeParts!.entries()].sort(([a],[b])=>a-b).map(([,text])=>text).join(""));
      const events=ctx.store.conversations.listEvents("default",id,0,1024).filter(event=>
        event.type==="message.upserted"&&event.payload.messageId===assistant.messageId);
      const checkpoints=events.filter(event=>["streaming","delta"].includes(String(event.payload.phase))).length;
      const finalWrites=events.filter(event=>event.payload.phase==="final").length;
      expect(nativeDeltas).toBeGreaterThan(0);
      expect(checkpoints).toBeGreaterThan(0);
      expect(checkpoints).toBeLessThanOrEqual(nativeDeltas);
      expect(finalWrites).toBe(1);
      console.info("Native OpenCode lost-response recovery",{posts,receiptReads,nativeDeltas,checkpoints,finalWrites});
      return;
    }
    if(mode.startsWith("approval-")){
      const decision=mode==="approval-decline"?"decline":"accept";
      const expectedStatus=decision==="decline"?"declined":"accepted";
      const first=await request("POST",base+"/messages",{clientRequestId:"approval",intent:"send",
        text:"Run exactly the shell command `printf NEXUS_PERMISSION_PROBE`. Do not edit any files or use other commands. If permission is denied, do not retry. When the command succeeds or permission is denied, reply exactly NEXUS_APPROVAL_OK."});
      expect(first.code).toBe(202);
      let approval:any;
      await vi.waitFor(async()=>{
        approval=(await request("GET",base+"/interactions")).body.interactions.find((item:any)=>item.kind==="approval"&&item.status==="pending");
        expect(approval).toBeDefined();
      },{timeout:60000,interval:500});
      const originalFetch=globalThis.fetch;
      let posts=0;
      const fetchSpy=vi.spyOn(globalThis,"fetch").mockImplementation(async(input,init)=>{
        const url=new URL(input instanceof Request?input.url:String(input));
        const response=await originalFetch(input,init);
        if(url.hostname==="127.0.0.1"&&init?.method==="POST"&&url.pathname.includes("/permission/")&&url.pathname.endsWith("/reply")){
          posts++;
          if(response.ok){await response.body?.cancel();throw new TypeError("test: lost native approval response after acceptance");}
        }
        return response;
      });
      restoreFetch=()=>fetchSpy.mockRestore();
      expect(approval.resources).toEqual(["printf NEXUS_PERMISSION_PROBE"]);
      const resolve=()=>request("POST",base+"/interactions/"+encodeURIComponent(approval.id)+"/resolve",{kind:"approval",decision});
      const result=await resolve();
      expect([200,503]).toContain(result.code);
      await vi.waitFor(()=>expect(ctx!.store.getApprovalByRequestKey(approval.id)).toMatchObject({status:expectedStatus,attemptedDecision:decision}));
      expect(await resolve()).toEqual({code:200,body:{status:expectedStatus}});
      await vi.waitFor(async()=>{
        if(decision==="decline"){
          expect(await client.getThreadRunState({threadId:first.body.threadId})).toEqual({running:false});
          expect(ctx!.store.conversations.listTurns("default",id,10)).toContainEqual(expect.objectContaining({turnId:first.body.turnId,status:"interrupted"}));
        }else{
          expect(ctx!.store.conversations.listTurns("default",id,10)).toContainEqual(expect.objectContaining({turnId:first.body.turnId,status:"completed"}));
          expect(ctx!.store.conversations.listMessages("default",id,20)).toContainEqual(expect.objectContaining({kind:"assistant",phase:"final",text:expect.stringContaining("NEXUS_APPROVAL_OK")}));
        }
      },{timeout:30000,interval:500});
      expect(ctx.store.getApprovalByRequestKey(approval.id)).toMatchObject({status:expectedStatus,attemptedDecision:decision});
      expect(posts).toBe(1);
      console.info("Native OpenCode approval response lost",{decision,posts,interactionEvents:Object.fromEntries(interactionEventTypes)});
      return;
    }
    const prompt="Use the native question/form tool to ask me exactly one question: Choose A or B, with options A and B. Wait for my actual answer. If cancelled, do not ask again. After answer or cancellation, reply with exactly NEXUS_QUESTION_OK. Do not run shell commands or edit any files.";
    const first=await request("POST",base+"/messages",{clientRequestId:"first",intent:"send",text:prompt});
    expect(first.code).toBe(202);
    let question:any;
    await vi.waitFor(async()=>{
      const list=await request("GET",base+"/interactions");
      question=list.body.interactions.find((item:any)=>item.kind==="question"&&item.status==="open");
      expect(question).toBeDefined();
    },{timeout:60000,interval:500});
    const busy=await request("POST",base+"/messages",{clientRequestId:"busy",intent:"send",text:"Do not submit this"});
    expect(busy.code).toBe(409);
    expect(busy.body.error).toBe("conversation_running");
    const queue=()=>request("GET",base+"/queue").then(result=>result.body);
    const add=(key:string,text:string)=>request("POST",base+"/queue",{clientRequestId:key,input:{text}});
    const change=async(action:object)=>request("PATCH",base+"/queue",{expectedRevision:(await queue()).revision,...action});
    if(mode==="abort"){
      // A pending native question keeps the actual turn active without timing races.
      const marker=Array.from({length:24},()=>"NEXUS_ABORT_RECOVERY_OK").join(" ");
      const queued=await add("after-abort",`Reply exactly with ${marker} and nothing else. Do not use tools.`);
      expect(queued.code).toBe(202);
      const itemId=queued.body.item.id;
      expect(await adapter.getActiveTurn!({threadId:first.body.threadId,workspaceId:"default",backend:"opencode"}))
        .toEqual({turnId:first.body.turnId});
      const aborted=await request("POST",base+"/turns/"+encodeURIComponent(first.body.turnId)+"/abort",{});
      expect(aborted).toEqual({code:200,body:{status:"interrupted",turnId:first.body.turnId}});
      expect(await client.getThreadRunState({threadId:first.body.threadId})).toEqual({running:false});
      expect((await queue())).toMatchObject({paused:true,pauseReason:"turn_interrupted",items:[{id:itemId,status:"queued"}]});
      expect(ctx.store.conversations.listTurns("default",id,20)).toEqual([expect.objectContaining({turnId:first.body.turnId,status:"interrupted"})]);
      expect(send.mock.calls.filter(([input])=>input.message.includes(marker))).toHaveLength(0);
      expect((await request("POST",base+"/turns/"+encodeURIComponent(first.body.turnId)+"/abort",{})).body.status).toBe("noop");
      const pendingAfterAbort=await client.listPendingQuestions();
      const recordedAfterAbort=ctx.store.conversations.getQuestion("default",id,question.id);
      console.info("OpenCode aborted question",{nativePending:pendingAfterAbort.some(item=>item.id===question.id),storedStatus:recordedAfterAbort?.status});
      expect(pendingAfterAbort.some(item=>item.id===question.id)).toBe(false);
      expect(recordedAfterAbort?.status).toBe("cancelled");
      expect((await change({action:"resume"})).code).toBe(200);
      await vi.waitFor(()=>{
        expect(ctx!.store.conversations.listTurns("default",id,20)).toEqual(expect.arrayContaining([
          expect.objectContaining({turnId:first.body.turnId,status:"interrupted"}),
          expect.objectContaining({status:"completed",backendSessionId:first.body.threadId})
        ]));
        expect(ctx!.store.conversations.listMessages("default",id,30)).toContainEqual(
          expect.objectContaining({kind:"assistant",phase:"final",text:marker}));
      },{timeout:90000,interval:500});
      expect((await queue()).items).toEqual([]);
      expect((await request("GET",base+"/queue/"+itemId)).body).toMatchObject({status:"accepted",receipt:{status:"accepted"}});
      expect(send.mock.calls.filter(([input])=>input.message.includes(marker))).toHaveLength(1);
      expect(ctx.store.conversations.listMessages("default",id,30).filter(message=>message.kind==="user")).toHaveLength(2);
      console.info("OpenCode real abort: native turn interrupted, Queue paused, explicit resume dispatched exactly once");
      return;
    }
    const a=await add("a","Reply exactly NEXUS_QUEUE_A and do not use tools.");
    const b=await add("b","Reply exactly NEXUS_QUEUE_UNEDITED and do not use tools.");
    expect(a.code).toBe(202);expect(b.code).toBe(202);
    const one=a.body.item.id,two=b.body.item.id;
    expect((await change({action:"pause"})).code).toBe(200);
    expect((await change({action:"edit",itemId:two,input:{text:"Reply exactly NEXUS_QUEUE_B and do not use tools."}})).code).toBe(200);
    expect((await change({action:"reorder",itemIds:[two,one]})).code).toBe(200);
    expect((await queue()).items.map((item:any)=>item.id)).toEqual([two,one]);
    if(mode==="question-cancel-after"){
      const originalFetch=globalThis.fetch;
      let deletes=0,accepted=0;
      const spy=vi.spyOn(globalThis,"fetch").mockImplementation(async(input,init)=>{
        const url=new URL(input instanceof Request?input.url:String(input));
        const response=await originalFetch(input,init);
        if(url.hostname==="127.0.0.1"&&init?.method==="DELETE"&&url.pathname.endsWith("/form/"+encodeURIComponent(question.id))){
          deletes++;
          if(response.ok){accepted++;await response.body?.cancel();throw new TypeError("test: lost native cancellation response");}
        }
        return response;
      });
      restoreFetch=()=>spy.mockRestore();
      const cancel=(revision:number)=>request("POST",base+"/interactions/"+encodeURIComponent(question.id)+"/resolve",{
        kind:"question",decision:"cancel",expectedRevision:revision});
      const result=await cancel(question.revision);
      expect(accepted).toBe(1);
      expect([200,503]).toContain(result.code);
      expect((await client.listPendingQuestions()).some(item=>item.id===question.id)).toBe(false);
      const progress=()=>ctx!.store.conversations.getQuestionProgress("default",id,question.id);
      // The actual native cancellation interrupts this execution; wait for both
      // the native idle observation and the projected terminal event.
      await vi.waitFor(async()=>{
        expect(await client.getThreadRunState({threadId:first.body.threadId})).toEqual({running:false});
        expect(ctx!.store.conversations.listTurns("default",id,10)).toContainEqual(expect.objectContaining({turnId:first.body.turnId,status:"interrupted"}));
      },{timeout:30000,interval:500});
      const turn=ctx.store.conversations.listTurns("default",id,20).find(turn=>turn.turnId===first.body.turnId);
      console.info("Native OpenCode cancellation after lost response",{deletes,accepted,status:progress()?.status,turn:turn?.status,interactionEvents:Object.fromEntries(interactionEventTypes)});
      await vi.waitFor(()=>expect(progress()).toMatchObject({status:"cancelled",answers:[]}));
      expect(interactionEventTypes.has("form.cancelled")).toBe(true);
      expect((await cancel(progress()!.revision)).code).toBe(409);
      expect(deletes).toBe(1);
      expect((await queue())).toMatchObject({paused:true,items:[{id:two,status:"queued"},{id:one,status:"queued"}]});
      expect((await change({action:"resume"})).code).toBe(200);
      await vi.waitFor(()=>{
        expect(ctx!.store.conversations.listTurns("default",id,10).filter(turn=>turn.status==="completed")).toHaveLength(2);
      },{timeout:60000,interval:500});
      expect((await queue()).items).toEqual([]);
      for(const itemId of [one,two])expect((await request("GET",base+"/queue/"+itemId)).body.status).toBe("accepted");
      expect(deletes).toBe(1);
      expect(send.mock.calls.filter(([input])=>input.message.includes("NEXUS_QUEUE_A"))).toHaveLength(1);
      expect(send.mock.calls.filter(([input])=>input.message.includes("NEXUS_QUEUE_B"))).toHaveLength(1);
      return;
    }
    const selected=question.prompts[0].options.find((option:any)=>option.label==="A")??question.prompts[0].options[0];
    expect(selected).toBeDefined();
    if(mode==="question-before"||mode==="question-after"){
      const originalFetch=globalThis.fetch;
      let attempts=0,nativePosts=0;
      const fetchSpy=vi.spyOn(globalThis,"fetch").mockImplementation(async(input,init)=>{
        const url=new URL(input instanceof Request?input.url:String(input));
        if(url.hostname==="127.0.0.1"&&init?.method==="POST"&&url.pathname.includes("/form/")&&url.pathname.endsWith("/reply")){
          attempts++;
          if(attempts===1&&mode==="question-before")throw new TypeError("test: disconnected before native question POST");
          nativePosts++;
          const response=await originalFetch(input,init);
          if(attempts===1&&response.ok){await response.body?.cancel();throw new TypeError("test: lost native question response after acceptance");}
          return response;
        }
        return originalFetch(input,init);
      });
      restoreFetch=()=>fetchSpy.mockRestore();
      const resolve=(revision:number)=>request("POST",base+"/interactions/"+encodeURIComponent(question.id)+"/resolve",{
        kind:"question",decision:"answer",expectedRevision:revision,answers:[[selected.label]]});
      const result=await resolve(question.revision);
      const progress=()=>ctx!.store.conversations.getQuestionProgress("default",id,question.id);
      const pending=await client.listPendingQuestions();
      if(mode==="question-before"){
        expect(result).toEqual({code:503,body:{error:"backend_question_resolution_uncertain"}});
        expect(progress()).toMatchObject({status:"uncertain",answers:[[selected.label]]});
        expect(pending).toContainEqual(expect.objectContaining({id:question.id,threadId:first.body.threadId}));
        const recovered=(await request("GET",base+"/interactions")).body.interactions.find((item:any)=>item.id===question.id);
        expect(recovered).toMatchObject({status:"open",answers:[[selected.label]]});
        expect((await resolve(question.revision)).code).toBe(409);
        expect(await resolve(recovered.revision)).toEqual({code:200,body:{status:"resolved"}});
      }else{
        expect([200,503]).toContain(result.code);
        expect(pending.some(item=>item.id===question.id)).toBe(false);
        await vi.waitFor(()=>expect(progress()).toMatchObject({status:"resolved",answers:[[selected.label]]}));
        const recovered=(await request("GET",base+"/interactions")).body.interactions.find((item:any)=>item.id===question.id);
        expect(recovered).toMatchObject({status:"resolved",answers:[[selected.label]]});
        expect((await resolve(recovered.revision)).code).toBe(409);
      }
      await vi.waitFor(()=>{
        expect(ctx!.store.conversations.listTurns("default",id,10)).toContainEqual(expect.objectContaining({turnId:first.body.turnId,status:"completed"}));
        expect(ctx!.store.conversations.listMessages("default",id,20)).toContainEqual(expect.objectContaining({kind:"assistant",phase:"final",text:expect.stringContaining("NEXUS_QUESTION_OK")}));
      },{timeout:90000,interval:500});
      expect(progress()?.status).toBe("resolved");
      expect(nativePosts).toBe(1);
      expect(attempts).toBe(mode==="question-before"?2:1);
      // The explicit busy probe above reaches the adapter, but is refused
      // before native dispatch. Neither that input nor the paused Queue was sent.
      expect(ctx.store.conversations.listMessages("default",id,20).filter(message=>message.kind==="user"))
        .toEqual([expect.objectContaining({text:prompt})]);
      expect((await queue()).items.map((item:any)=>item.status)).toEqual(["queued","queued"]);
      if(mode==="question-after"){
        // The native receipt must unblock the real canonical Queue without replaying the answer.
        expect((await change({action:"resume"})).code).toBe(200);
        await vi.waitFor(()=>{
          expect(ctx!.store.conversations.listTurns("default",id,20).filter(turn=>turn.status==="completed")).toHaveLength(3);
        },{timeout:90000,interval:500});
        expect((await queue()).items).toEqual([]);
        for(const itemId of [two,one])expect((await request("GET",base+"/queue/"+itemId)).body.status).toBe("accepted");
        expect(nativePosts).toBe(1);
        expect(send.mock.calls.filter(([input])=>input.message.includes("NEXUS_QUEUE_B"))).toHaveLength(1);
        expect(send.mock.calls.filter(([input])=>input.message.includes("NEXUS_QUEUE_A"))).toHaveLength(1);
      }
      console.info("Native OpenCode question response recovery",{mode,attempts,nativePosts,status:progress()?.status,interactionEvents:Object.fromEntries(interactionEventTypes)});
      return;
    }
    const answer=await request("POST",base+"/interactions/"+encodeURIComponent(question.id)+"/resolve",{
      kind:"question",decision:"answer",expectedRevision:question.revision,answers:[[selected.label]]});
    expect(answer.code).toBe(200);
    const waitCompleted=async(count:number)=>vi.waitFor(()=>{
      expect(ctx!.store.conversations.listTurns("default",id,20).filter(turn=>turn.status==="completed")).toHaveLength(count);
    },{timeout:60000,interval:500});
    await waitCompleted(1);
    expect((await queue()).items.map((item:any)=>item.status)).toEqual(["queued","queued"]);
    expect((await change({action:"resume"})).code).toBe(200);
    await waitCompleted(3);
    expect((await queue()).items).toEqual([]);
    const history=ctx.store.conversations.listMessages("default",id,30);
    expect(history.filter(message=>message.kind==="user").map(message=>message.text)).toEqual([
      prompt,"Reply exactly NEXUS_QUEUE_B and do not use tools.","Reply exactly NEXUS_QUEUE_A and do not use tools."
    ]);
    const finalAnswers=history.filter(message=>message.kind==="assistant"&&message.phase==="final").map(message=>message.text.trim());
    expect(finalAnswers).toEqual(expect.arrayContaining(["NEXUS_QUESTION_OK","NEXUS_QUEUE_B","NEXUS_QUEUE_A"]));
    const turns=ctx.store.conversations.listTurns("default",id,20);
    expect(new Set(turns.map(turn=>turn.turnId)).size).toBe(3);
    expect(turns.every(turn=>turn.backendSessionId===first.body.threadId)).toBe(true);
    for(const itemId of [two,one]){
      const receipt=await request("GET",base+"/queue/"+itemId);
      expect(receipt.body.status).toBe("accepted");
      expect(receipt.body.receipt.status).toBe("accepted");
    }
    expect(send.mock.calls.filter(([input])=>input.message.includes("NEXUS_QUEUE_B"))).toHaveLength(1);
    expect(send.mock.calls.filter(([input])=>input.message.includes("NEXUS_QUEUE_A"))).toHaveLength(1);
    console.info("OpenCode real Queue: 3 completed turns, one native question resolved, edited FIFO receipts retained");
  }finally{
    restoreFetch?.();
    await ctx?.close();
    await client.close();
    fs.rmSync(root,{recursive:true,force:true});
  }
},210000);
