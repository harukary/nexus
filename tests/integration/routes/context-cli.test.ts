import fs from "node:fs";
import path from "node:path";
import {execFile,execFileSync} from "node:child_process";
import {describe,expect,it,vi} from "vitest";
import {createTestApp} from "../../helpers/createTestApp.js";
import {loadNexusConfig,writeNexusConfig,nexusConfigSchema} from "../../../src/config/product-config.js";

describe("Canonical Context and diagnostics CLI",()=>{
  it("manages exact definitions, publishes and reads back modes, and keeps diagnostic payloads private",async()=>{
    const send=vi.fn(async()=>({threadId:"unexpected",turnId:"unexpected"}));
    const ctx=createTestApp({backend:{sendUserMessage:send,listConfiguredBackends:()=>["codex","opencode"],
      listModels:async()=>({data:[{id:"fixture",model:"fixture",displayName:"Fixture",description:"",isDefault:true,
        supportedReasoningEfforts:[{reasoningEffort:"high",description:"High"}]}],nextCursor:null})}});
    try{
      const root=path.join(ctx.env.NEXUS_HOME,"global");
      const skill=path.join(root,"skills","demo");
      fs.mkdirSync(skill,{recursive:true});
      fs.mkdirSync(path.join(root,"skills","browser"),{recursive:true});
      fs.mkdirSync(path.join(root,"prompts"),{recursive:true});
      fs.writeFileSync(path.join(root,"AGENTS.md"),"Common agents\n");
      for(const name of ["demo","browser"])fs.writeFileSync(path.join(root,"skills",name,"SKILL.md"),"---\nname: "+name+"\ndescription: fixture\n---\n");
      fs.writeFileSync(path.join(root,"prompts","reserved.md"),"Common only\n");
      const loaded=loadNexusConfig({nexusHome:ctx.env.NEXUS_HOME});
      const config=nexusConfigSchema.parse(loaded.config??{});
      config.features.browser=false;
      writeNexusConfig(loaded.path,config);
      const origin=await ctx.app.listen({host:"127.0.0.1",port:0});
      const env={...process.env,NEXUS_HOME:ctx.env.NEXUS_HOME,NEXUS_CONTEXT_HOME:ctx.env.NEXUS_CONTEXT_HOME,
        NEXUS_BASE_URL:origin,GATEWAY_AUTH_TOKEN:"test-token"};
      function run(args:string[],input?:object):Promise<{code:number;stdout:string;stderr:string}>{
        return new Promise((resolve,reject)=>{
          const child=execFile(path.resolve("bin/nexusctl"),args,{env,timeout:75_000,maxBuffer:2*1024*1024},(err,stdout,stderr)=>{
            if(err&&typeof err.code!=="number"){reject(err);return;}
            resolve({code:err?.code as number??0,stdout,stderr});
          });
          child.stdin?.on("error",()=>undefined);
          child.stdin?.end(input?JSON.stringify(input):undefined);
        });
      }
      const good=async(args:string[],input?:object)=>{
        const result=await run(args,input);expect(result.code,result.stderr).toBe(0);return JSON.parse(result.stdout);
      };
      const deny=async(code:string,args:string[],input?:object)=>{
        const result=await run(args,input);expect(result.code).not.toBe(0);expect(result.stderr).toContain(code);
      };
      const shared=await good(["context","shared"]);
      expect(shared.skills.items.map((s:{name:string})=>s.name)).toEqual(["browser","demo"]);
      const mode=await good(["skills","set","demo","manual","--expected-revision",shared.skills.revision]);
      expect(mode).toMatchObject({name:"demo",mode:"manual",lifecycle:{saved:true,published:true,runtime:{
        codex:{status:"catalog_reloaded"},opencode:{status:"future_sessions"}}}});
      expect(loadNexusConfig({nexusHome:ctx.env.NEXUS_HOME}).config?.skills.overrides.demo).toBe("manual");
      await deny("shared_context_revision_conflict",["skills","disable","demo","--expected-revision",shared.skills.revision]);
      await deny("skill_disabled_by_host_feature",["skills","enable","browser"]);
      await deny("managed_skill_missing_or_ambiguous",["skills","enable","unknown"]);
      expect(loadNexusConfig({nexusHome:ctx.env.NEXUS_HOME}).config?.features.browser).toBe(false);

      const promptList=await good(["context","prompts","--scope","shared"]);
      expect(promptList.items).toEqual([expect.objectContaining({name:"reserved",scope:"common",editable:false})]);
      const save=["context","prompt-save","nested/review","--scope","user","--stdin"];
      const first=await good(save,{content:"Private fixture\n",expectedRevision:null});
      expect(first.publication).toBe("current");
      const source=path.join(ctx.env.NEXUS_CONTEXT_HOME,"user","prompts","nested","review.md");
      const generated=path.join(ctx.env.CODEX_HOME,"prompts","nested","review.md");
      expect(fs.readFileSync(source,"utf8")).toBe("Private fixture\n");
      expect(fs.readFileSync(generated,"utf8")).toBe("Private fixture\n");
      expect((await good(["context","prompt","nested/review","--scope","user"])).revision).toBe(first.revision);
      await deny("prompt_revision_conflict",save,{content:"Duplicate",expectedRevision:null});
      const second=await good(save,{content:"Edited\n",expectedRevision:first.revision});
      const del=["context","prompt-delete","nested/review","--scope","user","--expected-revision"];
      await deny("--confirm true",[...del,second.revision]);
      await deny("prompt_revision_conflict",[...del,first.revision,"--confirm","true"]);
      expect(await good([...del,second.revision,"--confirm","true"])).toEqual({status:"deleted",publication:"current"});
      expect(fs.existsSync(source)).toBe(false);expect(fs.existsSync(generated)).toBe(false);
      await deny("read-only",["context","prompt-save","reserved","--scope","common","--stdin"],{content:"No",expectedRevision:null});
      await deny("Project and root IDs",["context","prompts","--scope","repo"]);

      const project=path.join(ctx.env.NEXUS_HOME,"checkout");
      fs.mkdirSync(project);
      execFileSync("git",["init","-b","main",project],{stdio:"ignore"});
      ctx.store.createProject({workspaceId:"default",id:"fixture",name:"Fixture",primaryRoot:project});
      const repoScope=["--scope","repo","--projectId","fixture","--rootId","primary"];
      const repo=await good(["context","prompt-save","review",...repoScope,"--stdin"],{content:"Checkout only\n",expectedRevision:null});
      expect(repo.publication).toBe("current");
      for(const dir of [".agents/commands",".codex/prompts",".opencode/commands"])
        expect(fs.readFileSync(path.join(project,dir,"review.md"),"utf8")).toBe("Checkout only\n");

      const metadata={description:"Review independently",backend:"codex",model:"fixture",reasoningEffort:"high",sandbox:"read-only"};
      const roleSave=["subagents","definition-save","reviewer","--scope","user","--stdin"];
      const role=await good(roleSave,{metadata,instructions:"Review only.\n",expectedRevision:null});
      expect(role).toMatchObject({entry:{scope:"user",name:"reviewer"},availability:"available",definition:{...metadata,instructions:"Review only.\n"}});
      expect((await good(["subagents","definition","reviewer","--scope","user"])).revision).toBe(role.revision);
      expect((await good(["subagents","definitions","--scope","shared"])).items).toEqual([expect.objectContaining({name:"reviewer"})]);
      await deny("subagent_revision_conflict",roleSave,{metadata,instructions:"Stale",expectedRevision:null});
      expect(await good(["subagents","definition-delete","reviewer","--scope","user","--expected-revision",role.revision,"--confirm","true"])).toEqual({status:"deleted"});
      expect(fs.existsSync(path.join(ctx.env.NEXUS_CONTEXT_HOME,"user","subagents","reviewer.md"))).toBe(false);
      expect(send).not.toHaveBeenCalled();

      ctx.store.addEventLog({workspaceId:"default",source:"system",eventType:"fixture.private",payloadJson:JSON.stringify({private:"fixture-private-value"})});
      const events=await good(["host","events","--source","system","--event-type","fixture.private","--limit","1"]);
      expect(events).toEqual([{id:expect.any(Number),workspaceId:"default",source:"system",eventType:"fixture.private",createdAt:expect.any(String)}]);
      await deny("Event limit",["host","events","--limit","501"]);
      await deny("Invalid event source",["host","events","--source","arbitrary"]);
    }finally{await ctx.close();}
  },150_000);
});
