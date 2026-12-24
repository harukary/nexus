import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {afterEach,describe,expect,it} from "vitest";
import {createTestApp,type TestAppContext} from "../../helpers/createTestApp.js";
import {loadNexusConfig,nexusConfigSchema,writeNexusConfig} from "../../../src/config/product-config.js";

const contexts:TestAppContext[]=[];
const dirs:string[]=[];
afterEach(async()=>{
  for(const ctx of contexts.splice(0))await ctx.close();
  for(const dir of dirs.splice(0))fs.rmSync(dir,{recursive:true,force:true});
});
const catalog="/api/context/shared";
const endpoint=catalog+"/skills/external";
function skill(root:string,name:string,body:string){
  const dir=path.join(root,name);
  fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,"SKILL.md"),"---\nname: "+name+"\ndescription: Fixture\n---\n"+body+"\n");
  return dir;
}
async function fixture(){
  const ctx=createTestApp({backend:{listConfiguredBackends:()=>["codex","claude","opencode"]}});
  contexts.push(ctx);
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"nexus-import-test-"));
  dirs.push(root);
  const common=path.join(ctx.env.NEXUS_HOME,"global");
  fs.mkdirSync(path.join(common,"skills"),{recursive:true});
  fs.mkdirSync(path.join(common,"prompts"),{recursive:true});
  fs.writeFileSync(path.join(common,"AGENTS.md"),"# Common\n");
  skill(path.join(common,"skills"),"built-in","Common");
  const config=nexusConfigSchema.parse(loadNexusConfig({nexusHome:ctx.env.NEXUS_HOME}).config??{});
  config.security.deviceProjectRoots=[root];
  writeNexusConfig(path.join(ctx.env.NEXUS_HOME,"config.jsonc"),config);
  const admin={authorization:"Bearer test-token"};
  const pairing=await ctx.app.inject({method:"POST",url:"/api/devices/pairing",headers:admin,payload:{origin:"https://fixture.test"}});
  const paired=await ctx.app.inject({method:"POST",url:"/api/devices/pair",payload:{serverId:pairing.json().serverId,code:pairing.json().code,deviceName:"Fixture",platform:"android"}});
  expect(paired.statusCode,paired.body).toBe(201);
  const req=(method:"GET"|"POST"|"PATCH"|"DELETE",url:string,payload?:Record<string,unknown>)=>ctx.app.inject({method,url,headers:{authorization:"Bearer "+paired.json().token},...(payload?{payload}:{})});
  return {ctx,root,req,user:path.join(ctx.env.NEXUS_CONTEXT_HOME,"user")};
}
describe("external Skills",()=>{
  it("imports selected packages, publishes across providers, keeps modes, updates and uninstalls exactly the owned snapshot",async()=>{
    const {ctx,root,req,user}=await fixture();
    const collection=path.join(root,"collection","skills");
    const a=skill(collection,"alpha","first");
    skill(collection,"beta","other");
    fs.mkdirSync(path.join(a,"scripts"));
    fs.writeFileSync(path.join(a,"scripts","run.sh"),"#!/bin/sh\nexit 0\n",{mode:0o755});
    const source={kind:"local",location:path.join(root,"collection"),directory:"skills"};
    const preview=await req("POST",endpoint+"/preview",source);
    expect(preview.statusCode,preview.body).toBe(200);
    expect(preview.json().items.map((item:{name:string})=>item.name)).toEqual(["alpha","beta"]);
    const selection=preview.json().items[0];
    const select=({name,path,digest}:{name:string;path:string;digest:string})=>({name,path,digest});
    const before=(await req("GET",catalog)).json();
    const apply=(revision:string,selected=selection,updateName?:string)=>req("POST",endpoint+"/apply",{
      source:preview.json().source,commit:null,selections:[select(selected)],expectedRevision:revision,confirm:true,...(updateName?{updateName}:{})
    });
    expect((await apply("a".repeat(64))).statusCode).toBe(409);
    const installed=await apply(before.skills.revision);
    expect(installed.statusCode,installed.body).toBe(200);
    expect(installed.json()).toMatchObject({names:["alpha"],context:{published:true}});
    const after=installed.json().current;
    const item=after.skills.items.find((item:{name:string})=>item.name==="alpha");
    expect(item.installed).toMatchObject({source:preview.json().source,path:"alpha",digest:selection.digest,commit:null});
    expect(after.skills.items.map((item:{name:string})=>item.name)).toEqual(["alpha","built-in"]);
    expect(fs.existsSync(path.join(user,"skills","beta"))).toBe(false);
    const installedPath=path.join(user,"skills","alpha");
    const homes=[ctx.env.CODEX_HOME,ctx.env.CLAUDE_HOME,ctx.env.OPENCODE_HOME];
    for(const home of homes){
      expect(fs.readFileSync(path.join(home,"skills","alpha","SKILL.md"),"utf8")).toContain("first");
      expect(fs.existsSync(path.join(home,"skills","alpha","source.json"))).toBe(false);
    }
    expect(fs.statSync(path.join(installedPath,"scripts","run.sh")).mode&0o111).not.toBe(0);
    const packageUrl=catalog+"/skills/"+item.packageId;
    expect((await req("GET",packageUrl+"/package")).json().deleteRevision).toBeNull();
    expect((await req("GET",packageUrl+"/files")).json()).not.toHaveProperty("write");
    expect((await apply(after.skills.revision)).statusCode).toBe(409);
    const manual=await req("PATCH",packageUrl,{expectedRevision:after.skills.revision,mode:"manual"});
    expect(manual.statusCode,manual.body).toBe(200);
    const modeRevision=manual.json().current.skills.revision;
    skill(collection,"alpha","updated");
    expect((await apply(modeRevision,selection,"alpha")).statusCode).toBe(409);
    const next=(await req("POST",endpoint+"/preview",source)).json().items[0];
    const update=await apply(modeRevision,next,"alpha");
    expect(update.statusCode,update.body).toBe(200);
    expect(update.json().current.skills.items.find((item:{name:string})=>item.name==="alpha")).toMatchObject({mode:"manual",installed:{digest:next.digest}});
    for(const home of homes)expect(fs.readFileSync(path.join(home,"skills","alpha","SKILL.md"),"utf8")).toContain("updated");
    fs.writeFileSync(path.join(installedPath,"notes.md"),"User edit");
    const uninstall=(revision:string)=>req("POST",endpoint+"/uninstall",{name:"alpha",expectedRevision:revision,confirm:true});
    expect((await uninstall(update.json().current.skills.revision)).statusCode).toBe(409);
    fs.unlinkSync(path.join(installedPath,"notes.md"));
    const removed=await uninstall(update.json().current.skills.revision);
    expect(removed.statusCode,removed.body).toBe(200);
    expect(removed.json().context.published).toBe(true);
    expect(fs.existsSync(installedPath)).toBe(false);
    expect(fs.existsSync(a)).toBe(true);
    for(const home of homes)expect(fs.existsSync(path.join(home,"skills","alpha","SKILL.md"))).toBe(false);
  });
  it("rejects protected files, symlinks, source paths outside device roots, unapproved remote hosts and built-in collisions",async()=>{
    const {root,req}=await fixture();
    const collection=path.join(root,"collection");
    const bad=skill(collection,"bad","bad");
    fs.writeFileSync(path.join(bad,".env"),"NOT_A_REAL_SECRET");
    const linked=skill(collection,"linked","bad");
    fs.symlinkSync(path.join(bad,"SKILL.md"),path.join(linked,"link.md"));
    skill(collection,"built-in","collision");
    const source={kind:"local",location:collection,directory:""};
    const preview=await req("POST",endpoint+"/preview",source);
    expect(preview.statusCode,preview.body).toBe(200);
    expect(preview.json().rejected).toEqual(["bad","linked"]);
    expect(preview.json().items.map((item:{name:string})=>item.name)).toEqual(["built-in"]);
    const {name,path:relative,digest}=preview.json().items[0];
    const revision=(await req("GET",catalog)).json().skills.revision;
    expect((await req("POST",endpoint+"/apply",{source:preview.json().source,commit:null,selections:[{name,path:relative,digest}],expectedRevision:revision,confirm:true})).statusCode).toBe(409);
    expect((await req("POST",endpoint+"/preview",{kind:"local",location:os.tmpdir(),directory:""})).statusCode).toBe(403);
    expect((await req("POST",endpoint+"/preview",{kind:"git",location:"https://example.invalid/owner/repo",directory:""})).statusCode).toBe(403);
    expect((await req("POST",endpoint+"/preview",{...source,directory:"../outside"})).statusCode).toBe(400);
  });
});
