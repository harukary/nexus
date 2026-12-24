import fs from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createTestApp, type TestAppContext } from "../../helpers/createTestApp.js";

describe("context prompt routes", () => {
  const contexts: TestAppContext[] = [];

  afterEach(async () => {
    while (contexts.length > 0) {
      await contexts.pop()?.close();
    }
  });

  function authed(method: "GET" | "POST" | "PUT" | "DELETE", ctx: TestAppContext, url: string, payload?: unknown) {
    return ctx.app.inject({
      method,
      url,
      headers: { authorization: "Bearer test-token" },
      ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {})
    });
  }

  function seedCommonContext(ctx: TestAppContext): string {
    const root = path.join(ctx.env.NEXUS_HOME, "global");
    fs.mkdirSync(path.join(root, "skills"), { recursive: true });
    fs.mkdirSync(path.join(root, "prompts"), { recursive: true });
    fs.writeFileSync(path.join(root, "AGENTS.md"), "common agents\n", "utf8");
    fs.writeFileSync(path.join(root, "skills", ".keep"), "\n", "utf8");
    fs.writeFileSync(path.join(root, "prompts", ".keep"), "\n", "utf8");
    return root;
  }

  const entryUrl=(scope:string,name:string,projectId?:string,rootId?:string)=>
    "/api/context/prompts/entry?"+new URLSearchParams({scope,name,...(projectId&&rootId?{projectId,rootId}:{})});
  describe("GET /api/context/prompts", () => {

    it("returns common nested Prompts with source origin", async () => {
      const ctx = createTestApp();
      contexts.push(ctx);
      const commonRoot = seedCommonContext(ctx);
      fs.mkdirSync(path.join(commonRoot, "prompts", "project"), { recursive: true });
      fs.writeFileSync(path.join(commonRoot, "prompts", "project", "update.md"), "common nested prompt\n", "utf8");
      const response = await authed("GET", ctx, "/api/context/prompts?scope=shared");
      expect(response.statusCode).toBe(200);
      expect(response.json().items).toEqual(expect.arrayContaining([expect.objectContaining({
        name: "project/update",
        scope: "common",
        origin: "common",
        editable: false,
      })]));
    });
  });

  describe("GET /api/context/prompts/entry", () => {

    it("reads a nested common Prompt by path", async () => {
      const ctx = createTestApp();
      contexts.push(ctx);
      const commonRoot = seedCommonContext(ctx);
      fs.mkdirSync(path.join(commonRoot, "prompts", "project"), { recursive: true });
      fs.writeFileSync(path.join(commonRoot, "prompts", "project", "update.md"), "nested prompt\n", "utf8");
      const response = await authed("GET", ctx, entryUrl("common","project/update"));
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        entry: { name: "project/update", origin: "common", editable: false },
        content: "nested prompt\n",
      });
    });

    it("returns 404 prompt_not_found for an unknown name", async () => {
      const ctx = createTestApp();
      contexts.push(ctx);
      const response = await authed("GET", ctx, entryUrl("user","does-not-exist"));
      expect(response.statusCode).toBe(404);
      expect(response.json()).toMatchObject({ error: "prompt_not_found" });
    });
  });

  describe("PUT /api/context/prompts/entry", () => {
    it("rejects a user Prompt name owned by common Context before writing", async () => {
      const ctx = createTestApp();
      contexts.push(ctx);
      const commonPromptPath = path.join(ctx.env.NEXUS_HOME, "global", "prompts", "update.md");
      fs.mkdirSync(path.dirname(commonPromptPath), { recursive: true });
      fs.writeFileSync(commonPromptPath, "common update prompt\n", "utf8");
      const response = await authed("PUT", ctx, entryUrl("user","update"), {
        expectedRevision:null,
        content: "private update prompt"
      });
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ error: "prompt_name_reserved" });
    });

    it("returns 400 for an invalid Prompt name without creating source files", async () => {
      const ctx = createTestApp();
      contexts.push(ctx);
      seedCommonContext(ctx);
      const response = await authed("PUT", ctx, entryUrl("user","bad name"), {
        expectedRevision:null,
        content: "invalid"
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ error: "invalid_prompt_name" });
      expect(fs.existsSync(path.join(ctx.env.NEXUS_CONTEXT_HOME, "user", "prompts", "bad name.md"))).toBe(false);
    });

    it("rolls back private source when publish fails", async () => {
      const ctx = createTestApp();
      contexts.push(ctx);
      const commonRoot = seedCommonContext(ctx);
      fs.unlinkSync(path.join(commonRoot, "AGENTS.md"));
      const response = await authed("PUT", ctx, entryUrl("user","rollback-demo"), {
        expectedRevision:null,
        content: "should rollback\n"
      });
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({error:"prompt_publish_failed",sourceRestored:true});
      expect(fs.existsSync(path.join(ctx.env.NEXUS_CONTEXT_HOME, "user", "prompts", "rollback-demo.md"))).toBe(false);
      expect(fs.existsSync(path.join(ctx.env.CODEX_HOME, "prompts", "rollback-demo.md"))).toBe(false);
    });

    it("publishes and reads back a private user Prompt", async () => {
      const ctx = createTestApp();
      contexts.push(ctx);
      seedCommonContext(ctx);
      const response = await authed("PUT", ctx, entryUrl("user","private-demo"), {
        expectedRevision:null,
        content: "private prompt\n"
      });
      expect(response.statusCode,response.body).toBe(200);
      expect(response.json()).toMatchObject({entry:{scope:"user",name:"private-demo"},publication:"current",revision:expect.any(String)});
      expect(response.json().entry).not.toHaveProperty("path");
      const sourcePath = path.join(ctx.env.NEXUS_CONTEXT_HOME, "user", "prompts", "private-demo.md");
      const generatedPath = path.join(ctx.env.CODEX_HOME, "prompts", "private-demo.md");
      expect(fs.readFileSync(sourcePath, "utf8")).toBe("private prompt\n");
      expect(fs.readFileSync(generatedPath, "utf8")).toBe("private prompt\n");

      const initialRevision=response.json().revision;
      expect((await authed("PUT",ctx,entryUrl("user","private-demo"),{expectedRevision:null,content:"duplicate"})).statusCode).toBe(409);
      const edited=await authed("PUT",ctx,entryUrl("user","private-demo"),{expectedRevision:initialRevision,content:"edited\n"});
      expect(edited.statusCode,edited.body).toBe(200);
      expect(edited.json().revision).not.toBe(initialRevision);
      expect(fs.readFileSync(generatedPath,"utf8")).toBe("edited\n");
      expect((await authed("DELETE",ctx,entryUrl("user","private-demo"),{expectedRevision:initialRevision,confirm:true})).statusCode).toBe(409);
      const deleted=await authed("DELETE",ctx,entryUrl("user","private-demo"),{expectedRevision:edited.json().revision,confirm:true});
      expect(deleted.statusCode,deleted.body).toBe(200);
      expect(fs.existsSync(sourcePath)).toBe(false);
      expect(fs.existsSync(generatedPath)).toBe(false);
    });
  });

  it("uses the same revision contract for paired mobile operators and repairs a reserved-name collision by deleting the User source",async()=>{
    const ctx=createTestApp();contexts.push(ctx);const commonRoot=seedCommonContext(ctx);
    fs.writeFileSync(path.join(commonRoot,"prompts","collision.md"),"Common\n");
    const privateDir=path.join(ctx.env.NEXUS_CONTEXT_HOME,"user","prompts");
    fs.mkdirSync(privateDir,{recursive:true});
    fs.writeFileSync(path.join(privateDir,"collision.md"),"User\n");
    const pairing=await authed("POST",ctx,"/api/devices/pairing",{origin:"https://fixture.test"});
    const paired=await ctx.app.inject({method:"POST",url:"/api/devices/pair",payload:{serverId:pairing.json().serverId,code:pairing.json().code,deviceName:"Fixture",platform:"android"}});
    expect(paired.statusCode,paired.body).toBe(201);
    const device={authorization:"Bearer "+paired.json().token};
    const req=(method:"GET"|"PUT"|"DELETE",url:string,payload?:Record<string,unknown>)=>ctx.app.inject({method,url,headers:device,...(payload?{payload}:{})});
    const url=entryUrl("user","collision");
    const list=await req("GET","/api/context/prompts?scope=shared");
    expect(list.statusCode,list.body).toBe(200);
    expect(list.json().items).toEqual(expect.arrayContaining([expect.objectContaining({name:"collision",scope:"common",editable:false}),expect.objectContaining({name:"collision",scope:"user",editable:true})]));
    const read=await req("GET",url);
    expect(read.statusCode,read.body).toBe(200);
    expect(read.json().content).toBe("User\n");
    expect((await req("PUT",url,{expectedRevision:read.json().revision,content:"denied"})).statusCode).toBe(409);
    const removed=await req("DELETE",url,{expectedRevision:read.json().revision,confirm:true});
    expect(removed.statusCode,removed.body).toBe(200);
    expect(fs.existsSync(path.join(privateDir,"collision.md"))).toBe(false);
    expect(fs.readFileSync(path.join(ctx.env.CODEX_HOME,"prompts","collision.md"),"utf8")).toBe("Common\n");
    const created=await req("PUT",entryUrl("user","nested/review"),{expectedRevision:null,content:"Review\n"});
    expect(created.statusCode,created.body).toBe(200);
    expect((await req("GET",entryUrl("user","nested/review"))).json().revision).toBe(created.json().revision);
    expect((await req("PUT",entryUrl("common","collision"),{expectedRevision:null,content:"denied"})).statusCode).toBe(403);
    expect((await req("GET","/api/context/prompts?scope=shared&cwd=/tmp")).statusCode).toBe(400);
    expect((await req("GET","/api/codex/prompts")).statusCode).toBe(404);
  },30000);

  it("isolates repository Prompt CRUD by authorized checkout, and rejects unscoped or read-only requests",async()=>{
    const ctx=createTestApp();contexts.push(ctx);const commonRoot=seedCommonContext(ctx);
    const projectRoot=fs.realpathSync.native(path.join(ctx.env.NEXUS_HOME));
    const repo=path.join(projectRoot,"prompt-repo");fs.mkdirSync(repo);
    const git=(cwd:string,...args:string[])=>execFileSync("git",args,{cwd,encoding:"utf8",stdio:["ignore","pipe","pipe"]}).trim();
    git(repo,"init","-b","main");git(repo,"-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","--allow-empty","-m","init");
    const project=ctx.store.createProject({workspaceId:"default",id:"prompts",name:"Prompts",primaryRoot:repo});
    const main=entryUrl("repo","review/changes",project.id,"primary");
    const first=await authed("PUT",ctx,main,{expectedRevision:null,content:"Main prompt\n"});
    expect(first.statusCode,first.body).toBe(200);
    expect(first.json().publication).toBe("current");
    for(const dir of [".agents/commands",".codex/prompts",".opencode/commands"])
      expect(fs.readFileSync(path.join(repo,dir,"review/changes.md"),"utf8")).toBe("Main prompt\n");
    const worktree=await authed("POST",ctx,"/api/projects/prompts/worktrees",{requestId:randomUUID(),folderName:"feature",branch:"feature",createBranch:true});
    expect(worktree.statusCode,worktree.body).toBe(201);
    const other=worktree.json().worktree.rootId;
    const secondary=entryUrl("repo","review/changes","prompts",other);
    expect((await authed("GET",ctx,secondary)).statusCode).toBe(404);
    expect((await authed("PUT",ctx,secondary,{expectedRevision:null,content:"Feature prompt\n"})).statusCode).toBe(200);
    expect((await authed("GET",ctx,main)).json().content).toBe("Main prompt\n");
    expect((await authed("GET",ctx,secondary)).json().content).toBe("Feature prompt\n");
    expect((await authed("GET",ctx,"/api/context/prompts?scope=repo&projectId=prompts&rootId=unknown")).statusCode).toBe(404);
    expect((await authed("GET",ctx,entryUrl("repo","review/changes"))).statusCode).toBe(400);
    expect((await authed("GET",ctx,entryUrl("user","review/changes","prompts",other))).statusCode).toBe(400);
    fs.writeFileSync(path.join(commonRoot,"prompts","common.md"),"Common\n");
    const shared=entryUrl("common","common");
    const common=await authed("GET",ctx,shared);
    expect(common.json().entry.editable).toBe(false);
    expect((await authed("PUT",ctx,shared,{expectedRevision:common.json().revision,content:"changed"})).statusCode).toBe(403);
    expect((await authed("DELETE",ctx,shared,{expectedRevision:common.json().revision,confirm:true})).statusCode).toBe(403);
    const readOnly=path.join(projectRoot,"read-only");fs.mkdirSync(readOnly);
    git(readOnly,"init","-b","main");
    ctx.store.upsertProjectRoot({workspaceId:"default",projectId:"prompts",path:readOnly,access:"read_only"});
    const roots=(await authed("GET",ctx,"/api/projects/prompts/roots")).json().roots;
    const readOnlyId=roots.find((r:{label:string})=>r.label==="read-only").rootId;
    const denied=entryUrl("repo","denied","prompts",readOnlyId);
    expect((await authed("PUT",ctx,denied,{expectedRevision:null,content:"denied"})).statusCode).toBe(403);
    expect(fs.existsSync(path.join(readOnly,".agents"))).toBe(false);
    const nested=path.join(repo,"nested");fs.mkdirSync(nested);
    ctx.store.createProject({workspaceId:"default",id:"nested",name:"Nested",primaryRoot:nested});
    expect((await authed("PUT",ctx,entryUrl("repo","outside","nested","primary"),{expectedRevision:null,content:"denied"})).statusCode).toBe(409);
    expect(fs.existsSync(path.join(repo,".agents/commands/outside.md"))).toBe(false);
    const outside=path.join(projectRoot,"outside.md");fs.writeFileSync(outside,"safe");
    fs.symlinkSync(outside,path.join(repo,".agents/commands/linked.md"));
    expect((await authed("PUT",ctx,entryUrl("repo","linked","prompts","primary"),{expectedRevision:null,content:"denied"})).statusCode).toBe(403);
    expect(fs.readFileSync(outside,"utf8")).toBe("safe");
  },30000);

});
