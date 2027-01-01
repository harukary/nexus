import fs from "node:fs";
import path from "node:path";
import {execFileSync} from "node:child_process";
import {afterEach,describe,expect,it,vi} from "vitest";
import type {BackendKind,BackendMessageInput} from "../../../src/backends/contract.js";
import {loadNexusConfig,nexusConfigSchema,writeNexusConfig} from "../../../src/config/product-config.js";
import type {DefinitionInvocationRef,InvocationRef} from "../../../src/context/invocation-catalog.js";
import {createTestApp,type TestAppContext} from "../../helpers/createTestApp.js";

describe("canonical Composer invocations",()=>{
  const contexts:TestAppContext[]=[];
  afterEach(async()=>{while(contexts.length)await contexts.pop()!.close();});
  const headers={authorization:"Bearer test-token"};
  function setup(backend:BackendKind="codex"){
    let serial=0;
    const sessions = new Map<string, string>();
    const send=vi.fn(async(input:BackendMessageInput)=>{
      const turnId = "turn-" + ++serial;
      const threadId = sessions.get(input.conversationId) ?? "native-" + serial;
      sessions.set(input.conversationId, threadId);
      return { threadId, turnId };
    });
    const ctx=createTestApp({env:{AGENT_BACKEND:backend,ANTIGRAVITY_ENABLED:"true"},backend:{
      sendUserMessage:send,resumeConversation:async({conversationId})=>{
        const threadId = sessions.get(conversationId);
        if (!threadId) throw new Error("No native session for fixture conversation");
        return { threadId };
      },getThreadRunState:async()=>({running:false}),listConfiguredBackends:()=>["codex","claude","antigravity","opencode"]
    }});
    contexts.push(ctx);
    const common=path.join(ctx.env.NEXUS_HOME,"global"),user=path.join(ctx.env.NEXUS_CONTEXT_HOME,"user");
    const project=ctx.env.CODEX_WORKSPACE_PATH;
    function write(file:string,content:string){fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,content);}
    function skill(root:string,name:string,instructions:string){
      const file=path.join(root,name,"SKILL.md");
      write(file,`---\nname: ${name}\ndescription: Test ${name}\n---\n${instructions}\n`);
      return file;
    }
    write(path.join(common,"AGENTS.md"),"# Common");
    const skillFile=skill(path.join(common,"skills"),"review","Review using the common rubric.");
    skill(path.join(common,"skills"),"disabled","DO NOT EXPAND");
    skill(path.join(user,"skills"),"personal","Personal instructions.");
    skill(path.join(project,".agents","skills"),"review","Repository-specific instructions.");
    write(path.join(common,"prompts","outline.md"),"# Common outline\nCreate an outline.");
    write(path.join(user,"prompts","personal.md"),"# Personal prompt\nSummarize findings.");
    write(path.join(project,".agents","commands","outline.md"),"# Repo outline\nUse repository outline.");
    write(path.join(common,"prompts","duplicate.md"),"Common collision");
    write(path.join(user,"prompts","duplicate.md"),"User collision");
    execFileSync("git",["init","-b","main",project],{stdio:"ignore"});
    ctx.store.createProject({workspaceId:"default",id:"repo",name:"Fixture",primaryRoot:project});
    const config=nexusConfigSchema.parse({skills:{overrides:{disabled:"disabled",review:"manual"}},
      features:{computer:true,mobile:true},
      backends:{antigravity:{enabled:true,permissions:{approvalPolicy:"on-request",terminalSandbox:true}}}});
    const configPath=loadNexusConfig({nexusHome:ctx.env.NEXUS_HOME}).path;
    writeNexusConfig(configPath,config);
    const request=(method:"GET"|"POST"|"PATCH",url:string,payload?:Record<string,unknown>)=>ctx.app.inject({method,url,headers,...(payload?{payload}:{})});
    const create=async(projectId?:string)=>{
      const result=await request("POST","/api/conversations",projectId?{projectId}:{});
      expect(result.statusCode,result.body).toBe(201);
      return "/api/conversations/"+result.json().conversationId;
    };
    const complete=async(base:string,query="")=>{
      const result=await request("GET",base+"/completions?kind=context&query="+encodeURIComponent(query));
      expect(result.statusCode,result.body).toBe(200);
      expect(result.body).not.toContain(ctx.env.NEXUS_HOME);
      return result.json().items as Array<{kind:string;label:string;detail:string;description:string|null;reference:DefinitionInvocationRef}>;
    };
    const pick=(items:Awaited<ReturnType<typeof complete>>,kind:string,scope:string,name:string)=>{
      const item=items.find(row=>row.kind===kind&&row.detail===scope&&row.label===name);
      expect(item).toBeDefined();return item!.reference;
    };
    return {ctx,send,request,create,complete,pick,skillFile,config,configPath,common,user,project,write,skill};
  }

  it("ranks /ui by name before descriptions and before truncating the catalog",async()=>{
    const {user,common,write,create,complete}=setup();
    const add=(name:string)=>write(path.join(user,"skills",name,"SKILL.md"),
      `---\nname: ${name}\ndescription: UI work\n---\nUse this tool.\n`);
    const fallback=["browser","computer","contents-creation","mobile"];
    [...fallback,"ui-ux-design"].forEach(add);
    const thread=await create();
    expect((await complete(thread,"ui")).map(item=>item.label)).toEqual(["ui-ux-design",...fallback]);
    ["ui","suite","web-ui"].forEach(add);
    write(path.join(common,"prompts","guide.md"),"# UI notes");
    write(path.join(common,"prompts","notes.md"),"# UI notes");
    expect((await complete(thread," Ui ")).map(item=>item.label)).toEqual([
      "ui","ui-ux-design","web-ui","guide","suite","notes",...fallback
    ]);
    for(let i=0;i<35;i++)add("a-"+i);
    const limited=await complete(thread,"UI");
    expect(limited).toHaveLength(30);
    expect(limited.slice(0,3).map(item=>item.label)).toEqual(["ui","ui-ux-design","web-ui"]);
  });

  it.each(["codex","claude","antigravity","opencode"] as const)("dispatches the exact ordered definitions through %s and retains only source identity in logical history",async backend=>{
    const {ctx,send,request,create,complete,pick}=setup(backend);
    const thread=await create("repo");
    const items=await complete(thread);
    const repoSkill=pick(items,"skill","repository","review");
    const commonSkill=pick(items,"skill","common","review");
    const prompt=pick(items,"prompt","repository","outline");
    const personal=pick(items,"prompt","user","personal");
    expect(items.some(item=>["disabled","duplicate"].includes(item.label))).toBe(false);
    expect(items.find(item=>item.reference.id===repoSkill.id&&item.detail==="repository")?.description).toBe("Test review");
    const unassigned=await complete(await create());
    expect(unassigned.some(item=>item.detail==="repository")).toBe(false);
    const invocations=[prompt,repoSkill,personal,commonSkill];
    const payload={clientRequestId:"selected",text:"Work on this",invocations};
    const accepted=await request("POST",thread+"/messages",payload);
    expect(accepted.statusCode,accepted.body).toBe(202);
    expect(send).toHaveBeenCalledOnce();
    const sent=send.mock.calls[0]![0];
    expect(sent.backend).toBe(backend);
    expect(sent.message).toContain("Use repository outline.");
    expect(sent.message).toContain("Repository-specific instructions.");
    expect(sent.message).toContain("Summarize findings.");
    expect(sent.message).toContain("Review using the common rubric.");
    expect(sent.message.indexOf("Use repository outline.")).toBeLessThan(sent.message.indexOf("Repository-specific instructions."));
    expect(sent.message.indexOf("Repository-specific instructions.")).toBeLessThan(sent.message.indexOf("Summarize findings."));
    expect(sent.message).not.toContain("DO NOT EXPAND");
    expect(sent.message.endsWith("Work on this")).toBe(true);
    const id=thread.split("/").at(-1)!;
    expect(ctx.store.conversations.listMessages("default",id,10)).toMatchObject([{text:"Work on this",invocations}]);
    const snapshot=await request("GET",thread+"/snapshot");
    expect(snapshot.body).not.toContain("Repository-specific instructions.");
    expect(snapshot.json().messages[0].invocations).toEqual(invocations);
    expect((await request("POST",thread+"/messages",payload)).json()).toEqual(accepted.json());
    expect((await request("POST",thread+"/messages",{...payload,invocations:[...invocations].reverse()})).statusCode).toBe(409);
    expect(send).toHaveBeenCalledOnce();
  });

  it("rejects stale, deleted, disabled, conflicting and wrong-checkout sources without implicit substitution",async()=>{
    const {ctx,send,request,create,complete,pick,skillFile,config,configPath,user,skill,project}=setup();
    const thread=await create("repo"),items=await complete(thread);
    const shared=pick(items,"skill","common","review"),repo=pick(items,"skill","repository","review"),prompt=pick(items,"prompt","repository","outline");
    const post=(id:string,invocations:InvocationRef[])=>request("POST",thread+"/messages",{clientRequestId:id,text:"Use definition",invocations});
    fs.appendFileSync(skillFile,"\nChanged source.");
    expect((await post("stale",[shared])).json()).toEqual({error:"invocation_revision_conflict"});
    const current=pick(await complete(thread),"skill","common","review");
    writeNexusConfig(configPath,nexusConfigSchema.parse({...config,skills:{...config.skills,overrides:{...config.skills.overrides,review:"disabled"}}}));
    expect((await post("disabled",[current])).json()).toEqual({error:"invocation_disabled"});
    expect((await complete(thread,"review")).some(item=>item.kind==="skill")).toBe(false);
    writeNexusConfig(configPath,config);
    skill(path.join(user,"skills"),"review","Conflicting user definition.");
    expect((await post("conflict",[current])).json()).toEqual({error:"invocation_conflict"});
    fs.rmSync(path.join(project,".agents","commands","outline.md"));
    expect((await post("deleted",[prompt])).json()).toEqual({error:"invocation_unavailable"});
    const noProject=await create();
    expect((await request("POST",noProject+"/messages",{clientRequestId:"wrong",text:"Use repo",invocations:[repo]})).json()).toEqual({error:"invocation_unavailable"});
    expect((await post("forged",[{...repo,name:"different"}])).json()).toEqual({error:"invocation_unavailable"});
    expect(send).not.toHaveBeenCalled();
    const id=thread.split("/").at(-1)!;
    expect(ctx.store.conversations.listMessages("default",id,10)).toEqual([]);
    expect(ctx.store.conversations.requiresRecovery("default",id)).toBe(false);
  });

  it("preserves invocation-only retry, edits, inherited history, uncertain delivery and replay",async()=>{
    const {ctx,send,request,create,complete,pick,skillFile}=setup();
    const thread=await create("repo"),id=thread.split("/").at(-1)!;
    const reference=pick(await complete(thread),"skill","common","review");
    const repo=ctx.store.conversations;
    const sent=await request("POST",thread+"/messages",{clientRequestId:"original",text:"",invocations:[reference]});
    expect(sent.statusCode,sent.body).toBe(202);
    const finish=(result:{threadId:string;turnId:string})=>repo.markTurn({workspaceId:"default",backendKind:"codex",backendSessionId:result.threadId,turnId:result.turnId,status:"completed"});
    finish(sent.json());
    const message=repo.listMessages("default",id,10)[0]!;
    expect(message).toMatchObject({text:"",invocations:[reference]});
    const boundary={kind:"beforeInput",messageId:message.messageId,revision:message.revision};
    const retry=await request("POST",thread+"/forks",{boundary,intent:{kind:"retry"},clientRequestId:"retry"});
    expect(retry.statusCode,retry.body).toBe(201);
    expect(retry.json().sendStatus).toBe("accepted");
    finish(retry.json().sendResult);
    const retryId=retry.json().conversation.conversationId;
    expect(repo.listMessages("default",retryId,10)[0]).toMatchObject({text:"",invocations:[reference]});
    const inherited=await request("POST",thread+"/forks",{boundary:{kind:"latest",expectedSeq:repo.latestSeq("default",id)},intent:{kind:"fork"},clientRequestId:"inherited"});
    expect(inherited.statusCode,inherited.body).toBe(201);
    expect(repo.listMessages("default",inherited.json().conversation.conversationId,10)[0]?.invocations).toEqual([reference]);
    fs.appendFileSync(skillFile,"\nChanged");
    const replay=await request("POST",thread+"/forks",{boundary,intent:{kind:"retry"},clientRequestId:"retry"});
    expect(replay.json()).toMatchObject({replayed:true,sendStatus:"accepted"});
    const stale=await request("POST",thread+"/forks",{boundary,intent:{kind:"edit",text:"Edited"},clientRequestId:"edit"});
    expect(stale.json()).toMatchObject({sendStatus:"failed",sendError:"invocation_revision_conflict",sendInput:{text:"Edited",invocations:[reference]}});
    const removed=await request("POST",thread+"/forks",{boundary,intent:{kind:"edit",text:"Edited"},clientRequestId:"remove",invocations:[]});
    expect(removed.json().sendStatus).toBe("accepted");
    expect(send.mock.calls.at(-1)![0].message).toBe("Edited");
    expect((await request("POST",thread+"/forks",{boundary,intent:{kind:"edit",text:"Edited"},clientRequestId:"remove"})).statusCode).toBe(409);
    // Edit/Retry archived the source Thread.
    expect((await request("PATCH",thread,{expectedRevision:repo.get("default",id)!.attrRevision,archived:false})).statusCode).toBe(200);
    const fresh=pick(await complete(thread),"skill","common","review");
    send.mockRejectedValueOnce(new Error("transport interrupted"));
    const uncertain=await request("POST",thread+"/messages",{clientRequestId:"uncertain",text:"",invocations:[fresh]});
    expect(uncertain.statusCode).toBe(503);
    expect(repo.listMessages("default",id,10).at(-1)).toMatchObject({text:"",phase:"unconfirmed",invocations:[fresh]});
  });
});
