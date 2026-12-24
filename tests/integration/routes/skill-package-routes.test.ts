import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {afterEach,describe,expect,it,vi} from "vitest";
import {createTestApp,type TestAppContext} from "../../helpers/createTestApp.js";

const trash=vi.hoisted(()=>({source:"",destination:"",calls:0}));
// Exercise the real revision, authorization and subtree guards without touching the user's OS Trash.
vi.mock("node:child_process",async importOriginal=>{
  const actual=await importOriginal<typeof import("node:child_process")>();
  return {...actual,spawnSync:(command:string,args?:readonly string[],options?:unknown)=>{
    if(command==="/usr/bin/osascript"&&args?.[3]?.includes("trashItemAtURL")){
      if(!trash.source||args[4]!==trash.source)throw new Error("unexpected fixture trash");
      fs.renameSync(trash.source,trash.destination);trash.calls++;
      return {status:0,signal:null,pid:0,output:[],stdout:Buffer.alloc(0),stderr:Buffer.alloc(0)};
    }
    return (actual.spawnSync as (...args:unknown[])=>unknown)(command,args,options);
  }};
});
const contexts:TestAppContext[]=[];
afterEach(async()=>{for(const ctx of contexts.splice(0))await ctx.close();trash.source="";trash.destination="";trash.calls=0;});
async function fixture(){
  const ctx=createTestApp({backend:{listConfiguredBackends:()=>["codex","claude","opencode"]}});
  contexts.push(ctx);
  const common=path.join(ctx.env.NEXUS_HOME,"global"),user=path.join(ctx.env.NEXUS_CONTEXT_HOME,"user");
  fs.mkdirSync(path.join(common,"skills","common-demo"),{recursive:true});
  fs.mkdirSync(path.join(common,"prompts"),{recursive:true});
  fs.writeFileSync(path.join(common,"AGENTS.md"),"# Common\n");
  fs.writeFileSync(path.join(common,"skills","common-demo","SKILL.md"),"---\nname: common-demo\ndescription: Common\n---\nBody\n");
  const admin={authorization:"Bearer test-token"};
  const pairing=await ctx.app.inject({method:"POST",url:"/api/devices/pairing",headers:admin,payload:{origin:"https://fixture.test"}});
  const paired=await ctx.app.inject({method:"POST",url:"/api/devices/pair",payload:{serverId:pairing.json().serverId,code:pairing.json().code,deviceName:"Fixture",platform:"android"}});
  expect(paired.statusCode,paired.body).toBe(201);
  const req=(method:"GET"|"POST"|"DELETE"|"PATCH",url:string,payload?:Record<string,unknown>)=>ctx.app.inject({method,url,headers:{authorization:"Bearer "+paired.json().token},...(payload?{payload}:{})});
  return {ctx,common,user,req};
}
const shared="/api/context/shared/skills";
const catalog="/api/context/shared";
const draft={name:"private-demo",description:"Private fixture",instructions:"# Instructions\nUse fixtures only.\n"};
const skillText="---\nname: private-demo\ndescription: Updated\n---\nUpdated instructions\n";

