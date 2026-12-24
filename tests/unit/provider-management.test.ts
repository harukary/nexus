import { describe, expect, it, vi } from "vitest";
import { ProviderManagement } from "../../src/server/provider-management.js";
import type {BackendKind} from "../../src/backends/port.js";
import type {ProviderInstallation} from "../../src/server/provider-cli.js";
import type { CodexDeviceLoginResult } from "../../src/backends/codex/device-login.js";
import { OpencodeProviderAuth } from "../../src/backends/opencode/provider-auth.js";
import type { ClaudeLoginResult } from "../../src/backends/claude/login.js";

function fixture(oauth?:OpencodeProviderAuth, initialVersion="1.0.0", latestVersion:string|null="2.0.0", disabled:BackendKind[]=[], missing:BackendKind[]=[],blocked:BackendKind[]=[]) {
  const installed=new Map<string,string>();
  const releases=new Map<string,()=>void>();
  const update=vi.fn((backend:string,_targetVersion?:string)=>new Promise<void>(resolve=>{releases.set(backend,resolve);}));
  const inspect=vi.fn(async(backend:BackendKind):Promise<ProviderInstallation>=>missing.includes(backend)&&!installed.has(backend)?{installation:"missing",command:null,version:null}:{installation:"installed",command:backend,version:installed.get(backend)??(backend==="opencode"?"2.0.0":initialVersion)});
  const install=vi.fn(async(backend:BackendKind)=>{installed.set(backend,"2.0.0");});
  const enable=vi.fn(async(_backend:BackendKind)=>{});
  const latest=vi.fn(async()=>latestVersion);
  let finishCodex!:(result:CodexDeviceLoginResult)=>void;
  const codexRun=vi.fn((input?:{onOutput?:(output:string)=>void|Promise<void>})=>{
    void input?.onOutput?.("https://auth.openai.com/codex/device\nCode: ABCD-EFGH");
    return new Promise<CodexDeviceLoginResult>(resolve=>{finishCodex=resolve;});
  });
  const release=vi.fn();
  const acquire=vi.fn(()=>release);
  const afterCodexLogin=vi.fn(async()=>{});
  const service=new ProviderManagement({
    configured:()=> (["codex","claude","antigravity","opencode"] as BackendKind[]).filter(b=>!disabled.includes(b)),
    health:()=>undefined,acquire,inspect,latestVersion:latest,
    configurationBlocker:b=>blocked.includes(b)?"provider_config_incompatible":null,canInstall:()=>true,install,enable,
    codex:{run:codexRun,stop:async()=>{finishCodex({status:"cancelled",output:"",exitCode:null,signal:null});}},
    claude:{run:async()=>({status:"completed",output:"",exitCode:0,signal:null}) as ClaudeLoginResult,submitCode:async()=>({status:"completed",output:"",exitCode:0,signal:null}) as ClaudeLoginResult,getAuthUrl:()=>null,isActive:()=>false,stop:async()=>{},getAccountStatus:async()=>null},
    antigravity:()=>undefined,
    opencode:()=>oauth,
    afterCodexLogin,afterClaudeLogin:()=>{},update
  });
  return {service,update,release,acquire,afterCodexLogin,install,enable,inspect,finishUpdate:(backend:string,version=latestVersion??initialVersion)=>{installed.set(backend,version);releases.get(backend)!();},finishCodex:()=>finishCodex({status:"completed",output:"",exitCode:0,signal:null})};
}

