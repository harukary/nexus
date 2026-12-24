import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {afterEach,describe,expect,it,vi} from "vitest";
import {loadEnv} from "../../src/config/env.js";
import {loadNexusConfig,nexusConfigSchema,writeNexusConfig} from "../../src/config/product-config.js";
import {ProviderPermissions,permissionUpdateSchema} from "../../src/server/provider-permissions.js";
import {isMobileOperatorRouteAllowed} from "../../src/server/http/device-auth.js";
import type {BackendKind} from "../../src/backends/contract.js";

const roots:string[]=[];
afterEach(()=>{for(const root of roots.splice(0))fs.rmSync(root,{recursive:true,force:true});});
function fixture({enabled=true,claudeMode="",skip=false,custom=false}:{enabled?:boolean;claudeMode?:string;skip?:boolean;custom?:boolean}={}){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"provider-permission-"));roots.push(root);
  const claudeHome=path.join(root,".claude"),opencodeHome=path.join(root,".config","opencode");
  fs.mkdirSync(claudeHome,{recursive:true});fs.mkdirSync(opencodeHome,{recursive:true});
  const configPath=path.join(root,"config.jsonc");
  const initial=nexusConfigSchema.parse({backends:{
    codex:{sandboxMode:"workspace-write",approvalPolicy:"on-request"},
    antigravity:{enabled,permissions:enabled?{approvalPolicy:"never",terminalSandbox:false}:null}
  }});
  writeNexusConfig(configPath,initial);
  const startup=loadNexusConfig({nexusHome:root});
  const env=loadEnv({GATEWAY_AUTH_TOKEN:"fixture-token",NEXUS_HOME:root,NEXUS_CONTEXT_HOME:root,CLAUDE_HOME:claudeHome,OPENCODE_HOME:opencodeHome,
    CODEX_SANDBOX_MODE:"workspace-write",CODEX_APPROVAL_POLICY:"on-request",ANTIGRAVITY_ENABLED:String(enabled),
    CLAUDE_PERMISSION_MODE:claudeMode,CLAUDE_SKIP_PERMISSIONS:String(skip)});
  const native:Record<string,unknown>={sandbox_mode:"workspace-write",approval_policy:"on-request",...(custom?{default_permissions:"custom"}:{})};
  const readConfig=vi.fn(async()=>({config:{...native},origins:{}}));
  const writeConfigValue=vi.fn(async({keyPath,value}:{keyPath:string;value:unknown})=>{native[keyPath]=value;return {};});
  const deps={env,startup,codex:{readConfig,writeConfigValue},
    antigravityPolicy:{approvalPolicy:"never",terminalSandbox:false},
    inspect:async(backend:BackendKind)=>({installation:"installed" as const,command:backend,version:"2.1.0"})};
  const permissions=new ProviderPermissions(deps);
  const read=async(b:BackendKind)=>permissions.read(b);
  const update=async(b:BackendKind,changes:Record<string,string>)=>permissions.update(b,{revision:(await read(b)).revision,changes,confirm:true});
  const config=()=>loadNexusConfig({nexusHome:root}).config!;
  return {root,claudeHome,opencodeHome,initial,permissions,deps,native,readConfig,writeConfigValue,read,update,config};
}