describe("canonical Skill packages",()=>{
  it("creates a User package, edits SKILL.md and associated files, publishes and reads back; Common stays read-only",async()=>{
    const {ctx,common,user,req}=await fixture();
    const before=await req("GET",catalog);
    expect(before.statusCode,before.body).toBe(200);
    const rootToken=before.json().skills.creationToken;
    expect(rootToken).toMatch(/^[a-f0-9]{64}$/);
    for(const name of ["common-demo","../outside",".env"]){
      const denied=await req("POST",shared,{...draft,name,rootToken});
      expect([400,403,409],denied.body).toContain(denied.statusCode);
    }
    const system=path.join(ctx.env.CODEX_HOME,"skills",".system","system-demo");
    fs.mkdirSync(system,{recursive:true});
    fs.writeFileSync(path.join(system,"SKILL.md"),"---\nname: system-demo\ndescription: System\n---\nBody\n");
    expect((await req("POST",shared,{...draft,name:"system-demo",rootToken})).statusCode).toBe(409);
    const created=await req("POST",shared,{...draft,rootToken});
    expect(created.statusCode,created.body).toBe(201);
    expect(created.json()).toMatchObject({name:draft.name,context:{published:true,runtime:{codex:{status:"catalog_reloaded"},opencode:{status:"future_sessions"}}}});
    const source=path.join(user,"skills",draft.name);
    const roots=[ctx.env.CODEX_HOME,ctx.env.CLAUDE_HOME,ctx.env.OPENCODE_HOME];
    const pathIn=(home:string,rel:string)=>path.join(home,"skills",draft.name,rel);
    expect(fs.readFileSync(path.join(source,"SKILL.md"),"utf8")).toContain(draft.instructions.trim());
    for(const home of roots)expect(fs.readFileSync(pathIn(home,"SKILL.md"),"utf8")).toContain(draft.instructions.trim());
    expect((await req("POST",shared,{...draft,rootToken})).statusCode).toBe(409);
    const currentItems=(await req("GET",catalog)).json().skills.items;
    const userId=currentItems.find((item:{name:string})=>item.name===draft.name).packageId;
    const commonId=currentItems.find((item:{name:string})=>item.name==="common-demo").packageId;
    const files=shared+"/"+userId+"/files";
    const listing=await req("GET",files);
    const token=listing.json().write.rootToken;
    const editUrl=files+"/editable?"+new URLSearchParams({path:"SKILL.md",rootId:"primary",rootToken:token});
    const edit=await req("GET",editUrl);
    expect(edit.statusCode,edit.body).toBe(200);
    const mutate=(payload:Record<string,unknown>)=>req("POST",files+"/mutate",{rootId:"primary",rootToken:token,...payload});
    for(const text of ["invalid","---\nname: other\ndescription: Bad\n---\nBody\n",
      '---\nname: "private-\\u0064emo"\ndescription: Escaped name\n---\nBody\n',
      '---\nname: private-demo\n"description": Quoted key\n---\nBody\n']){
      expect((await mutate({action:"save",path:"SKILL.md",revision:edit.json().revision,text})).statusCode).toBe(400);
    }
    const saved=await mutate({action:"save",path:"SKILL.md",revision:edit.json().revision,text:skillText});
    expect(saved.statusCode,saved.body).toBe(200);expect(saved.json().context.published).toBe(true);
    expect((await mutate({action:"save",path:"SKILL.md",revision:edit.json().revision,text:skillText})).statusCode).toBe(409);
    for(const home of roots)expect(fs.readFileSync(pathIn(home,"SKILL.md"),"utf8")).toContain("Updated instructions");
    expect((await mutate({action:"create-directory",path:"references"})).statusCode).toBe(200);
    const reference=await mutate({action:"upload",path:"references/guide.md",contentBase64:Buffer.from("Guide text").toString("base64")});
    expect(reference.statusCode,reference.body).toBe(200);expect(reference.json().context.published).toBe(true);
    for(const home of roots)expect(fs.readFileSync(pathIn(home,"references/guide.md"),"utf8")).toBe("Guide text");
    expect((await mutate({action:"create-file",path:"references/SKILL.md"})).statusCode).toBe(403);
    expect((await mutate({action:"create-file",path:".env"})).statusCode).toBe(403);
    expect((await mutate({action:"create-file",path:"../escape"})).statusCode).toBe(400);
    const current=(await req("GET",files)).json().write.entries.find((entry:{path:string})=>entry.path==="SKILL.md");
    expect((await mutate({action:"move",path:"SKILL.md",destination:"other.md",revision:current.revision})).statusCode).toBe(403);
    const commonFiles=shared+"/"+commonId+"/files";
    expect((await req("GET",commonFiles)).json()).not.toHaveProperty("write");
    expect((await req("POST",commonFiles+"/mutate",{rootId:"primary",rootToken:token,action:"create-file",path:"reference.md"})).statusCode).toBe(403);
    expect((await req("DELETE",shared+"/"+commonId+"/package",{expectedRevision:"a".repeat(64),confirm:true})).statusCode).toBe(403);
    expect(fs.readdirSync(path.join(common,"skills","common-demo"))).toEqual(["SKILL.md"]);

    // Failed publication must not lose the already-confirmed source edit.
    const blocked=path.join(ctx.env.CLAUDE_HOME,"skills",draft.name,"references","guide.md");
    fs.unlinkSync(blocked);fs.symlinkSync(path.join(source,"references","guide.md"),blocked);
    const refEdit=await req("GET",files+"/editable?"+new URLSearchParams({path:"references/guide.md",rootId:"primary",rootToken:token}));
    const partial=await mutate({action:"save",path:"references/guide.md",revision:refEdit.json().revision,text:"Revised guide"});
    expect(partial.statusCode,partial.body).toBe(200);
    expect(partial.json().context.published).toBe(false);
    expect(fs.readFileSync(path.join(source,"references/guide.md"),"utf8")).toBe("Revised guide");
    fs.unlinkSync(blocked);
    const retried=await req("POST",shared+"/publish",{});
    expect(retried.statusCode,retried.body).toBe(200);
    expect(retried.json().context.published).toBe(true);
    for(const home of roots)expect(fs.readFileSync(pathIn(home,"references/guide.md"),"utf8")).toBe("Revised guide");
  },30000);

  it("keeps conflicting sources individually addressable without enabling either by name",async()=>{
    const {ctx,user,common,req}=await fixture();
    const duplicate=path.join(user,"skills","group","common-demo");
    fs.mkdirSync(duplicate,{recursive:true});
    fs.writeFileSync(path.join(duplicate,"SKILL.md"),"---\nname: common-demo\ndescription: User duplicate\n---\nUser source\n");
    const second=path.join(user,"skills","other","common-demo");
    fs.mkdirSync(second,{recursive:true});
    fs.writeFileSync(path.join(second,"SKILL.md"),"---\nname: common-demo\ndescription: Other duplicate\n---\nOther source\n");
    const malformed=path.join(user,"skills","repair-me");
    fs.mkdirSync(malformed,{recursive:true});
    fs.writeFileSync(path.join(malformed,"SKILL.md"),"---\nname: wrong-name\ndescription: Repairable\n---\nInvalid identity\n");

    const before=(await req("GET",catalog)).json().skills;
    const items=before.items.filter((item:{name:string})=>item.name==="common-demo");
    expect(items).toHaveLength(3);
    expect(new Set(items.map((item:{packageId:string})=>item.packageId)).size).toBe(3);
    expect(items.every((item:{problem:string})=>item.problem==="name_conflict")).toBe(true);
    expect(before.items.find((item:{name:string})=>item.name==="repair-me").problem).toBe("invalid_definition");
    const original=items.find((item:{origin:string})=>item.origin==="common");
    const selected=items.find((item:{sourcePath:string})=>item.sourcePath==="group/common-demo");
    const sibling=items.find((item:{sourcePath:string})=>item.sourcePath==="other/common-demo");
    const urls=(id:string)=>shared+"/"+id;
    for(const item of items){
      expect((await req("PATCH",urls(item.packageId),{expectedRevision:before.revision,mode:"disabled"})).statusCode).toBe(409);
      expect((await req("GET",urls(item.packageId)+"/package")).json().publication).toEqual({codex:"conflict",claude:"conflict",opencode:"conflict"});
    }
    expect((await req("GET",shared+"/common-demo/files")).statusCode).toBe(404);
    expect((await req("DELETE",shared+"/common-demo/package",{expectedRevision:"a".repeat(64),confirm:true})).statusCode).toBe(404);
    expect((await req("GET",urls(original.packageId)+"/files")).json()).not.toHaveProperty("write");
    expect((await req("GET",urls(selected.packageId)+"/files/content?path=SKILL.md")).json().lines).toContain("User source");
    expect((await req("GET",urls(sibling.packageId)+"/files/content?path=SKILL.md")).json().lines).toContain("Other source");

    const removal=(await req("GET",urls(selected.packageId)+"/package")).json().deleteRevision;
    if(removal){
      trash.source=duplicate;trash.destination=path.join(ctx.env.NEXUS_HOME,"removed-conflict");
      const response=await req("DELETE",urls(selected.packageId)+"/package",{expectedRevision:removal,confirm:true});
      expect(response.statusCode,response.body).toBe(200);
      expect(response.json()).toMatchObject({packageId:selected.packageId,name:"common-demo",context:{published:false}});
      expect(trash.calls).toBe(1);
      expect(fs.existsSync(duplicate)).toBe(false);
    }else{
      // The same repair can be performed locally on hosts without a native Trash.
      fs.renameSync(duplicate,path.join(ctx.env.NEXUS_HOME,"removed-conflict"));
    }
    expect(fs.readFileSync(path.join(second,"SKILL.md"),"utf8")).toContain("Other source");
    expect(fs.readFileSync(path.join(common,"skills","common-demo","SKILL.md"),"utf8")).toContain("Common");
    expect((await req("GET",urls(selected.packageId)+"/files")).statusCode).toBe(404);

    const invalid=before.items.find((item:{name:string})=>item.name==="repair-me");
    const files=urls(invalid.packageId)+"/files";
    const listing=await req("GET",files);
    const rootToken=listing.json().write.rootToken;
    const edit=await req("GET",files+"/editable?"+new URLSearchParams({path:"SKILL.md",rootId:"primary",rootToken}));
    expect((await req("POST",files+"/mutate",{rootId:"primary",rootToken,action:"save",path:"SKILL.md",
      revision:edit.json().revision,text:"---\nname: repair-me\ndescription: Repaired\n---\nValid source\n"})).statusCode).toBe(200);
    fs.renameSync(second,path.join(ctx.env.NEXUS_HOME,"removed-second-conflict"));
    const repaired=(await req("GET",catalog)).json().skills;
    expect(repaired.items.find((item:{packageId:string})=>item.packageId===original.packageId).problem).toBeNull();
    expect(repaired.items.find((item:{packageId:string})=>item.packageId===invalid.packageId).problem).toBeNull();
    const published=await req("POST",shared+"/publish",{});
    expect(published.json().context.published).toBe(true);
    expect((await req("GET",urls(original.packageId)+"/package")).json().publication).toEqual({codex:"current",claude:"current",opencode:"current"});
  },30000);

  it("observes published files per backend, including policy changes and external drift",async()=>{
    const {ctx,user,req}=await fixture();
    const initial=(await req("GET",catalog)).json().skills;
    expect((await req("POST",shared,{...draft,rootToken:initial.creationToken})).statusCode).toBe(201);
    const view=(await req("GET",catalog)).json().skills;
    const item=view.items.find((entry:{name:string})=>entry.name===draft.name);
    const url=shared+"/"+item.packageId;
    const status=async()=>(await req("GET",url+"/package")).json().publication;
    const current={codex:"current",claude:"current",opencode:"current"};
    expect(await status()).toEqual(current);
    const manual=await req("PATCH",url,{expectedRevision:view.revision,mode:"manual"});
    expect(manual.statusCode,manual.body).toBe(200);
    expect(await status()).toEqual(current);
    const generated=path.join(ctx.env.CODEX_HOME,"skills",draft.name,"agents","openai.yaml");
    fs.writeFileSync(generated,"policy:\n  allow_implicit_invocation: true\n");
    expect(await status()).toEqual({...current,codex:"out_of_sync"});
    expect(fs.readFileSync(generated,"utf8")).toContain("true");
    expect((await req("POST",shared+"/publish",{})).json().context.published).toBe(true);
    expect(await status()).toEqual(current);

    const original=path.join(user,"skills",draft.name,"SKILL.md");
    fs.appendFileSync(original,"External source edit\n");
    expect(await status()).toEqual({codex:"out_of_sync",claude:"out_of_sync",opencode:"out_of_sync"});
    expect((await req("POST",shared+"/publish",{})).json().context.published).toBe(true);
    expect(await status()).toEqual(current);
    const config=(await req("GET",catalog)).json().skills;
    expect((await req("PATCH",url,{expectedRevision:config.revision,mode:"disabled"})).statusCode).toBe(200);
    const excluded={codex:"excluded",claude:"excluded",opencode:"excluded"};
    expect(await status()).toEqual(excluded);
    const stale=path.join(ctx.env.CLAUDE_HOME,"skills",draft.name,"SKILL.md");
    fs.mkdirSync(path.dirname(stale),{recursive:true});
    fs.copyFileSync(original,stale);
    expect(await status()).toEqual({...excluded,claude:"out_of_sync"});
  },30000);

  it("deletes only the confirmed whole package revision and removes generated files",async()=>{
    const {ctx,user,req}=await fixture();
    const rootToken=(await req("GET",catalog)).json().skills.creationToken;
    expect((await req("POST",shared,{...draft,rootToken})).statusCode).toBe(201);
    const item=(await req("GET",catalog)).json().skills.items.find((item:{name:string})=>item.name===draft.name);
    const packageUrl=shared+"/"+item.packageId+"/package";
    const source=path.join(user,"skills",draft.name);
    const capability=await req("GET",packageUrl);
    expect(capability.statusCode,capability.body).toBe(200);
    // This operation is supported only by hosts with a native safe Trash capability.
    if(process.platform!=="darwin"||!fs.existsSync("/usr/bin/osascript")||fs.statSync(os.homedir()).dev!==fs.statSync(source).dev){
      expect(capability.json().deleteRevision).toBeNull();return;
    }
    const revision=capability.json().deleteRevision;
    expect(revision).toMatch(/^[a-f0-9]{64}$/);
    trash.source=source;trash.destination=path.join(ctx.env.NEXUS_HOME,"removed-fixture");
    fs.appendFileSync(path.join(source,"SKILL.md"),"External edit\n");
    expect((await req("DELETE",packageUrl,{expectedRevision:revision,confirm:true})).statusCode).toBe(409);
    expect(trash.calls).toBe(0);
    const latest=(await req("GET",packageUrl)).json().deleteRevision;
    expect(latest).not.toBe(revision);
    expect((await req("DELETE",packageUrl,{expectedRevision:latest,confirm:false})).statusCode).toBe(400);
    const removed=await req("DELETE",packageUrl,{expectedRevision:latest,confirm:true});
    expect(removed.statusCode,removed.body).toBe(200);
    expect(removed.json().context.published).toBe(true);
    expect(trash.calls).toBe(1);
    expect(fs.existsSync(source)).toBe(false);
    expect(fs.readFileSync(path.join(trash.destination,"SKILL.md"),"utf8")).toContain("External edit");
    for(const home of [ctx.env.CODEX_HOME,ctx.env.CLAUDE_HOME,ctx.env.OPENCODE_HOME])
      expect(fs.existsSync(path.join(home,"skills",draft.name,"SKILL.md"))).toBe(false);
    expect((await req("DELETE",packageUrl,{expectedRevision:latest,confirm:true})).statusCode).toBe(404);
    expect(trash.calls).toBe(1);
  },30000);

  it("creates repository packages only under the selected authorized root",async()=>{
    const {ctx,req}=await fixture();
    const root=path.join(ctx.env.NEXUS_HOME,"repo"),secondary=path.join(ctx.env.NEXUS_HOME,"secondary");
    fs.mkdirSync(root);fs.mkdirSync(secondary);
    ctx.store.createProject({workspaceId:"default",id:"fixture",name:"Fixture",primaryRoot:root});
    ctx.store.upsertProjectRoot({workspaceId:"default",projectId:"fixture",path:secondary,access:"read_only"});
    const prefix="/api/projects/fixture/context/";
    const url=prefix+"primary/skills";
    const before=await req("GET",url);
    const token=before.json().creationToken;
    expect(token).toMatch(/^[a-f0-9]{64}$/);
    const created=await req("POST",url,{...draft,rootToken:token});
    expect(created.statusCode,created.body).toBe(201);
    const file=path.join(root,".agents","skills",draft.name,"SKILL.md");
    expect(fs.readFileSync(file,"utf8")).toContain(draft.instructions.trim());
    expect(created.json()).not.toHaveProperty("context");
    expect((await req("POST",url,{...draft,rootToken:token})).statusCode).toBe(409);
    expect((await req("POST",prefix+"unknown/skills",{...draft,rootToken:token})).statusCode).toBe(403);
    const readonly=(await req("GET","/api/projects/fixture/roots")).json().roots.find((r:{label:string})=>r.label==="secondary").rootId;
    expect((await req("GET",prefix+readonly+"/skills")).json().creationToken).toBeNull();
    expect((await req("POST",prefix+readonly+"/skills",{...draft,rootToken:token})).statusCode).toBe(403);
    expect(fs.existsSync(path.join(secondary,".agents"))).toBe(false);
    fs.renameSync(root,root+"-old");fs.mkdirSync(root);
    expect((await req("POST",url,{...draft,rootToken:token})).statusCode).toBe(409);
    expect(fs.readdirSync(root)).toEqual([]);
    fs.symlinkSync(root+"-old",path.join(root,".agents"));
    expect((await req("GET",url)).json().creationToken).toBeNull();
    expect(fs.readFileSync(path.join(root+"-old",".agents","skills",draft.name,"SKILL.md"),"utf8")).toContain(draft.instructions.trim());
  },30000);
});
