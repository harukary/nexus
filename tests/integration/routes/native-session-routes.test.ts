import fs from "node:fs";
import path from "node:path";
import {execFile} from "node:child_process";
import {createServer} from "node:http";
import {promisify} from "node:util";
import { afterEach,describe,expect,it,vi } from "vitest";
import { createTestApp,type TestAppContext } from "../../helpers/createTestApp.js";
import { resolveBrowserScope } from "../../../scripts/cli/browser/browser-scope.mjs";

describe("native session ownership routes",()=>{
  const contexts:TestAppContext[]=[];
  afterEach(async()=>{for(const ctx of contexts.splice(0))await ctx.close();});
  const fresh=()=>{const ctx=createTestApp();contexts.push(ctx);return ctx;};
  const get=(ctx:TestAppContext,url:string)=>ctx.app.inject({method:"GET",url,headers:{authorization:"Bearer test-token"}});
  const endpoint="/api/conversations/resolve-native-session";
  it("resolves the exact registered native session, beyond a bounded list",async()=>{
    const ctx=fresh();
    ctx.store.upsertBackendSession({workspaceId:"default",conversationId:"owner",backendKind:"codex",backendSessionId:"native"});
    for(let i=0;i<510;i++)ctx.store.upsertBackendSession({workspaceId:"default",conversationId:"other-"+i,backendKind:"codex",backendSessionId:"session-"+i});
    expect((await get(ctx,endpoint+"?sessionId=native&backend=codex")).json()).toEqual({conversationId:"owner"});
    expect((await get(ctx,endpoint+"?sessionId=native&backend=claude")).statusCode).toBe(404);
    expect((await get(ctx,endpoint+"?sessionId=unknown")).statusCode).toBe(404);
    expect((await get(ctx,endpoint+"?sessionId=native&backend=invalid")).statusCode).toBe(400);
    expect((await get(ctx,"/api/sessions")).statusCode).toBe(404);
  });
  it("resolves an OpenCode child session through its root binding only",async()=>{
    const ctx=createTestApp({resolveOpencodeRootSession:id=>id==="child"?"root":id});contexts.push(ctx);
    ctx.store.upsertBackendSession({workspaceId:"default",conversationId:"owner",backendKind:"opencode",backendSessionId:"root"});
    expect((await get(ctx,endpoint+"?sessionId=child&backend=opencode")).json()).toEqual({conversationId:"owner"});
    expect((await get(ctx,endpoint+"?sessionId=child&backend=codex")).statusCode).toBe(404);
    expect((await get(ctx,endpoint+"?sessionId=orphan&backend=opencode")).statusCode).toBe(404);
  });
  it("resolves the current Thread through actual canonical HTTP response fields",async()=>{
    const ctx=fresh();
    const created=await ctx.app.inject({method:"POST",url:"/api/conversations",headers:{authorization:"Bearer test-token"},payload:{}});
    expect(created.statusCode).toBe(201);
    const id=created.json().conversationId as string;
    ctx.store.upsertBackendSession({workspaceId:"default",conversationId:id,backendKind:"codex",backendSessionId:"fixture-native"});
    const lookup=async(url:string)=>{
      const response=await get(ctx,url);
      expect(response.statusCode).toBe(200);
      return response.json();
    };
    const explicit=await resolveBrowserScope({env:{NEXUS_CONVERSATION_ID:id,NEXUS_WORKSPACE_ID:"default"},lookup});
    const native=await resolveBrowserScope({env:{CODEX_THREAD_ID:"fixture-native"},lookup});
    expect(explicit).toEqual({kind:"thread",workspaceId:"default",conversationId:id});
    expect(native).toEqual(explicit);
  });
  it("uses one real CLI resolver for exact host, native identity and execution, without a working-directory fallback",async()=>{
    const a=fresh(),b=fresh();
    const create=async(ctx:TestAppContext)=>{
      const result=await ctx.app.inject({method:"POST",url:"/api/conversations",headers:{authorization:"Bearer test-token"},payload:{}});
      expect(result.statusCode).toBe(201);return result.json().conversationId as string;
    };
    const owner=await create(a),peer=await create(a),otherHost=await create(b);
    for(const backendKind of ["codex","claude","opencode","antigravity"] as const){
      a.store.upsertBackendSession({workspaceId:"default",conversationId:owner,backendKind,backendSessionId:"native-"+backendKind,backendSessionDirectory:a.env.NEXUS_HOME});
      a.store.upsertBackendSession({workspaceId:"default",conversationId:peer,backendKind,backendSessionId:"peer-"+backendKind,backendSessionDirectory:a.env.NEXUS_HOME});
      b.store.upsertBackendSession({workspaceId:"default",conversationId:otherHost,backendKind,backendSessionId:"native-"+backendKind});
    }
    const urls=new Map([[a,await a.app.listen({host:"127.0.0.1",port:0})],[b,await b.app.listen({host:"127.0.0.1",port:0})]]);
    const inherited={...process.env};
    for(const key of ["NEXUS_CONVERSATION_ID","NEXUS_WORKSPACE_ID","NEXUS_EXECUTION_ID","NEXUS_THREAD_ID","NEXUS_BACKEND_KIND","CODEX_THREAD_ID","OPENCODE_THREAD_ID","OPENCODE_SESSION_ID","CLAUDE_SESSION_ID"])delete inherited[key];
    const cli=async(ctx:TestAppContext,scope:NodeJS.ProcessEnv,args=["thread","current"])=>
      promisify(execFile)(path.resolve("bin/nexus"),args,{cwd:a.env.NEXUS_HOME,env:{...inherited,NEXUS_HOME:ctx.env.NEXUS_HOME,
        NEXUS_CONTEXT_HOME:ctx.env.NEXUS_CONTEXT_HOME,NEXUS_BASE_URL:urls.get(ctx),GATEWAY_PORT:new URL(urls.get(ctx)!).port,
        GATEWAY_AUTH_TOKEN:"test-token",...scope},timeout:20_000});
    const good=async(ctx:TestAppContext,scope:NodeJS.ProcessEnv,args?:string[])=>(await cli(ctx,scope,args)).stdout.trim();
    const deny=async(scope:NodeJS.ProcessEnv,code:string,ctx=a)=>{
      try{await cli(ctx,scope);throw new Error("Unexpected scope success");}
      catch(error){expect((error as {stderr?:string}).stderr).toContain(code);}
    };
    expect(await good(a,{CODEX_THREAD_ID:"native-codex"})).toBe(owner);
    expect(await good(a,{CLAUDE_SESSION_ID:"native-claude"})).toBe(owner);
    expect(await good(a,{OPENCODE_SESSION_ID:"peer-opencode"})).toBe(peer);
    expect(await good(a,{NEXUS_THREAD_ID:"native-antigravity",NEXUS_BACKEND_KIND:"antigravity"})).toBe(owner);
    expect(await good(a,{NEXUS_CONVERSATION_ID:peer,CODEX_THREAD_ID:"native-codex"},["thread","current"])).toBe(peer);
    expect(await good(b,{CODEX_THREAD_ID:"native-codex"})).toBe(otherHost);
    await deny({},"THREAD_SCOPE_REQUIRED");
    await deny({CODEX_THREAD_ID:"native-codex",OPENCODE_SESSION_ID:"peer-opencode"},"THREAD_SCOPE_AMBIGUOUS");
    await deny({NEXUS_CONVERSATION_ID:owner},"THREAD_SCOPE_UNKNOWN",b);
    await deny({NEXUS_CONVERSATION_ID:owner,NEXUS_WORKSPACE_ID:"foreign"},"THREAD_SCOPE_INVALID");
    await deny({NEXUS_CONVERSATION_ID:owner,NEXUS_EXECUTION_ID:"00000000-0000-4000-8000-000000000001"},"THREAD_SCOPE_UNKNOWN");
    // Establish a current accepted execution and a native-policy fixture;
    // mere registered session ownership is not execution authorization.
    const identity={workspaceId:"default",conversationId:owner,actorId:"fixture",requestId:"task-source"};
    a.store.conversations.reserveSend({...identity,requestHash:"fixture"});
    a.store.conversations.acceptedSend({...identity,origin:"human",inputKey:"task-source",text:"fixture",
      backendKind:"codex",backendSessionId:"native-codex",turnId:"fixture-task-source",mode:"start"});
    a.appServerClient.getTaskDelegationMode=input=>((input.threadId==="native-codex"&&input.turnId==="fixture-task-source")||(input.threadId==="peer-codex"&&input.turnId==="fixture-worker-source"))?"direct":"unverified";
    // Task transport uses the configured local port. Verify that its
    // ownership lookup uses that exact same gateway even with a conflicting
    // base-URL override, rather than resolving against one host and writing another.
    const task=JSON.parse(await good(a,{CODEX_THREAD_ID:"native-codex",NEXUS_BASE_URL:urls.get(b)},[
      "task","run","--no-goal","--",process.execPath,"-e","console.log('fixture-task')"
    ]));
    expect(task.conversationId).toBe(owner);
    expect(a.store.getTask(task.taskId)?.conversationId).toBe(owner);
    expect(a.store.getTask(task.taskId)?.cwd).toBe(a.env.NEXUS_HOME);
    expect(JSON.parse(await good(a,{NEXUS_CONVERSATION_ID:owner},["task","wait",task.taskId,"--timeout","10"]))).toMatchObject({status:"succeeded"});
    expect(b.store.getTask(task.taskId)).toBeNull();
    // Keep this submission independent of the first Task notification and its recovery state.
    const workerIdentity={...identity,conversationId:peer,requestId:"worker-source"};
    a.store.conversations.reserveSend({...workerIdentity,requestHash:"fixture"});
    a.store.conversations.acceptedSend({...workerIdentity,origin:"human",inputKey:"worker-source",text:"fixture",
      backendKind:"codex",backendSessionId:"peer-codex",turnId:"fixture-worker-source",mode:"start"});
    const fakeWorker=path.join(a.env.NEXUS_HOME,"fixture-codex");
    fs.writeFileSync(fakeWorker,"#!/bin/sh\necho fixture-worker\n",{mode:0o700});
    const worker=JSON.parse(await good(a,{NEXUS_CONVERSATION_ID:peer,CODEX_COMMAND:fakeWorker},[
      "subagent","run","--model","codex:gpt-5.4-mini","fixture"
    ]));
    expect(a.store.getTask(worker.taskId)?.conversationId).toBe(peer);
    expect(JSON.parse(await good(a,{NEXUS_CONVERSATION_ID:peer},[
      "task","wait",worker.taskId,"--timeout","10"
    ]))).toMatchObject({status:"succeeded"});
    await vi.waitFor(async()=>{
      const observed=await get(a,"/api/tasks/"+task.taskId);
      expect(observed.json().task.status).toBe("succeeded");
    },{timeout:10000,interval:100});
    await deny({NEXUS_CONVERSATION_ID:owner,NEXUS_EXECUTION_ID:task.taskId},"THREAD_SCOPE_UNVERIFIED");
    a.store.upsertBackendSession({workspaceId:"default",conversationId:peer,backendKind:"codex",backendSessionId:"native-codex"});
    await deny({CODEX_THREAD_ID:"native-codex"},"THREAD_SCOPE_AMBIGUOUS");
  },60000);
  it("reports an unsent Task request when Thread ownership preflight fails",async()=>{
    const ctx=fresh();
    const methods:string[]=[];
    let unavailable=false;
    // A fake Gateway can observe every request, but never launches a command.
    const gateway=createServer((request,response)=>{
      methods.push(request.method??"");
      if(unavailable){request.socket.destroy();return;}
      response.writeHead(404,{"content-type":"application/json"});
      response.end('{"error":"conversation_not_found"}');
    });
    await new Promise<void>(resolve=>gateway.listen(0,"127.0.0.1",resolve));
    try{
      const address=gateway.address();
      if(!address||typeof address==="string")throw Error("Fixture gateway is not listening");
      const requestId="11111111-1111-4111-8111-111111111111";
      const env:NodeJS.ProcessEnv={...process.env,NEXUS_HOME:ctx.env.NEXUS_HOME,NEXUS_CONTEXT_HOME:ctx.env.NEXUS_CONTEXT_HOME,
        NEXUS_BASE_URL:"http://127.0.0.1:"+address.port,GATEWAY_PORT:String(address.port),GATEWAY_AUTH_TOKEN:"test-token",
        NEXUS_CONVERSATION_ID:"fixture-owner",NEXUS_WORKSPACE_ID:"default"};
      delete env.NEXUS_EXECUTION_ID;
      for(const [transportFailure,errorCode,exitCode] of [[false,"SCOPE_UNKNOWN",1],[true,"HOST_UNAVAILABLE",3]] as const){
        unavailable=transportFailure;
        try{
          await promisify(execFile)(process.execPath,[path.resolve("scripts/cli/ops/task-tool.mjs"),
            "run","--request-id",requestId,"--","/usr/bin/true"],{env,cwd:ctx.env.NEXUS_HOME,timeout:10000});
          throw Error("Unexpected Task acceptance");
        }catch(error){
          const failure=error as {code:number;stdout:string;stderr:string};
          expect(failure.code).toBe(exitCode);
          expect(failure.stdout).toBe("");
          expect(JSON.parse(failure.stderr)).toMatchObject({
            error:errorCode,stage:"thread_preflight",submission:"not_sent",requestId
          });
        }
      }
      expect(methods.length).toBeGreaterThanOrEqual(2);
      expect(methods.every(method=>method==="GET")).toBe(true);
    }finally{
      gateway.closeAllConnections();
      await new Promise<void>(resolve=>gateway.close(()=>resolve()));
    }
  },30000);
  it("projects only the canonical file scope to a local admin, not a paired device",async()=>{
    const ctx=fresh();
    const root=fs.realpathSync(ctx.env.CODEX_WORKSPACE_PATH);
    fs.mkdirSync(path.join(root,"sub"));
    ctx.store.createProject({workspaceId:"default",id:"fixture",name:"Fixture",primaryRoot:root});
    const created=await ctx.app.inject({method:"POST",url:"/api/conversations",headers:{authorization:"Bearer test-token"},payload:{projectId:"fixture",target:{rootId:"primary",workingDirectory:"sub"}}});
    expect(created.statusCode,created.body).toBe(201);
    const url="/api/conversations/"+created.json().conversationId+"/local-file-scope";
    const local=await get(ctx,url);
    expect(local.statusCode,local.body).toBe(200);
    expect(local.json()).toMatchObject({workingDir:path.join(root,"sub"),canonicalPath:root,excludedPaths:[path.join(root,".worktree")],denySensitive:false});
    expect((await ctx.app.inject({method:"GET",url,remoteAddress:"192.0.2.1",headers:{authorization:"Bearer test-token"}})).statusCode).toBe(403);
    const pair=await ctx.app.inject({method:"POST",url:"/api/devices/pairing",headers:{authorization:"Bearer test-token"},payload:{origin:"https://fixture.test"}});
    const device=await ctx.app.inject({method:"POST",url:"/api/devices/pair",payload:{serverId:pair.json().serverId,code:pair.json().code,deviceName:"Fixture",platform:"android"}});
    expect(device.statusCode,device.body).toBe(201);
    expect((await ctx.app.inject({method:"GET",url,headers:{authorization:"Bearer "+device.json().token}})).statusCode).toBe(403);
    expect((await get(ctx,"/api/browser/status")).statusCode).toBe(404);
  });
  it("never chooses a Thread when native IDs collide across providers or owners",async()=>{
    const ctx=fresh();
    for(const [conversationId,backendKind] of [["codex-owner","codex"],["claude-owner","claude"]] as const) {
      ctx.store.upsertBackendSession({workspaceId:"default",conversationId,backendKind,backendSessionId:"same"});
    }
    expect((await get(ctx,endpoint+"?sessionId=same")).statusCode).toBe(409);
    expect((await get(ctx,endpoint+"?sessionId=same&backend=claude")).json()).toEqual({conversationId:"claude-owner"});
    ctx.store.upsertBackendSession({workspaceId:"default",conversationId:"duplicate",backendKind:"claude",backendSessionId:"same"});
    expect((await get(ctx,endpoint+"?sessionId=same&backend=claude")).statusCode).toBe(409);
  });
});