describe("provider management",()=>{
  it("reports incompatible activation configuration before advertising or starting installation and enablement",async()=>{
    const f=fixture(undefined,"1.0.0","2.0.0",["claude","antigravity"],["claude"],["claude","antigravity"]);
    const rows=await f.service.status();
    for(const backend of ["claude","antigravity"]){
      expect(rows.find(p=>p.backend===backend)).toMatchObject({installSupported:false,enableSupported:false,configurationBlocker:"provider_config_incompatible"});
    }
    expect(()=>f.service.start("device:a","claude","install")).toThrow("provider_config_incompatible");
    expect(()=>f.service.start("device:a","antigravity","enable")).toThrow("provider_config_incompatible");
    expect(f.acquire).not.toHaveBeenCalled();
    expect(f.install).not.toHaveBeenCalled();
    expect(f.enable).not.toHaveBeenCalled();
  });
  it("distinguishes missing CLIs from installed disabled CLIs, without authenticating or replacing them",async()=>{
    const f=fixture(undefined,"1.0.0","2.0.0",["claude","antigravity"],["claude"]);
    const rows=await f.service.status();
    expect(rows.find(p=>p.backend==="claude")).toMatchObject({configured:false,installation:"missing",installSupported:true,enableSupported:false,loginSupported:false});
    expect(rows.find(p=>p.backend==="antigravity")).toMatchObject({configured:false,installation:"installed",installSupported:false,enableSupported:true,loginSupported:false});
    const op=f.service.start("device:a","claude","install");
    expect(()=>f.service.start("device:b","antigravity","enable")).toThrow("provider_maintenance_busy");
    await vi.waitFor(()=>expect(f.service.get("device:a",op.id).state).toBe("restart_required"));
    expect(f.install).toHaveBeenCalledWith("claude");
    expect((await f.service.status()).find(p=>p.backend==="claude")).toMatchObject({configured:false,installation:"installed",updateState:"restart_required"});
    expect(()=>f.service.start("device:a","claude","login")).toThrow("provider_not_configured");
    const enabled=f.service.start("device:a","antigravity","enable");
    await vi.waitFor(()=>expect(f.service.get("device:a",enabled.id).state).toBe("restart_required"));
    expect(f.enable).toHaveBeenCalledWith("antigravity");
    expect(f.install).toHaveBeenCalledTimes(1);
  });
  it("refuses installation over an existing executable and refuses enabling an absent one",async()=>{
    const f=fixture(undefined,"1.0.0","2.0.0",["claude"],["claude"]);
    const present=f.service.start("device:a","codex","install");
    await vi.waitFor(()=>expect(f.service.get("device:a",present.id)).toMatchObject({state:"failed",error:"provider_already_present"}));
    const absent=f.service.start("device:a","claude","enable");
    await vi.waitFor(()=>expect(f.service.get("device:a",absent.id)).toMatchObject({state:"failed",error:"provider_installation_unverified"}));
    expect(f.install).not.toHaveBeenCalled();expect(f.enable).not.toHaveBeenCalled();
  });
  it("allows independent provider updates, isolates owners, and requires one restart after completion",async()=>{
    const f=fixture();
    const op=f.service.start("device:a","codex","update");
    expect(op.state).toBe("running");
    expect(()=>f.service.get("device:b",op.id)).toThrow("provider_operation_not_found");
    expect(f.service.list("device:b")).toEqual([]);
    expect(f.service.list("device:a")).toEqual([{id:op.id,backend:"codex",action:"update",state:"running"}]);
    expect(()=>f.service.start("device:b","codex","update")).toThrow("provider_maintenance_busy");
    const other=f.service.start("device:b","claude","update");
    await vi.waitFor(()=>expect(f.update).toHaveBeenCalledTimes(2));
    expect(f.update).toHaveBeenCalledWith("codex",undefined);
    expect(f.update).toHaveBeenCalledWith("claude",undefined);
    expect(f.service.hasActiveOperations).toBe(true);
    expect((await f.service.status()).find(p=>p.backend==="codex")).toMatchObject({updateState:"updating",maintenanceAction:"update"});
    f.finishUpdate("codex");
    await vi.waitFor(()=>expect(f.release).toHaveBeenCalledOnce());
    expect(f.service.get("device:a",op.id).state).toBe("restart_required");
    expect(f.service.hasActiveOperations).toBe(true);
    expect(()=>f.service.start("device:b","codex","update")).toThrow("provider_restart_required");
    expect((await f.service.status()).find(p=>p.backend==="codex")).toMatchObject({updateState:"restart_required",version:"2.0.0"});
    f.finishUpdate("claude");
    await vi.waitFor(()=>expect(f.release).toHaveBeenCalledTimes(2));
    expect(f.service.get("device:b",other.id).state).toBe("restart_required");
    expect(f.service.hasActiveOperations).toBe(false);
    const fresh=fixture(undefined,"2.0.0");
    expect((await fresh.service.status()).find(p=>p.backend==="codex")).toMatchObject({updateState:"up_to_date"});
  });
  it("does not run an updater if the installed version is already current or unknown",async()=>{
    const current=fixture(undefined,"2.0.0");
    const op=current.service.start("device:a","codex","update");
    await vi.waitFor(()=>expect(current.service.get("device:a",op.id).state).toBe("completed"));
    expect(current.update).not.toHaveBeenCalled();
    const unknown=fixture(undefined,"1.0.0",null);
    const failed=unknown.service.start("device:a","codex","update");
    await vi.waitFor(()=>expect(unknown.service.get("device:a",failed.id)).toMatchObject({state:"failed",error:"provider_version_unknown"}));
    expect(unknown.update).not.toHaveBeenCalled();
  });
  it("does not claim success if the updater leaves the version unchanged",async()=>{
    const f=fixture();
    const op=f.service.start("device:a","codex","update");
    await vi.waitFor(()=>expect(f.update).toHaveBeenCalledOnce());
    f.finishUpdate("codex","1.0.0");
    await vi.waitFor(()=>expect(f.service.get("device:a",op.id)).toMatchObject({state:"failed",error:"provider_version_unchanged"}));
    expect((await f.service.status()).find(p=>p.backend==="codex")).toMatchObject({updateState:"available"});
  });
  it("exposes device login only to the initiating actor and clears authentication material",async()=>{
    const f=fixture();const op=f.service.start("device:a","codex","login");
    expect(f.service.get("device:a",op.id).authUrl).toBe("https://auth.openai.com/codex/device");
    expect(()=>f.service.get("device:b",op.id)).toThrow("provider_operation_not_found");
    f.finishCodex();
    await vi.waitFor(()=>expect(f.release).toHaveBeenCalledOnce());
    expect(f.service.get("device:a",op.id)).toMatchObject({state:"completed",authUrl:null,instructions:null});
    expect(f.afterCodexLogin).toHaveBeenCalledOnce();
  });
  it("starts a selected OpenCode OAuth method, protects its attempt, and cancels it",async()=>{
    const request=vi.fn(async(path:string,input:{method:string;json?:unknown})=>{
      if(path==="/integration")return [{id:"openai",methods:[{id:"device",type:"oauth"}]}];
      if(input.method==="DELETE")return true;
      if(path.endsWith("connect/oauth"))return {attemptID:"a",url:"https://auth.openai.com/device",instructions:"Enter code",mode:"code",time:{expires:Date.now()+60_000}};
      if(path.endsWith("/complete"))return true;
      return {status:"pending"};
    });
    const f=fixture(new OpencodeProviderAuth(request));
    expect(await f.service.opencodeLoginOptions()).toHaveLength(1);
    expect(()=>f.service.start("device:a","opencode","login")).toThrow("opencode_login_method_required");
    const op=f.service.start("device:a","opencode","login",{integrationId:"openai",methodId:"device"});
    await vi.waitFor(()=>expect(f.service.get("device:a",op.id).acceptsCode).toBe(true));
    await expect(f.service.submit("device:b",op.id,"code")).rejects.toThrow("provider_operation_not_found");
    await f.service.submit("device:a",op.id,"code");
    expect(f.service.get("device:a",op.id).acceptsCode).toBe(false);
    await f.service.cancel("device:a",op.id);
    await vi.waitFor(()=>expect(f.release).toHaveBeenCalledOnce());
    expect(f.service.get("device:a",op.id)).toMatchObject({state:"cancelled",authUrl:null,instructions:null});
  });
  it("registers an API key using the exclusive native login operation without retaining the secret",async()=>{
    let finish!:()=>void;
    const request=vi.fn(async(path:string,_input:{method:string;json?:unknown})=>{
      if(path==="/integration")return [{id:"opencode",methods:[{type:"key"}]}];
      return new Promise<boolean>(resolve=>{finish=()=>resolve(true);});
    });
    const f=fixture(new OpencodeProviderAuth(request));
    const selection={integrationId:"opencode",methodId:"key"};
    expect(()=>f.service.start("device:a","opencode","login",selection)).toThrow("opencode_api_key_required");
    expect(()=>f.service.start("device:a","codex","login",selection,"fixture-key")).toThrow("invalid_provider_operation");
    const op=f.service.start("device:a","opencode","login",selection,"fixture-key");
    expect(()=>f.service.get("device:b",op.id)).toThrow("provider_operation_not_found");
    expect(JSON.stringify(f.service.get("device:a",op.id))).not.toContain("fixture-key");
    expect(()=>f.service.start("device:b","opencode","login",selection,"other-key")).toThrow("provider_maintenance_busy");
    await vi.waitFor(()=>expect(request).toHaveBeenCalledWith("/integration/opencode/connect/key",{method:"POST",json:{key:"fixture-key"}}));
    await expect(f.service.cancel("device:a",op.id)).rejects.toThrow("provider_cancel_not_available");
    finish();
    await vi.waitFor(()=>expect(f.release).toHaveBeenCalledOnce());
    expect(f.service.get("device:a",op.id)).toMatchObject({state:"completed",authUrl:null,acceptsCode:false,error:null});
    expect(JSON.stringify(f.service.list("device:a"))).not.toContain("fixture-key");
  });
  it("does not start a command when the host is busy or login is unsupported",()=>{
    const f=fixture();
    f.acquire.mockReturnValueOnce(null as unknown as typeof f.release);
    expect(()=>f.service.start("device:a","codex","update")).toThrow("provider_maintenance_busy");
    expect(()=>f.service.start("device:a","opencode","login")).toThrow("opencode_login_not_supported");
    expect(f.update).not.toHaveBeenCalled();
  });
});