describe("provider permission management",()=>{
  it("saves the Nexus default model per provider and clears it with the automatic choice",async()=>{
    const f=fixture();
    let stored={model:"",approvalPolicy:"never",webSearchMode:"live",cwdPolicy:"unrestricted"} as const;
    const settings={getSettings:()=>({...stored,updatedAt:""}),updateSettings:(next:{model:string})=>{stored={...stored,...next} as typeof stored;return {...stored,updatedAt:""};}};
    const permissions=new ProviderPermissions({...f.deps,settings:settings as never,models:async backend=>backend==="claude"?["claude-opus-5"]:["gpt-test"]});
    const set=async(backend:BackendKind,value:string)=>permissions.update(backend,{revision:(await permissions.read(backend)).revision,changes:{defaultModel:value},confirm:true});
    expect((await set("claude","claude-opus-5")).fields[0]).toMatchObject({id:"defaultModel",configured:"claude-opus-5",effective:"claude-opus-5"});
    expect(f.config().backends.claude.model).toBe("claude-opus-5");
    await set("claude","default");
    expect(f.config().backends.claude.model).toBe("");
    await set("codex","gpt-test");
    expect(f.config().backends.codex.model).toBe("gpt-test");
    expect(stored.model).toBe("gpt-test");
    expect(f.writeConfigValue).not.toHaveBeenCalled();
    await expect(set("codex","unlisted")).rejects.toThrow("provider_permission_not_supported");
  });
  it("isolates ACP permissions from the Codex policy and reports restart drift",async()=>{
    const f=fixture();
    const result=await f.update("antigravity",{approvalPolicy:"on-request",terminalSandbox:"on"});
    expect(result.restartRequired).toBe(true);
    expect(result.fields).toEqual(expect.arrayContaining([expect.objectContaining({id:"approvalPolicy",configured:"on-request",effective:"never"}),expect.objectContaining({id:"terminalSandbox",configured:"on",effective:"off"})]));
    expect(f.config().backends.codex).toEqual(f.initial.backends.codex);
    expect(f.writeConfigValue).not.toHaveBeenCalled();
  });
  it("requires both native fields before enabling an unconfigured ACP provider",async()=>{
    const f=fixture({enabled:false});
    await expect(f.update("antigravity",{approvalPolicy:"on-request"})).rejects.toThrow("provider_permissions_incomplete");
    expect(f.config().backends.antigravity.permissions).toBeNull();
    expect((await f.update("antigravity",{approvalPolicy:"on-request",terminalSandbox:"on"})).restartRequired).toBe(false);
    expect(f.config().backends.antigravity.enabled).toBe(false);
  });
  it("writes and verifies native Codex defaults without changing ACP",async()=>{
    const f=fixture();
    const result=await f.update("codex",{sandboxMode:"read-only"});
    expect(result.restartRequired).toBe(true);
    expect(f.native.sandbox_mode).toBe("read-only");
    expect(f.config().backends.codex.sandboxMode).toBe("read-only");
    expect(f.config().backends.antigravity).toEqual(f.initial.backends.antigravity);
    expect(result.fields[0]).toMatchObject({configured:"read-only",effective:"read-only"});
  });
  it("allows explicit native configuration when config/read reports unset defaults",async()=>{
    const f=fixture();
    f.native.sandbox_mode=null;
    f.native.approval_policy=null;
    const view=await f.read("codex");
    expect(view.fields).toEqual([
      expect.objectContaining({id:"sandboxMode",configured:"workspace-write",effective:null,writable:true}),
      expect.objectContaining({id:"approvalPolicy",configured:"on-request",effective:null,writable:true})
    ]);
    expect(view.note).toContain("unset");
    const result=await f.update("codex",{sandboxMode:"workspace-write",approvalPolicy:"on-request"});
    expect(result.fields.map(field=>field.effective)).toEqual(["workspace-write","on-request"]);
    expect(f.config().backends.codex).toEqual(f.initial.backends.codex);
  });
  it("restores an unset native setting on partial failure",async()=>{
    const f=fixture();
    f.native.sandbox_mode=null;
    f.native.approval_policy=null;
    f.writeConfigValue.mockImplementationOnce(async({keyPath,value})=>{f.native[keyPath]=value;return {};})
      .mockImplementationOnce(async()=>{throw new Error("fixture write error");});
    await expect(f.update("codex",{sandboxMode:"workspace-write",approvalPolicy:"on-request"})).rejects.toThrow("provider_permissions_write_failed");
    expect(f.native).toEqual({sandbox_mode:null,approval_policy:null});
    expect(f.writeConfigValue).toHaveBeenLastCalledWith({keyPath:"sandbox_mode",value:null,mergeStrategy:"upsert"});
  });
  it("rejects a native configuration response missing a required field",async()=>{
    const f=fixture();
    delete f.native.sandbox_mode;
    expect((await f.read("codex")).fields.every(field=>!field.writable)).toBe(true);
    await expect(f.update("codex",{sandboxMode:"read-only"})).rejects.toThrow("provider_permission_not_supported");
  });
  it("does not edit an unverified/custom native Codex profile",async()=>{
    const f=fixture({custom:true});
    expect((await f.read("codex")).fields.every(x=>!x.writable)).toBe(true);
    await expect(f.update("codex",{sandboxMode:"danger-full-access"})).rejects.toThrow("provider_permission_not_supported");
    expect(f.writeConfigValue).not.toHaveBeenCalled();
  });
  it("rolls back its own partial Codex native writes if read-back fails",async()=>{
    const f=fixture();
    f.writeConfigValue.mockImplementationOnce(async({keyPath,value})=>{f.native[keyPath]=value;return {};})
      .mockImplementationOnce(async()=>({}));
    await expect(f.update("codex",{sandboxMode:"read-only",approvalPolicy:"never"})).rejects.toThrow("provider_permissions_write_failed");
    expect(f.native).toEqual({sandbox_mode:"workspace-write",approval_policy:"on-request"});
    expect(f.config().backends.codex).toEqual(f.initial.backends.codex);
  });
  it("changes only Claude's selected native user defaults and preserves rules",async()=>{
    const f=fixture(),file=path.join(f.claudeHome,"settings.json");
    fs.writeFileSync(file,JSON.stringify({permissions:{defaultMode:"default",deny:["Bash(example)"]},sandbox:{enabled:false,failIfUnavailable:true},other:"untouched"}));
    const result=await f.update("claude",{permissionMode:"dontAsk",shellSandbox:"on"});
    expect(result.restartRequired).toBe(false);
    expect(JSON.parse(fs.readFileSync(file,"utf8"))).toEqual({permissions:{defaultMode:"dontAsk",deny:["Bash(example)"]},sandbox:{enabled:true,failIfUnavailable:true},other:"untouched"});
    expect(result.fields[0]!.effective).toBeNull();
  });
  it("exposes an explicit Claude CLI override without pretending that a native file can override it",async()=>{
    const f=fixture({skip:true});
    expect((await f.read("claude")).fields[0]).toMatchObject({configured:"bypassPermissions",writable:false});
    await expect(f.update("claude",{permissionMode:"plan"})).rejects.toThrow("provider_permission_not_supported");
  });
  it("updates OpenCode v2 broad rules before later exceptions and preserves comments and unrelated data",async()=>{
    const f=fixture(),file=path.join(f.opencodeHome,"opencode.jsonc");
    fs.writeFileSync(file,'{\n  // preserve this comment\n  "permissions": [{"action":"*","resource":"*","effect":"ask"},{"action":"shell","resource":"git push *","effect":"deny"}],\n  "other": "untouched"\n}\n');
    const result=await f.update("opencode",{shell:"allow",edit:"deny"});
    expect(result.restartRequired).toBe(true);
    const text=fs.readFileSync(file,"utf8");
    expect(text).toContain("// preserve this comment");
    const data=JSON.parse(text.replace(/\/\/[^\n]*\n/g,"\n"));
    expect(data).toMatchObject({other:"untouched"});
    expect(data.permissions.at(-1)).toEqual({action:"shell",resource:"git push *",effect:"deny"});
    expect(data.permissions).toContainEqual({action:"shell",resource:"*",effect:"allow"});
    expect(data.permissions).toContainEqual({action:"edit",resource:"*",effect:"deny"});
  });
  it("does not overwrite native files changed after a permission read",async()=>{
    const f=fixture(),file=path.join(f.claudeHome,"settings.json");
    fs.writeFileSync(file,JSON.stringify({permissions:{defaultMode:"default"}}));
    const view=await f.read("claude");
    fs.writeFileSync(file,JSON.stringify({permissions:{defaultMode:"plan",deny:["Bash(example)"]}}));
    await expect(f.permissions.update("claude",{revision:view.revision,changes:{permissionMode:"bypassPermissions"},confirm:true})).rejects.toThrow("provider_permissions_changed");
    expect(JSON.parse(fs.readFileSync(file,"utf8")).permissions).toEqual({defaultMode:"plan",deny:["Bash(example)"]});
  });
  it("rejects unrecognized permission fields, stale revisions, cross-host revisions and unconfirmed writes",async()=>{
    const f=fixture(),g=fixture();
    const stale=(await f.read("antigravity")).revision;
    await f.update("antigravity",{terminalSandbox:"on"});
    const payload={revision:stale,changes:{approvalPolicy:"on-request"},confirm:true} as const;
    await expect(f.permissions.update("antigravity",payload)).rejects.toThrow("provider_permissions_changed");
    await expect(g.permissions.update("antigravity",payload)).rejects.toThrow("provider_permissions_changed");
    await expect(f.update("antigravity",{sandboxMode:"danger-full-access"})).rejects.toThrow("provider_permission_not_supported");
    expect(permissionUpdateSchema.safeParse({...payload,confirm:false}).success).toBe(false);
    expect(permissionUpdateSchema.safeParse({...payload,path:"arbitrary"}).success).toBe(false);
    expect(isMobileOperatorRouteAllowed("PUT","/api/provider-management/antigravity/permissions")).toBe(true);
    expect(isMobileOperatorRouteAllowed("PUT","/api/config")).toBe(false);
  });
});
