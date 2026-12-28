import { execFile } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { createTestApp } from "../helpers/createTestApp.js";

describe("Thread CLI common gateway contract",()=>{
  it("creates an unassigned Thread, preserves send identity, branches and deletes by revision",async()=>{
    let serial=0;
    const send=vi.fn(async()=>({threadId:"cli-native-"+(++serial),turnId:"cli-turn-"+serial}));
    const ctx=createTestApp({backend:{
      sendUserMessage:send,
      getThreadRunState:async()=>({running:false})
    }});
    try{
      const base=await ctx.app.listen({host:"127.0.0.1",port:0});
      const cliText=async(args:string[],extraEnv:Record<string,string>={})=>{
        const {stdout}=await promisify(execFile)(process.execPath,[path.resolve("scripts/cli/ops/thread-tool.mjs"),...args],{
          env:{...process.env,NEXUS_HOME:ctx.env.NEXUS_HOME,NEXUS_BASE_URL:base,GATEWAY_AUTH_TOKEN:"test-token",...extraEnv}
        });
        return stdout;
      };
      const cli=async(args:string[],extraEnv:Record<string,string>={})=>JSON.parse(await cliText(args,extraEnv));
      const input=(command:string,id:string|undefined,body:object)=>cli([command,...(id?[id]:[]),"--input-json",JSON.stringify(body)]);
      const created=await cli(["create","--title","CLI thread","--request-id","stable-create"]);
      expect((await cli(["create","--title","CLI thread","--request-id","stable-create"])).conversationId).toBe(created.conversationId);
      expect(await cli(["create-receipt","stable-create"])).toEqual({conversationId:created.conversationId,requestId:"stable-create",status:"accepted"});
      await expect(cli(["create","--title","Different","--request-id","stable-create"])).rejects.toMatchObject({code:1});
      const id=created.conversationId as string;
      expect(created.project).toBeNull();
      const promptDir=path.join(ctx.env.NEXUS_HOME,"global","prompts");
      fs.mkdirSync(promptDir,{recursive:true});
      fs.writeFileSync(path.join(promptDir,"outline.md"),"# Outline\nCreate an outline.");
      const completions=await cli(["completions",id,"--kind","context","--query","outline"]);
      expect(completions.items).toEqual([expect.objectContaining({kind:"prompt",label:"outline",detail:"common"})]);
      const sendBody={clientRequestId:"stable-request",text:"Original",invocations:[completions.items[0].reference]};
      const accepted=await input("send",id,sendBody);
      expect(accepted.status).toBe("accepted");
      expect(await input("send",id,sendBody)).toMatchObject({status:"accepted",turnId:accepted.turnId});
      expect(send).toHaveBeenCalledOnce();
      expect(await cli(["receipt",id,"stable-request"])).toMatchObject({status:"accepted",turnId:accepted.turnId});
      const repo=ctx.store.conversations;
      repo.markTurn({workspaceId:"default",backendKind:"codex",backendSessionId:accepted.threadId,turnId:accepted.turnId,status:"completed"});
      const snapshot=await cli(["snapshot",id,"--full"]);
      expect(snapshot.messages).toMatchObject([{text:"Original",phase:"final",invocations:sendBody.invocations}]);
      expect((await cli(["snapshot",id])).messages).toEqual([]);
      expect((await cli(["messages",id,"--last","1"])).messages).toMatchObject([{text:"Original"}]);
      const summarized=await cli(["messages",id,"--last","1","--summary"]);
      expect(summarized).not.toHaveProperty("turns");
      expect(summarized.messages).toEqual([expect.objectContaining({direction:"inbound",phase:"final",text:"Original"})]);
      expect(summarized.messages[0]).not.toHaveProperty("execution");
      const branch=await input("fork",id,{boundary:{kind:"latest",expectedSeq:snapshot.latestSeq},intent:{kind:"fork"},clientRequestId:"branch"});
      const childId=branch.conversation.conversationId;
      expect(childId).not.toBe(id);
      expect(await cli(["branches",id])).toMatchObject({branches:expect.arrayContaining([
        expect.objectContaining({conversationId:id,relation:"self"}),
        expect.objectContaining({conversationId:childId,relation:"child"})
      ])});
      const renamed=await input("patch",id,{expectedRevision:created.attrRevision,title:"Renamed",pinned:true});
      expect(renamed).toMatchObject({title:"Renamed",pinned:true});
      await expect(input("patch",id,{expectedRevision:created.attrRevision,title:"Stale"})).rejects.toMatchObject({code:1});
      repo.ensure("default","system:review:cli-test");
      const compact=await cli(["list"]);
      const listed=compact.conversations.find((row:{conversationId:string})=>row.conversationId===id);
      expect(listed).toEqual({conversationId:id,title:"Renamed",projectId:null,updatedAt:expect.any(String),
        activity:null,attrRevision:renamed.attrRevision,pinned:true,archivedAt:null});
      expect(compact.conversations.map((row:{conversationId:string})=>row.conversationId)).not.toContain("system:review:cli-test");
      const full=await cli(["list","--include-system","--full"]);
      expect(full.conversations.map((row:{conversationId:string})=>row.conversationId)).toContain("system:review:cli-test");
      expect(full.conversations.find((row:{conversationId:string})=>row.conversationId===id)).toHaveProperty("executionHeadBackend");
      const scoped={NEXUS_CONVERSATION_ID:id,NEXUS_WORKSPACE_ID:"default"};
      expect((await cliText(["current"],scoped)).trim()).toBe(id);
      expect(await cli(["current","--json"],scoped)).toEqual({conversationId:id,title:"Renamed",attrRevision:renamed.attrRevision,projectId:null});
      const retitled=await cli(["rename","current","  CLI rename  "],scoped);
      expect(retitled).toEqual({conversationId:id,title:"CLI rename",attrRevision:renamed.attrRevision+1});
      expect(await cli(["show","current"],scoped)).toMatchObject({title:"CLI rename",pinned:true});
      expect(await cli(["show",id])).not.toHaveProperty("generation");
      expect((await cli(["messages",id])).messages).toMatchObject([{text:"Original"}]);
      expect((await cli(["interaction-history",id,"--kind","approval"]))).toEqual({interactions:[],nextCursor:null});
      expect(await input("delete",id,{expectedRevision:retitled.attrRevision})).toEqual({status:"deleted"});
      expect((await cli(["messages",childId])).messages).toMatchObject([{text:"Original"}]);
      expect(await cli(["create-receipt","stable-create"])).toEqual({conversationId:id,requestId:"stable-create",status:"deleted"});
      await expect(cli(["create","--title","CLI thread","--request-id","stable-create"])).rejects.toMatchObject({code:1});
      const acceptedChild=await cli(["send",childId,"Follow up","--request-id","simple-send"]);
      expect(acceptedChild.status).toBe("accepted");
      expect((await cli(["receipt",childId,"simple-send"])).turnId).toBe(acceptedChild.turnId);
    }finally{await ctx.close();}
  },30000);

  it("rejects malformed mutation input before sending a request",async()=>{
    const run=(args:string[])=>promisify(execFile)(process.execPath,[path.resolve("scripts/cli/ops/thread-tool.mjs"),...args]);
    await expect(run(["send","thread","--input-json",'{"text":"Hello"}'])).rejects.toMatchObject({stderr:expect.stringContaining("clientRequestId is required")});
    await expect(run(["recover","thread","--input-json","{}"])).rejects.toMatchObject({stderr:expect.any(String)});
    await expect(run(["delete","thread","--input-json","{}"])).rejects.toMatchObject({stderr:expect.stringContaining("expectedRevision is required")});
    await expect(run(["list","--typo","true"])).rejects.toMatchObject({stderr:expect.stringContaining("Unknown flag")});
  });
});

