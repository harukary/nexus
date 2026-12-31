import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { beforeEach, afterEach, describe, it, expect } from "vitest";
import Fastify from "fastify";
import { registerHookPackageRoutes } from "../../src/server/http/routes/hook-package-routes.js";
import { setRequestActor } from "../../src/server/http/device-auth.js";
import { migrateLegacyAntigravityHooks, HookPublisher } from "../../src/context/hook-publication.js";
import { HookApprovalStore, hookApprovalRevision } from "../../src/context/hook-approvals.js";
import { readHookPackage, type HookScope } from "../../src/context/hook-packages.js";
import { executePublishedHook, hookBindingRoot, translateHookResult, type HookBinding } from "../../src/context/hook-runtime.js";
import { SqliteStore } from "../../src/storage/sqlite.js";
import { TEST_MIGRATIONS } from "../helpers/migrations.js";

let tmp:string,home:string,scope:HookScope,codex:string,claude:string,opencode:string,store:HookApprovalStore,publisher:HookPublisher;
let database:SqliteStore|undefined;
const name="check-tool";
function writePackage(selected=scope,event="PreToolUse",script="process.stdout.write(JSON.stringify({decision:'deny',reason:'fixture'}));"){
  const dir=path.join(selected.root,...(selected.origin==="project"?[".agents"]:[]),"hooks",name);
  fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,"hook.json"),JSON.stringify({name,description:"Fixture",event,command:"node",args:["./check.mjs"],backends:["codex","claude","opencode","antigravity"],timeoutSeconds:5}));
  fs.writeFileSync(path.join(dir,"check.mjs"),script);
  return dir;
}
function revision(){return hookApprovalRevision(store.read());}
function approve(selected=scope){
  const pkg=readHookPackage(selected,name);
  store.approve({expectedRevision:revision(),expectedDigest:pkg.summary.digest,backends:["codex","claude","opencode","antigravity"],confirm:true,readCurrentPackage:()=>pkg.summary});
  return pkg;
}
function enable(backend:"codex"|"claude"|"opencode"|"antigravity",enabled=true,selected=scope){
  const item=readHookPackage(selected,name).summary;
  store.setEnabled({id:item.id,backend,enabled,expectedRevision:revision(),readCurrentPackage:()=>readHookPackage(selected,name).summary});
}
function entries(backend:"codex"|"claude"|"opencode"|"antigravity"):Array<{binding:HookBinding;group:{hooks:Array<{command:string}>}}>{
  return JSON.parse(fs.readFileSync(path.join(home,"hook-runtime",backend+".json"),"utf8")).entries;
}
function input(cwd=tmp,event="PreToolUse"){return {hook_event_name:event,cwd,tool_name:"Bash",tool_use_id:"tool",session_id:"test",tool_input:{command:"printf test"}};}
function nativeFile(backend:"codex"|"claude"){return path.join(backend==="codex"?codex:claude,backend==="codex"?"hooks.json":"settings.json");}

beforeEach(()=>{
  tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"nexus-native-hooks-")));
  home=path.join(tmp,"host");codex=path.join(home,"codex");claude=path.join(home,"claude");opencode=path.join(home,"opencode");
  fs.mkdirSync(codex,{recursive:true});fs.mkdirSync(claude,{recursive:true});fs.mkdirSync(opencode,{recursive:true});
  scope={origin:"user",root:path.join(tmp,"user")};
  store=new HookApprovalStore(home);
  publisher=new HookPublisher({nexusHome:home,sqlitePath:path.join(home,"state.sqlite"),homes:{codex,claude,opencode},configuredBackends:()=>["codex","claude","antigravity","opencode"]});
});
afterEach(()=>{database?.close();database=undefined;fs.rmSync(tmp,{recursive:true,force:true});});

