import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {execFile,execFileSync} from "node:child_process";
import {promisify} from "node:util";
import {createHash,randomUUID} from "node:crypto";
import {createTestApp,type TestAppContext} from "../../helpers/createTestApp.js";
import type {BackendMessageInput} from "../../../src/backends/contract.js";
import {isMobileOperatorRouteAllowed} from "../../../src/server/http/device-auth.js";

describe("project work targets with real Git checkouts",()=>{
  const contexts:TestAppContext[]=[];
  afterEach(async()=>{while(contexts.length)await contexts.pop()!.close();});
  function setup(){
    let counter=0;
    const send=vi.fn(async(_input:BackendMessageInput)=>({threadId:"session-"+(++counter),turnId:"turn-"+counter}));
    const nativeFork=vi.fn(async()=>({threadId:"forked-native"}));
    const ctx=createTestApp({backend:{sendUserMessage:send,getThreadRunState:async()=>({running:false}),forkThread:nativeFork,
      getCapabilities:()=>({approvalKinds:[],sessionFork:true,sessionRename:false,sessionArchive:false,sessionRollback:false,
        turnSteer:false,reviewStart:false,accountAuth:false,rateLimitRead:false,mcpStatus:false,
        remoteSkills:false,configReadWrite:false,configRequirementsRead:false,dynamicTools:false,
        requestUserInput:false,threadGoal:false})}});
    contexts.push(ctx);
    const root=ctx.env.CODEX_WORKSPACE_PATH;
    const git=(cwd:string,...args:string[])=>execFileSync("git",args,{cwd,encoding:"utf8",stdio:["ignore","pipe","pipe"]}).trim();
    git(root,"init","-b","main");
    fs.writeFileSync(path.join(root,"README.md"),"main content\n");
    git(root,"add","README.md");
    git(root,"-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-m","initial");
    const projectId="fixture";
    ctx.store.createProject({workspaceId:"default",id:projectId,name:"Fixture",primaryRoot:root});
    const base="/api/projects/"+projectId;
    const req=(method:"GET"|"POST"|"DELETE",url:string,payload?:Record<string,unknown>)=>ctx.app.inject({
      method,url,headers:{authorization:"Bearer test-token"},...(payload?{payload}:{})
    });
    const createTree=async(folderName:string,branch=folderName)=>{
      const requestId=randomUUID();
      const response=await req("POST",base+"/worktrees",{folderName,branch,requestId});
      expect(response.statusCode,response.body).toBe(201);
      const tree=response.json().worktree as {rootId:string;branch:string;label:string;revision:string};
      expect((await req("GET",base+"/worktree-operations/"+requestId)).json()).toMatchObject({status:"succeeded",result:{worktree:{rootId:tree.rootId}}});
      return tree;
    };
    const remove=(tree:{rootId:string;revision:string},requestId=randomUUID())=>
      req("DELETE",base+"/worktrees/"+tree.rootId,{confirm:true,expectedRevision:tree.revision,requestId});
    return {ctx,root,git,base,req,createTree,remove,send,nativeFork,projectId};
  }

  it("keeps execution, files, Git, forks and provenance on the selected checkout",async()=>{
    const {ctx,root,git,base,req,createTree,remove,send,nativeFork,projectId}=setup();
    const tree=await createTree("feature","feature");
    const cwd=path.join(root,".worktree","feature");
    fs.writeFileSync(path.join(cwd,"README.md"),"worktree content\n");
    expect((await req("GET",base+"/worktrees")).json().worktrees).toEqual(expect.arrayContaining([
      expect.objectContaining({rootId:"primary",branch:"main",isPrimary:true}),
      expect.objectContaining({rootId:tree.rootId,branch:"feature",dirtyCount:1})
    ]));
    expect((await req("GET",base+"/roots")).json().roots).toEqual(expect.arrayContaining([expect.objectContaining({rootId:tree.rootId})]));
    expect((await req("GET",base+"/files/content?rootId="+tree.rootId+"&path=README.md")).json().lines).toContain("worktree content");
    expect((await req("GET",base+"/files/content?rootId=primary&path=README.md")).json().lines).toContain("main content");
    expect((await req("GET",base+"/files/content?rootId=primary&path=.worktree%2Ffeature%2FREADME.md")).statusCode).toBe(403);
    expect((await req("GET",base+"/git/status?rootId="+tree.rootId)).json().branch).toBe("feature");
    fs.writeFileSync(path.join(cwd,"untracked.txt"),"worktree only\n");
    expect((await req("GET",base+"/git/status?rootId=primary")).json().files).toEqual([]);
    expect((await req("GET",base+"/git/diff?rootId=primary")).json().files).toEqual([]);
    expect((await req("GET",base+"/git/diff?rootId=primary&path=.worktree%2Ffeature%2Funtracked.txt")).statusCode).toBe(403);
    expect((await req("GET",base+"/git/diff?rootId="+tree.rootId)).json().files).toEqual(expect.arrayContaining([expect.objectContaining({path:"untracked.txt"})]));
    const invalid=await req("POST","/api/conversations",{projectId,target:{rootId:tree.rootId,workingDirectory:"../.."}});
    expect(invalid.statusCode).toBe(400);
    expect(ctx.store.conversations.list("default",20)).toHaveLength(0);
    const created=await req("POST","/api/conversations",{projectId,target:{rootId:tree.rootId}});
    expect(created.statusCode,created.body).toBe(201);
    const parent=created.json().conversationId as string;
    expect(created.json().workTarget).toEqual({projectId,rootId:tree.rootId,workingDirectory:"."});
    expect(ctx.store.getConversationProjectBinding({workspaceId:"default",conversationId:parent})?.checkoutRoot).toBe(cwd);
    const sent=await req("POST","/api/conversations/"+parent+"/messages",{clientRequestId:"work",text:"Read it",fileRefs:[{rootId:tree.rootId,path:"README.md"}]});
    expect(sent.statusCode,sent.body).toBe(202);
    expect(send.mock.calls[0]![0].overrides?.cwd).toBe(cwd);
    expect(send.mock.calls[0]![0].message).toContain("worktree content");
    const repo=ctx.store.conversations;
    repo.markTurn({workspaceId:"default",backendKind:"codex",backendSessionId:sent.json().threadId,turnId:sent.json().turnId,status:"completed"});
    const snap=(await req("GET","/api/conversations/"+parent+"/snapshot")).json();
    expect(snap.turns[0].workTarget).toEqual(created.json().workTarget);
    expect(snap.messages[0].sourceWorkTarget).toEqual(created.json().workTarget);
    const forkPayload={boundary:{kind:"latest",expectedSeq:repo.latestSeq("default",parent)},intent:{kind:"fork"},clientRequestId:"fork"};
    const child=await req("POST","/api/conversations/"+parent+"/forks",{...forkPayload,target:{rootId:"primary"}});
    expect(child.statusCode,child.body).toBe(201);
    expect(child.json().conversation.workTarget.rootId).toBe("primary");
    expect(child.json().forkMode).toBe("context_handoff");
    expect(nativeFork).not.toHaveBeenCalled();
    const inherited=(await req("GET","/api/conversations/"+child.json().conversation.conversationId+"/snapshot")).json();
    expect(inherited.messages[0].sourceWorkTarget.rootId).toBe(tree.rootId);
    const replay=await req("POST","/api/conversations/"+parent+"/forks",{...forkPayload,target:{rootId:"primary"}});
    expect(replay.json().conversation.conversationId).toBe(child.json().conversation.conversationId);
    expect((await req("POST","/api/conversations/"+parent+"/forks",{...forkPayload,target:{rootId:tree.rootId}})).statusCode).toBe(409);
    const sameTarget=await req("POST","/api/conversations/"+parent+"/forks",{
      ...forkPayload,clientRequestId:"same-target",boundary:{kind:"latest",expectedSeq:repo.latestSeq("default",parent)}});
    expect(sameTarget.statusCode,sameTarget.body).toBe(201);
    expect(sameTarget.json().forkMode).toBe("native_fork");
    expect(sameTarget.json().conversation.workTarget.rootId).toBe(tree.rootId);
    expect(nativeFork).toHaveBeenCalledTimes(1);
    expect(git(root,"branch","--show-current")).toBe("main");
    expect((await remove(tree)).json()).toEqual({error:"worktree_referenced"});
  },30000);

  it("completes only the selected checkout and sends typed file and folder references with resolved revisions",async()=>{
    const {ctx,root,req,createTree,send,projectId}=setup();
    const tree=await createTree("completion");
    const cwd=path.join(root,".worktree","completion");
    fs.mkdirSync(path.join(cwd,"src"));
    fs.writeFileSync(path.join(cwd,"src","feature.ts"),"export const feature = 42;\n");
    fs.writeFileSync(path.join(root,"main-only.ts"),"main only");
    fs.writeFileSync(path.join(cwd,".env"),"SYNTHETIC_SECRET=fixture");
    fs.mkdirSync(path.join(cwd,"node_modules"));
    fs.writeFileSync(path.join(cwd,"node_modules","hidden.ts"),"hidden");
    fs.writeFileSync(path.join(cwd,".gitignore"),"ignored.ts\n");
    fs.writeFileSync(path.join(cwd,"ignored.ts"),"ignored");
    fs.symlinkSync(path.join(root,"main-only.ts"),path.join(cwd,"linked.ts"));
    const created=await req("POST","/api/conversations",{projectId,target:{rootId:tree.rootId,workingDirectory:"src"}});
    expect(created.statusCode,created.body).toBe(201);
    const thread=created.json().conversationId;
    const base="/api/conversations/"+thread;
    const complete=(query:string)=>req("GET",base+"/completions?kind=file&query="+encodeURIComponent(query));
    const found=await complete("");
    expect(found.statusCode,found.body).toBe(200);
    expect(found.json().items).toEqual(expect.arrayContaining([
      {kind:"directory",label:"src",detail:"src",reference:{kind:"directory",rootId:tree.rootId,path:"src"}},
      {kind:"file",label:"feature.ts",detail:"src/feature.ts",reference:{kind:"file",rootId:tree.rootId,path:"src/feature.ts"}}
    ]));
    const paths=found.json().items.map((item:{detail:string})=>item.detail);
    for(const excluded of ["main-only.ts",".env","node_modules","node_modules/hidden.ts","ignored.ts","linked.ts"])expect(paths).not.toContain(excluded);
    expect((await complete("main-only")).json().items).toEqual([]);
    expect((await complete("feature")).json().items).toHaveLength(1);
    const sendRef=(requestId:string,fileRefs:unknown[])=>req("POST",base+"/messages",{clientRequestId:requestId,text:"Review",fileRefs});
    for(const ref of [
      {rootId:"primary",path:"README.md"},
      {rootId:tree.rootId,path:".env"},
      {rootId:tree.rootId,path:"linked.ts"},
      {rootId:tree.rootId,path:"../README.md"},
      {kind:"directory",rootId:tree.rootId,path:"src",startLine:1},
      {kind:"directory",rootId:tree.rootId,path:"src/feature.ts"},
    ]){
      expect((await sendRef(randomUUID(),[ref])).statusCode).toBe(400);
    }
    expect(send).not.toHaveBeenCalled();
    const fileRefs=[{kind:"directory",rootId:tree.rootId,path:"src"},{kind:"file",rootId:tree.rootId,path:"src/feature.ts"}];
    const accepted=await sendRef("selected",fileRefs);
    expect(accepted.statusCode,accepted.body).toBe(202);
    const message=send.mock.calls[0]![0].message;
    expect(message).toContain("<directory_ref");
    expect(message).toContain('relative_to_cwd="."');
    expect(message).toContain('relative_to_cwd="feature.ts"');
    expect(message).toContain("export const feature = 42;");
    expect(message).not.toContain("SYNTHETIC_SECRET");
    const stored=ctx.store.conversations.listMessages("default",thread,10)[0]!;
    expect(stored.fileRefs).toEqual(fileRefs.map(ref=>({...ref,revision:expect.stringMatching(/^[a-f0-9]{16}$/)})));
    expect(stored.text).toBe("Review");
    fs.writeFileSync(path.join(cwd,"src","feature.ts"),"changed");
    expect((await sendRef("changed",stored.fileRefs)).json()).toEqual({error:"file_ref_revision_mismatch"});
    expect((await sendRef("selected",fileRefs)).json()).toEqual(accepted.json());
    expect(send).toHaveBeenCalledTimes(1);
  },30000);

  it("restricts external worktrees, duplicate destinations and removal of dirty or referenced checkouts",async()=>{
    const {ctx,root,git,base,req,createTree,remove,projectId}=setup();
    const outside=path.join(path.dirname(root),"outside");
    git(root,"worktree","add","-b","external",outside);
    expect((await req("GET",base+"/worktrees")).json().worktrees.map((row:{branch:string})=>row.branch)).not.toContain("external");
    expect((await req("POST",base+"/worktrees",{folderName:"../outside",branch:"bad",requestId:randomUUID()})).statusCode).toBe(400);
    expect((await req("POST",base+"/worktrees",{folderName:"bad",branch:"bad..branch",requestId:randomUUID()})).statusCode).toBe(400);
    const tree=await createTree("clean");
    const dir=path.join(root,".worktree","clean");
    expect((await req("POST",base+"/worktrees",{folderName:"clean",branch:"new-branch",requestId:randomUUID()})).json()).toEqual({error:"worktree_destination_exists"});
    fs.writeFileSync(path.join(dir,"untracked"),"keep");
    expect((await remove(tree)).json()).toEqual({error:"worktree_dirty"});
    expect(fs.readFileSync(path.join(dir,"untracked"),"utf8")).toBe("keep");
    fs.rmSync(path.join(dir,"untracked"));
    expect((await remove(tree)).json()).toEqual({deleted:true});
    expect(fs.existsSync(dir)).toBe(false);
    expect(git(root,"show-ref","--verify","refs/heads/clean")).toContain("refs/heads/clean");
    const kept=await createTree("kept");
    const conversation=await req("POST","/api/conversations",{projectId,target:{rootId:kept.rootId}});
    expect(conversation.statusCode).toBe(201);
    expect((await remove(kept)).json()).toEqual({error:"worktree_referenced"});
    // An external Git command removes the checkout; a plain directory at the old
    // path must not silently become a main-checkout execution target.
    const keptDir=path.join(root,".worktree","kept");
    git(root,"worktree","remove",keptDir);
    fs.mkdirSync(keptDir);
    const id=conversation.json().conversationId;
    expect((await req("POST","/api/conversations/"+id+"/messages",{clientRequestId:"stale",text:"Do not dispatch"})).statusCode).toBe(409);
    expect(ctx.store.conversations.listMessages("default",id,10)).toEqual([]);
    const primary=(await req("GET",base+"/worktrees")).json().worktrees.find((row:{isPrimary:boolean})=>row.isPrimary);
    expect((await remove(primary)).statusCode).toBe(403);
    for(const method of ["GET","POST"])expect(isMobileOperatorRouteAllowed(method,base+"/worktrees")).toBe(true);
    expect(isMobileOperatorRouteAllowed("DELETE",base+"/worktrees/"+kept.rootId)).toBe(true);
    expect(isMobileOperatorRouteAllowed("GET",base+"/worktree-operations/"+randomUUID())).toBe(true);
  },30000);

  it("records exact requests, replays without additional Git writes and refuses stale deletion confirmation",async()=>{
    const {ctx,root,git,base,req,remove,projectId}=setup();
    const requestId=randomUUID();
    const payload={folderName:"receipt",branch:"receipt",requestId};
    const [first,second]=await Promise.all([req("POST",base+"/worktrees",payload),req("POST",base+"/worktrees",payload)]);
    expect([first.statusCode,second.statusCode]).toContain(201);
    expect([201,202]).toContain(first.statusCode);
    expect([201,202]).toContain(second.statusCode);
    const replay=await req("POST",base+"/worktrees",payload);
    expect(replay.statusCode).toBe(201);
    const tree=replay.json().worktree;
    expect((await req("POST",base+"/worktrees",{...payload,branch:"other"})).json()).toEqual({error:"worktree_request_conflict"});
    expect((await req("GET",base+"/worktree-operations/"+requestId)).json()).toMatchObject({requestId,action:"create",status:"succeeded"});
    const cwd=path.join(root,".worktree","receipt");
    git(cwd,"-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","--allow-empty","-m","new head");
    expect((await remove(tree)).json()).toEqual({error:"worktree_revision_conflict"});
    expect(fs.existsSync(cwd)).toBe(true);
    const updated=(await req("GET",base+"/worktrees")).json().worktrees.find((row:{rootId:string})=>row.rootId===tree.rootId);
    expect(updated.revision).not.toBe(tree.revision);
    const removeId=randomUUID();
    expect((await remove(updated,removeId)).json()).toEqual({deleted:true});
    expect((await remove(updated,removeId)).json()).toEqual({deleted:true});
    expect((await req("GET",base+"/worktree-operations/"+removeId)).json()).toMatchObject({status:"succeeded",result:{deleted:true}});
    expect(fs.existsSync(cwd)).toBe(false);
    expect(git(root,"show-ref","--verify","refs/heads/receipt")).toContain("refs/heads/receipt");
    const key={workspaceId:"default",actorId:"authenticated_operator",projectId,requestId:randomUUID()};
    ctx.store.worktreeOperations.reserve(key,"fingerprint","create");
    expect(ctx.store.worktreeOperations.get({...key,actorId:"device:other"})).toBeNull();
    expect(ctx.store.worktreeOperations.get({...key,projectId:"other"})).toBeNull();
    expect((await req("GET",base+"/worktree-operations/"+key.requestId)).json()).toMatchObject({status:"running"});
    expect(ctx.store.worktreeOperations.hasRunning("default",projectId)).toBe(true);
    expect((await req("DELETE",base)).json()).toEqual({error:"worktree_operation_in_progress"});
    ctx.store.worktreeOperations.interruptRunning("default");
    expect((await req("GET",base+"/worktree-operations/"+key.requestId)).json()).toMatchObject({status:"interrupted",error:"worktree_operation_interrupted"});
    expect(ctx.store.worktreeOperations.hasRunning("default",projectId)).toBe(false);
    expect(ctx.store.worktreeOperations.reserve(key,"fingerprint","create").created).toBe(false);
  },30000);

  it("marks an unfinished receipt interrupted on server startup without replaying Git",async()=>{
    const {ctx,root,base,req,projectId}=setup();
    const requestId=randomUUID();
    const input={folderName:"interrupted",branch:"interrupted",createBranch:true};
    const key={workspaceId:"default",actorId:"authenticated_operator",projectId,requestId};
    ctx.store.worktreeOperations.reserve(key,createHash("sha256").update(JSON.stringify(["create",input])).digest("hex"),"create");
    // The first request starts Fastify and invokes the actual onReady recovery hook.
    expect((await req("GET",base+"/worktree-operations/"+requestId)).json()).toMatchObject({status:"interrupted",error:"worktree_operation_interrupted"});
    const replay=await req("POST",base+"/worktrees",{...input,requestId});
    expect(replay.statusCode).toBe(409);
    expect(replay.json()).toEqual({error:"worktree_operation_interrupted"});
    expect(fs.existsSync(path.join(root,".worktree","interrupted"))).toBe(false);
  },30000);

  it("uses the same project and thread contracts through the real CLI",async()=>{
    const {ctx,root,projectId}=setup();
    const base=await ctx.app.listen({host:"127.0.0.1",port:0});
    const run=async(tool:"project"|"thread",args:string[])=>{
      const {stdout}=await promisify(execFile)(process.execPath,[path.resolve("scripts/cli/ops/"+tool+"-tool.mjs"),...args],{
        env:{...process.env,NEXUS_HOME:ctx.env.NEXUS_HOME,NEXUS_BASE_URL:base,GATEWAY_AUTH_TOKEN:"test-token"}
      });
      return JSON.parse(stdout);
    };
    const requestId=randomUUID();
    expect((await run("project",["list","--json"])).projects).toEqual(expect.arrayContaining([expect.objectContaining({id:projectId})]));
    const newProject=path.join(root,"cli-registration");
    fs.mkdirSync(newProject);
    const registration=await run("project",["add",newProject,"--name","CLI registration","--json"]);
    expect(registration.project).toMatchObject({name:"CLI registration"});
    expect(ctx.store.getProject({workspaceId:"default",projectId:registration.project.id})?.primaryRoot).toBe(newProject);
    const created=await run("project",["worktree-create",projectId,"--input-json",JSON.stringify({requestId,folderName:"cli",branch:"cli"})]);
    expect((await run("project",["worktree-receipt",projectId,requestId])).status).toBe("succeeded");
    const targets=await run("project",["worktrees",projectId]);
    const tree=targets.worktrees.find((row:{rootId:string})=>row.rootId===created.worktree.rootId);
    expect(tree).toMatchObject({branch:"cli",removalBlocker:null});
    const thread=await run("thread",["create","--input-json",JSON.stringify({projectId,target:{rootId:tree.rootId},title:"CLI checkout"})]);
    expect(thread.workTarget.rootId).toBe(tree.rootId);
    expect(ctx.store.getConversationProjectBinding({workspaceId:"default",conversationId:thread.conversationId})?.workingDir).toBe(path.join(root,".worktree","cli"));
    const removed=await run("thread",["delete",thread.conversationId,"--input-json",JSON.stringify({expectedRevision:thread.attrRevision})]);
    expect(removed.status).toBe("deleted");
    const removeId=randomUUID();
    expect(await run("project",["worktree-remove",projectId,tree.rootId,"--input-json",JSON.stringify({requestId:removeId,expectedRevision:tree.revision,confirm:true})])).toEqual({deleted:true});
    expect((await run("project",["worktree-receipt",projectId,removeId])).status).toBe("succeeded");
  },30000);
});
