import {execFile} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {promisify} from "node:util";
import {describe,expect,it,vi} from "vitest";
import {createTestApp} from "../../helpers/createTestApp.js";
import {ProviderManagement} from "../../../src/server/provider-management.js";
import {ProviderPermissions} from "../../../src/server/provider-permissions.js";
import {OpencodeProviderAuth} from "../../../src/backends/opencode/provider-auth.js";
import {loadEnv} from "../../../src/config/env.js";
import {loadNexusConfig,nexusConfigSchema,writeNexusConfig} from "../../../src/config/product-config.js";
import type {BackendKind} from "../../../src/backends/port.js";
import type {ProviderInstallation} from "../../../src/server/provider-cli.js";

const exec=promisify(execFile);
describe("provider lifecycle through the same authenticated API and CLI",()=>{
  it("shares confirmed revision-bound permission writes between the paired-device API and real CLI",async()=>{
    const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"nexus-permission-cli-")));
    const configPath=path.join(root,"config.jsonc");
    const initial=nexusConfigSchema.parse({backends:{codex:{sandboxMode:"workspace-write",approvalPolicy:"on-request"},
      antigravity:{enabled:true,permissions:{approvalPolicy:"on-request",terminalSandbox:false}}}});
    writeNexusConfig(configPath,initial);
    const startup=loadNexusConfig({nexusHome:root});
    const env=loadEnv({GATEWAY_AUTH_TOKEN:"test-token",NEXUS_HOME:root,NEXUS_CONTEXT_HOME:root,
      CODEX_SANDBOX_MODE:"workspace-write",CODEX_APPROVAL_POLICY:"on-request",ANTIGRAVITY_ENABLED:"true"});
    const native:Record<string,unknown>={sandbox_mode:null,approval_policy:null,default_permissions:null};
    const inspect=async(b:BackendKind):Promise<ProviderInstallation>=>({installation:"installed",command:b,version:"2.1.0"});
    let busy=false;
    const permissions=new ProviderPermissions({env,startup,inspect,antigravityPolicy:{approvalPolicy:"on-request",terminalSandbox:false},
      codex:{readConfig:async()=>({config:{...native},origins:{}}),writeConfigValue:async({keyPath,value})=>{native[keyPath]=value;return {};}}});
    const providerManagement=new ProviderManagement({
      permissions,configured:()=>["codex","antigravity"],health:()=>undefined,acquire:()=>busy?null:()=>{},
      inspect,latestVersion:async()=>"2.1.0",
      codex:{run:async()=>({status:"completed",output:"",exitCode:0,signal:null})},
      claude:{run:async()=>({status:"completed",output:"",exitCode:0,signal:null}),submitCode:async()=>({status:"completed",output:"",exitCode:0,signal:null}),getAuthUrl:()=>null,isActive:()=>false,stop:async()=>{},getAccountStatus:async()=>null},
      antigravity:()=>undefined,afterCodexLogin:async()=>{},afterClaudeLogin:()=>{},update:async()=>{}
    });
    const ctx=createTestApp({providerManagement,repoRoot:root});
    try{
      const origin=await ctx.app.listen({host:"127.0.0.1",port:0});
      const cliEnv={...process.env,NEXUS_HOME:root,NEXUS_BASE_URL:origin,GATEWAY_AUTH_TOKEN:"test-token"};
      const cli=async(...args:string[])=>JSON.parse((await exec(path.resolve("bin/nexusctl"),["backends","permissions",...args],{env:cliEnv,timeout:20000})).stdout);
      const view=await cli("--backend","codex");
      expect(view.fields.map((f:{effective:unknown;writable:boolean})=>[f.effective,f.writable])).toEqual([[null,true],[null,true]]);
      const route="/api/provider-management/codex/permissions";
      expect((await ctx.app.inject({method:"GET",url:route})).statusCode).toBe(401);
      const pair=await ctx.app.inject({method:"POST",url:"/api/devices/pairing",headers:{authorization:"Bearer test-token"},payload:{origin:"https://provider-fixture.test"}});
      expect(pair.statusCode).toBe(201);
      const paired=await ctx.app.inject({method:"POST",url:"/api/devices/pair",payload:{serverId:pair.json().serverId,code:pair.json().code,deviceName:"Provider permission fixture",platform:"android"}});
      expect(paired.statusCode).toBe(201);
      const device={authorization:"Bearer "+paired.json().token};
      const read=await ctx.app.inject({method:"GET",url:route,headers:device});
      expect(read.statusCode).toBe(200);
      expect(read.json().revision).toBe(view.revision);
      const changes={sandboxMode:"read-only",approvalPolicy:"on-request"};
      const payload={revision:view.revision,changes,confirm:true};
      expect((await ctx.app.inject({method:"PUT",url:route,headers:device,payload:{...payload,confirm:false}})).statusCode).toBe(400);
      busy=true;
      expect((await ctx.app.inject({method:"PUT",url:route,headers:device,payload})).json()).toMatchObject({error:"provider_maintenance_busy"});
      busy=false;
      await expect(cli("--backend","codex","--revision",view.revision,"--set","sandboxMode=read-only")).rejects.toThrow();
      expect(native.sandbox_mode).toBeNull();
      const saved=await cli("--backend","codex","--revision",view.revision,"--set","sandboxMode=read-only","--set","approvalPolicy=on-request","--apply","--no-restart");
      expect(saved).toMatchObject({backend:"codex",restartRequired:true,restartRequested:false});
      expect(saved.fields.map((f:{effective:unknown})=>f.effective)).toEqual(["read-only","on-request"]);
      expect((await ctx.app.inject({method:"PUT",url:route,headers:device,payload})).json()).toMatchObject({error:"provider_permissions_changed"});
      const acp=await cli("--backend","antigravity");
      expect(acp.fields.map((f:{configured:unknown})=>f.configured)).toEqual(["on-request","off"]);
      expect(loadNexusConfig({nexusHome:root}).config?.backends.antigravity).toEqual(initial.backends.antigravity);
      expect(loadNexusConfig({nexusHome:root}).config?.backends.codex.sandboxMode).toBe("read-only");
      expect((await ctx.app.inject({method:"GET",url:route,headers:device})).json()).toMatchObject({restartRequired:true});
    }finally{await ctx.close();fs.rmSync(root,{recursive:true,force:true});}
  },60000);

  it("connects OpenCode credentials through the paired-device API and stdin CLI without exposing secrets",async()=>{
    const native=vi.fn(async(path:string,input:{method:string;json?:unknown})=>{
      if(path==="/integration")return [{id:"opencode",name:"OpenCode",methods:[{type:"key"},{id:"device",type:"oauth"}]},{id:"opencode-go",name:"OpenCode Go",methods:[{type:"key"}]}];
      if(input.json&&JSON.stringify(input.json).includes("fixture-rejected-secret"))throw Error("native fixture-rejected-secret");
      return true;
    });
    const providerManagement=new ProviderManagement({
      configured:()=>["opencode"],health:()=>undefined,acquire:()=>()=>{},
      inspect:async(b):Promise<ProviderInstallation>=>({installation:"installed",command:b,version:"2.4.5"}),
      latestVersion:async()=>"2.4.5",
      codex:{run:async()=>({status:"completed",output:"",exitCode:0,signal:null})},
      claude:{run:async()=>({status:"completed",output:"",exitCode:0,signal:null}),submitCode:async()=>({status:"completed",output:"",exitCode:0,signal:null}),getAuthUrl:()=>null,isActive:()=>false,stop:async()=>{},getAccountStatus:async()=>null},
      antigravity:()=>undefined,opencode:()=>new OpencodeProviderAuth(native),afterCodexLogin:async()=>{},afterClaudeLogin:()=>{},update:async()=>{}
    });
    const ctx=createTestApp({providerManagement});
    try{
      const origin=await ctx.app.listen({host:"127.0.0.1",port:0});
      const env={...process.env,NEXUS_HOME:ctx.env.NEXUS_HOME,NEXUS_BASE_URL:origin,GATEWAY_AUTH_TOKEN:"test-token"};
      const admin={authorization:"Bearer test-token"};
      const pair=await ctx.app.inject({method:"POST",url:"/api/devices/pairing",headers:admin,payload:{origin:"https://provider-fixture.test"}});
      expect(pair.statusCode).toBe(201);
      const paired=await ctx.app.inject({method:"POST",url:"/api/devices/pair",payload:{serverId:pair.json().serverId,code:pair.json().code,deviceName:"Provider key fixture",platform:"android"}});
      expect(paired.statusCode).toBe(201);
      const device={authorization:"Bearer "+paired.json().token};
      const route="/api/provider-management/opencode/operations";
      const options=await ctx.app.inject({method:"GET",url:"/api/provider-management/opencode/login-options",headers:device});
      expect(options.json()).toContainEqual({integrationId:"opencode-go",integrationName:"OpenCode Go",methodId:"key",type:"key",label:"API key"});
      const payload={action:"login",selection:{integrationId:"opencode",methodId:"key"},apiKey:"fixture-rejected-secret"};
      expect((await ctx.app.inject({method:"POST",url:route,payload})).statusCode).toBe(401);
      expect((await ctx.app.inject({method:"POST",url:route,headers:device,payload:{...payload,selection:{integrationId:"opencode",methodId:"device"}}})).statusCode).toBe(400);
      expect(native).not.toHaveBeenCalledWith("/integration/opencode/connect/key",expect.anything());
      const rejected=await ctx.app.inject({method:"POST",url:route,headers:device,payload});
      expect(rejected.statusCode).toBe(202);
      const id=rejected.json().id;
      expect(rejected.body).not.toContain(payload.apiKey);
      await vi.waitFor(async()=>{
        const result=await ctx.app.inject({method:"GET",url:"/api/provider-management/operations/"+id,headers:device});
        expect(result.json()).toMatchObject({state:"failed",error:"opencode_key_connection_failed"});
        expect(result.body).not.toContain(payload.apiKey);
      });
      expect((await ctx.app.inject({method:"GET",url:"/api/provider-management/operations/"+id,headers:admin})).statusCode).toBe(404);
      const listing=await exec(path.resolve("bin/nexusctl"),["backends","login-options","--backend","opencode"],{env,timeout:20000});
      expect(JSON.parse(listing.stdout)).toEqual(options.json());
      const pending=exec(path.resolve("bin/nexusctl"),["backends","login","--backend","opencode","--integration","opencode","--key-stdin","--apply"],{env,timeout:20000});
      pending.child.stdin!.end("fixture-cli-key");
      const result=await pending;
      expect(JSON.parse(result.stdout)).toMatchObject({state:"completed",backend:"opencode",action:"login",error:null});
      expect(result.stdout+result.stderr).not.toContain("fixture-cli-key");
      expect(native).toHaveBeenCalledWith("/integration/opencode/connect/key",{method:"POST",json:{key:"fixture-cli-key"}});
    }finally{await ctx.close();}
  },30000);

  it("accepts fixed install/enable actions, keeps operation ownership and verifies completion",async()=>{
    const installed=new Set<BackendKind>(["codex","antigravity"]);
    const install=vi.fn(async(b:BackendKind)=>{installed.add(b);});
    const enable=vi.fn(async(_b:BackendKind)=>{});
    const providerManagement=new ProviderManagement({
      configured:()=>["codex"],health:()=>undefined,acquire:()=>()=>{},
      inspect:async(b):Promise<ProviderInstallation>=>installed.has(b)?{installation:"installed",command:b,version:"2.1.0"}:{installation:"missing",command:null,version:null},
      latestVersion:async()=> "2.1.0",configurationBlocker:()=>null,canInstall:()=>true,install,enable,
      codex:{run:async()=>({status:"completed",output:"",exitCode:0,signal:null})},
      claude:{run:async()=>({status:"completed",output:"",exitCode:0,signal:null}),submitCode:async()=>({status:"completed",output:"",exitCode:0,signal:null}),getAuthUrl:()=>null,isActive:()=>false,stop:async()=>{},getAccountStatus:async()=>null},
      antigravity:()=>undefined,afterCodexLogin:async()=>{},afterClaudeLogin:()=>{},update:async()=>{}
    });
    const ctx=createTestApp({providerManagement});
    try{
      const origin=await ctx.app.listen({host:"127.0.0.1",port:0});
      const env={...process.env,NEXUS_HOME:ctx.env.NEXUS_HOME,NEXUS_BASE_URL:origin,GATEWAY_AUTH_TOKEN:"test-token"};
      const cli=async(...args:string[])=>JSON.parse((await exec(path.resolve("bin/nexusctl"),["backends",...args],{env,timeout:20000})).stdout);
      const catalog=await cli("status");
      expect(catalog.find((p:{backend:string})=>p.backend==="claude")).toMatchObject({installation:"missing",installSupported:true});
      const admin={authorization:"Bearer test-token"};
      const pair=await ctx.app.inject({method:"POST",url:"/api/devices/pairing",headers:admin,payload:{origin:"https://provider-fixture.test"}});
      expect(pair.statusCode).toBe(201);
      const paired=await ctx.app.inject({method:"POST",url:"/api/devices/pair",payload:{serverId:pair.json().serverId,code:pair.json().code,deviceName:"Provider fixture",platform:"android"}});
      expect(paired.statusCode).toBe(201);
      const device={authorization:"Bearer "+paired.json().token};
      const route="/api/provider-management/claude/operations";
      expect((await ctx.app.inject({method:"POST",url:route,payload:{action:"install"}})).statusCode).toBe(401);
      expect((await ctx.app.inject({method:"POST",url:route,headers:device,payload:{action:"install",url:"https://example.invalid/script"}})).statusCode).toBe(400);
      expect((await ctx.app.inject({method:"POST",url:route,headers:device,payload:{action:"install",selection:{integrationId:"x",methodId:"y"}}})).statusCode).toBe(400);
      expect(install).not.toHaveBeenCalled();
      const result=await cli("install","--backend","claude","--apply","--no-restart");
      expect(result).toMatchObject({operations:[{backend:"claude",action:"install",id:expect.any(String)}],restartRequested:false});
      const id=result.operations[0].id;
      expect((await ctx.app.inject({method:"GET",url:"/api/provider-management/operations/"+id,headers:device})).statusCode).toBe(404);
      await vi.waitFor(async()=>expect(await cli("operations",id)).toMatchObject({id,state:"restart_required"}),{timeout:10000,interval:100});
      expect(install).toHaveBeenCalledOnce();
      const enabling=await ctx.app.inject({method:"POST",url:"/api/provider-management/antigravity/operations",headers:device,payload:{action:"enable"}});
      expect(enabling.statusCode).toBe(202);
      await vi.waitFor(async()=>{const detail=await ctx.app.inject({method:"GET",url:"/api/provider-management/operations/"+enabling.json().id,headers:device});expect(detail.json()).toMatchObject({state:"restart_required",action:"enable"});});
      expect(enable).toHaveBeenCalledWith("antigravity");
      expect(install).toHaveBeenCalledOnce();
      expect(await cli("operations")).toHaveLength(1);
    }finally{await ctx.close();}
  },30000);
});