describe("native Hook publication",()=>{
  it("publishes only approved enabled bindings, preserves unmanaged settings, and is idempotent",async()=>{
    writePackage();
    const unrelated={hooks:[{type:"command",command:"printf unmanaged"}]};
    const existing={permissions:{allow:["Read"]},hooks:{PreToolUse:[unrelated],Stop:[unrelated]}};
    fs.writeFileSync(nativeFile("claude"),JSON.stringify(existing));
    approve();
    expect(publisher.publish([scope],revision()).claude?.ok).toBe(true);
    expect(JSON.parse(fs.readFileSync(nativeFile("claude"),"utf8"))).toEqual(existing);
    enable("claude");enable("codex");
    expect(publisher.publish([scope],revision())).toMatchObject({codex:{ok:true},claude:{ok:true}});
    const entry=entries("claude")[0]!;
    const file=path.join(hookBindingRoot(home,entry.binding),"binding.json");
    const config=JSON.parse(fs.readFileSync(nativeFile("claude"),"utf8"));
    expect(config).toEqual({permissions:existing.permissions,hooks:{PreToolUse:[unrelated,entry.group],Stop:[unrelated]}});
    const content=fs.readFileSync(nativeFile("claude"),"utf8");
    const ledger=fs.readFileSync(path.join(home,"hook-runtime","claude.json"),"utf8");
    expect(publisher.publish([scope],revision()).claude?.ok).toBe(true);
    expect(fs.readFileSync(nativeFile("claude"),"utf8")).toBe(content);
    expect(fs.readFileSync(path.join(home,"hook-runtime","claude.json"),"utf8")).toBe(ledger);
    expect(publisher.inspect([scope],store.read())[0]?.backends).toEqual(expect.arrayContaining([
      expect.objectContaining({backend:"claude",state:"published",runtime:"unverified"}),
      expect.objectContaining({backend:"codex",state:"published",trust:"native_required"}),
      expect.objectContaining({backend:"opencode",state:"disabled"}),
    ]));
    expect(await executePublishedHook(home,file,input())).toEqual({hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"deny",permissionDecisionReason:"fixture"}});
    // Exercise the exact generated command in a shell, not just the TS helper.
    const output=execFileSync("/bin/sh",["-c",entry.group.hooks[0]!.command],{input:JSON.stringify(input()),encoding:"utf8",timeout:20000});
    expect(JSON.parse(output)).toMatchObject({hookSpecificOutput:{permissionDecision:"deny"}});
  });

  it("retries failed backends without reconciling an edited sibling on a successful backend",async()=>{
    const guard=writePackage();approve();enable("codex");enable("claude");
    const sibling="other-guard",other=path.join(scope.root,"hooks",sibling);
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other,"hook.json"),JSON.stringify({...JSON.parse(fs.readFileSync(path.join(guard,"hook.json"),"utf8")),name:sibling,backends:["codex"]}));
    const script=path.join(other,"check.mjs");
    fs.copyFileSync(path.join(guard,"check.mjs"),script);
    const readOther=()=>readHookPackage(scope,sibling).summary;
    store.approve({expectedRevision:revision(),expectedDigest:readOther().digest,backends:["codex"],confirm:true,readCurrentPackage:readOther});
    store.setEnabled({id:readOther().id,backend:"codex",enabled:true,expectedRevision:revision(),readCurrentPackage:readOther});
    const expected=revision();
    fs.writeFileSync(nativeFile("claude"),"not json");
    expect(publisher.publish([scope],expected)).toMatchObject({codex:{ok:true},claude:{ok:false}});
    const previous=entries("codex");
    expect(previous).toHaveLength(2);
    const old=previous.find(entry=>entry.binding.id===readOther().id)!.binding;
    const bindingFile=path.join(hookBindingRoot(home,old),"binding.json");
    expect(await executePublishedHook(home,bindingFile,input())).toMatchObject({hookSpecificOutput:{permissionDecision:"deny"}});
    const snapshot=()=>[nativeFile("codex"),path.join(home,"hook-runtime","codex.json")].map(file=>fs.readFileSync(file,"utf8"));
    const before=snapshot();
    fs.writeFileSync(script,"// edited observer\n");
    fs.writeFileSync(nativeFile("claude"),"{}");
    expect(revision()).toBe(expected);
    expect(publisher.publish([scope],expected,["claude"])).toEqual({claude:expect.objectContaining({ok:true})});
    expect(snapshot()).toEqual(before);
    expect(entries("claude")).toHaveLength(1);
    expect(await executePublishedHook(home,bindingFile,input())).toBeNull();
    expect(publisher.check([scope],store.read()).issues).toContainEqual({id:old.id,backend:"codex",code:"out_of_sync"});
    expect(publisher.publish([scope],expected).codex?.ok).toBe(true);
    expect(entries("codex").map(row=>row.binding.id)).not.toContain(old.id);
    expect(revision()).toBe(expected);
  });

  it("does not claim a successful retry when the targeted backend becomes unavailable",()=>{
    writePackage();approve();enable("claude");
    publisher=new HookPublisher({...publisher.deps,configuredBackends:()=>["codex"]});
    expect(publisher.publish([scope],revision(),["claude"])).toEqual({claude:expect.objectContaining({ok:false})});
    expect(fs.existsSync(nativeFile("claude"))).toBe(false);
  });

  it("reconciles a disabled backend's owned registrations without touching unmanaged hooks",async()=>{
    writePackage();approve();enable("claude");
    const unmanaged={hooks:[{type:"command",command:"printf unmanaged"}]};
    fs.writeFileSync(nativeFile("claude"),JSON.stringify({hooks:{PreToolUse:[unmanaged]}}));
    expect(publisher.publish([scope],revision()).claude?.ok).toBe(true);
    expect(entries("claude")).toHaveLength(1);
    const file=path.join(hookBindingRoot(home,entries("claude")[0]!.binding),"binding.json");
    expect(await executePublishedHook(home,file,input())).not.toBeNull();
    publisher=new HookPublisher({...publisher.deps,configuredBackends:()=>["codex"]});
    expect(publisher.check([scope],store.read()).issues).toContainEqual(expect.objectContaining({backend:"claude",code:"obsolete_registration"}));
    expect(publisher.publish([scope],revision()).claude?.ok).toBe(true);
    expect(entries("claude")).toEqual([]);
    expect(await executePublishedHook(home,file,input())).toBeNull();
    expect(JSON.parse(fs.readFileSync(nativeFile("claude"),"utf8")).hooks.PreToolUse).toEqual([unmanaged]);
    expect(publisher.check([scope],store.read()).ok).toBe(true);
  });

  it("stale cached commands cannot run after disable, re-enable, source changes or revocation",async()=>{
    const dir=writePackage();
    const pkg=approve();
    enable("claude");
    publisher.publish([scope],revision());
    const original=entries("claude")[0]!.binding;
    const file=path.join(hookBindingRoot(home,original),"binding.json");
    expect(await executePublishedHook(home,file,input())).not.toBeNull();
    enable("claude",false);
    expect(await executePublishedHook(home,file,input())).toBeNull();
    enable("claude",true);
    expect(await executePublishedHook(home,file,input())).toBeNull();
    expect(publisher.publish([scope],revision()).claude?.ok).toBe(true);
    const current=entries("claude")[0]!.binding;
    const currentFile=path.join(hookBindingRoot(home,current),"binding.json");
    expect(current.activation).not.toBe(original.activation);
    expect(await executePublishedHook(home,currentFile,input())).not.toBeNull();
    fs.appendFileSync(path.join(dir,"check.mjs"),"\n// modified");
    expect(await executePublishedHook(home,currentFile,input())).toBeNull();
    store.revoke(pkg.summary.id,revision());
    expect(publisher.publish([scope],revision()).claude?.ok).toBe(true);
    expect(JSON.parse(fs.readFileSync(nativeFile("claude"),"utf8")).hooks.PreToolUse).toEqual([]);
  });

  it("projects an OpenCode v2 observer without changing other plugins or native settings",async()=>{
    const marker=path.join(tmp,"observed.jsonl");
    writePackage(scope,"PostToolUse",`import fs from "node:fs";
let text=""; for await (const chunk of process.stdin) text+=chunk;
fs.appendFileSync(${JSON.stringify(marker)},text+"\\n");`);
    const pkg=approve();enable("opencode");
    const plugins=path.join(opencode,"plugins");
    fs.mkdirSync(plugins,{recursive:true});
    const unmanaged=path.join(plugins,"unrelated.js");
    fs.writeFileSync(unmanaged,"export default {};\n");
    const config=path.join(opencode,"opencode.json");
    fs.writeFileSync(config,'{"model":"fixture/model"}');
    expect(publisher.publish([scope],revision()).opencode?.ok).toBe(true);
    const file=path.join(plugins,"nexus-native-hooks.js");
    const first=fs.readFileSync(file,"utf8");
    expect(publisher.publish([scope],revision()).opencode?.ok).toBe(true);
    expect(fs.readFileSync(file,"utf8")).toBe(first);
    expect(fs.readFileSync(unmanaged,"utf8")).toBe("export default {};\n");
    expect(fs.readFileSync(config,"utf8")).toBe('{"model":"fixture/model"}');
    expect(publisher.inspect([scope],store.read())[0]?.backends).toContainEqual(expect.objectContaining({backend:"opencode",state:"published",runtime:"unverified"}));
    const moduleFile=path.join(tmp,"observer.mjs");fs.writeFileSync(moduleFile,first);
    // Import the generated plugin, register exactly the v2 SDK callback, and use
    // a session directory that differs from the plugin instance's directory.
    const plugin=(await import(pathToFileURL(moduleFile).href)).default;
    let callback:(event:Record<string,unknown>)=>Promise<void>=async()=>{throw Error("not registered")};
    let disposed=false;
    const cleanup=await plugin.setup({
      location:{directory:"/wrong"},
      session:{get:async({sessionID}:{sessionID:string})=>({id:sessionID,location:{directory:tmp}})},
      tool:{hook:async(event:string,fn:typeof callback)=>{expect(event).toBe("execute.after");callback=fn;return {dispose:async()=>{disposed=true;}};}},
    });
    const native={sessionID:"native-session",tool:"read",id:"call",input:{filePath:"fixture"},result:{output:"fixture"}};
    await callback({...native,status:"error"});
    expect(fs.existsSync(marker)).toBe(false);
    await callback({...native,status:"completed"});
    const firstEvent=JSON.parse(fs.readFileSync(marker,"utf8").trim());
    expect(firstEvent).toEqual({backend:"opencode",hook_event_name:"PostToolUse",session_id:"native-session",cwd:tmp,tool_name:"read",tool_use_id:"call",tool_input:{filePath:"fixture"},tool_response:{output:"fixture"},tool_outcome:"success"});
    await callback({...native,status:"completed",result:{output:"x".repeat(1024*1024)}});
    expect(fs.readFileSync(marker,"utf8").trim().split("\n")).toHaveLength(1);
    enable("opencode",false);
    await callback({...native,status:"completed"});
    expect(fs.readFileSync(marker,"utf8").trim().split("\n")).toHaveLength(1);
    enable("opencode");
    expect(publisher.publish([scope],revision()).opencode?.ok).toBe(true);
    await callback({...native,status:"completed"});
    expect(fs.readFileSync(marker,"utf8").trim().split("\n")).toHaveLength(1);
    store.revoke(pkg.summary.id,revision());
    expect(publisher.publish([scope],revision()).opencode?.ok).toBe(true);
    expect(entries("opencode")).toHaveLength(0);
    await cleanup();expect(disposed).toBe(true);
    fs.appendFileSync(file,"// changed by another owner\n");
    expect(publisher.publish([scope],revision()).opencode?.ok).toBe(false);
  });

  it("projects only the Host-owned Antigravity group and guards standalone and stale launches",()=>{
    const nativeHome=path.join(tmp,"native-home"),file=path.join(nativeHome,"config","hooks.json");
    fs.mkdirSync(path.dirname(file),{recursive:true});
    const unmanaged={unmanaged:{enabled:true,Stop:[{type:"command",command:"printf unrelated"}]}};
    fs.writeFileSync(file,JSON.stringify(unmanaged));
    const agy=new HookPublisher({...publisher.deps,antigravityHome:nativeHome});
    const marker=path.join(tmp,"executed");
    writePackage(scope,"PreToolUse",`import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(marker)},"called\\n");
process.stdout.write(JSON.stringify({decision:"deny",reason:"fixture"}));`);
    approve();
    expect(agy.publish([scope],revision()).antigravity?.ok).toBe(true);
    expect(JSON.parse(fs.readFileSync(file,"utf8"))).toEqual(unmanaged);
    enable("antigravity");
    expect(agy.publish([scope],revision()).antigravity?.ok).toBe(true);
    const published=fs.readFileSync(file,"utf8"),document=JSON.parse(published);
    const key=Object.keys(document).find(key=>key.startsWith("nexus-hooks-"))!;
    expect(document.unmanaged).toEqual(unmanaged.unmanaged);
    expect(agy.publish([scope],revision()).antigravity?.ok).toBe(true);
    expect(fs.readFileSync(file,"utf8")).toBe(published);
    const entry=entries("antigravity")[0]!,cmd=entry.group.hooks[0]!.command;
    const native={hookEventName:"PreToolUse",conversationId:"fixture-session",cwd:tmp,toolCall:{id:"tool",name:"read_file",args:{Path:"fixture"}}};
    // The scope guard may exit without reading stdin. Give each invocation
    // the same payload from offset zero, without racing a parent pipe write.
    const payload=path.join(tmp,"native-event.json");
    fs.writeFileSync(payload,JSON.stringify(native));
    function invoke(scopeMarker?:string){
      const fd=fs.openSync(payload,"r");
      try{
        return JSON.parse(execFileSync("/bin/sh",["-c",cmd],{env:{PATH:"/usr/bin:/bin",...(scopeMarker?{NEXUS_NATIVE_HOOK_SCOPE:scopeMarker}:{})},
          stdio:[fd,"pipe","pipe"],encoding:"utf8",timeout:20000}));
      }finally{fs.closeSync(fd);}
    }
    expect(invoke()).toEqual({});expect(invoke(path.join(tmp,"other-host"))).toEqual({});
    expect(fs.existsSync(marker)).toBe(false);
    expect(invoke(home)).toEqual({decision:"deny",reason:"fixture"});
    expect(fs.readFileSync(marker,"utf8")).toBe("called\n");
    const targetHome=path.join(home,".gemini"),targetFile=path.join(targetHome,"config","hooks.json");
    expect(()=>migrateLegacyAntigravityHooks(home,nativeHome,targetHome,true)).toThrow("missing the registered Hook group");
    expect(migrateLegacyAntigravityHooks(home,nativeHome,targetHome,false)).toBe(true);
    expect(JSON.parse(fs.readFileSync(targetFile,"utf8"))).toEqual({[key]:document[key]});
    expect(fs.readFileSync(file,"utf8")).toBe(published);
    expect(migrateLegacyAntigravityHooks(home,nativeHome,targetHome,true)).toBe(true);
    expect(migrateLegacyAntigravityHooks(home,nativeHome,targetHome,true)).toBe(false);
    expect(JSON.parse(fs.readFileSync(file,"utf8"))).toEqual(unmanaged);
    const isolated=new HookPublisher({...publisher.deps,antigravityHome:targetHome});
    expect(isolated.check([scope],store.read()).ok).toBe(true);
    enable("antigravity",false);
    expect(invoke(home)).toEqual({});
    expect(isolated.publish([scope],revision()).antigravity?.ok).toBe(true);
    expect(JSON.parse(fs.readFileSync(file,"utf8"))).toEqual(unmanaged);
    // A pre-existing group with our deterministic key must not be adopted.
    document[key]={enabled:false};
    fs.writeFileSync(file,JSON.stringify(document));
    enable("antigravity");
    expect(agy.publish([scope],revision()).antigravity?.ok).toBe(false);
    expect(JSON.parse(fs.readFileSync(file,"utf8"))).toEqual(document);
  });

  it("rejects unpublished edits to common Hook source just like other common Context",()=>{
    const repo=path.join(tmp,"product"),common:HookScope={origin:"common",root:path.join(repo,"global")};
    fs.mkdirSync(repo);
    execFileSync("/usr/bin/git",["init","-q",repo]);
    writePackage(common);approve(common);enable("codex",true,common);
    expect(publisher.check([common],store.read()).issues).toContainEqual({code:"common_source_dirty"});
    expect(()=>publisher.publish([common],revision())).toThrow(/uncommitted changes/);
    expect(fs.existsSync(nativeFile("codex"))).toBe(false);
    execFileSync("/usr/bin/git",["-C",repo,"add","global"]);
    execFileSync("/usr/bin/git",["-C",repo,"-c","user.name=Fixture","-c","user.email=fixture@example.invalid","-c","commit.gpgsign=false","-c","core.hooksPath=/dev/null","commit","-qm","Fixture"]);
    expect(publisher.publish([common],revision()).codex?.ok).toBe(true);
    expect(publisher.check([common],store.read()).ok).toBe(true);
  });

  it("refuses to take ownership of a pre-existing OpenCode plugin",()=>{
    writePackage(scope,"PostToolUse","process.exit(0);");
    approve();enable("opencode");
    const file=path.join(opencode,"plugins","nexus-native-hooks.js");
    fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,"// user-owned");
    expect(publisher.publish([scope],revision()).opencode?.ok).toBe(false);
    expect(fs.readFileSync(file,"utf8")).toBe("// user-owned");
  });

  it("checks configuration without mutation, including obsolete registrations after source removal",async()=>{
    const dir=writePackage();
    const pkg=approve();enable("claude");
    expect(publisher.check([scope],store.read())).toMatchObject({ok:false,scope:"configuration_only",issues:[{id:pkg.summary.id,backend:"claude",code:"out_of_sync"}]});
    expect(fs.existsSync(nativeFile("claude"))).toBe(false);
    expect(publisher.publish([scope],revision()).claude?.ok).toBe(true);
    const before=fs.readFileSync(nativeFile("claude"),"utf8");
    const manifest=path.join(home,"hook-runtime","claude.json");
    const ownership=fs.readFileSync(manifest,"utf8");
    expect(publisher.check([scope],store.read())).toEqual({ok:true,scope:"configuration_only",issues:[]});
    const binding=entries("claude")[0]!.binding,file=path.join(hookBindingRoot(home,binding),"binding.json");
    fs.rmSync(dir,{recursive:true,force:true});
    expect(publisher.check([scope],store.read())).toMatchObject({ok:false,issues:[{id:pkg.summary.id,backend:"claude",code:"obsolete_registration"}]});
    expect(await executePublishedHook(home,file,input())).toBeNull();
    expect(fs.readFileSync(nativeFile("claude"),"utf8")).toBe(before);
    expect(fs.readFileSync(manifest,"utf8")).toBe(ownership);
    expect(publisher.publish([scope],revision()).claude?.ok).toBe(true);
    expect(publisher.check([scope],store.read()).ok).toBe(true);
  });

  it("rejects external modification and preserves the actual native file",()=>{
    writePackage();approve();enable("claude");
    publisher.publish([scope],revision());
    const file=nativeFile("claude"),config=JSON.parse(fs.readFileSync(file,"utf8"));
    config.hooks.PreToolUse[0].hooks[0].timeout=1;
    const edited=JSON.stringify(config);fs.writeFileSync(file,edited);
    expect(publisher.publish([scope],revision()).claude?.ok).toBe(false);
    expect(fs.readFileSync(file,"utf8")).toBe(edited);
    expect(publisher.inspect([scope],store.read())[0]?.backends).toContainEqual(expect.objectContaining({backend:"claude",state:"conflict"}));
  });

  it("blocks unknown events and nonisolated homes, and never grants permission",()=>{
    expect(publisher.canEnable("codex","PostToolUse")).toBe(true);
    expect(publisher.canEnable("claude","PostToolUse")).toBe(true);
    expect(publisher.canEnable("opencode","PostToolUse")).toBe(true);
    expect(publisher.canEnable("opencode","PreToolUse")).toBe(true);
    expect(new HookPublisher({...publisher.deps,homes:{...publisher.deps.homes,claude:tmp}}).canEnable("claude","PreToolUse")).toBe(false);
    expect(()=>translateHookResult("PreToolUse",'{"decision":"allow"}')).toThrow();
    expect(()=>translateHookResult("PostToolUse",'{"decision":"deny","reason":"not a rollback"}')).toThrow();
    expect(translateHookResult("PostToolUse","")).toBeNull();
  });

  it("restricts project execution to the still-registered exact Git checkout",async()=>{
    const root=path.join(tmp,"repo"),nested=path.join(root,"nested"),outside=path.join(tmp,"outside");
    fs.mkdirSync(root);fs.mkdirSync(nested);fs.mkdirSync(outside);
    for(const dir of [root,nested,outside])execFileSync("git",["init","-q",dir]);
    database=new SqliteStore(publisher.deps.sqlitePath);
    database.applyMigrations(TEST_MIGRATIONS);
    database.createProject({workspaceId:"default",id:"p",name:"Project",primaryRoot:root});
    const project:HookScope={origin:"project",root,projectId:"p",rootId:"primary"};
    writePackage(project);approve(project);enable("claude",true,project);
    expect(publisher.publish([project],revision()).claude?.ok).toBe(true);
    const binding=entries("claude")[0]!.binding,file=path.join(hookBindingRoot(home,binding),"binding.json");
    expect(await executePublishedHook(home,file,input(root))).not.toBeNull();
    expect(await executePublishedHook(home,file,input(nested))).toBeNull();
    expect(await executePublishedHook(home,file,input(outside))).toBeNull();
    // Replacing the physical checkout at the same path cannot inherit approval.
    fs.renameSync(root,path.join(tmp,"previous-checkout"));
    fs.mkdirSync(root);execFileSync("git",["init","-q",root]);writePackage(project);
    expect(readHookPackage(project,name).summary.id).not.toBe(binding.id);
    expect(await executePublishedHook(home,file,input(root))).toBeNull();
    expect(publisher.publish([project],revision()).claude?.ok).toBe(true);
    expect(entries("claude")).toHaveLength(0);
    database.deleteProject({workspaceId:"default",projectId:"p"});
    expect(await executePublishedHook(home,file,input(root))).toBeNull();
  });

  it("keeps publication and execution authorization admin-only through the API",async()=>{
    writePackage();
    const app=Fastify();
    app.addHook("onRequest",async request=>setRequestActor(request,request.headers["x-role"]==="admin"?{kind:"admin"}:{kind:"device",deviceId:"d",deviceName:"d",scope:"mobile_operator"}));
    registerHookPackageRoutes(app,{nexusHome:home,commonRoot:path.join(tmp,"common"),userRoot:scope.root,store:{} as SqliteStore,publication:publisher.deps});
    try{
      const headers={"x-role":"admin"};
      const catalog=(await app.inject({method:"GET",url:"/api/context/hooks",headers})).json();
      const item=catalog.items[0],base="/api/context/hooks/"+item.id;
      const approved=await app.inject({method:"POST",url:base+"/approve",headers,payload:{expectedRevision:catalog.revision,expectedDigest:item.digest,backends:["claude"],confirm:true}});
      expect(approved.statusCode).toBe(200);
      const payload={expectedRevision:approved.json().revision,backend:"claude",enabled:true,confirm:true};
      expect((await app.inject({method:"POST",url:base+"/enablement",payload})).statusCode).toBe(403);
      expect((await app.inject({method:"GET",url:base+"/source"})).statusCode).toBe(403);
      const enabled=await app.inject({method:"POST",url:base+"/enablement",headers,payload});
      expect(enabled.statusCode).toBe(200);
      expect(fs.existsSync(nativeFile("claude"))).toBe(false);
      expect((await app.inject({method:"GET",url:"/api/context/hooks/check"})).statusCode).toBe(403);
      expect((await app.inject({method:"GET",url:"/api/context/hooks/check",headers})).json()).toMatchObject({ok:false,scope:"configuration_only",issues:[{id:item.id,backend:"claude",code:"out_of_sync"}]});
      const retry={method:"POST" as const,url:"/api/context/hooks/publish",payload:{expectedRevision:enabled.json().revision,confirm:true,onlyBackends:["claude"]}};
      expect((await app.inject(retry)).statusCode).toBe(403);
      expect((await app.inject({...retry,headers,payload:{...retry.payload,expectedRevision:approved.json().revision}})).statusCode).toBe(409);
      for(const onlyBackends of [[],null,["claude","claude"],["unknown"],"claude"]){
        expect((await app.inject({...retry,headers,payload:{...retry.payload,onlyBackends}})).statusCode).toBe(400);
      }
      expect(fs.existsSync(nativeFile("claude"))).toBe(false);
      const retried=await app.inject({...retry,headers});
      expect(retried.statusCode).toBe(200);
      expect(retried.json().outcomes).toEqual({claude:expect.objectContaining({ok:true})});
      expect(retried.json().supportsTargetedPublish).toBe(true);
      const published=await app.inject({method:"POST",url:"/api/context/hooks/publish",headers,payload:{expectedRevision:enabled.json().revision,confirm:true}});
      expect(published.statusCode).toBe(200);
      expect(published.json().outcomes.claude.ok).toBe(true);
      expect((await app.inject({method:"GET",url:"/api/context/hooks/check",headers})).json()).toEqual({ok:true,scope:"configuration_only",issues:[]});
      const mobile=(await app.inject({method:"GET",url:"/api/context/hooks"})).json();
      expect(mobile).toMatchObject({canManage:false,revision:null,items:[{digest:null,publication:"published"}]});
      expect(mobile.items[0].definition.command).toBeUndefined();
      expect(mobile.items[0].backends).toContainEqual(expect.objectContaining({backend:"claude",state:"published",runtime:"unverified"}));
    }finally{await app.close();}
  });

  it("keeps child credentials out of the environment and rejects damaged snapshots",async()=>{
    writePackage(scope,"PreToolUse","process.stdout.write(JSON.stringify({decision:'deny',reason:process.env.NEXUS_HOOK_TEST_SECRET||'no credential'}));");
    approve();enable("claude");publisher.publish([scope],revision());
    const binding=entries("claude")[0]!.binding,root=hookBindingRoot(home,binding),file=path.join(root,"binding.json");
    process.env.NEXUS_HOOK_TEST_SECRET="sensitive-fixture";
    try{
      expect(await executePublishedHook(home,file,input())).toMatchObject({hookSpecificOutput:{permissionDecisionReason:"no credential"}});
    }finally{delete process.env.NEXUS_HOOK_TEST_SECRET;}
    const script=path.join(root,"hooks",name,"check.mjs");
    fs.chmodSync(script,0o600);fs.writeFileSync(script,"process.exit(0)");
    await expect(executePublishedHook(home,file,input())).rejects.toThrow("snapshot mismatch");
  });
});
