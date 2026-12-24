import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { registerProjectDetailRoutes, githubRepository } from "../../src/server/http/routes/project-detail-routes.js";
import { SqliteStore } from "../../src/storage/sqlite.js";
import { applyTestMigrations } from "../helpers/migrations.js";
import { isMobileOperatorRouteAllowed } from "../../src/server/http/device-auth.js";
import type { ConversationService } from "../../src/conversations/service.js";
const run=promisify(execFile);

describe("project detail routes",()=>{
  it("accepts only github.com origin repositories",()=>{
    for(const value of ["https://github.com/owner/repo.git","git@github.com:owner/repo.git","ssh://git@github.com/owner/repo"])expect(githubRepository(value)).toBe("owner/repo");
    for(const value of ["https://github.com.evil.test/owner/repo","https://github.com/owner/../repo","https://github.com/owner/repo?x=1","file:///tmp/repo","https://user@github.com/owner/repo"])expect(githubRepository(value)).toBeNull();
  });
  it("pages scoped GitHub items, opens a project-bound draft, and checks out PR heads in isolated worktrees",async()=>{
    const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"nexus-project-detail-")));
    const root=path.join(dir,"repo");fs.mkdirSync(root);
    const store=new SqliteStore(":memory:");applyTestMigrations(store);
    const app=Fastify();
    const notify=vi.fn();
    const git=async(args:string[])=>(await run("git",args,{cwd:root})).stdout.trim();
    try {
      await git(["init","-b","main"]);
      await git(["-c","user.email=fixture@example.invalid","-c","user.name=Fixture","commit","--allow-empty","-m","fixture"]);
      const head=await git(["rev-parse","HEAD"]);
      await git(["update-ref","refs/pull/2/head",head]);
      store.createProject({workspaceId:"default",id:"project",name:"Fixture",primaryRoot:root});
      const create=vi.fn(({projectId,workingDir}:{projectId:string;workingDir?:string})=>{
        const record=store.conversations.ensure("default","conv_"+create.mock.calls.length);
        store.bindConversationProject({workspaceId:"default",conversationId:record.conversationId,projectId,workingDir:workingDir??root});
        return record;
      });
      const item={number:1,title:"Improve navigation",state:"open",body:"## Goal",updated_at:"2026-12-03T00:00:00Z",user:{login:"fixture"}};
      const pull={...item,number:2,title:"Test PR",head:{sha:head}};
      const command=vi.fn(async(cwd:string,exe:"git"|"gh",args:string[])=>{
        expect(cwd).toBe(fs.realpathSync(root));
        if(exe==="git"){
          if(args[0]==="remote")return "https://github.com/fixture/project.git";
          if(args[0]==="fetch")return git(args.map(arg=>arg==="origin"?root:arg));
          return git(args);
        }
        const endpoint=args.at(-1)!;
        expect(endpoint.startsWith("repos/fixture/project/")).toBe(true);
        if(endpoint.includes("/comments?"))return JSON.stringify([{id:4,body:"Review",created_at:item.updated_at,user:{login:"fixture"}}]);
        if(endpoint.includes("issues?"))return JSON.stringify([item,{...pull,pull_request:{}}]);
        if(endpoint.includes("pulls?"))return JSON.stringify([pull]);
        if(endpoint.endsWith("issues/1"))return JSON.stringify(item);
        if(endpoint.endsWith("pulls/2"))return JSON.stringify(pull);
        throw new Error("unexpected endpoint");
      });
      registerProjectDetailRoutes(app,{store,workspaceId:"default",service:{create} as unknown as ConversationService,notifyChanged:notify,runCommand:command});
      const url="/api/projects/project";
      expect(isMobileOperatorRouteAllowed("GET",url+"/github")).toBe(true);
      expect(isMobileOperatorRouteAllowed("POST",url+"/github/pulls/2/work")).toBe(true);
      expect((await app.inject({url:"/api/projects/unknown/github?kind=issues"})).statusCode).toBe(404);
      expect((await app.inject({url:url+"/github?kind=issues&repo=other/repo"})).statusCode).toBe(400);
      const page=await app.inject({url:url+"/github?kind=issues"});
      expect(page.statusCode).toBe(200);
      expect(page.json()).toMatchObject({repository:"fixture/project",items:[{number:1,title:item.title}],nextPage:null});
      expect(page.json().items[0]).not.toHaveProperty("body");
      expect((await app.inject({url:url+"/github/issues/1"})).json()).toMatchObject({body:"## Goal",comments:[{body:"Review"}]});
      const issueId=randomUUID(),prId=randomUUID();
      const issue=await app.inject({method:"POST",url:url+"/github/issues/1/work",payload:{requestId:issueId}});
      expect(issue.statusCode).toBe(201);
      expect(issue.json().draft).toContain("https://github.com/fixture/project/issues/1");
      expect(create).toHaveBeenCalledWith({projectId:"project"});
      const pr=await app.inject({method:"POST",url:url+"/github/pulls/2/work",payload:{requestId:prId}});
      expect(pr.statusCode).toBe(201);
      const binding=store.getConversationProjectBinding({workspaceId:"default",conversationId:pr.json().conversationId})!;
      expect(binding.workingDir).toContain("/.worktree/pr-2-");
      expect(await git(["rev-parse","--abbrev-ref","HEAD"])).toBe("main");
      expect((await run("git",["rev-parse","HEAD"],{cwd:binding.workingDir})).stdout.trim()).toBe(head);
      expect(notify).toHaveBeenCalledTimes(2);
      expect((await app.inject({url:url+"/worktree-operations/"+prId})).json()).toMatchObject({status:"succeeded",result:pr.json()});
      expect((await app.inject({method:"POST",url:url+"/github/pulls/2/work",payload:{requestId:prId}})).json()).toEqual(pr.json());
      expect((await app.inject({method:"POST",url:url+"/github/issues/1/work",payload:{requestId:prId}})).statusCode).toBe(409);
      expect((await app.inject({method:"POST",url:url+"/github/issues/1/work",payload:{requestId:issueId}})).json()).toEqual(issue.json());
      expect(create).toHaveBeenCalledTimes(2);
      expect(fs.readdirSync(path.join(root,".worktree"))).toHaveLength(1);
      // Force an ambiguous failure after the real checkout but before the
      // Thread exists. Its receipt must prevent automatic duplicate checkout.
      create.mockImplementationOnce(()=>{throw new Error("fixture storage interruption");});
      const lostId=randomUUID();
      const lost=await app.inject({method:"POST",url:url+"/github/pulls/2/work",payload:{requestId:lostId}});
      expect(lost.statusCode).toBe(409);
      expect((await app.inject({url:url+"/worktree-operations/"+lostId})).json()).toMatchObject({status:"interrupted",error:"worktree_operation_unconfirmed"});
      expect(fs.readdirSync(path.join(root,".worktree"))).toHaveLength(2);
      expect((await app.inject({method:"POST",url:url+"/github/pulls/2/work",payload:{requestId:lostId}})).statusCode).toBe(409);
      expect(fs.readdirSync(path.join(root,".worktree"))).toHaveLength(2);
      expect(create).toHaveBeenCalledTimes(3);
      // A replaced managed parent is not a valid worktree destination.
      const managed=path.join(root,".worktree");
      const relocated=path.join(root,"relocated");
      fs.renameSync(managed,relocated);
      fs.symlinkSync(relocated,managed);
      const denied=await app.inject({method:"POST",url:url+"/github/pulls/2/work",payload:{requestId:randomUUID()}});
      expect(denied.statusCode).toBe(409);
      expect(denied.json()).toEqual({error:"worktree_destination_unavailable"});
      expect(fs.readdirSync(relocated)).toHaveLength(2);
      fs.unlinkSync(managed);fs.renameSync(relocated,managed);
      const skills=path.join(root,".agents","skills");fs.mkdirSync(path.join(skills,"local"),{recursive:true});
      fs.writeFileSync(path.join(skills,"local","SKILL.md"),"---\nname: local\ndescription: fixture skill\n---\n# Skill");
      fs.mkdirSync(path.join(dir,"external"));fs.writeFileSync(path.join(dir,"external","SKILL.md"),"outside");
      fs.symlinkSync(path.join(dir,"external"),path.join(skills,"outside"));
      expect((await app.inject({url:url+"/context/primary/skills"})).json()).toMatchObject({skills:[{name:"local",description:"fixture skill",origin:"repository"}],creationToken:expect.any(String)});
      const packageRoot=path.join(skills,"local");
      fs.mkdirSync(path.join(packageRoot,"references"));
      fs.writeFileSync(path.join(packageRoot,"references","guide.md"),"# Guide\nneedle");
      fs.writeFileSync(path.join(packageRoot,".env"),"secret fixture");
      fs.symlinkSync(path.join(dir,"external"),path.join(packageRoot,"linked"));
      const files=url+"/context/primary/skills/local/files";
      expect(isMobileOperatorRouteAllowed("GET",files+"/content")).toBe(true);
      expect(isMobileOperatorRouteAllowed("POST",files+"/content")).toBe(false);
      expect((await app.inject({url:files})).json().entries.map((entry:{name:string})=>entry.name)).toEqual(["references","SKILL.md"]);
      expect((await app.inject({url:files+"/content?path=references%2Fguide.md"})).json().lines).toContain("needle");
      expect((await app.inject({url:files+"/search?mode=content&q=needle"})).json().matches).toEqual([expect.objectContaining({path:"references/guide.md"})]);
      expect((await app.inject({url:files+"/download?path=references%2Fguide.md"})).body).toBe("# Guide\nneedle");
      for(const target of [".env","linked/SKILL.md","../outside/SKILL.md","%2Fetc%2Fpasswd"]){
        const encoded=encodeURIComponent(target);
        expect((await app.inject({url:files+"/content?path="+encoded,headers:{"x-nexus-reveal-sensitive":"true"}})).statusCode).toBeGreaterThanOrEqual(400);
        expect((await app.inject({url:files+"/download?path="+encoded,headers:{"x-nexus-reveal-sensitive":"true"}})).statusCode).toBeGreaterThanOrEqual(400);
      }
      expect((await app.inject({url:files+"/content?path=SKILL.md"})).json().lines).toContain("# Skill");
      expect((await app.inject({url:url+"/context/primary/skills/outside/files"})).statusCode).toBe(404);
    }finally{await app.close();store.close();fs.rmSync(dir,{recursive:true,force:true});}
  },30000);
});
