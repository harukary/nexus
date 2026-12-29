import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { createTestApp, type TestAppContext } from "../../helpers/createTestApp.js";
import { ConversationEventProjector } from "../../../src/conversations/events.js";
import type { RuntimeConversationSender } from "../../../src/conversations/service.js";
import { HeartbeatRuntime } from "../../../src/runtime/heartbeat-runtime.js";

describe("common conversation routes",()=>{
  const contexts: TestAppContext[]=[];
  afterEach(async()=>{while(contexts.length) await contexts.pop()!.close();});
  const auth={authorization:"Bearer test-token"};
  function fresh(overrides: Parameters<typeof createTestApp>[0]={}){
    const context=createTestApp(overrides);contexts.push(context);return context;
  }
  function registerProject(ctx:TestAppContext){
    return ctx.store.createProject({workspaceId:"default",id:"fixture-project",name:"Fixture project",primaryRoot:ctx.env.CODEX_WORKSPACE_PATH}).id;
  }
  async function create(ctx:TestAppContext,projectId?:string){
    const response=await ctx.app.inject({
      method:"POST",url:"/api/conversations",headers:auth,payload:projectId?{projectId}:{}
    });
    expect(response.statusCode).toBe(201);
    const id=response.json().conversationId as string;
    expect(id).toMatch(/^conv_/);
    return id;
  }

  it("creates an independent same-name context and archives only once with the same durable creation identity",async()=>{
    const send=vi.fn(async()=>({threadId:"fresh-source-native",turnId:"fresh-source-turn"}));
    const ctx=fresh({backend:{sendUserMessage:send,getThreadRunState:async()=>({running:false})}});
    const repo=ctx.store.conversations,projectId=registerProject(ctx);
    const cwd=path.join(ctx.env.CODEX_WORKSPACE_PATH,"nested");fs.mkdirSync(cwd);
    const request=(method:"POST"|"GET"|"PATCH",url:string,payload?:Record<string,unknown>)=>ctx.app.inject({method,url,headers:auth,...(payload?{payload}:{})});
    const source=await request("POST","/api/conversations",{projectId,target:{rootId:"primary",workingDirectory:"nested"},title:"Same name"});
    expect(source.statusCode,source.body).toBe(201);
    const id=source.json().conversationId as string,base="/api/conversations/"+id;
    repo.setAiOverride({workspaceId:"default",conversationId:id,expectedRevision:0,backendKind:"codex",model:"fixture-model",reasoningEffort:"low"});
    // Durable committed input, without depending on a model catalog.
    repo.reserveSend({workspaceId:"default",conversationId:id,actorId:"fixture",requestId:"original",requestHash:"original"});
    repo.acceptedSend({workspaceId:"default",conversationId:id,actorId:"fixture",requestId:"original",origin:"human",inputKey:"original",text:"Old context",backendKind:"codex",backendSessionId:"fresh-source-native",turnId:"fresh-source-turn",mode:"start"});
    repo.markTurn({workspaceId:"default",backendKind:"codex",backendSessionId:"fresh-source-native",turnId:"fresh-source-turn",status:"completed"});
    repo.patchAttributes({workspaceId:"default",conversationId:id,expectedRevision:repo.get("default",id)!.attrRevision,pinned:true});
    const original=repo.get("default",id)!;
    const payload={clientRequestId:"fresh-one",freshFrom:{conversationId:id,expectedRevision:original.attrRevision}};
    const result=await request("POST","/api/conversations",payload);
    expect(result.statusCode,result.body).toBe(201);
    expect(result.json()).toMatchObject({requestId:"fresh-one",sourceArchived:true,conversation:{title:"Same name",archivedAt:null,parentConversationId:null,executionHead:null,aiSettings:{effective:{backend:"codex",model:"fixture-model",reasoningEffort:"low"}}}});
    const child=result.json().conversation.conversationId;
    expect(child).not.toBe(id);
    expect(ctx.store.getConversationProjectBinding({workspaceId:"default",conversationId:child})).toMatchObject({projectId,workingDir:cwd,checkoutRoot:ctx.env.CODEX_WORKSPACE_PATH});
    expect(repo.listMessages("default",child,10)).toEqual([]);
    expect(repo.listTurns("default",child,10)).toEqual([]);
    expect(repo.listMessages("default",id,10).map(m=>m.text)).toEqual(["Old context"]);
    expect(repo.get("default",id)?.archivedAt).not.toBeNull();
    // The Pin moves with the replacement.
    expect(repo.get("default",id)?.pinned).toBe(false);
    expect(repo.get("default",child)?.pinned).toBe(true);
    expect((await request("GET","/api/conversation-create-requests/fresh-one")).json()).toMatchObject({conversationId:child,status:"accepted"});
    const revision=repo.get("default",id)!.attrRevision;
    expect((await request("PATCH",base,{expectedRevision:revision,archived:false})).statusCode).toBe(200);
    const replay=await request("POST","/api/conversations",payload);
    expect(replay.json()).toMatchObject({conversation:{conversationId:child},sourceArchived:false});
    expect(repo.get("default",id)?.archivedAt).toBeNull();
    expect((await request("POST","/api/conversations",{...payload,freshFrom:{conversationId:id,expectedRevision:revision}})).statusCode).toBe(409);
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps a busy or concurrently edited source and never repeats its Archive after a receipt replay",async()=>{
    const ctx=fresh(),repo=ctx.store.conversations;
    const request=(payload:Record<string,unknown>)=>ctx.app.inject({method:"POST",url:"/api/conversations",headers:auth,payload});
    const id=await create(ctx);
    repo.reserveSend({workspaceId:"default",conversationId:id,actorId:"fixture",requestId:"pending",requestHash:"pending"});
    const body={clientRequestId:"fresh-busy",freshFrom:{conversationId:id,expectedRevision:0}};
    const [first,duplicate]=await Promise.all([request(body),request(body)]);
    expect(first.statusCode,first.body).toBe(201);
    expect(duplicate.json().conversation.conversationId).toBe(first.json().conversation.conversationId);
    expect(first.json().sourceArchived).toBe(false);
    expect(repo.get("default",id)?.archivedAt).toBeNull();
    const next=await create(ctx);
    repo.patchAttributes({workspaceId:"default",conversationId:next,expectedRevision:0,title:"Renamed"});
    const stale=await request({clientRequestId:"fresh-stale",freshFrom:{conversationId:next,expectedRevision:0}});
    expect(stale.statusCode,stale.body).toBe(201);
    expect(stale.json()).toMatchObject({sourceArchived:false,conversation:{title:"Renamed"}});
    expect(repo.get("default",next)?.archivedAt).toBeNull();
    const rejected=await request({clientRequestId:"missing-source",freshFrom:{conversationId:"missing",expectedRevision:0}});
    expect(rejected.statusCode).toBe(404);
    expect((await ctx.app.inject({url:"/api/conversation-create-requests/missing-source",headers:auth})).statusCode).toBe(404);
  });

  it("inherits the selected AI settings across forks and retry sends independently of the host default",async()=>{
    let counter=0;
    const sender=vi.fn(async(_input:import("../../../src/backends/contract.js").BackendMessageInput)=>({
      threadId:"settings-session-"+(++counter),turnId:"settings-turn-"+counter
    }));
    const ctx=fresh({env:{AGENT_BACKEND:"claude"},backend:{
      sendUserMessage:sender,getThreadRunState:async()=>({running:false}),
      listModels:async()=>({data:[{id:"fixture-model",model:"fixture-model",displayName:"Fixture",description:"",
        isDefault:true,supportedReasoningEfforts:[{reasoningEffort:"low",description:"Low"}]}],nextCursor:null})
    }});
    const repo=ctx.store.conversations,parent=await create(ctx),base="/api/conversations/"+parent;
    const req=(method:"GET"|"POST"|"PATCH",url:string,payload?:Record<string,unknown>)=>ctx.app.inject({
      method,url,headers:auth,...(payload?{payload}:{})
    });
    expect((await req("GET",base+"/settings")).json().effective.backend).toBe("claude");
    const selected={backend:"codex",model:"fixture-model",reasoningEffort:"low"};
    expect((await req("PATCH",base+"/settings",{expectedRevision:0,...selected})).statusCode).toBe(200);
    const sent=await req("POST",base+"/messages",{clientRequestId:"source",text:"Original"});
    expect(sent.statusCode,sent.body).toBe(202);
    repo.markTurn({workspaceId:"default",backendKind:"codex",backendSessionId:sent.json().threadId,turnId:sent.json().turnId,status:"completed"});
    const payload={boundary:{kind:"latest",expectedSeq:repo.latestSeq("default",parent)},
      intent:{kind:"fork"},clientRequestId:"inherit"};
    const child=await req("POST",base+"/forks",payload);
    expect(child.statusCode,child.body).toBe(201);
    expect(child.json().conversation.aiSettings).toMatchObject({effective:selected,override:selected});
    const childId=child.json().conversation.conversationId;
    const original=repo.listMessages("default",parent,10)[0]!;
    const retry=await req("POST",base+"/forks",{boundary:{kind:"beforeInput",messageId:original.messageId,revision:original.revision},
      intent:{kind:"retry"},clientRequestId:"retry-settings"});
    expect(retry.statusCode,retry.body).toBe(201);
    expect(retry.json()).toMatchObject({sendStatus:"accepted",conversation:{aiSettings:{effective:selected,override:selected}}});
    expect(sender.mock.calls.at(-1)?.[0]).toMatchObject({backend:"codex",overrides:{model:"fixture-model",reasoningEffort:"low"}});
    const explicit=await req("POST",base+"/forks",{...payload,clientRequestId:"explicit",
      aiSettings:{backend:"claude",model:null,reasoningEffort:null}});
    expect(explicit.statusCode,explicit.body).toBe(201);
    expect(explicit.json().conversation.aiSettings.effective).toEqual({backend:"claude",model:null,reasoningEffort:null});
    // Retry archived the parent; restore it before changing its settings.
    expect((await req("PATCH",base,{expectedRevision:repo.get("default",parent)!.attrRevision,archived:false})).statusCode).toBe(200);
    expect((await req("PATCH",base+"/settings",{expectedRevision:1,backend:"claude",model:null,reasoningEffort:null})).statusCode).toBe(200);
    const replay=await req("POST",base+"/forks",payload);
    expect(replay.statusCode,replay.body).toBe(200);
    expect(replay.json()).toMatchObject({replayed:true,conversation:{conversationId:childId,aiSettings:{effective:selected,override:selected}}});
    expect(sender).toHaveBeenCalledTimes(2);
  },30000);

  it("compacts through the native call or as message input, and asks a side question in a fork",async()=>{
    let counter=0;
    const sender=vi.fn(async(_input:import("../../../src/backends/contract.js").BackendMessageInput)=>({
      threadId:"command-session-"+(++counter),turnId:"command-turn-"+counter
    }));
    const compactThread=vi.fn(async()=>{});
    for(const backend of ["codex","claude"] as const){
      sender.mockClear();
      const ctx=fresh({env:{AGENT_BACKEND:backend},backend:{sendUserMessage:sender,compactThread,getThreadRunState:async()=>({running:false}),
        resumeConversation:async()=>({threadId:"command-session-1"})}});
      const repo=ctx.store.conversations,id=await create(ctx),base="/api/conversations/"+id;
      const post=(url:string,payload:Record<string,unknown>)=>ctx.app.inject({method:"POST",url,headers:auth,payload});
      // Nothing to compact before a native session exists.
      expect((await post(base+"/compact",{clientRequestId:"early"})).json()).toEqual({error:"compaction_no_session"});
      const sent=await post(base+"/messages",{clientRequestId:"first",text:"Original"});
      expect(sent.statusCode,sent.body).toBe(202);
      repo.markTurn({workspaceId:"default",backendKind:backend,backendSessionId:sent.json().threadId,turnId:sent.json().turnId,status:"completed"});
      const compacted=await post(base+"/compact",{clientRequestId:"compact"});
      expect(compacted.statusCode,compacted.body).toBe(202);
      if(backend==="codex"){
        expect(compactThread).toHaveBeenCalledWith({workspaceId:"default",backend,threadId:sent.json().threadId});
        expect(sender).toHaveBeenCalledTimes(1);
      }else{
        expect(sender.mock.calls.at(-1)?.[0]).toMatchObject({message:"/compact"});
        continue;
      }
      const asked=await post(base+"/forks",{boundary:{kind:"latest",expectedSeq:repo.latestSeq("default",id)},
        intent:{kind:"fork",text:"Side question"},clientRequestId:"btw"});
      expect(asked.statusCode,asked.body).toBe(201);
      expect(asked.json()).toMatchObject({sendStatus:"accepted"});
      expect(sender.mock.calls.at(-1)?.[0].message).toContain("Side question");
      expect(asked.json().conversation.conversationId).not.toBe(id);
      expect(repo.get("default",id)?.archivedAt).toBeNull();
    }
    expect(compactThread).toHaveBeenCalledTimes(1);
  },30000);

  it("answers a side question while a turn runs without recording it",async()=>{
    const askSide=vi.fn(async()=>({answer:"Aside answer"}));
    const ctx=fresh({backend:{sendUserMessage:async()=>({threadId:"aside-session",turnId:"aside-turn"}),askSide,
      getThreadRunState:async()=>({running:true,turnId:"aside-turn"})}});
    const repo=ctx.store.conversations,id=await create(ctx),base="/api/conversations/"+id;
    const post=(url:string,payload:Record<string,unknown>)=>ctx.app.inject({method:"POST",url,headers:auth,payload});
    expect((await post(base+"/side-questions",{question:"Early?"})).json()).toEqual({error:"side_question_no_session"});
    expect((await post(base+"/messages",{clientRequestId:"first",text:"Long work"})).statusCode).toBe(202);
    const seq=repo.latestSeq("default",id);
    const asked=await post(base+"/side-questions",{question:"What are you doing?"});
    expect(asked.statusCode,asked.body).toBe(200);
    expect(asked.json()).toEqual({answer:"Aside answer"});
    expect(askSide).toHaveBeenCalledWith({workspaceId:"default",backend:"codex",threadId:"aside-session",conversationId:id,question:"What are you doing?"});
    expect(repo.latestSeq("default",id)).toBe(seq);
    expect(repo.listMessages("default",id,10)).toHaveLength(1);
  });

  it("replaces the source Thread on Edit/Retry and keeps it for Fork or unfinished work",async()=>{
    let counter=0;
    const sender=vi.fn(async()=>({threadId:"replace-session-"+(++counter),turnId:"replace-turn-"+counter}));
    const ctx=fresh({backend:{sendUserMessage:sender,getThreadRunState:async()=>({running:false})}});
    const repo=ctx.store.conversations;
    const req=(method:"GET"|"POST"|"PATCH",url:string,payload?:Record<string,unknown>)=>ctx.app.inject({
      method,url,headers:auth,...(payload?{payload}:{})
    });
    const finish=(result:{threadId:string;turnId:string})=>repo.markTurn({workspaceId:"default",backendKind:"codex",backendSessionId:result.threadId,turnId:result.turnId,status:"completed"});
    const start=async()=>{
      const id=await create(ctx),base="/api/conversations/"+id;
      expect((await req("PATCH",base,{expectedRevision:0,title:"Plan",pinned:true})).statusCode).toBe(200);
      const sent=await req("POST",base+"/messages",{clientRequestId:"first-"+id,text:"Original"});
      expect(sent.statusCode,sent.body).toBe(202);
      const message=repo.listMessages("default",id,10)[0]!;
      return {id,base,sent:sent.json(),boundary:{kind:"beforeInput",messageId:message.messageId,revision:message.revision}};
    };

    const source=await start();
    finish(source.sent);
    const forked=await req("POST",source.base+"/forks",{boundary:source.boundary,intent:{kind:"fork"},clientRequestId:"plain"});
    expect(forked.json().conversation.title).toBe("Plan (fork)");
    expect(forked.json()).not.toHaveProperty("sourceArchived");
    expect(repo.get("default",source.id)).toMatchObject({archivedAt:null,pinned:true});

    const payload={boundary:source.boundary,intent:{kind:"edit",text:"Edited"},clientRequestId:"edit"};
    const edited=await req("POST",source.base+"/forks",payload);
    expect(edited.statusCode,edited.body).toBe(201);
    expect(edited.json()).toMatchObject({sourceArchived:true,conversation:{title:"Plan",pinned:true,archivedAt:null}});
    expect(repo.get("default",source.id)).toMatchObject({archivedAt:expect.any(String),pinned:false});

    // A replay returns the same child without undoing a later Unarchive.
    const revision=repo.get("default",source.id)!.attrRevision;
    expect((await req("PATCH",source.base,{expectedRevision:revision,archived:false})).statusCode).toBe(200);
    expect((await req("POST",source.base+"/forks",payload)).json()).toMatchObject({replayed:true,sourceArchived:false});
    expect(repo.get("default",source.id)!.archivedAt).toBeNull();

    const running=await start();
    const kept=await req("POST",running.base+"/forks",{boundary:running.boundary,intent:{kind:"retry"},clientRequestId:"running"});
    expect(kept.statusCode,kept.body).toBe(201);
    expect(kept.json()).toMatchObject({sourceArchived:false,conversation:{title:"Plan",pinned:false}});
    expect(repo.get("default",running.id)).toMatchObject({archivedAt:null,pinned:true});
  },30000);

  it("deletes only the selected Thread, retaining shared attachments and exact history until the last fork is removed",async()=>{
    let counter=0;
    const sender=vi.fn(async()=>({threadId:"native-delete-"+(++counter),turnId:"delete-turn-"+counter}));
    const ctx=fresh({backend:{sendUserMessage:sender,getThreadRunState:async()=>({running:false})}});
    const repo=ctx.store.conversations;
    const parent=await create(ctx);
    const base=(id:string)=>"/api/conversations/"+id;
    const upload=async(id:string,name:string)=> {
      const result=await ctx.app.inject({method:"POST",url:base(id)+"/artifacts",headers:auth,payload:{
        fileName:name,contentBase64:Buffer.from(name).toString("base64")
      }});
      expect(result.statusCode).toBe(201);
      return result.json().artifactId as string;
    };
    const shared=await upload(parent,"shared.txt");
    const unused=await upload(parent,"unused.txt");
    const getFile=(id:string)=>path.join(ctx.env.NEXUS_HOME,"data","uploads",ctx.store.artifacts.getArtifact(id)!.storageKey);
    const sharedPath=getFile(shared), unusedPath=getFile(unused);
    const send=async(id:string,requestId:string,artifactIds:string[])=>ctx.app.inject({method:"POST",url:base(id)+"/messages",headers:auth,payload:{clientRequestId:requestId,text:"Original input",artifactIds}});
    const complete=(sent:{threadId:string;turnId:string})=>repo.markTurn({workspaceId:"default",backendKind:"codex",backendSessionId:sent.threadId,turnId:sent.turnId,status:"completed"});
    const sent=await send(parent,"input",[shared]);
    expect(sent.statusCode).toBe(202);
    const del=(id:string,expectedRevision=0)=>ctx.app.inject({method:"DELETE",url:base(id),headers:auth,payload:{expectedRevision}});
    expect((await del(parent)).json()).toEqual({error:"conversation_has_pending_work"});
    const original=sent.json();
    repo.recordTurnMetadata({workspaceId:"default",backendKind:"codex",backendSessionId:original.threadId,turnId:original.turnId,
      fact:{kind:"selection",model:"observed-model",effort:"high"}});
    complete(original);
    const fork=async(id:string,requestId:string)=>{
      const r=await ctx.app.inject({method:"POST",url:base(id)+"/forks",headers:auth,payload:{
        boundary:{kind:"latest",expectedSeq:repo.latestSeq("default",id)},intent:{kind:"fork"},clientRequestId:requestId
      }});
      expect(r.statusCode).toBe(201);
      return r.json().conversation.conversationId as string;
    };
    const child=await fork(parent,"fork-1");
    const grandchild=await fork(child,"fork-2");
    expect((await send(child,"unauthorized-unused",[unused])).statusCode).toBe(404);
    expect((await del(parent,1)).json()).toEqual({error:"conversation_attr_revision_conflict"});
    expect((await del(parent)).json()).toEqual({status:"deleted"});
    expect((await del(parent)).json()).toEqual({status:"deleted"});
    expect((await ctx.app.inject({method:"GET",url:base(parent)+"/snapshot",headers:auth})).statusCode).toBe(404);
    expect(()=>repo.ensure("default",parent)).toThrow("conversation_not_found");
    expect(()=>ctx.store.upsertBackendSession({workspaceId:"default",conversationId:parent,backendKind:"codex",backendSessionId:"late"})).toThrow("conversation_not_found");
    expect(ctx.store.artifacts.getArtifact(unused)).toBeNull();
    expect(fs.existsSync(unusedPath)).toBe(false);
    expect(fs.existsSync(sharedPath)).toBe(true);
    expect(repo.listMessages("default",grandchild,10)).toMatchObject([{text:"Original input",artifactIds:[shared],
      turnId:null,execution:{backendKind:"codex",metadata:{model:"observed-model",effort:"high"}}}]);
    expect(repo.findTurn("default","codex",original.threadId,original.turnId)?.metadata?.model).toBe("observed-model");
    expect(repo.resolveByBackendSession("default","codex",original.threadId)).toBeNull();
    expect(repo.recordTurnMetadata({workspaceId:"default",backendKind:"codex",backendSessionId:original.threadId,turnId:original.turnId,
      fact:{kind:"selection",model:"late"}})).toBe(false);
    expect((await ctx.app.inject({method:"GET",url:"/api/artifacts/"+shared+"/content",headers:auth})).body).toBe("shared.txt");
    const resent=await send(grandchild,"inherited-attachment",[shared]);
    expect(resent.statusCode).toBe(202);
    complete(resent.json());
    expect((await del(child)).statusCode).toBe(200);
    expect(fs.existsSync(sharedPath)).toBe(true);
    expect((await del(grandchild)).statusCode).toBe(200);
    expect(ctx.store.artifacts.getArtifact(shared)).toBeNull();
    expect(repo.findTurn("default","codex",original.threadId,original.turnId)).toBeNull();
    expect(fs.existsSync(sharedPath)).toBe(false);
    expect(repo.listFiltered({workspaceId:"default",limit:100,q:"Original input"}).items).toHaveLength(0);
  });

  it("retains exact retry/edit input and only its attachments when the source changes or is deleted",async()=>{
    let counter=0;
    const sender=vi.fn(async()=>({threadId:"retry-session-"+(++counter),turnId:"retry-turn-"+counter}));
    const ctx=fresh({backend:{sendUserMessage:sender,getThreadRunState:async()=>({running:false})}});
    const repo=ctx.store.conversations,projectId=registerProject(ctx);
    const parent=await create(ctx,projectId);
    const base=(id:string)=>"/api/conversations/"+id;
    const req=(method:"GET"|"POST"|"DELETE",url:string,payload?:Record<string,unknown>)=>ctx.app.inject({method,url,headers:auth,...(payload?{payload}:{})});
    const upload=async(name:string)=>(await req("POST",base(parent)+"/artifacts",{fileName:name,contentBase64:Buffer.from(name).toString("base64")})).json().artifactId;
    const selected=await upload("selected.txt"),unused=await upload("unused.txt");
    const file=path.join(ctx.env.CODEX_WORKSPACE_PATH,"source.ts");
    fs.writeFileSync(file,"original source\n");
    const sent=await req("POST",base(parent)+"/messages",{clientRequestId:"original",text:"Original full text",fileRefs:[{rootId:"primary",path:"source.ts"}],artifactIds:[selected]});
    expect(sent.statusCode,sent.body).toBe(202);
    const finish=(result:{threadId:string;turnId:string})=>repo.markTurn({workspaceId:"default",backendKind:"codex",backendSessionId:result.threadId,turnId:result.turnId,status:"completed"});
    finish(sent.json());
    const original=repo.listMessages("default",parent,10)[0]!;
    const boundary={kind:"beforeInput",messageId:original.messageId,revision:original.revision};
    const fork=(id:string,intent:Record<string,unknown>)=>req("POST",base(parent)+"/forks",{boundary,intent,clientRequestId:id});
    const retry=await fork("retry",{kind:"retry"});
    expect(retry.statusCode,retry.body).toBe(201);
    expect(retry.json().sendStatus).toBe("accepted");
    const retriedId=retry.json().conversation.conversationId;
    expect(repo.listMessages("default",retriedId,10)[0]).toMatchObject({text:original.text,fileRefs:original.fileRefs,artifactIds:[selected]});
    finish(retry.json().sendResult);
    fs.writeFileSync(file,"changed source\n");
    expect((await fork("retry",{kind:"retry"})).json()).toMatchObject({replayed:true,sendStatus:"accepted"});
    expect(sender).toHaveBeenCalledTimes(2);
    const edited=await fork("edit",{kind:"edit",text:"Edited full text"});
    expect(edited.statusCode,edited.body).toBe(201);
    expect(edited.json()).toMatchObject({sendStatus:"failed",sendError:"file_ref_revision_mismatch",
      sendInput:{text:"Edited full text",fileRefs:original.fileRefs,artifactIds:[selected]}});
    const child=edited.json().conversation.conversationId;
    expect(repo.listMessages("default",child,10)).toEqual([]);
    expect(ctx.store.artifacts.canUseArtifact("default",child,selected)).toBe(true);
    expect(ctx.store.artifacts.canUseArtifact("default",child,unused)).toBe(false);
    expect((await req("DELETE",base(retriedId),{expectedRevision:0})).statusCode).toBe(200);
    // Retry archived the parent, which advanced its attribute revision.
    expect((await req("DELETE",base(parent),{expectedRevision:1})).statusCode).toBe(200);
    expect(ctx.store.artifacts.getArtifact(unused)).toBeNull();
    expect(ctx.store.artifacts.getArtifact(selected)).not.toBeNull();
    expect(ctx.store.artifacts.listByConversation("default",child)).toEqual([expect.objectContaining({id:selected})]);
    const restored=await req("POST",base(child)+"/messages",{clientRequestId:"restored",text:edited.json().sendInput.text,
      artifactIds:[selected],fileRefs:[{rootId:"primary",path:"source.ts"}]});
    expect(restored.statusCode,restored.body).toBe(202);
    finish(restored.json());
    expect((await req("DELETE",base(child),{expectedRevision:0})).statusCode).toBe(200);
    expect(ctx.store.artifacts.getArtifact(selected)).toBeNull();
  },30000);

  it("rejects new Goal, upload and send operations on archived and deleted Threads",async()=>{
    const ctx=fresh();
    const id=await create(ctx);
    const url="/api/conversations/"+id;
    const archive=await ctx.app.inject({method:"PATCH",url,headers:auth,payload:{expectedRevision:0,archived:true}});
    expect(archive.statusCode).toBe(200);
    const goal=()=>ctx.app.inject({method:"POST",url:"/api/goals/current",headers:auth,payload:{action:"start",conversationId:id,objective:"Work"}});
    const upload=()=>ctx.app.inject({method:"POST",url:url+"/artifacts",headers:auth,payload:{fileName:"a.txt",contentBase64:"YQ=="}});
    expect((await goal()).json()).toMatchObject({error:"conversation_archived"});
    expect((await upload()).statusCode).toBe(409);
    expect((await ctx.app.inject({method:"DELETE",url,headers:auth,payload:{expectedRevision:1}})).statusCode).toBe(200);
    expect((await goal()).statusCode).toBe(404);
    expect((await upload()).statusCode).toBe(404);
  });

  it("projects the scheduled task count for active and paused tasks without exposing their commands",async()=>{
    const ctx=fresh();
    const id=await create(ctx);
    const other=await create(ctx);
    for(const enabled of [true,false]){
      ctx.store.addCronJob({id:"job_"+enabled,name:"Scheduled",enabled,schedule:{kind:"every",everySec:900},workspaceId:"default",target:{kind:"conversation",conversationId:id},probe:{kind:"command",command:"private command"},message:"Private instructions",deleteAfterRun:false});
    }
    const result=await ctx.app.inject({method:"GET",url:"/api/conversations?limit=10",headers:auth});
    expect(result.statusCode).toBe(200);
    expect(result.json().conversations).toEqual(expect.arrayContaining([
      expect.objectContaining({conversationId:id,scheduledTaskCount:2}),
      expect.objectContaining({conversationId:other,scheduledTaskCount:0})
    ]));
    expect(result.body).not.toContain("private command");
  });

  it("returns bounded project navigation pages and independent activity with correct archive and search behavior",async()=>{
    const ctx=fresh();
    const projectId=registerProject(ctx);
    const ids=await Promise.all(Array.from({length:25},()=>create(ctx,projectId)));
    const nav="/api/conversations/navigation";
    const get=async(query:string)=>(await ctx.app.inject({method:"GET",url:nav+query,headers:auth}));
    expect((await ctx.app.inject({method:"GET",url:nav})).statusCode).toBe(401);
    ctx.store.conversations.patchAttributes({workspaceId:"default",conversationId:ids[0]!,expectedRevision:0,title:"Navigation search test"});
    ctx.store.conversations.patchAttributes({workspaceId:"default",conversationId:ids[1]!,expectedRevision:0,archived:true});
    ctx.store.addCronJob({id:"navigation-cron",name:"Task",enabled:false,schedule:{kind:"every",everySec:900},workspaceId:"default",target:{kind:"conversation",conversationId:ids[0]!},message:"Private",deleteAfterRun:false});
    const first=await get("?projectId="+encodeURIComponent(projectId)+"&limit=20");
    expect(first.statusCode).toBe(200);
    expect(first.json().conversations).toHaveLength(20);
    expect(first.json().nextCursor).toBeTruthy();
    const next=await get("?projectId="+encodeURIComponent(projectId)+"&limit=20&cursor="+encodeURIComponent(first.json().nextCursor));
    expect(next.json().conversations).toHaveLength(4);
    const all=[...first.json().conversations,...next.json().conversations];
    expect(new Set(all.map(c=>c.conversationId)).size).toBe(24);
    expect(all.find(c=>c.conversationId===ids[0])).toMatchObject({title:"Navigation search test",scheduledTaskCount:1,project:{id:projectId}});
    expect(all[0]).not.toHaveProperty("aiSettings");
    expect((await get("?archived=true")).json().conversations.map((c:{conversationId:string})=>c.conversationId)).toEqual([ids[1]]);
    expect((await get("?q=Navigation%20search")).json().conversations).toHaveLength(1);
    expect((await get("?cursor=bad")).statusCode).toBe(400);
    expect((await get("?activity=true")).json().conversations).toEqual([]);
  });

  it("projects durable terminal event sequences and a cursor for activity polling",async()=>{
    let turnNumber=0;
    const ctx=fresh({backend:{sendUserMessage:async()=>({threadId:"notification-session",turnId:"turn-"+ ++turnNumber}),resumeConversation:async()=>({threadId:"notification-session"}),getThreadRunState:async()=>({running:false})}});
    const repo=ctx.store.conversations, ws="default", id=await create(ctx);
    const get=async()=> (await ctx.app.inject({method:"GET",url:"/api/conversations/navigation?activity=true",headers:auth})).json();
    const initial=await get();
    expect(initial.conversations).toEqual([]);
    expect(initial.activityCursor).toEqual(expect.any(Number));
    const complete=async()=>{
      const sent=await ctx.app.inject({method:"POST",url:"/api/conversations/"+id+"/messages",headers:auth,payload:{clientRequestId:"notify-"+(turnNumber+1),text:"Question"}});
      expect(sent.statusCode,sent.body).toBe(202);
      const turnId=sent.json().turnId, backendSessionId=sent.json().threadId;
      const key={workspaceId:ws,backendKind:"codex" as const,backendSessionId,turnId};
      repo.upsertOutput({...key,conversationId:id,generation:0,itemKey:"output-"+turnId,phase:"final",text:"Answer",mediaUrls:[],sourceKey:"output-"+turnId});
      repo.markTurn({...key,status:"completed"});
      return repo.listEvents(ws,id,0,100).filter(e=>e.type==="turn.completed").at(-1)!.seq;
    };
    const first=await complete(), one=await get();
    const lastMessageAt=one.conversations[0].lastMessageAt as string;
    expect(lastMessageAt).toEqual(expect.any(String));
    expect(first).toBeGreaterThan(initial.activityCursor);
    expect(one.activityCursor).toBeGreaterThanOrEqual(first);
    expect(one.conversations).toMatchObject([{conversationId:id,activeTurn:{status:"completed"},terminalTurnSeq:first}]);
    const second=await complete(), two=await get();
    expect(second).toBeGreaterThan(one.activityCursor);
    expect(two.conversations).toMatchObject([{conversationId:id,activeTurn:{status:"completed"},terminalTurnSeq:second}]);
    repo.appendEvent({workspaceId:ws,conversationId:id,type:"conversation.updated",payload:{}});
    const unrelated=await get();
    expect(unrelated.activityCursor).toBeGreaterThan(two.activityCursor);
    expect(unrelated.conversations[0].terminalTurnSeq).toBe(second);
    const regular=(await ctx.app.inject({method:"GET",url:"/api/conversations/navigation",headers:auth})).json();
    expect(regular).not.toHaveProperty("activityCursor");
    // Attribute changes move the Thread's updated_at, not its last message time.
    const {db}=ctx.store as unknown as {db:{prepare(sql:string):{run(value:string):unknown}}};
    db.prepare("UPDATE conversation_messages SET updated_at='2026-01-02 03:04:05' WHERE conversation_id=?").run(id);
    db.prepare("UPDATE conversations SET updated_at='2026-02-03 04:05:06' WHERE conversation_id=?").run(id);
    const stamped=(await ctx.app.inject({method:"GET",url:"/api/conversations/navigation",headers:auth})).json();
    expect(stamped.conversations[0].lastMessageAt).toBe("2026-01-02 03:04:05");
    expect(regular.conversations[0]).not.toHaveProperty("terminalTurnSeq");
  });

  it("bounds the first usable Projects response on a 240-thread fixture",async()=>{
    const ctx=fresh();
    const id=await create(ctx,registerProject(ctx));
    const binding=ctx.store.getConversationProjectBinding({workspaceId:"default",conversationId:id})!;
    for(let i=0;i<239;i++){
      const conversationId="navigation-fixture-"+String(i).padStart(3,"0");
      ctx.store.conversations.ensure("default",conversationId);
      ctx.store.bindConversationProject({workspaceId:"default",conversationId,projectId:binding.projectId,workingDir:binding.workingDir});
    }
    const get=(url:string)=>ctx.app.inject({method:"GET",url,headers:auth});
    const navUrl="/api/conversations/navigation?limit=20&projectId="+encodeURIComponent(binding.projectId);
    await get(navUrl);
    await get("/api/conversations?order=created&limit=100");
    const begin=performance.now();
    let cursor:string|null=null,total=0,bytes=0,requests=0;
    do{
      const page=await get("/api/conversations?order=created&limit=100"+(cursor?"&cursor="+encodeURIComponent(cursor):""));
      expect(page.statusCode).toBe(200);
      const value=page.json();
      total+=value.conversations.length;bytes+=Buffer.byteLength(page.body);requests++;cursor=value.nextCursor;
    }while(cursor);
    const previousMs=performance.now()-begin;
    const nextBegin=performance.now();
    const first=await get(navUrl);
    const nextMs=performance.now()-nextBegin;
    expect(total).toBe(240);
    expect(requests).toBe(3);
    expect(first.json().conversations).toHaveLength(20);
    expect(first.json().nextCursor).toBeTruthy();
    expect(Buffer.byteLength(first.body)).toBeLessThan(bytes);
    console.info("Projects fixture first usable response",JSON.stringify({threads:total,previousRequests:requests,previousBytes:bytes,previousMs:Math.round(previousMs),navigationRequests:1,navigationBytes:Buffer.byteLength(first.body),navigationMs:Math.round(nextMs)}));
  });

  it("paginates in fixed creation order independently of updates and pins",async()=>{
    const ctx=fresh();
    const ids=[await create(ctx),await create(ctx),await create(ctx)];
    const expected=(await ctx.app.inject({method:"GET",url:"/api/conversations?order=created&limit=10",headers:auth})).json().conversations.map((c:{conversationId:string})=>c.conversationId) as string[];
    expect(new Set(expected)).toEqual(new Set(ids));
    const page=async(cursor?:string)=>(await ctx.app.inject({method:"GET",url:"/api/conversations?order=created&limit=1"+(cursor?"&cursor="+encodeURIComponent(cursor):""),headers:auth})).json();
    const first=await page();
    expect(first.conversations.map((c:{conversationId:string})=>c.conversationId)).toEqual([expected[0]]);
    ctx.store.conversations.patchAttributes({workspaceId:"default",conversationId:expected[2]!,expectedRevision:0,pinned:true});
    const second=await page(first.nextCursor);
    const third=await page(second.nextCursor);
    expect(second.conversations.map((c:{conversationId:string})=>c.conversationId)).toEqual([expected[1]]);
    expect(third.conversations.map((c:{conversationId:string})=>c.conversationId)).toEqual([expected[2]]);
    expect(third.nextCursor).toBeNull();
  });

  it("keeps a projectless Thread unassigned through Goal start, pause, resume and cancel",async()=>{
    let next=0;
    const send=vi.fn(async()=>({threadId:"goal-native",turnId:"goal-turn-"+(++next)}));
    const ctx=fresh({backend:{sendUserMessage:send,getThreadRunState:async()=>({running:false})}});
    const id=await create(ctx);
    const base="/api/conversations/"+id;
    const goal=(action:string)=>ctx.app.inject({method:"POST",url:"/api/goals/current",headers:auth,payload:{action,conversationId:id,...(action==="start"?{objective:"Complete checks"}:{})}});
    expect((await ctx.app.inject({method:"GET",url:base,headers:auth})).json().project).toBeNull();
    expect((await goal("start")).statusCode).toBe(200);
    expect((await ctx.app.inject({method:"GET",url:base+"/snapshot",headers:auth})).json().goal).toMatchObject({objective:"Complete checks"});
    expect((await goal("pause")).statusCode).toBe(200);
    expect((await ctx.app.inject({method:"GET",url:base+"/snapshot",headers:auth})).json().goal.status).toBe("paused");
    expect((await goal("resume")).statusCode).toBe(200);
    expect((await goal("cancel")).statusCode).toBe(200);
    const snapshot=(await ctx.app.inject({method:"GET",url:base+"/snapshot",headers:auth})).json();
    expect(snapshot.goal).toBeNull();
    expect(snapshot.project).toBeNull();
    expect(ctx.store.getConversationProjectBinding({workspaceId:"default",conversationId:id})).toBeNull();
    expect((await ctx.app.inject({method:"GET",url:"/api/conversations/navigation?unassigned=true",headers:auth})).json().conversations).toMatchObject([{conversationId:id,project:null}]);
  });

  it("enforces authentication and exposes a project-bound conversation",async()=>{
    const ctx=fresh();
    expect((await ctx.app.inject({method:"GET",url:"/api/conversations"})).statusCode).toBe(401);
    const id=await create(ctx,registerProject(ctx));
    const detail=await ctx.app.inject({method:"GET",url:"/api/conversations/"+id,headers:auth});
    expect(detail.json()).toMatchObject({
      conversationId:id,executionClosedAt:null,project:{name:expect.any(String)},aiSettings:{effective:{backend:"codex"}}
    });
    const list=await ctx.app.inject({method:"GET",url:"/api/conversations",headers:auth});
    expect(list.json().conversations.map((c:{conversationId:string})=>c.conversationId)).toContain(id);
    expect((await ctx.app.inject({method:"GET",url:"/api/conversations/no-such-id/snapshot",headers:auth})).statusCode).toBe(404);
  });

  it("records the dispatched work target and exposes only root-relative historical paths",async()=>{
    const ctx=fresh({backend:{sendUserMessage:async()=>({threadId:"target-session",turnId:"target-turn"})}});
    const id=await create(ctx,registerProject(ctx));
    const ws="default";
    const binding=ctx.store.getConversationProjectBinding({workspaceId:ws,conversationId:id})!;
    const response=await ctx.app.inject({method:"POST",url:"/api/conversations/"+id+"/messages",headers:auth,payload:{clientRequestId:"target",text:"Question"}});
    expect(response.statusCode).toBe(202);
    const repo=ctx.store.conversations;
    expect(repo.findTurn(ws,"codex","target-session","target-turn")?.workTarget).toEqual({projectId:binding.projectId,workingDir:binding.workingDir,checkoutRoot:binding.workingDir});
    repo.upsertOutput({workspaceId:ws,conversationId:id,generation:0,backendKind:"codex",backendSessionId:"target-session",turnId:"target-turn",itemKey:"output",phase:"final",text:"Answer",mediaUrls:[],sourceKey:"output"});
    const snapshot=await ctx.app.inject({method:"GET",url:"/api/conversations/"+id+"/snapshot",headers:auth});
    const data=snapshot.json();
    expect(data.turns[0].workTarget).toMatchObject({projectId:binding.projectId,rootId:"primary",workingDirectory:"."});
    expect(data.messages.map((m:{sourceWorkTarget:unknown})=>m.sourceWorkTarget)).toEqual([data.turns[0].workTarget,data.turns[0].workTarget]);
    expect(JSON.stringify(data.turns)).not.toContain(binding.workingDir);
    expect(JSON.stringify(data.messages)).not.toContain(binding.workingDir);
  });

  it("retains the last terminal turn's measured context until the next valid terminal measurement", async () => {
    let turnNumber = 0;
    let threadId = "context-thread";
    const ctx = fresh({ backend: {
      sendUserMessage: async () => ({ threadId, turnId: "context-turn-" + ++turnNumber }),
      resumeConversation: async () => ({ threadId }),
      getThreadRunState: async () => ({ running: false })
    } });
    const id = await create(ctx);
    const base = "/api/conversations/" + id;
    const projector=new ConversationEventProjector(ctx.store,"default",ctx.env.CODEX_WORKSPACE_PATH);
    const expectContext = async (expected: unknown) => {
      for (const suffix of ["/snapshot", "/sync?after=0"]) {
        const response = await ctx.app.inject({ method: "GET", url: base + suffix, headers: auth });
        expect(response.statusCode).toBe(200);
        expect(response.json().executionContext).toEqual(expected);
      }
    };
    const send = async (model = "model-a") => {
      const response = await ctx.app.inject({
        method: "POST", url: base + "/messages", headers: auth,
        payload: { clientRequestId: "context-qa-" + (turnNumber + 1), text: "Question" }
      });
      expect(response.statusCode).toBe(202);
      const key = { workspaceId: "default", conversationId: id, threadId, turnId: "context-turn-" + turnNumber };
      projector.onBackendEvent({backend:"codex",method:"turn/started",payloadJson:JSON.stringify({...key,model,reasoningEffort:"high"})});
      return key;
    };
    const recordUsage = (key: Awaited<ReturnType<typeof send>>, usedTokens: number) => {
      const payloadJson=JSON.stringify({...key,tokenUsage:{total:{totalTokens:999999},last:{totalTokens:usedTokens},modelContextWindow:100000}});
      ctx.store.addCodexBackendEvent({...key,eventMethod:"thread/tokenUsage/updated",payloadJson});
      projector.onBackendEvent({backend:"codex",method:"thread/tokenUsage/updated",payloadJson});
    };
    const finish = (key: Awaited<ReturnType<typeof send>>, status: "completed" | "failed" = "completed") =>
      ctx.store.conversations.markTurn({ ...key, backendKind: "codex", backendSessionId: key.threadId, status });
    const measured = (usedTokens: number | null, model = "model-a") => ({
      backend: "codex", model, reasoningEffort: "high", usedTokens, windowTokens: usedTokens === null ? null : 100000
    });

    await expectContext(null);
    const first = await send();
    await expectContext(measured(null));
    recordUsage(first, 43900);
    recordUsage({ ...first, turnId: "unrelated-turn" }, 999);
    ctx.store.addCodexBackendEvent({ ...first, eventMethod: "item/completed", payloadJson: "{}" });
    await expectContext(measured(null));
    finish(first);
    ctx.store.migrate("DELETE FROM codex_backend_events; DELETE FROM monitoring_turn_dimensions");
    await expectContext(measured(43900));
    const durable=(await ctx.app.inject({method:"GET",url:base+"/snapshot",headers:auth})).json();
    expect(durable.turns[0].metadata).toMatchObject({model:"model-a",effort:"high",contextUsedTokens:43900,usage:{scope:"latest_sample",totalTokens:43900}});
    expect(durable.turns[0].metadata.usage.totalTokens).not.toBe(999999);

    const second = await send();
    await expectContext(measured(43900));
    recordUsage(second, 55000);
    await expectContext(measured(43900));
    finish(second);
    await expectContext(measured(55000));

    const third = await send();
    finish(third, "failed");
    await expectContext(measured(55000));
    const fourth = await send();
    recordUsage(fourth, 100001);
    finish(fourth);
    await expectContext(measured(55000));

    const changed = await send("model-b");
    await expectContext(measured(null, "model-b"));
    finish(changed);
    await expectContext(measured(null, "model-b"));
    const changedAgain = await send("model-b");
    recordUsage(changedAgain, 20000);
    finish(changedAgain);
    await expectContext(measured(20000, "model-b"));

    threadId = "new-context-thread";
    const newSession = await send("model-b");
    await expectContext(measured(null, "model-b"));
    recordUsage(newSession, 0);
    finish(newSession);
    await expectContext(measured(0, "model-b"));

    const newThread=await create(ctx);
    const freshSnapshot=await ctx.app.inject({method:"GET",url:"/api/conversations/"+newThread+"/snapshot",headers:auth});
    expect(freshSnapshot.json().executionContext).toBeNull();
    await expectContext(measured(0,"model-b"));
  });

  it("persists an early backend completion into the HTTP snapshot without Discord delivery",async()=>{
    let projector!:ConversationEventProjector;
    const ctx=fresh({
      backend:{sendUserMessage:async()=>{
        projector.onBackendEvent({
          backend:"codex",method:"item/completed",
          payloadJson:JSON.stringify({threadId:"early-backend",turnId:"early-turn",
            item:{id:"out-1",type:"agentMessage",text:"The result"}})
        });
        projector.onBackendEvent({
          backend:"codex",method:"turn/completed",
          payloadJson:JSON.stringify({threadId:"early-backend",turnId:"early-turn",
            turn:{id:"early-turn",status:"completed"}})
        });
        return {threadId:"early-backend",turnId:"early-turn"};
      }},
      onConversationSendAccepted:(result)=>projector.onAccepted(result)
    });
    projector=new ConversationEventProjector(ctx.store,"default",ctx.env.CODEX_WORKSPACE_PATH);
    const id=await create(ctx);
    const sent=await ctx.app.inject({
      method:"POST",url:"/api/conversations/"+id+"/messages",headers:auth,
      payload:{clientRequestId:"early-response",text:"Question"}
    });
    expect(sent.statusCode).toBe(202);
    const snapshot=await ctx.app.inject({
      method:"GET",url:"/api/conversations/"+id+"/snapshot",headers:auth
    });
    expect(snapshot.statusCode).toBe(200);
    expect(snapshot.json()).toMatchObject({
      conversation:{conversationId:id},
      messages:[{text:"Question"},{text:"The result"}],
      turns:[{status:"completed",turnId:"early-turn"}],
      latestSeq:expect.any(Number)
    });
    expect(snapshot.json().latestSeq).toBeGreaterThanOrEqual(3);
  });

  it("routes scheduled runtime input through the same durable send reservation",async()=>{
    let sender:RuntimeConversationSender | null=null;
    const sendUserMessage=vi.fn(async()=>({threadId:"runtime-thread",turnId:"runtime-turn"}));
    const ctx=fresh({
      backend:{sendUserMessage},
      registerConversationSender:(registered)=>{sender=registered;}
    });
    const id=await create(ctx);
    expect(sender).not.toBeNull();
    const input={workspaceId:"default",conversationId:id,message:"Cron input",
      origin:"cron" as const,inputKey:"cron:job-1:scheduled:1234"};
    expect(await sender!(input)).toMatchObject({threadId:"runtime-thread",turnId:"runtime-turn"});
    expect(await sender!(input)).toMatchObject({threadId:"runtime-thread",turnId:"runtime-turn"});
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    expect(ctx.store.conversations.getSendRequest({
      workspaceId:"default",conversationId:id,actorId:"legacy:cron",requestId:input.inputKey
    })?.status).toBe("accepted");
    expect(ctx.store.conversations.listMessages("default",id,10).map((message)=>message.text))
      .toEqual(["Cron input"]);
    await expect(sender!({...input,workspaceId:"other"}))
      .rejects.toThrow("conversation_workspace_mismatch");
    // The accepted receipt remains readable after the native binding has changed.
    const backend=ctx.store.getPreferredBackendSession({workspaceId:"default",conversationId:id})!.backendKind;
    ctx.store.upsertBackendSession({workspaceId:"default",conversationId:id,backendKind:backend,
      backendSessionId:"newer-native-session",backendSessionDirectory:ctx.env.NEXUS_HOME});
    const binding=ctx.store.getPreferredBackendSession({workspaceId:"default",conversationId:id});
    expect(await sender!(input)).toMatchObject({threadId:"runtime-thread",turnId:"runtime-turn"});
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    expect(ctx.store.getPreferredBackendSession({workspaceId:"default",conversationId:id})).toEqual(binding);
  });

  it("leaves heartbeat recovery to the shared sender without clearing another backend",async()=>{
    let sender:RuntimeConversationSender|null=null;
    const clearConversationBinding=vi.fn();
    const sendUserMessage=vi.fn(async(_input:{backend?:string})=>{throw new Error("session not found");});
    const ctx=fresh({
      env:{AGENT_BACKEND:"claude"},
      backend:{clearConversationBinding,getActiveTurn:async()=>null,sendUserMessage,resumeConversation:async()=>({threadId:"claude-session"})},
      registerConversationSender:(registered)=>{sender=registered;}
    });
    const id=await create(ctx);
    ctx.store.conversations.setAiOverride({workspaceId:"default",conversationId:id,expectedRevision:0,
      backendKind:"claude",model:null,reasoningEffort:null});
    for (const backendKind of ["claude","opencode"] as const) {
      ctx.store.upsertBackendSession({workspaceId:"default",conversationId:id,backendKind,
        backendSessionId:backendKind+"-session",backendSessionDirectory:ctx.env.NEXUS_HOME});
    }
    ctx.store.migrate("UPDATE conversation_backend_sessions SET updated_at='2000-01-01' WHERE backend_kind='claude'");
    const heartbeatPlanPath=path.join(ctx.env.NEXUS_HOME,"HEARTBEAT.md");
    fs.writeFileSync(heartbeatPlanPath,"- Check progress\n");
    const runtime=new HeartbeatRuntime({enabled:true,intervalSec:3600,workspaceId:"default",conversationId:id,
      heartbeatPlanPath,runOnStartup:true,appServerClient:ctx.appServerClient,
      sendConversationMessage:sender!,store:ctx.store,eventBus:ctx.eventBus});
    try {
      await runtime.start();
      expect(sendUserMessage).toHaveBeenCalledTimes(1);
      expect(sendUserMessage.mock.calls.every(([input])=>input.backend==="claude")).toBe(true);
      expect(clearConversationBinding).not.toHaveBeenCalled();
      expect(ctx.store.getBackendSession({workspaceId:"default",conversationId:id,backendKind:"opencode"}))
        .toMatchObject({backendSessionId:"opencode-session"});
      expect(ctx.store.listEventLogs(100).some((event)=>event.eventType==="heartbeat.binding_recovered")).toBe(false);
    } finally {await runtime.stop();}
  });

  it("requires explicit recovery after native history loss and transfers only confirmed context",async()=>{
    let session="old-session",turn=0,missing=false;
    const sendUserMessage=vi.fn(async(_input:{message:string})=>({threadId:session,turnId:"turn-"+(++turn)}));
    const clearConversationBinding=vi.fn();
    const ctx=fresh({backend:{sendUserMessage,clearConversationBinding,
      resumeConversation:async()=>{if(missing)throw new Error("thread not found");return {threadId:session};},
      getThreadRunState:async()=>{if(missing)throw new Error("thread not found");return {running:false};}}});
    const id=await create(ctx),base="/api/conversations/"+id,repo=ctx.store.conversations;
    const send=(requestId:string,text:string)=>ctx.app.inject({method:"POST",url:base+"/messages",headers:auth,payload:{clientRequestId:requestId,text}});
    expect((await send("first","Confirmed instruction")).statusCode).toBe(202);
    repo.markTurn({workspaceId:"default",backendKind:"codex",backendSessionId:"old-session",turnId:"turn-1",status:"completed"});
    missing=true;
    expect((await send("missing","Do not silently execute")).json()).toEqual({error:"conversation_recovery_required"});
    expect((await send("other","Another input")).statusCode).toBe(409);
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    expect(clearConversationBinding).not.toHaveBeenCalled();
    expect(repo.get("default",id)).toMatchObject({generation:0,nativeSessionUnavailable:true});
    expect(ctx.store.getBackendSession({workspaceId:"default",conversationId:id,backendKind:"codex"})?.backendSessionId).toBe("old-session");
    expect((await ctx.app.inject({method:"GET",url:base+"/snapshot",headers:auth})).json().recoveryRequired).toBe(true);
    const forkPayload={boundary:{kind:"latest",expectedSeq:repo.latestSeq("default",id)},intent:{kind:"fork"},clientRequestId:"recover"};
    const fork=()=>ctx.app.inject({method:"POST",url:base+"/forks",headers:auth,payload:forkPayload});
    const created=await fork();
    expect(created.statusCode,created.body).toBe(201);
    const child=created.json().conversation.conversationId;
    expect(child).not.toBe(id);
    expect((await fork()).json().conversation.conversationId).toBe(child);
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    expect(clearConversationBinding).not.toHaveBeenCalled();
    expect((await ctx.app.inject({method:"PATCH",url:base,headers:auth,payload:{expectedRevision:0,archived:true,abandonExecution:true}})).statusCode).toBe(200);
    missing=false;session="new-session";
    expect((await ctx.app.inject({method:"POST",url:"/api/conversations/"+child+"/messages",headers:auth,payload:{clientRequestId:"new",text:"Continue now"}})).statusCode).toBe(202);
    expect(sendUserMessage.mock.calls[1]?.[0].message).toContain("Confirmed instruction");
    expect(sendUserMessage.mock.calls[1]?.[0].message).not.toContain("Do not silently execute");
    repo.markTurn({workspaceId:"default",backendKind:"codex",backendSessionId:"new-session",turnId:"turn-2",status:"completed"});
    const freshId=await create(ctx);
    session="fresh-session";
    expect((await ctx.app.inject({method:"POST",url:"/api/conversations/"+freshId+"/messages",headers:auth,payload:{clientRequestId:"fresh",text:"Fresh context"}})).statusCode).toBe(202);
    expect(sendUserMessage.mock.calls[2]?.[0].message).toBe("Fresh context");
    expect(repo.listMessages("default",id,10).map(m=>m.text)).toEqual(["Confirmed instruction"]);
    expect(repo.listMessages("default",child,10).map(m=>m.text)).toEqual(["Confirmed instruction","Continue now"]);
    expect(repo.get("default",id)?.executionClosedAt).toBeTruthy();
  });

  it("reports an explicitly refused turn as a retryable conflict rather than an uncertain send",async()=>{
    const {BackendTurnConflictError}=await import("../../../src/backends/send-error.js");
    const sendUserMessage=vi.fn().mockRejectedValueOnce(new BackendTurnConflictError("busy")).mockResolvedValueOnce({threadId:"session",turnId:"turn"});
    const ctx=fresh({backend:{sendUserMessage,getThreadRunState:async()=>({running:false})}});
    const id=await create(ctx),base="/api/conversations/"+id;
    const payload={clientRequestId:"retry",text:"Input"};
    const rejected=await ctx.app.inject({method:"POST",url:base+"/messages",headers:auth,payload});
    expect(rejected.statusCode).toBe(409);
    expect(rejected.json()).toEqual({error:"conversation_running"});
    expect(ctx.store.conversations.requiresRecovery("default",id)).toBe(false);
    expect((await ctx.app.inject({method:"POST",url:base+"/messages",headers:auth,payload})).statusCode).toBe(202);
    expect(sendUserMessage).toHaveBeenCalledTimes(2);
  });

  it("persists an unconfirmed input and its attachment independently of client and diagnostic state",async()=>{
    let counter=0;
    const ctx=fresh({backend:{sendUserMessage:async()=>{if(++counter===1)throw new Error("connection lost after dispatch");return {threadId:"new-session",turnId:"new-turn"};},getThreadRunState:async()=>({running:false})}});
    const id=await create(ctx),base="/api/conversations/"+id,repo=ctx.store.conversations;
    const uploaded=await ctx.app.inject({method:"POST",url:base+"/artifacts",headers:auth,payload:{fileName:"original.txt",contentBase64:Buffer.from("attachment").toString("base64")}});
    expect(uploaded.statusCode).toBe(201);
    const artifactId=uploaded.json().artifactId;
    const payload={clientRequestId:"uncertain",text:"Original input",artifactIds:[artifactId]};
    expect((await ctx.app.inject({method:"POST",url:base+"/messages",headers:auth,payload})).statusCode).toBe(503);
    expect((await ctx.app.inject({method:"POST",url:base+"/messages",headers:auth,payload})).json().status).toBe("uncertain");
    expect(repo.listMessages("default",id,10)).toMatchObject([{text:"Original input",phase:"unconfirmed",artifactIds:[artifactId],turnId:null}]);
    expect(ctx.store.artifacts.deleteArtifact(artifactId)).toBe(false);
    expect((await ctx.app.inject({method:"POST",url:base+"/forks",headers:auth,payload:{boundary:{kind:"latest",expectedSeq:repo.latestSeq("default",id)},intent:{kind:"fork"},clientRequestId:"unsafe"}})).statusCode).toBe(409);
    expect((await ctx.app.inject({method:"PATCH",url:base,headers:auth,payload:{expectedRevision:0,archived:true,abandonExecution:true}})).statusCode).toBe(200);
    expect(repo.requiresRecovery("default",id)).toBe(true);
    const receipt=(await ctx.app.inject({method:"GET",url:base+"/send-requests/uncertain",headers:auth})).json();
    expect(receipt).toMatchObject({status:"uncertain",abandoned:true});
    expect((await ctx.app.inject({method:"PATCH",url:base,headers:auth,payload:{expectedRevision:1,archived:false}})).statusCode).toBe(200);
    expect((await ctx.app.inject({method:"POST",url:base+"/messages",headers:auth,payload:{clientRequestId:"new",text:"New input"}})).statusCode).toBe(409);
    expect(counter).toBe(1);
    expect(repo.listMessages("default",id,10).map(m=>m.phase)).toEqual(["unconfirmed"]);
  });

  it("isolates a recovery fork after ambiguous native acceptance and never transfers its input or execution owner",async()=>{
    const sender=vi.fn().mockResolvedValueOnce({threadId:"source-native",turnId:"source-turn"})
      .mockRejectedValueOnce(new Error("acknowledgement lost"))
      .mockResolvedValueOnce({threadId:"child-native",turnId:"child-turn"});
    const forkThread=vi.fn();
    const ctx=fresh({backend:{sendUserMessage:sender,forkThread,resumeConversation:async()=>({threadId:"source-native"}),
      getThreadRunState:async()=>({running:false})}});
    const root=ctx.env.CODEX_WORKSPACE_PATH,sourceCwd=path.join(root,"source"),childCwd=path.join(root,"isolated");
    fs.mkdirSync(sourceCwd);fs.mkdirSync(childCwd);fs.mkdirSync(path.join(sourceCwd,"nested"));
    fs.writeFileSync(path.join(ctx.env.NEXUS_HOME,"config.jsonc"),JSON.stringify({version:1,security:{deviceProjectRoots:[root]}}));
    const request=(method:"POST"|"GET"|"PATCH",url:string,payload?:Record<string,unknown>)=>ctx.app.inject({method,url,headers:auth,...(payload?{payload}:{})});
    const created=await request("POST","/api/conversations",{cwd:sourceCwd});
    expect(created.statusCode,created.body).toBe(201);
    const id=created.json().conversationId as string,base="/api/conversations/"+id,repo=ctx.store.conversations;
    expect((await request("POST",base+"/messages",{clientRequestId:"confirmed",text:"Confirmed instruction"})).statusCode).toBe(202);
    repo.markTurn({workspaceId:"default",backendKind:"codex",backendSessionId:"source-native",turnId:"source-turn",status:"completed"});
    expect((await request("POST",base+"/messages",{clientRequestId:"uncertain",text:"Do not replay this uncertain input"})).statusCode).toBe(503);
    const payload={boundary:{kind:"latest",expectedSeq:repo.latestSeq("default",id)},intent:{kind:"fork"},clientRequestId:"recover"};
    for(const cwd of [sourceCwd,path.join(sourceCwd,"nested")]){
      const result=await request("POST",base+"/forks",{...payload,cwd});
      expect(result.statusCode,result.body).toBe(409);
      expect(result.json().error).toBe("fork_recovery_requires_isolated_target");
    }
    const asked=await request("POST",base+"/forks",{...payload,intent:{kind:"fork",text:"Also ask this"},clientRequestId:"recover-ask",cwd:childCwd});
    expect(asked.statusCode,asked.body).toBe(409);
    expect(asked.json().error).toBe("fork_recovery_history_only");
    const fork=()=>request("POST",base+"/forks",{...payload,cwd:childCwd});
    const result=await fork();expect(result.statusCode,result.body).toBe(201);
    const child=result.json().conversation.conversationId as string;
    expect(child).not.toBe(id);expect((await fork()).json().conversation.conversationId).toBe(child);
    expect(forkThread).not.toHaveBeenCalled();expect(sender).toHaveBeenCalledTimes(2);
    expect(repo.listMessages("default",child,10).map(m=>m.text)).toEqual(["Confirmed instruction"]);
    const closed=await request("PATCH",base,{expectedRevision:0,archived:true,abandonExecution:true});
    expect(closed.statusCode,closed.body).toBe(200);
    expect((await request("GET",base+"/send-requests/uncertain")).json()).toMatchObject({status:"uncertain",abandoned:true});
    expect((await request("PATCH",base,{expectedRevision:1,archived:false})).statusCode).toBe(200);
    expect((await request("POST",base+"/messages",{clientRequestId:"blocked",text:"Cannot reopen"})).statusCode).toBe(409);
    expect((await request("POST","/api/conversations/"+child+"/messages",{clientRequestId:"continue",text:"Continue independently"})).statusCode).toBe(202);
    expect(sender).toHaveBeenCalledTimes(3);
    expect(sender.mock.calls[2]?.[0].message).toContain("Confirmed instruction");
    expect(sender.mock.calls[2]?.[0].message).not.toContain("Do not replay this uncertain input");
    expect(repo.listMessages("default",id,10).map(m=>m.text)).toEqual(["Confirmed instruction","Do not replay this uncertain input"]);
  });

  it("uses idempotent send with stable history, events and archive",async()=>{
    const sender=vi.fn(async()=>({threadId:"backend-1",turnId:"turn-1"}));
    const ctx=fresh({backend:{sendUserMessage:sender,getThreadRunState:async()=>({running:false})}});
    const id=await create(ctx);
    const payload={clientRequestId:"request-1",text:"Hello there"};
    const send=()=>ctx.app.inject({method:"POST",url:"/api/conversations/"+id+"/messages",headers:auth,payload});
    const [first,second]=await Promise.all([send(),send()]);
    expect(first.statusCode).toBe(202);
    expect(first.json()).toMatchObject({status:"accepted",turnId:"turn-1"});
    expect(second.json()).toEqual(first.json());
    expect(sender).toHaveBeenCalledTimes(1);
    const conflict=await ctx.app.inject({method:"POST",url:"/api/conversations/"+id+"/messages",
      headers:auth,payload:{...payload,text:"Different"}});
    expect(conflict.statusCode).toBe(409);
    const messages=await ctx.app.inject({method:"GET",url:"/api/conversations/"+id+"/messages",headers:auth});
    expect(messages.json().messages).toEqual([expect.objectContaining({text:"Hello there",kind:"user"})]);
    const snapshot=await ctx.app.inject({method:"GET",url:"/api/conversations/"+id+"/snapshot",headers:auth});
    expect(snapshot.json()).toMatchObject({latestSeq:expect.any(Number),turns:[{status:"running"}]});
    const events=await ctx.app.inject({method:"GET",url:"/api/conversations/"+id+"/events?after=0",headers:auth});
    expect(events.json().events.map((event:{type:string})=>event.type)).toEqual(expect.arrayContaining(["conversation.created","message.upserted"]));
    const removedRoute=await ctx.app.inject({method:"POST",url:"/api/conversations/"+id+"/reset",headers:auth,payload:{}});
    expect(removedRoute.statusCode).toBe(404);
    ctx.store.conversations.markTurn({workspaceId:"default",backendKind:"codex",backendSessionId:"backend-1",turnId:"turn-1",status:"completed"});
    expect((await ctx.app.inject({method:"PATCH",url:"/api/conversations/"+id,headers:auth,payload:{expectedRevision:0,archived:true}})).statusCode).toBe(200);
    const after=await ctx.app.inject({method:"GET",url:"/api/conversations/"+id+"/messages",headers:auth});
    expect(after.json().messages).toHaveLength(1);
    // A retry of an accepted request must not start new execution.
    expect((await send()).json()).toEqual(first.json());
    expect(sender).toHaveBeenCalledTimes(1);
    expect(ctx.store.getPreferredBackendSession({workspaceId:"default",conversationId:id})).not.toBeNull();
  });

  it("uses a single native settings and send contract even for an imported conversation ID",async()=>{
    const sender=vi.fn(async()=>({threadId:"native-session",turnId:"turn-1"}));
    const ctx=fresh({backend:{sendUserMessage:sender}});
    const id="dm:imported";
    ctx.store.conversations.ensure("default",id);
    const url="/api/conversations/"+encodeURIComponent(id);
    const detail=(await ctx.app.inject({method:"GET",url,headers:auth})).json();
    expect(detail).not.toHaveProperty("linkedDiscord");
    expect(detail.aiSettings).toMatchObject({revision:0,override:{backend:null,model:null,reasoningEffort:null}});
    expect(detail.aiSettings).not.toHaveProperty("discordBound");
    const settings=await ctx.app.inject({method:"PATCH",url:url+"/settings",headers:auth,payload:{expectedRevision:0,backend:"codex"}});
    expect(settings.statusCode).toBe(200);
    expect(settings.json()).toMatchObject({revision:1,override:{backend:"codex"}});
    const accepted=await ctx.app.inject({method:"POST",url:url+"/messages",headers:auth,payload:{clientRequestId:"native-input",text:"Private message"}});
    expect(accepted.statusCode).toBe(202);
    expect(sender).toHaveBeenCalledTimes(1);
  });

  it("rejects archive racing with a send, and prevents execution while archived", async () => {
    let accept!: (value:{threadId:string;turnId:string})=>void;
    const sender=vi.fn(()=>new Promise<{threadId:string;turnId:string}>(resolve=>{accept=resolve;}));
    const ctx=fresh({backend:{sendUserMessage:sender,getThreadRunState:async()=>({running:false})}});
    const id=await create(ctx);
    const url="/api/conversations/"+id;
    const archive=(expectedRevision:number,archived:boolean)=>ctx.app.inject({
      method:"PATCH",url,headers:auth,payload:{expectedRevision,archived}
    });
    const send=(clientRequestId:string)=>ctx.app.inject({
      method:"POST",url:url+"/messages",headers:auth,payload:{clientRequestId,text:"Work"}
    });
    const sending=send("request-1");
    await vi.waitFor(()=>expect(sender).toHaveBeenCalledTimes(1));
    const archiving=archive(0,true);
    accept({threadId:"backend-archive",turnId:"turn-archive"});
    expect((await sending).statusCode).toBe(202);
    expect((await archiving).json()).toMatchObject({error:"conversation_has_pending_work"});
    ctx.store.conversations.markTurn({workspaceId:"default",backendKind:"codex",backendSessionId:"backend-archive",turnId:"turn-archive",status:"completed"});
    expect((await archive(0,true)).statusCode).toBe(200);
    expect((await send("request-2")).json()).toMatchObject({error:"conversation_archived"});
    expect((await send("request-1")).statusCode).toBe(202);
    expect((await ctx.app.inject({method:"POST",url:url+"/reset",headers:auth,payload:{}})).statusCode).toBe(404);
    expect(sender).toHaveBeenCalledTimes(1);
    expect((await archive(1,false)).statusCode).toBe(200);
    expect(ctx.store.conversations.get("default",id)?.archivedAt).toBeNull();
  });

  it("checks for a running turn inside the same per-conversation lock as send",async()=>{
    let accept!: (value:{threadId:string;turnId:string})=>void;
    const sender=vi.fn(()=>new Promise<{threadId:string;turnId:string}>((resolve)=>{accept=resolve;}));
    const runState=vi.fn(async()=>({running:true,turnId:"active-turn"}));
    const ctx=fresh({backend:{sendUserMessage:sender,getThreadRunState:runState}});
    const id=await create(ctx);
    const sending=ctx.app.inject({
      method:"POST",url:"/api/conversations/"+id+"/messages",headers:auth,
      payload:{clientRequestId:"a",text:"Start"}
    });
    await vi.waitFor(()=>expect(sender).toHaveBeenCalledTimes(1));
    const resetting=ctx.app.inject({
      method:"PATCH",url:"/api/conversations/"+id,headers:auth,payload:{expectedRevision:0,archived:true,abandonExecution:true}
    });
    accept({threadId:"race-backend",turnId:"active-turn"});
    expect((await sending).statusCode).toBe(202);
    expect((await resetting).statusCode).toBe(409);
    expect(runState).toHaveBeenCalled();
    expect(ctx.store.conversations.get("default",id)?.generation).toBe(0);
  });

  it("refuses abandonment while an older backend still has a running turn",async()=>{
    const getThreadRunState=vi.fn(async({threadId}:{threadId:string})=>
      ({running:threadId==="codex-session"}));
    const ctx=fresh({backend:{
      getThreadRunState,
      sendUserMessage:vi.fn(async()=>({threadId:"codex-session",turnId:"codex-turn"}))
    }});
    const id=await create(ctx);
    const sent=await ctx.app.inject({method:"POST",url:"/api/conversations/"+id+"/messages",
      headers:auth,payload:{clientRequestId:"start-old",text:"Start backend"}});
    expect(sent.statusCode).toBe(202);
    ctx.store.upsertBackendSession({
      workspaceId:"default",conversationId:id,backendKind:"opencode",backendSessionId:"preferred-session"
    });
    ctx.store.conversations.markNativeSessionUnavailable("default",id,0);
    const reset=await ctx.app.inject({method:"PATCH",url:"/api/conversations/"+id,headers:auth,payload:{expectedRevision:0,archived:true,abandonExecution:true}});
    expect(reset.statusCode).toBe(409);
    expect(reset.json()).toEqual({error:"conversation_running"});
    expect(ctx.store.conversations.get("default",id)?.generation).toBe(0);
    expect(getThreadRunState).toHaveBeenCalledWith({threadId:"codex-session",workspaceId:"default",backend:"codex"});
    expect(getThreadRunState.mock.calls.filter(([input])=>input.threadId==="codex-session")).toHaveLength(1);
  });

  it.each(["active", "unavailable", "unsupported", "not_loaded", "unauthorized"])("preserves all bindings when a nonpreferred backend is %s",async(state)=>{
    const getThreadRunState=vi.fn(async({threadId}:{threadId:string})=>{
      if (threadId!=="older-session") return {running:false};
      if (state==="unavailable") throw new Error("temporary backend failure");
      if (state==="not_loaded") throw new Error("thread not loaded");
      if (state==="unauthorized") throw new Error("backend authentication failed");
      return {running:true};
    });
    const ctx=fresh({backend:{...(state==="unsupported"?{}:{getThreadRunState})}});
    const id=await create(ctx);
    ctx.store.upsertBackendSession({workspaceId:"default",conversationId:id,
      backendKind:"claude",backendSessionId:"older-session"});
    ctx.store.upsertBackendSession({workspaceId:"default",conversationId:id,
      backendKind:"codex",backendSessionId:"preferred-idle-session"});
    ctx.store.migrate("UPDATE conversation_backend_sessions SET updated_at='2000-01-01' WHERE backend_kind='claude'");
    ctx.store.conversations.markNativeSessionUnavailable("default",id,0);
    const reset=await ctx.app.inject({method:"PATCH",url:"/api/conversations/"+id,headers:auth,payload:{expectedRevision:0,archived:true,abandonExecution:true}});
    expect(reset.statusCode).toBe(state==="active"?409:503);
    expect(ctx.store.conversations.get("default",id)?.generation).toBe(0);
    for (const backendKind of ["claude","codex"] as const) {
      expect(ctx.store.getBackendSession({workspaceId:"default",conversationId:id,backendKind})).not.toBeNull();
    }
    if (state!=="unsupported") expect(getThreadRunState).toHaveBeenCalledWith({
      threadId:"older-session",workspaceId:"default",backend:"claude"
    });
  });

  it.each(["thread not found", "session not found", "no rollout found for thread id deleted-thread"])("archives an execution with a definitively missing backend session: %s",async(message)=>{
    const getThreadRunState=vi.fn(async()=>{throw new Error(message);});
    const ctx=fresh({backend:{getThreadRunState}});
    const id=await create(ctx);
    ctx.store.upsertBackendSession({workspaceId:"default",conversationId:id,
      backendKind:"codex",backendSessionId:"deleted-thread"});
    ctx.store.conversations.markNativeSessionUnavailable("default",id,0);
    const reset=await ctx.app.inject({method:"PATCH",url:"/api/conversations/"+id,headers:auth,payload:{expectedRevision:0,archived:true,abandonExecution:true}});
    expect(reset.statusCode).toBe(200);
    expect(ctx.store.conversations.get("default",id)?.executionClosedAt).toBeTruthy();
    expect(ctx.store.conversations.get("default",id)?.generation).toBe(0);
    expect(ctx.store.getBackendSession({workspaceId:"default",conversationId:id,backendKind:"codex"})).not.toBeNull();
  });

  it.each([
    {running:true},
    {running:false,compacting:true}
  ])("preserves a native busy session without a known turn ID: %j",async(state)=>{
    const getThreadRunState=vi.fn(async()=>state);
    const getActiveTurn=vi.fn(async()=>null);
    const ctx=fresh({backend:{getThreadRunState,getActiveTurn}});
    const id=await create(ctx);
    ctx.store.upsertBackendSession({workspaceId:"default",conversationId:id,
      backendKind:"opencode",backendSessionId:"native-busy",backendSessionDirectory:ctx.env.NEXUS_HOME});
    ctx.store.conversations.markNativeSessionUnavailable("default",id,0);
    const reset=await ctx.app.inject({method:"PATCH",url:"/api/conversations/"+id,headers:auth,payload:{expectedRevision:0,archived:true,abandonExecution:true}});
    expect(reset.statusCode).toBe(409);
    expect(ctx.store.conversations.get("default",id)?.generation).toBe(0);
    expect(ctx.store.getBackendSession({workspaceId:"default",conversationId:id,backendKind:"opencode"})).not.toBeNull();
    expect(getThreadRunState).toHaveBeenCalledWith({threadId:"native-busy",workspaceId:"default",backend:"opencode"});
    expect(getActiveTurn).not.toHaveBeenCalled();
  });

  it("aborts the recorded backend turn even if a different backend is now preferred",async()=>{
    const getActiveTurn=vi.fn(async()=>({turnId:"codex-turn"}));
    const interruptTurn=vi.fn(async()=>undefined);
    const waitUntilThreadIdle=vi.fn(async()=>undefined);
    const ctx=fresh({backend:{
      getActiveTurn,interruptTurn,waitUntilThreadIdle,
      sendUserMessage:vi.fn(async()=>({threadId:"codex-session",turnId:"codex-turn"}))
    }});
    const id=await create(ctx);
    const sent=await ctx.app.inject({method:"POST",url:"/api/conversations/"+id+"/messages",
      headers:auth,payload:{clientRequestId:"start",text:"Run"}});
    expect(sent.statusCode).toBe(202);
    ctx.store.upsertBackendSession({
      workspaceId:"default",conversationId:id,backendKind:"opencode",backendSessionId:"new-session"
    });
    const aborted=await ctx.app.inject({
      method:"POST",url:"/api/conversations/"+id+"/turns/codex-turn/abort",headers:auth,payload:{}
    });
    expect(aborted.statusCode).toBe(200);
    expect(aborted.json()).toEqual({status:"interrupted",turnId:"codex-turn"});
    expect(getActiveTurn).toHaveBeenCalledWith({threadId:"codex-session",workspaceId:"default",backend:"codex"});
    expect(interruptTurn).toHaveBeenCalledWith({threadId:"codex-session",turnId:"codex-turn",workspaceId:"default",backend:"codex"});
    expect(ctx.store.conversations.findConversationTurnsById("default",id,"codex-turn")[0]?.status)
      .toBe("interrupted");
  });

  it("applies optimistic AI settings to the backend send",async()=>{
    const sender=vi.fn(async()=>({threadId:"backend-2",turnId:"turn-2"}));
    const ctx=fresh({backend:{
      sendUserMessage:sender,
      listModels:vi.fn(async()=>({data:[{
        id:"test-opencode-model",model:"test-opencode-model",displayName:"Test model",
        description:"",isDefault:true,
        supportedReasoningEfforts:[{reasoningEffort:"high",description:"High"}]
      }],nextCursor:null}))
    }});
    const id=await create(ctx,registerProject(ctx));
    const patch=await ctx.app.inject({
      method:"PATCH",url:"/api/conversations/"+id+"/settings",headers:auth,
      payload:{expectedRevision:0,backend:"opencode",model:"test-opencode-model",reasoningEffort:"high"}
    });
    expect(patch.statusCode).toBe(200);
    expect(patch.json()).toMatchObject({revision:1,effective:{backend:"opencode",model:"test-opencode-model",reasoningEffort:"high"}});
    const stale=await ctx.app.inject({
      method:"PATCH",url:"/api/conversations/"+id+"/settings",headers:auth,
      payload:{expectedRevision:0,backend:"codex"}
    });
    expect(stale.statusCode).toBe(409);
    const send=await ctx.app.inject({
      method:"POST",url:"/api/conversations/"+id+"/messages",headers:auth,
      payload:{clientRequestId:"msg-1",text:"Use opencode"}
    });
    expect(send.statusCode).toBe(202);
    expect(sender).toHaveBeenCalledWith(expect.objectContaining({
      backend:"opencode",overrides:expect.objectContaining({
        model:"test-opencode-model",reasoningEffort:"high",cwd:expect.any(String)
      })
    }));
  });

  it("closes the HTTP server while Thread streams are still connected",async()=>{
    const ctx=fresh();
    const id=await create(ctx);
    const url=await ctx.app.listen({port:0,host:"127.0.0.1"});
    const abort=new AbortController();
    let timeout:ReturnType<typeof setTimeout>|undefined;
    try{
      const thread=await fetch(url+`/api/conversations/${id}/stream?after=0`,{headers:auth,signal:abort.signal});
      const second=await fetch(url+`/api/conversations/${id}/stream?after=0`,{headers:auth,signal:abort.signal});
      expect(thread.status).toBe(200);
      expect(second.status).toBe(200);
      const readers=[thread.body!.getReader(),second.body!.getReader()];
      await Promise.race([ctx.app.close(),new Promise<never>((_,reject)=>{
        timeout=setTimeout(()=>reject(new Error("shutdown blocked by open SSE connections")),2000);
      })]);
      expect(ctx.app.server.listening).toBe(false);
      await Promise.allSettled(readers.map(reader=>reader.cancel()));
    }finally{
      if(timeout)clearTimeout(timeout);
      abort.abort();
    }
  });

  it("replays persisted SSE events from a snapshot cursor after reconnect",async()=>{
    const ctx=fresh();
    const id=await create(ctx);
    const original=ctx.store.conversations.snapshot("default",id);
    expect(original?.latestSeq).toBeGreaterThan(0);
    expect(ctx.store.conversations.listEvents("default",id,0,10).map(event=>event.type)).toEqual(["conversation.created"]);
    ctx.store.conversations.appendEvent({
      workspaceId:"default",conversationId:id,type:"test.changed",payload:{status:"done"},
      sourceKey:"test-sse"
    });
    const url=await ctx.app.listen({port:0,host:"127.0.0.1"});
    const abort=new AbortController();
    try {
      const response=await fetch(url+"/api/conversations/"+id+"/stream?after="+original!.latestSeq,{
        headers:auth,signal:abort.signal
      });
      expect(response.status).toBe(200);
      const reader=response.body!.getReader();
      let received="";
      for (let i=0; i<5 && !received.includes("event: test.changed"); i++) {
        const chunk=await reader.read();
        if (chunk.done) break;
        received+=new TextDecoder().decode(chunk.value);
      }
      expect(received).toContain("id: "+ctx.store.conversations.latestSeq("default",id));
      expect(received).toContain("event: test.changed");
      expect(received).toContain('"status":"done"');
      await reader.cancel();
    } finally {
      abort.abort();
    }
  });

  const openStream=async(ctx:ReturnType<typeof fresh>,id:string,signal:AbortSignal)=>{
    const url=await ctx.app.listen({port:0,host:"127.0.0.1"});
    const after=ctx.store.conversations.latestSeq("default",id);
    const response=await fetch(url+`/api/conversations/${id}/stream?after=${after}`,{headers:auth,signal});
    const reader=response.body!.getReader();
    const stream={received:"",reader,readUntil:async(marker:string)=>{
      while(!stream.received.includes(marker)){
        const chunk=await reader.read();
        if(chunk.done)break;
        stream.received+=new TextDecoder().decode(chunk.value);
      }
    }};
    return stream;
  };
  const append=(ctx:ReturnType<typeof fresh>,id:string,i:number)=>
    ctx.store.conversations.appendEvent({workspaceId:"default",conversationId:id,type:"test.changed",payload:{i},sourceKey:"cadence-"+i});

  it("delivers appended events within one checkpoint interval",async()=>{
    const ctx=fresh();
    const id=await create(ctx);
    const abort=new AbortController();
    try {
      const stream=await openStream(ctx,id,abort.signal);
      const delays:number[]=[];
      for(let i=0;i<4;i++){
        const at=performance.now();
        append(ctx,id,i);
        await stream.readUntil(`"i":${i}`);
        delays.push(performance.now()-at);
      }
      // Appended just after a poll, each event waits about one interval (was 750ms).
      expect(Math.max(...delays.slice(1))).toBeLessThan(550);
      await stream.reader.cancel();
    } finally {
      abort.abort();
    }
  });

  it("sends a heartbeat only after 15 seconds without any traffic",async()=>{
    const ctx=fresh();
    const id=await create(ctx);
    const abort=new AbortController();
    vi.useFakeTimers({toFake:["setInterval","clearInterval","performance"]});
    try {
      const stream=await openStream(ctx,id,abort.signal);
      const heartbeats=()=>stream.received.split(": heartbeat").length-1;
      await stream.readUntil(": connected");
      // A heartbeat would be written ahead of the event, so receiving the event proves there was none.
      for(let i=0;i<2;i++){
        vi.advanceTimersByTime(14_500);
        append(ctx,id,i);
        vi.advanceTimersByTime(250);
        await stream.readUntil(`"i":${i}`);
        expect(heartbeats()).toBe(0);
      }
      vi.advanceTimersByTime(15_000);
      await stream.readUntil(": heartbeat");
      expect(heartbeats()).toBe(1);
      await stream.reader.cancel();
    } finally {
      vi.useRealTimers();
      abort.abort();
    }
  });

  it("locates exact neighboring inputs even outside the latest history page and pages forward within the Thread",async()=>{
    let serial=0;
    const ctx=fresh({backend:{sendUserMessage:async(input)=>({threadId:"input-nav-"+input.conversationId,turnId:"nav-turn-"+(++serial)}),
      resumeConversation:async(input)=>({threadId:"input-nav-"+input.conversationId}),
      getThreadRunState:async()=>({running:false})}});
    const repo=ctx.store.conversations;
    const ws="default";
    const id=await create(ctx);
    const other=await create(ctx);
    const base=(conversationId:string)=>"/api/conversations/"+conversationId;
    const pairing=await ctx.app.inject({method:"POST",url:"/api/devices/pairing",headers:auth,payload:{origin:"https://input-navigation.test"}});
    expect(pairing.statusCode).toBe(201);
    const paired=await ctx.app.inject({method:"POST",url:"/api/devices/pair",payload:{
      serverId:pairing.json().serverId,code:pairing.json().code,deviceName:"Input navigation fixture",platform:"android"
    }});
    expect(paired.statusCode).toBe(201);
    const device={authorization:"Bearer "+paired.json().token};
    const get=(conversationId:string,suffix:string)=>ctx.app.inject({method:"GET",url:base(conversationId)+suffix,headers:device});
    const send=async(conversationId:string,text:string)=>{
      const result=await ctx.app.inject({method:"POST",url:base(conversationId)+"/messages",headers:auth,
        payload:{clientRequestId:"nav-"+text,text}});
      expect(result.statusCode).toBe(202);
      const {threadId,turnId}=result.json();
      const input=repo.listMessages(ws,conversationId,1)[0]!;
      expect(input.direction).toBe("inbound");
      return {inputId:input.messageId,threadId,turnId};
    };
    const complete=(turn:{threadId:string;turnId:string})=>repo.markTurn({workspaceId:ws,backendKind:"codex",backendSessionId:turn.threadId,turnId:turn.turnId,status:"completed"});
    const fill= (turn:{threadId:string;turnId:string},count:number)=>{
      for(let i=0;i<count;i++)repo.upsertOutput({workspaceId:ws,conversationId:id,generation:0,backendKind:"codex",backendSessionId:turn.threadId,
        turnId:turn.turnId,itemKey:"nav-output-"+turn.turnId+"-"+i,kind:"tool",phase:"final",text:"Output "+i,mediaUrls:[],sourceKey:"nav-event-"+turn.turnId+"-"+i});
    };
    expect((await get(id,"/input-target")).json()).toEqual({messageId:null});
    const first=await send(id,"first");
    fill(first,120);
    complete(first);
    const unrelated=await send(other,"unrelated");
    complete(unrelated);
    const last=await send(id,"last");
    fill(last,120);
    complete(last);
    const snapshot=(await get(id,"/snapshot")).json();
    expect(snapshot.messages.some((message:{direction:string})=>message.direction==="inbound")).toBe(false);
    expect((await get(id,"/input-target")).json()).toEqual({messageId:last.inputId});
    expect((await get(id,"/input-target?before="+last.inputId)).json()).toEqual({messageId:first.inputId});
    expect((await get(id,"/input-target?after="+first.inputId)).json()).toEqual({messageId:last.inputId});
    expect((await get(id,"/input-target?before="+first.inputId)).json()).toEqual({messageId:null});
    expect((await get(id,"/input-target?after="+last.inputId)).json()).toEqual({messageId:null});
    expect((await get(other,"/input-target")).json()).toEqual({messageId:unrelated.inputId});
    expect((await get(id,"/input-target?before=1&after=2")).statusCode).toBe(400);
    expect((await get(id,"/input-target?after=-1")).statusCode).toBe(400);
    // In-Thread search: literal matching, collapsed work rows excluded, scoped to one Thread.
    const found=(await get(id,"/search?q=LAS")).json().matches;
    expect(found).toEqual([expect.objectContaining({messageId:last.inputId,direction:"inbound",snippet:"last"})]);
    expect((await get(id,"/search?q=Output")).json().matches).toEqual([]);
    expect((await get(id,"/search?q=%25")).json().matches).toEqual([]);
    expect((await get(id,"/search?q=unrelated")).json().matches).toEqual([]);
    expect((await get(id,"/search")).statusCode).toBe(400);
    expect((await get("missing","/search?q=a")).statusCode).toBe(404);
    expect((await ctx.app.inject({method:"GET",url:"/api/conversations/navigation?q=unrelat",headers:device})).json().conversations).toEqual([expect.objectContaining({conversationId:other,
      match:{messageId:unrelated.inputId,snippet:"unrelated"}})]);
    expect((await ctx.app.inject({method:"GET",url:base(id)+"/input-target"})).statusCode).toBe(401);
    expect((await get("missing","/input-target")).statusCode).toBe(404);
    const around=(await get(id,"/messages?around="+first.inputId+"&limit=50")).json();
    expect(around.messages[0].messageId).toBe(first.inputId);
    const firstEnd=around.messages.at(-1).messageId;
    const page=(await get(id,"/messages?after="+firstEnd+"&limit=50")).json();
    expect(page.messages).toHaveLength(50);
    const expected=repo.listMessages(ws,id,200).filter(message=>message.messageId>firstEnd).slice(0,50);
    expect(page.messages.map((message:{messageId:number})=>message.messageId)).toEqual(expected.map(message=>message.messageId));
    expect(page.messages.every((message:{conversationId:string})=>message.conversationId===id)).toBe(true);
    expect((await get(id,"/messages?after=1&around=2")).statusCode).toBe(400);

    const latest=(await get(id,"/timeline")).json();
    expect(latest).toMatchObject({hasMoreOlder:true,hasMoreNewer:false,blocks:[{id:last.inputId,running:false,
      parts:[{kind:"message",message:{messageId:last.inputId,text:"last"}},{kind:"work",count:120,activeCount:0}]}]});
    expect(JSON.stringify(latest)).not.toContain("Output ");
    const group=latest.blocks[0].parts[1];
    const work=(await get(id,`/timeline/work?first=${group.firstId}&last=${group.lastId}`)).json();
    expect(work.messages).toHaveLength(50);
    expect(work.messages[0].text).toBe("Output 0");
    const next=(await get(id,`/timeline/work?first=${group.firstId}&last=${group.lastId}&after=${work.nextAfter}&limit=100`)).json();
    expect(next.messages).toHaveLength(70);
    expect(next.messages[0].text).toBe("Output 50");
    expect(next.nextAfter).toBeNull();
    const older=(await get(id,`/timeline?before=${last.inputId}&limit=5`)).json();
    expect(older).toMatchObject({hasMoreOlder:false,hasMoreNewer:true,blocks:[{id:first.inputId,parts:[{kind:"message"},{kind:"work",count:120}]}]});
    const newer=(await get(id,`/timeline?after=${first.inputId}&limit=5`)).json();
    expect(newer.blocks.map((block:{id:number})=>block.id)).toEqual([last.inputId]);
    const anchored=(await get(id,`/timeline?around=${older.blocks[0].lastId}`)).json();
    expect(anchored.blocks).toEqual(older.blocks);
    const refreshed=(await get(id,`/timeline?from=${first.inputId}`)).json();
    expect(refreshed.blocks.map((block:{id:number})=>block.id)).toEqual([first.inputId,last.inputId]);
    const fixed=(await get(id,`/timeline?from=${first.inputId}&through=${first.inputId}`)).json();
    expect(fixed.blocks).toEqual(older.blocks);
    expect(fixed.hasMoreNewer).toBe(true);
    expect((await get(id,`/timeline?around=${unrelated.inputId}`)).statusCode).toBe(404);
    expect((await get(other,`/timeline/work?first=${group.firstId}&last=${group.lastId}`)).statusCode).toBe(404);
    expect((await get(id,`/timeline/work?first=${last.inputId}&last=${group.lastId}`)).statusCode).toBe(404);
    expect((await get(id,"/timeline?before=1&after=2")).statusCode).toBe(400);
    expect((await ctx.app.inject({method:"GET",url:base(id)+"/timeline"})).statusCode).toBe(401);
    expect((await get(id,"/snapshot?view=timeline")).json().messages).toEqual([]);
    expect((await get(id,"/sync?after=0&view=timeline")).json().messages).toEqual([]);
  });

  it("resends only the timeline blocks whose returned content changed",async()=>{
    const ctx=fresh();
    const ws="default",repo=ctx.store.conversations,id=await create(ctx);
    const addTurn=(key:string)=>{
      repo.reserveSend({workspaceId:ws,conversationId:id,actorId:"operator",requestId:key,requestHash:key});
      return repo.acceptedSend({workspaceId:ws,conversationId:id,actorId:"operator",requestId:key,origin:"human",inputKey:key,text:key,
        backendKind:"codex",backendSessionId:"s",turnId:"t-"+key,mode:"start"});
    };
    const output=(turnId:string,itemKey:string,kind:"assistant"|"tool",text:string,phase="final")=>
      repo.upsertOutput({workspaceId:ws,conversationId:id,generation:0,backendKind:"codex",backendSessionId:"s",turnId,itemKey,
        kind,phase,text,mediaUrls:[],sourceKey:itemKey+":"+text+":"+phase});
    addTurn("first");output("t-first","a1","assistant","one");
    addTurn("second");output("t-second","a2","assistant","two","streaming");
    const url=`/api/conversations/${id}/timeline?limit=20`;
    const read=async(header?:string)=>{
      const response=await ctx.app.inject({method:"GET",url,headers:{...auth,...(header!==undefined?{"x-nexus-timeline-blocks":header}:{})}});
      expect(response.statusCode,response.body).toBe(200);
      return response.json();
    };
    const zero="0".repeat(32);
    const full=await read();
    expect(full).not.toHaveProperty("view");
    const ids=full.blocks.map((block:{id:number})=>block.id) as number[];
    type Entry={id:number;digest:string;unchanged?:true;block?:unknown};
    const seeded=await read(ids.map(blockId=>blockId+"."+zero).join(","));
    expect(seeded).toMatchObject({view:"delta",latestSeq:full.latestSeq,hasMoreOlder:false,hasMoreNewer:false});
    expect(seeded.blocks.map((entry:Entry)=>entry.block)).toEqual(full.blocks);
    let held=new Map<number,string>(seeded.blocks.map((entry:Entry)=>[entry.id,entry.digest]));
    const header=()=>[...held].map(([blockId,digest])=>blockId+"."+digest).join(",");
    /** Reads against what is held and returns the IDs whose content was resent. */
    const resent=async()=>{
      const delta=await read(header());
      expect(delta.view).toBe("delta");
      const plain=await read();
      const sent=(delta.blocks as Entry[]).filter(entry=>!entry.unchanged);
      for(const entry of sent)expect(entry.block).toEqual(plain.blocks.find((block:{id:number})=>block.id===entry.id));
      expect(delta.blocks.map((entry:Entry)=>entry.id)).toEqual(plain.blocks.map((block:{id:number})=>block.id));
      held=new Map((delta.blocks as Entry[]).map(entry=>[entry.id,entry.digest]));
      return sent.map(entry=>entry.id);
    };
    expect(await resent()).toEqual([]);
    // Body text of one block.
    output("t-second","a2","assistant","two, longer","streaming");
    expect(await resent()).toEqual([ids[1]]);
    // A late change to an earlier block.
    output("t-first","a1","assistant","one, revised");
    expect(await resent()).toEqual([ids[0]]);
    // A new work group, then only a change inside it.
    output("t-second","w","tool","run","streaming");
    expect(await resent()).toEqual([ids[1]]);
    output("t-second","w","tool","run again","streaming");
    expect(await resent()).toEqual([ids[1]]);
    // Turn state alone.
    repo.markTurn({workspaceId:ws,backendKind:"codex",backendSessionId:"s",turnId:"t-second",status:"completed"});
    expect(await resent()).toEqual([ids[1]]);
    // Attachments.
    const artifact=ctx.store.artifacts.createArtifact({id:"art_fixture",workspaceId:ws,conversationId:id,originalName:"a.txt",
      mimeType:"text/plain",sizeBytes:1,sha256:"0".repeat(64),storageKey:"fixture",uploadedBy:"operator"});
    repo.appendAssistantArtifactMessage({workspaceId:ws,conversationId:id,requestId:"attach",text:"file",artifactIds:[artifact.id],
      backendKind:"codex",backendSessionId:"s",turnId:"t-second"});
    expect(await resent()).toEqual([ids[1]]);
    // A new input closes the old tail and adds a block.
    addTurn("third");
    const before=new Set(held.keys());
    const added=await resent();
    expect(added).toHaveLength(1);
    expect(before.has(added[0]!)).toBe(false);

    const valid=header();
    for(const invalid of ["","x","1.abc",ids[0]+"."+"A".repeat(32),valid+",",valid+", "+ids[0]+"."+zero,
      ids[0]+"."+zero+","+ids[0]+"."+zero,"9".repeat(16)+"."+zero,
      Array.from({length:21},(_,index)=>index+1+"."+zero).join(","),"1".repeat(5000)]){
      expect(await read(invalid),invalid.slice(0,80)).toEqual(await read());
    }
  });

  it("shows replaced Homes in a Bot's timeline as history outside its context",async()=>{
    const ctx=fresh({backend:{sendUserMessage:async()=>({threadId:"home-thread",turnId:"home-turn"})}});
    const ws="default";
    const repo=ctx.store.conversations;
    const [previous,current]=[await create(ctx),await create(ctx)];
    for(const id of [previous,current]){
      repo.reserveSend({workspaceId:ws,conversationId:id,actorId:"operator",requestId:id,requestHash:id});
      repo.acceptedSend({workspaceId:ws,conversationId:id,actorId:"operator",requestId:id,origin:"human",inputKey:id,text:id,
        backendKind:"codex",backendSessionId:"s-"+id,turnId:"t-"+id,mode:"start"});
    }
    const read=async()=>(await ctx.app.inject({method:"GET",url:`/api/conversations/${current}/timeline?limit=5`,headers:auth})).json()
      .blocks.map((block:{parts:{message:{text:string;inContext:boolean}}[]})=>[block.parts[0]!.message.text,block.parts[0]!.message.inContext]);
    expect(await read()).toEqual([[current,true]]);
    const bot=ctx.store.bots.createBot({id:"bot",workspaceId:ws,slug:"bot",name:"Bot"});
    for(const id of [previous,current])repo.assignBot(ws,id,{id:bot.id,role:"home"});
    ctx.store.bots.updateBot({workspaceId:ws,id:bot.id,homeConversationId:current});
    expect(await read()).toEqual([[previous,false],[current,true]]);
  });

  it("synchronizes changed records by cursor and requires a snapshot for an invalid cursor",async()=>{
    const ctx=fresh({backend:{sendUserMessage:async()=>({threadId:"sync-thread",turnId:"sync-turn"})}});
    const id=await create(ctx);
    const initial=(await ctx.app.inject({method:"GET",url:`/api/conversations/${id}/snapshot`,headers:auth})).json();
    expect(initial.latestSeq).toBeGreaterThan(0);

    const sent=await ctx.app.inject({
      method:"POST",url:`/api/conversations/${id}/messages`,headers:auth,
      payload:{clientRequestId:"sync-send",text:"changed input"}
    });
    expect(sent.statusCode).toBe(202);

    const first=await ctx.app.inject({method:"GET",url:`/api/conversations/${id}/sync?after=${initial.latestSeq}`,headers:auth});
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({
      resetRequired:false,hasMore:false,
      messages:[{text:"changed input",turnId:"sync-turn"}],
      turns:[{turnId:"sync-turn",status:"running"}]
    });
    const cursor=first.json().cursor as number;

    ctx.store.conversations.upsertOutput({
      workspaceId:"default",conversationId:id,generation:0,backendKind:"codex",backendSessionId:"sync-thread",
      turnId:"sync-turn",itemKey:"sync-output",phase:"final",text:"changed output",mediaUrls:[],
      sourceKey:"sync-output-final"
    });
    ctx.store.conversations.markTurn({
      workspaceId:"default",backendKind:"codex",backendSessionId:"sync-thread",
      turnId:"sync-turn",status:"completed"
    });
    const second=await ctx.app.inject({method:"GET",url:`/api/conversations/${id}/sync?after=${cursor}`,headers:auth});
    expect(second.json()).toMatchObject({
      resetRequired:false,hasMore:false,
      messages:[{text:"changed output",turnId:"sync-turn"}],
      turns:[{turnId:"sync-turn",status:"completed"}]
    });
    const history=await ctx.app.inject({
      method:"GET",url:`/api/conversations/${id}/messages?limit=50`,headers:auth
    });
    expect(history.json()).toMatchObject({
      messages:[{text:"changed input"},{text:"changed output"}],
      turns:[{turnId:"sync-turn",status:"completed"}]
    });

    const anchor=history.json().messages[0].messageId;
    const around=await ctx.app.inject({method:"GET",url:`/api/conversations/${id}/messages?around=${anchor}&limit=2`,headers:auth});
    expect(around.json().messages.map((m:{text:string})=>m.text)).toEqual(["changed input","changed output"]);
    const missing=await ctx.app.inject({method:"GET",url:`/api/conversations/${id}/messages?around=999999999`,headers:auth});
    expect(missing.json().messages).toEqual([]);
    const invalid=await ctx.app.inject({
      method:"GET",url:`/api/conversations/${id}/sync?after=${second.json().latestSeq+1000}`,headers:auth
    });
    expect(invalid.json()).toEqual({
      resetRequired:true,cursor:second.json().latestSeq,latestSeq:second.json().latestSeq,
      hasMore:false
    });
  });

  it("requires a durable snapshot after a live checkpoint cursor has expired",async()=>{
    const ctx=fresh({backend:{sendUserMessage:async()=>({threadId:"bounded-thread",turnId:"bounded-turn"})}});
    const id=await create(ctx);
    await ctx.app.inject({method:"POST",url:`/api/conversations/${id}/messages`,headers:auth,payload:{clientRequestId:"bounded",text:"Question"}});
    const repo=ctx.store.conversations;
    const after=repo.latestSeq("default",id);
    for(let i=0;i<520;i++) repo.upsertOutput({workspaceId:"default",conversationId:id,generation:0,backendKind:"codex",backendSessionId:"bounded-thread",turnId:"bounded-turn",itemKey:"draft",phase:"streaming",text:"draft "+i,mediaUrls:[],sourceKey:"draft:"+i});
    const latest=repo.latestSeq("default",id);
    const sync=await ctx.app.inject({method:"GET",url:`/api/conversations/${id}/sync?after=${after}`,headers:auth});
    expect(sync.json()).toEqual({resetRequired:true,cursor:latest,latestSeq:latest,hasMore:false});
    const events=await ctx.app.inject({method:"GET",url:`/api/conversations/${id}/events?after=0`,headers:auth});
    expect(events.json()).toEqual({events:[],latestSeq:latest,resetRequired:true});
    const snapshot=await ctx.app.inject({method:"GET",url:`/api/conversations/${id}/snapshot`,headers:auth});
    expect(snapshot.json()).toMatchObject({latestSeq:latest,messages:[{text:"Question"},{text:"draft 519",phase:"streaming"}]});
    const current=await ctx.app.inject({method:"GET",url:`/api/conversations/${id}/sync?after=${latest}`,headers:auth});
    expect(current.json()).toMatchObject({resetRequired:false,cursor:latest,messages:[]});
    const url=await ctx.app.listen({port:0,host:"127.0.0.1"});
    const abort=new AbortController();
    try {
      const response=await fetch(url+`/api/conversations/${id}/stream?after=${after}`,{headers:auth,signal:abort.signal});
      expect(response.status).toBe(200);
      const reader=response.body!.getReader();
      let received="";
      for(let i=0;i<5&&!received.includes("sync.reset_required");i++){
        const chunk=await reader.read();
        if(chunk.done)break;
        received+=new TextDecoder().decode(chunk.value);
      }
      expect(received).toContain("event: sync.reset_required");
      expect(received).toContain("id: "+latest);
      await reader.cancel();
    }finally{abort.abort();}
  });

  it("rejects unsupported models at creation without creating an unusable conversation",async()=>{
    const ctx=fresh();
    const rejected=await ctx.app.inject({
      method:"POST",url:"/api/conversations",headers:auth,
      payload:{aiSettings:{backend:"codex",model:"model-not-present"}}
    });
    expect(rejected.statusCode).toBe(400);
    expect(rejected.json()).toEqual({error:"invalid_ai_model"});
    const list=await ctx.app.inject({method:"GET",url:"/api/conversations",headers:auth});
    expect(list.json().conversations).toEqual([]);
  });

  it("keeps approval history, exact native turn ownership and cursor invalidations after retention and closure",async()=>{
    const submitApproval=vi.fn(async()=>{});
    const ctx=fresh({backend:{sendUserMessage:async()=>({threadId:"approval-native",turnId:"turn-approval"}),submitApproval,
      getThreadRunState:async()=>({running:false})}});
    const id=await create(ctx),other=await create(ctx),base="/api/conversations/"+id,repo=ctx.store.conversations;
    const insert=(requestKey:string,turnId="turn-approval")=>ctx.store.addPendingApproval({requestKey,workspaceId:"default",threadId:"approval-native",turnId,backendKind:"codex",method:"command",payloadJson:JSON.stringify({command:"echo hi"})});
    // Request delivery can precede the native turn/start response.
    expect(insert("early")).toBe(true);
    expect((await ctx.app.inject({method:"POST",url:base+"/messages",headers:auth,payload:{clientRequestId:"start",text:"Start"}})).statusCode).toBe(202);
    expect(repo.listEvents("default",id,0,100)).toContainEqual(expect.objectContaining({type:"interaction.opened",payload:expect.objectContaining({requestId:"early"})}));
    const cursor=repo.latestSeq("default",id);
    expect(ctx.store.addPendingApproval({
      requestKey:"second",workspaceId:"default",threadId:"approval-native",turnId:"turn-approval",
      backendKind:"codex",method:"permission",payloadJson:JSON.stringify({
        permission:"shell",reason:"shell",patterns:["printf fixture","*.txt",42," "],
        metadata:{unrelated:"not public"}
      })
    })).toBe(true);
    expect(insert("unowned","other-turn")).toBe(true);
    const resolve=(thread:string,requestId:string)=>ctx.app.inject({method:"POST",url:"/api/conversations/"+thread+"/interactions/"+requestId+"/resolve",headers:auth,payload:{kind:"approval",decision:"accept"}});
    expect((await resolve(other,"early")).statusCode).toBe(404);
    expect((await resolve(id,"unowned")).statusCode).toBe(404);
    expect((await resolve(id,"early")).statusCode).toBe(200);
    expect(submitApproval).toHaveBeenCalledOnce();
    expect(insert("early")).toBe(false);
    const sync=(await ctx.app.inject({method:"GET",url:base+"/sync?after="+cursor,headers:auth})).json();
    expect(sync.interactions).toEqual(expect.arrayContaining([
      expect.objectContaining({id:"early",status:"accepted",actionable:false}),
      expect.objectContaining({id:"second",status:"pending",actionable:true,method:"permission",command:null,resources:["printf fixture","*.txt"]})
    ]));
    expect(sync.interactions.find((i:{id:string})=>i.id==="second")).not.toHaveProperty("metadata");
    expect(sync.interactions).toHaveLength(2);
    repo.markTurn({workspaceId:"default",backendKind:"codex",backendSessionId:"approval-native",turnId:"turn-approval",status:"completed"});
    expect(ctx.store.beginApprovalForwarding("second", "accept")).toBe(true);
    const blocked=await ctx.app.inject({method:"PATCH",url:base,headers:auth,payload:{expectedRevision:0,archived:true,abandonExecution:true}});
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json()).toEqual({error:"conversation_has_pending_work"});
    expect(repo.get("default",id)?.generation).toBe(0);
    expect(ctx.store.getBackendSession({workspaceId:"default",conversationId:id,backendKind:"codex"})?.backendSessionId).toBe("approval-native");
    expect(ctx.store.finishApprovalForwarding("second", "uncertain")).toBe(true);
    // An ended turn's unconfirmed approval no longer blocks; abandonment answers a lost native session.
    ctx.store.migrate("UPDATE conversations SET native_session_unavailable=1");
    expect((await ctx.app.inject({method:"PATCH",url:base,headers:auth,payload:{expectedRevision:0,archived:true,abandonExecution:true}})).statusCode).toBe(200);
    ctx.store.migrate("UPDATE pending_approvals SET resolved_at=datetime('now','-400 days') WHERE request_key IN ('early','second')");
    ctx.store.deleteExpiredData({eventLogDays:1,backendEventDays:1});
    const history=async(before?:string)=>(await ctx.app.inject({method:"GET",url:base+"/interactions/history?kind=approval&limit=1"+(before?"&before="+before:""),headers:auth})).json();
    const page1=await history();
    expect(page1.interactions).toHaveLength(1);
    expect(page1.nextCursor).toBe(page1.interactions[0].id);
    const page2=await history(page1.nextCursor);
    expect(page2.nextCursor).toBeNull();
    expect([...page1.interactions,...page2.interactions]).toEqual(expect.arrayContaining([
      expect.objectContaining({id:"early",status:"accepted",current:false,actionable:false}),
      expect.objectContaining({id:"second",status:"uncertain",attemptedDecision:"accept",current:false,actionable:false,command:null,resources:["printf fixture","*.txt"]})
    ]));
    expect((await resolve(id,"second")).statusCode).toBe(409);
    expect(insert("late")).toBe(true);
    expect(ctx.store.getApprovalByRequestKey("late")?.status).toBe("orphaned");
    expect((await resolve(id,"late")).statusCode).toBe(409);
    expect(submitApproval).toHaveBeenCalledOnce();
    expect((await ctx.app.inject({method:"DELETE",url:base,headers:auth,payload:{expectedRevision:1}})).statusCode).toBe(200);
    expect(ctx.store.getApprovalByRequestKey("early")).toBeNull();
    expect(ctx.store.getApprovalByRequestKey("second")).toBeNull();
    expect(ctx.store.getApprovalByRequestKey("unowned")).not.toBeNull();
  });

  it("restores persisted questions when the backend cannot list pending requests",async()=>{
    const ctx=fresh({backend:{
      listPendingQuestions:vi.fn(async()=>{throw new Error("backend unavailable");})
    }});
    const id=await create(ctx);
    ctx.store.conversations.ensureQuestion({
      workspaceId:"default",conversationId:id,requestId:"stored-question",
      backendKind:"opencode",backendSessionId:"offline-backend",
      prompts:[{header:"Stored",question:"Select",options:[{label:"Yes",description:"yes"}]}]
    });
    const response=await ctx.app.inject({
      method:"GET",url:"/api/conversations/"+id+"/interactions",headers:auth
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().interactions).toEqual([expect.objectContaining({
      id:"stored-question",status:"open",prompts:[expect.objectContaining({header:"Stored"})]
    })]);
  });

  it("retains multi-prompt question options and resolves each request once",async()=>{
    const replyQuestion=vi.fn(async()=>true);
    const ctx=fresh({backend:{
      replyQuestion, listPendingQuestions:vi.fn(async()=>[{
        id:"q-1",threadId:"backend-question",
        prompts:[
          {header:"First",question:"Which?",options:[{label:"A",description:"alpha"},{label:"B",description:"beta"}],multiple:false},
          {header:"Second",question:"Select",options:[{label:"X",description:"x"},{label:"Y",description:"y"}],multiple:true}
        ]
      }]),
      sendUserMessage:vi.fn(async()=>({threadId:"backend-question",turnId:"turn-q"}))
    }});
    const id=await create(ctx);
    expect((await ctx.app.inject({method:"PATCH",url:"/api/conversations/"+id+"/settings",headers:auth,
      payload:{expectedRevision:0,backend:"opencode"}})).statusCode).toBe(200);
    expect((await ctx.app.inject({method:"POST",url:"/api/conversations/"+id+"/messages",headers:auth,
      payload:{clientRequestId:"start",text:"Question please"}})).statusCode).toBe(202);
    const interactions=await ctx.app.inject({
      method:"GET",url:"/api/conversations/"+id+"/interactions",headers:auth
    });
    expect(interactions.json().interactions).toEqual([expect.objectContaining({
      kind:"question",revision:0,prompts:[expect.objectContaining({header:"First"}),expect.objectContaining({multiple:true})]
    })]);
    const resolve=()=>ctx.app.inject({
      method:"POST",url:"/api/conversations/"+id+"/interactions/q-1/resolve",headers:auth,
      payload:{kind:"question",decision:"answer",expectedRevision:0,answers:[["A"],["X","Y"]]}
    });
    expect((await resolve()).json()).toEqual({status:"resolved"});
    expect((await resolve()).statusCode).toBe(409);
    expect(replyQuestion).toHaveBeenCalledTimes(1);
    ctx.store.migrate("DELETE FROM event_log; DELETE FROM opencode_backend_events");
    const base="/api/conversations/"+id;
    const snapshot=(await ctx.app.inject({method:"GET",url:base+"/snapshot",headers:auth})).json();
    expect(snapshot.interactions).toMatchObject([{id:"q-1",status:"resolved",answers:[["A"],["X","Y"]],current:true,actionable:false}]);
    const history=(await ctx.app.inject({method:"GET",url:base+"/interactions/history?kind=question",headers:auth})).json();
    expect(history.interactions).toEqual(snapshot.interactions);
  });

  it("omits timeline sync extras only while the Host state they describe is unchanged",async()=>{
    const list=async()=>({nextCursor:null,data:[{id:ctx.store.getSettings().model||"catalog-default",
      model:ctx.store.getSettings().model||"catalog-default",displayName:"Fixture",description:"",isDefault:true,supportedReasoningEfforts:[]}]});
    const ctx:TestAppContext=fresh({backend:{sendUserMessage:async()=>({threadId:"extras-native",turnId:"extras-turn"}),
      listModels:list,listConfiguredBackends:()=>["codex"],getThreadRunState:async()=>({running:true})}});
    const id=await create(ctx),repo=ctx.store.conversations,base="/api/conversations/"+id;
    const post=async(url:string,payload:Record<string,unknown>)=>{
      const response=await ctx.app.inject({method:"POST",url,headers:auth,payload});
      expect(response.statusCode,response.body).toBeLessThan(300);
    };
    await post(base+"/messages",{clientRequestId:"start",text:"Start"});
    const read=async(revision?:string)=>(await ctx.app.inject({method:"GET",
      url:base+"/sync?view=timeline&after="+repo.latestSeq("default",id),
      headers:{...auth,...(revision===undefined?{}:{"x-nexus-extras-revision":revision})}})).json();
    const keys=["aiSettings","executionContext","goal","interactions","project","queue","recoveryRequired","turnSteer","workTarget"];
    let held=await read();
    expect(Object.keys(held)).toEqual(expect.arrayContaining(keys));
    // Cleared values are sent as null; only an unchanged revision omits the keys.
    expect(held).toMatchObject({goal:null,project:null,extrasRevision:expect.stringMatching(/^[0-9a-f]{32}$/)});
    const unchanged=await read(held.extrasRevision);
    expect(Object.keys(unchanged).sort()).toEqual(
      ["conversation","cursor","extrasRevision","hasMore","latestSeq","messages","resetRequired","turns"]);
    expect(unchanged.extrasRevision).toBe(held.extrasRevision);
    for(const invalid of ["","nope",held.extrasRevision+"0"]){
      expect(await read(invalid),invalid).toEqual(held);
    }

    const changes:[string,()=>unknown][]=[
      ["approval",()=>ctx.store.addPendingApproval({requestKey:"extras-approval",workspaceId:"default",threadId:"extras-native",
        turnId:"extras-turn",backendKind:"codex",method:"command",payloadJson:JSON.stringify({command:"echo hi"})})],
      ["approval forwarding",()=>ctx.store.beginApprovalForwarding("extras-approval","accept")],
      ["question",()=>repo.ensureQuestion({workspaceId:"default",conversationId:id,requestId:"extras-question",
        backendKind:"codex",backendSessionId:"extras-native",
        prompts:[{header:"Pick",question:"Which?",options:[{label:"A",description:"alpha"}]}]})],
      ["queue",()=>post(base+"/queue",{clientRequestId:"queued",input:{text:"Next"}})],
      ["executionContext",()=>repo.recordTurnMetadata({workspaceId:"default",backendKind:"codex",backendSessionId:"extras-native",
        turnId:"extras-turn",fact:{kind:"selection",model:"observed-model"}})]
    ];
    for(const [name,change] of changes){
      await change();
      const next=await read(held.extrasRevision);
      expect(next.extrasRevision,name).not.toBe(held.extrasRevision);
      expect(Object.keys(next),name).toEqual(expect.arrayContaining(keys));
      held=next;
    }
    expect(held.interactions).toHaveLength(2);
    expect(held.queue.items).toHaveLength(1);
    expect(held.executionContext).toMatchObject({model:"observed-model"});

    // Without view=timeline the delta keeps its previous shape.
    const plain=(await ctx.app.inject({method:"GET",url:base+"/sync?after=0",
      headers:{...auth,"x-nexus-extras-revision":held.extrasRevision}})).json();
    expect(plain).not.toHaveProperty("extrasRevision");
    expect(plain.interactions).toHaveLength(2);
    const expired=await ctx.app.inject({method:"GET",url:base+"/sync?view=timeline&after="+(repo.latestSeq("default",id)+1000),
      headers:{...auth,"x-nexus-extras-revision":held.extrasRevision}});
    expect(expired.json()).toMatchObject({resetRequired:true});
    expect(expired.json()).not.toHaveProperty("extrasRevision");
  });
});