describe("Attachments in a Bot Home",()=>{
  it("attaches from the Bot's Projects and generated output only",async()=>{
    const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"nexus-bot-attach-")));
    const workspace=path.join(root,".nexus","artifacts");
    fs.mkdirSync(workspace,{recursive:true});
    const ctx=createTestApp({env:{CODEX_WORKSPACE_PATH:workspace}});
    try{
      const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==","base64");
      const write=(...parts:string[])=>{
        const file=path.join(root,...parts);
        fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,png);
        return file;
      };
      const generated=write(".nexus","artifacts","generated","shots","a.png"), memory=write(".nexus","agents","leader","b.png");
      const beside=write(".nexus","artifacts","evaluation","c.png"), owned=write("mine","d.png"), other=write("other","e.png");
      for(const id of ["mine","other"])ctx.store.createProject({workspaceId:"default",id,name:id,primaryRoot:path.join(root,id)});
      const base=await ctx.app.listen({host:"127.0.0.1",port:0});
      const headers={authorization:"Bearer test-token"};
      const bot=(await ctx.app.inject({method:"GET",url:"/api/bots",headers})).json().bots[0];
      ctx.store.bots.updateBot({workspaceId:"default",id:bot.id,projectIds:["mine"]});
      const attach=(file:string)=>promisify(execFile)(process.execPath,[path.resolve("scripts/cli/ops/thread-tool.mjs"),"attach",bot.homeConversationId,file],
        {env:{...process.env,NEXUS_HOME:ctx.env.NEXUS_HOME,NEXUS_BASE_URL:base,GATEWAY_AUTH_TOKEN:"test-token"}}).then(({stdout})=>JSON.parse(stdout));
      const results=await Promise.allSettled([generated,owned,memory,beside,other,path.join(root,".nexus","artifacts","generated","..","evaluation","c.png")].map(attach));
      expect(results.map(result=>result.status)).toEqual(["fulfilled","fulfilled","rejected","rejected","rejected","rejected"]);
      const messages=ctx.store.conversations.listMessages("default",bot.homeConversationId,10);
      expect(messages.map(message=>message.artifactIds.length)).toEqual([1,1]);
      const scope=(query:string)=>ctx.app.inject({method:"GET",url:`/api/conversations/${bot.homeConversationId}/local-file-scope${query}`,headers});
      expect((await scope("")).statusCode).toBe(404);
      expect((await scope("?path="+encodeURIComponent(memory))).statusCode).toBe(404);
    }finally{await ctx.app.close();ctx.store.close();fs.rmSync(root,{recursive:true,force:true});}
  },30000);
});
