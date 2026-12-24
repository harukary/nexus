import fs from "node:fs";
import path from "node:path";
import {execFileSync} from "node:child_process";
import {afterEach,describe,expect,it,vi} from "vitest";
import {createTestApp,type TestAppContext} from "../../helpers/createTestApp.js";
import {serializeSubagentDefinition,SubagentStore} from "../../../src/context/subagent-definitions.js";

describe("canonical Custom Subagent definitions",()=>{
  const contexts:TestAppContext[]=[];
  afterEach(async()=>{while(contexts.length)await contexts.pop()!.close();});
  const headers={authorization:"Bearer test-token"};
  const metadata={description:"Review independently",backend:"codex",model:"fixture-model",reasoningEffort:"high",sandbox:"read-only"} as const;
  function setup(){
    const send=vi.fn(async()=>({threadId:"unexpected",turnId:"unexpected"}));
    const ctx=createTestApp({backend:{sendUserMessage:send,listConfiguredBackends:()=>["codex","opencode"],listModels:async({backend})=>({nextCursor:null,data:backend==="codex"?[
      {id:"fixture-model",model:"fixture-model",displayName:"Fixture",description:"",isDefault:true,
        supportedReasoningEfforts:[{reasoningEffort:"high",description:"High"}]}
    ]:[]})}});
    contexts.push(ctx);
    const base="/api/context/subagents";
    const commonRoot=path.join(ctx.env.NEXUS_HOME,"global");
    const userRoot=path.join(ctx.env.NEXUS_CONTEXT_HOME,"user");
    const content=serializeSubagentDefinition({...metadata,instructions:"Review only.\n"});
    function write(root:string,name:string,text=content){
      const file=path.join(root,"subagents",name+".md");
      fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,text);return file;
    }
    write(commonRoot,"reviewer");
    const url=(scope:string,name:string,projectId?:string,rootId?:string)=>base+"/entry?"+new URLSearchParams({scope,name,...(projectId&&rootId?{projectId,rootId}:{})});
    const request=(method:"GET"|"POST"|"PUT"|"DELETE",url:string,payload?:unknown,auth=headers)=>
      ctx.app.inject({method,url,headers:auth,...(payload!==undefined?{payload:payload as object}:{})});
    const createBody={metadata,instructions:"Review files.\n",expectedRevision:null};
    return {ctx,base,commonRoot,userRoot,write,url,request,createBody,send,content};
  }
  it("uses a single Markdown source, paired-mobile read/write, exact revisions, and separate availability",async()=>{
    const {ctx,base,userRoot,url,request,createBody,send}=setup();
    const pairing=await request("POST","/api/devices/pairing",{origin:"https://fixture.test"});
    const paired=await ctx.app.inject({method:"POST",url:"/api/devices/pair",payload:{serverId:pairing.json().serverId,code:pairing.json().code,deviceName:"Fixture",platform:"android"}});
    expect(paired.statusCode,paired.body).toBe(201);
    const mobile={authorization:"Bearer "+paired.json().token};
    const req=(method:"GET"|"PUT"|"DELETE",endpoint:string,payload?:unknown)=>request(method,endpoint,payload,mobile);
    expect((await ctx.app.inject({url:base+"?scope=shared"})).statusCode).toBe(401);
    const list=await req("GET",base+"?scope=shared");
    expect(list.statusCode,list.body).toBe(200);
    expect(list.json().items).toEqual([expect.objectContaining({name:"reviewer",scope:"common",editable:false,metadata,problem:null})]);
    expect(list.body).not.toContain(ctx.env.NEXUS_HOME);
    const common=await req("GET",url("common","reviewer"));
    expect(common.json()).toMatchObject({definition:{...metadata,instructions:"Review only.\n"},availability:"available",problem:null});
    expect((await req("PUT",url("common","reviewer"),createBody)).statusCode).toBe(403);
    expect((await req("PUT",url("user","reviewer"),createBody)).json()).toEqual({error:"subagent_name_reserved"});
    const created=await req("PUT",url("user","researcher"),createBody);
    expect(created.statusCode,created.body).toBe(200);
    const detail=created.json();
    expect(detail).toMatchObject({entry:{name:"researcher",scope:"user",editable:true},definition:{...metadata,instructions:createBody.instructions},availability:"available"});
    const file=path.join(userRoot,"subagents","researcher.md");
    expect(fs.readFileSync(file,"utf8")).toBe(detail.content);
    expect(fs.existsSync(path.join(ctx.env.CODEX_HOME,"subagents","researcher.md"))).toBe(false);
    expect((await req("PUT",url("user","researcher"),createBody)).statusCode).toBe(409);
    const edited=await req("PUT",url("user","researcher"),{...createBody,metadata:{...metadata,model:"unknown-model"},expectedRevision:detail.revision});
    expect(edited.statusCode,edited.body).toBe(200);
    expect(edited.json().availability).toBe("model_unavailable");
    expect((await req("DELETE",url("user","researcher"),{confirm:true,expectedRevision:detail.revision})).statusCode).toBe(409);
    expect((await req("DELETE",url("user","researcher"),{confirm:true,expectedRevision:edited.json().revision})).json()).toEqual({status:"deleted"});
    expect(fs.existsSync(file)).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect((await request("POST","/api/tasks",{command:["echo","unexpected"]},mobile)).statusCode).toBe(403);
  });
  it("keeps malformed and conflicting definitions visible for repair and rejects unsupported settings",async()=>{
    const {ctx,base,commonRoot,userRoot,write,url,request,createBody}=setup();
    write(userRoot,"reviewer");
    write(userRoot,"broken","Missing frontmatter");
    const result=await request("GET",base+"?scope=shared");
    expect(result.json().items).toEqual(expect.arrayContaining([
      expect.objectContaining({name:"reviewer",scope:"common",problem:"conflict"}),
      expect.objectContaining({name:"reviewer",scope:"user",problem:"conflict"}),
      expect.objectContaining({name:"broken",scope:"user",problem:"invalid",metadata:null})
    ]));
    const broken=await request("GET",url("user","broken"));
    expect(broken.json()).toMatchObject({problem:"invalid",definition:null,content:"Missing frontmatter"});
    expect((await request("PUT",url("user","broken"),{...createBody,expectedRevision:broken.json().revision})).statusCode).toBe(200);
    for(const bad of [
      {...createBody,metadata:{...metadata,backend:"opencode",reasoningEffort:"high"}},
      {...createBody,metadata:{...metadata,backend:"antigravity",reasoningEffort:"ultra"}},
      {...createBody,metadata:{...metadata,model:"--invalid"}},
      {...createBody,metadata:{...metadata,command:["sh","-c","exit"]}},
      {...createBody,instructions:" "}
    ])expect((await request("PUT",url("user","invalid"),bad)).statusCode).toBe(400);
    const store=new SubagentStore({nexusContextHome:ctx.env.NEXUS_CONTEXT_HOME,commonContextRoot:commonRoot});
    const found=store.read({cwd:ctx.env.NEXUS_HOME,scope:"user",name:"reviewer"});
    expect(()=>store.resolve({cwd:ctx.env.NEXUS_HOME,scope:"user",name:"reviewer",revision:found.revision})).toThrow("Conflicting shared Subagents");
    const repaired=await request("DELETE",url("user","reviewer"),{confirm:true,expectedRevision:found.revision});
    expect(repaired.statusCode).toBe(200);
    const common=store.read({cwd:ctx.env.NEXUS_HOME,scope:"common",name:"reviewer"});
    expect(store.resolve({cwd:ctx.env.NEXUS_HOME,scope:"common",name:"reviewer",revision:common.revision}).definition.model).toBe(metadata.model);
    expect(()=>store.resolve({cwd:ctx.env.NEXUS_HOME,scope:"common",name:"reviewer",revision:"a".repeat(64)})).toThrow("changed");
  });
  it("isolates repository definitions to exact registered checkouts and rejects symlinks or raw cwd",async()=>{
    const {ctx,base,url,request,createBody,content}=setup();
    const project=path.join(ctx.env.NEXUS_HOME,"project");
    fs.mkdirSync(project);execFileSync("git",["init","-b","main",project],{stdio:"ignore"});
    ctx.store.createProject({workspaceId:"default",id:"repo",name:"Fixture",primaryRoot:project});
    const repoURL=url("repo","reviewer","repo","primary");
    const saved=await request("PUT",repoURL,createBody);
    expect(saved.statusCode,saved.body).toBe(200);
    expect(saved.json().definition.instructions).toBe(createBody.instructions);
    expect(fs.readFileSync(path.join(project,".agents","subagents","reviewer.md"),"utf8")).toBe(saved.json().content);
    expect((await request("GET",url("common","reviewer"))).json().definition.instructions).toBe("Review only.\n");
    expect((await request("GET",base+"?scope=repo&projectId=repo&rootId=primary")).json().items).toMatchObject([{name:"reviewer",scope:"repo"}]);
    expect((await request("GET",url("repo","reviewer","repo","missing"))).statusCode).toBe(404);
    expect((await request("GET",url("user","reviewer")+"...")).statusCode).toBe(404);
    expect((await request("GET",base+"?scope=shared&cwd="+encodeURIComponent(project))).statusCode).toBe(400);
    const nested=path.join(project,"nested");fs.mkdirSync(nested);
    ctx.store.createProject({workspaceId:"default",id:"nested",name:"Nested",primaryRoot:nested});
    expect((await request("GET",url("repo","reviewer","nested","primary"))).statusCode).toBe(409);
    const outside=path.join(ctx.env.NEXUS_HOME,"outside.md");fs.writeFileSync(outside,content);
    fs.symlinkSync(outside,path.join(project,".agents","subagents","linked.md"));
    expect((await request("GET",url("repo","linked","repo","primary"))).statusCode).toBe(403);
    expect((await request("PUT",url("repo","linked","repo","primary"),createBody)).statusCode).toBe(403);
    expect(fs.readFileSync(outside,"utf8")).toBe(content);
    expect((await request("PUT",url("repo","nested/name","repo","primary"),createBody)).statusCode).toBe(400);
  });
});
