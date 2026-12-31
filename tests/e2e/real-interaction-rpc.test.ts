import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { AntigravityClient } from "../../src/backends/antigravity/client.js";
import { StdioAppServerClient } from "../../src/backends/appserver/client.js";
import { createCodexBackendAdapter } from "../../src/backends/adapters/codex.js";
import type { AgentBackendPort } from "../../src/backends/port.js";
import type { ApprovalRequestEvent } from "../../src/backends/appserver/client.js";
import { safeChildEnvironment } from "../../src/config/child-env.js";
import { ConversationEventProjector } from "../../src/conversations/events.js";
import { loadResolvedEnv } from "../../src/server/runtime-env-setup.js";
import { registerBackendApprovalRequest } from "../../src/server/approval-dispatch.js";
import { createTestApp } from "../helpers/createTestApp.js";

const liveIt = process.env.REAL_INTERACTION_RPC_E2E === "1" ? it : it.skip;

liveIt.each(["codex", "antigravity"] as const)("real %s: lost permission response write confirmation", async kind => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-native-interaction-"));
  let backend: AgentBackendPort;
  let projector: ConversationEventProjector;
  const nativeResolved: Array<Record<string, unknown>> = [];
  const ctx = createTestApp({
    env:{AGENT_BACKEND:kind},
    backend:{
      kind,listConfiguredBackends:()=>[kind],
      getCapabilities:input=>backend.getCapabilities!(input),
      sendUserMessage:input=>backend.sendUserMessage({...input,overrides:{...input.overrides,cwd,
        ...(kind==="codex"?{approvalPolicy:"on-request" as const,sandboxMode:"read-only" as const}:{})}}),
      resumeConversation:input=>backend.resumeConversation(input),
      waitUntilThreadIdle:input=>backend.waitUntilThreadIdle(input),
      getThreadRunState:input=>backend.getThreadRunState!(input),
      submitApproval:input=>backend.submitApproval(input),
      listModels:input=>backend.listModels(input)
    },
    onConversationSendAccepted:result=>projector.onAccepted(result)
  });
  projector = new ConversationEventProjector(ctx.store,"default",cwd);
  const event=(raw:{method:string;payloadJson:string})=>{
    if(raw.method==="serverRequest/resolved")nativeResolved.push(JSON.parse(raw.payloadJson));
    projector.onBackendEvent({backend:kind,...raw});
  };
  const register=async(event:ApprovalRequestEvent)=>{
    await registerBackendApprovalRequest({event,store:ctx.store,approvalManager:ctx.approvalManager,eventBus:ctx.eventBus});
  };
  let client:StdioAppServerClient|AntigravityClient;
  if(kind==="codex"){
    const {env}=loadResolvedEnv();
    client=new StdioAppServerClient({command:env.CODEX_COMMAND,args:["app-server"],cwd,
      env:{...safeChildEnvironment(),CODEX_HOME:env.CODEX_HOME,CODEX_DISABLE_TELEMETRY:"1"},
      resolveThreadId:({workspaceId,conversationId})=>ctx.store.getBackendSession({workspaceId,conversationId,backendKind:"codex"})?.backendSessionId??null,
      onApprovalRequest:request=>{void register(request);},onStreamEvent:event});
    backend=createCodexBackendAdapter(client);
  }else{
    client=new AntigravityClient({command:process.env.ANTIGRAVITY_COMMAND??"agy",cwd,nexusHome:path.join(cwd,"nexus"),env:safeChildEnvironment(),
      settings:()=>({approvalPolicy:"on-request",terminalSandbox:true}),sessions:ctx.store,onEvent:event,onApprovalRequest:register,
      onApprovalClosed:key=>{ctx.approvalManager.orphan(key);}});
    backend=client;
  }
  const request=async(method:"GET"|"POST"|"PATCH",url:string,payload?:object)=>{
    const result=await ctx.app.inject({method,url,headers:{authorization:"Bearer test-token"},...(payload?{payload}:{})});
    return {code:result.statusCode,body:result.json()};
  };
  let release:(()=>void)|undefined;
  let restore:(()=>void)|undefined;
  try{
    const catalog=await backend.listModels({});
    const model=catalog.data.find(model=>model.isDefault)??catalog.data[0]!;
    expect(model).toBeDefined();
    const created=await request("POST","/api/conversations",{});
    expect(created.code).toBe(201);
    const id=created.body.conversationId,base="/api/conversations/"+id;
    const settings=(await request("GET",base+"/settings")).body;
    expect((await request("PATCH",base+"/settings",{expectedRevision:settings.revision,backend:kind,model:model.model})).code).toBe(200);
    const command="printf NEXUS_RPC_PERMISSION_PROBE";
    const instruction=kind==="codex"
      ?"Use exec_command with sandbox_permissions=require_escalated so this test gets a native permission request."
      :"Use the native terminal tool with SafeToAutoRun=false (request user permission rather than auto-run).";
    const sent=await request("POST",base+"/messages",{clientRequestId:"permission-test",text:
      `Only attempt this harmless exact shell command: \`${command}\`. ${instruction} Do not use any other tools or edit files. If permission is declined, stop without retrying.`});
    expect(sent.code).toBe(202);
    let approval:any;
    await vi.waitFor(async()=>{
      approval=(await request("GET",base+"/interactions")).body.interactions.find((item:any)=>item.kind==="approval"&&item.status==="pending");
      expect(approval).toBeDefined();
    },{timeout:45000,interval:500});
    const internal=client as any;
    const stdin=kind==="codex"?internal.process.stdin:internal.connected.rpc.child.stdin;
    const nativeId=kind==="codex"?internal.pendingApprovalByKey.get(approval.id):undefined;
    const write=stdin.write.bind(stdin);
    let writes=0;
    let responseId:unknown;
    const spy=vi.spyOn(stdin,"write").mockImplementation((...args:any[])=>{
      const msg=JSON.parse(String(args[0]));
      const match=kind==="codex"?msg.id===nativeId&&msg.method===undefined&&msg.result!==undefined
        :msg.method===undefined&&msg.result?.outcome!==undefined;
      if(!match)return write(...args);
      writes++;
      responseId=msg.id;
      const done=args[1] as (error?:Error|null)=>void;
      return write(args[0],(error?:Error|null)=>{
        release=()=>{release=undefined;done(error??new Error("test: lost local write completion after dispatch"));};
      });
    });
    restore=()=>spy.mockRestore();
    // Never grant any permission in this experiment.
    const resolve=()=>request("POST",base+"/interactions/"+encodeURIComponent(approval.id)+"/resolve",{kind:"approval",decision:"decline"});
    const resolving=resolve();
    try{
      await vi.waitFor(()=>expect(release).toBeDefined());
      expect(ctx.store.getApprovalByRequestKey(approval.id)).toMatchObject({status:"forwarding",attemptedDecision:"decline"});
      expect(await resolve()).toEqual({code:202,body:{status:"forwarding"}});
      // Observe an actual native execution ending while the local response
      // callback is still held. The end alone does not prove the exact decision.
      await vi.waitFor(()=>{
        const turn=ctx.store.conversations.listTurns("default",id,20).find(turn=>turn.turnId===sent.body.turnId);
        expect(["completed","interrupted","failed"]).toContain(turn?.status);
      },{timeout:45000,interval:500});
    }finally{release?.();}
    expect(await resolving).toEqual({code:503,body:{error:"approval_resolution_uncertain"}});
    expect(ctx.store.getApprovalByRequestKey(approval.id)).toMatchObject({status:"uncertain",attemptedDecision:"decline"});
    expect(await resolve()).toEqual({code:409,body:{error:"approval_resolution_uncertain"}});
    expect(writes).toBe(1);
    const matchingResolved=nativeResolved.filter(event=>event.requestId===responseId&&event.threadId===sent.body.threadId);
    if(kind==="codex")expect(matchingResolved).toHaveLength(1);
    console.info("Native RPC response loss",{kind,writes,nativeResolved:matchingResolved.length,
      nativeResolvedKeys:matchingResolved.map(event=>Object.keys(event).sort()),
      turn:ctx.store.conversations.listTurns("default",id,20).find(turn=>turn.turnId===sent.body.turnId)?.status,
      approval:ctx.store.getApprovalByRequestKey(approval.id)?.status});
  }finally{
    release?.();
    restore?.();
    try{await client.close();}finally{await ctx.close();fs.rmSync(cwd,{recursive:true,force:true});}
  }
},120000);
