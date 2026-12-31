import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {describe,expect,it,vi} from "vitest";
import type {BackendKind} from "../../src/backends/port.js";
import {ProviderCli,inspectProviderExecutable} from "../../src/server/provider-cli.js";
import {loadNexusConfig,writeNexusConfig,nexusConfigSchema} from "../../src/config/product-config.js";

function executable(file:string,body:string){
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,"#!/bin/sh\n"+body+"\n",{mode:0o755});
}
const names={codex:"codex",claude:"claude",antigravity:"agy",opencode:"opencode"};
async function fixture(run:(ctx:{root:string;home:string;configPath:string;commands:Record<BackendKind,string>;make:(execute?:ConstructorParameters<typeof ProviderCli>[0]["execute"])=>ProviderCli})=>Promise<void>){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"nexus-provider-cli-"));
  try{
    const home=path.join(root,"home"),nexusHome=path.join(root,"nexus"),configPath=path.join(nexusHome,"config.jsonc");
    fs.mkdirSync(home,{recursive:true});
    writeNexusConfig(configPath,nexusConfigSchema.parse({backends:{default:"codex",codex:{enabled:true},claude:{enabled:false},antigravity:{enabled:false,permissions:{approvalPolicy:"on-request",terminalSandbox:true}},opencode:{enabled:false}}}));
    const commands={...names};
    const make=(execute?:ConstructorParameters<typeof ProviderCli>[0]["execute"])=>new ProviderCli({commands,config:loadNexusConfig({nexusHome,configPath}),nexusHome,codexHome:path.join(nexusHome,".codex"),claudeHome:path.join(nexusHome,".claude"),opencodeHome:path.join(nexusHome,".opencode"),sourceEnv:{HOME:home,PATH:path.join(home,"bin")+":/usr/bin:/bin",GATEWAY_AUTH_TOKEN:"fixture-secret",ANTHROPIC_API_KEY:"fixture-key"},...(execute?{execute}:{})});
    await run({root,home,configPath,commands,make});
  }finally{fs.rmSync(root,{recursive:true,force:true});}
}

describe("Provider CLI lifecycle",()=>{
  it.each([["codex","update"],["claude","update"],["antigravity","update"],["opencode","upgrade"]] as const)("delegates %s update to the selected executable, not a PATH shadow or package manager",async(backend,action)=>fixture(async({root,home,commands,make})=>{
    const selected=path.join(home,"selected",names[backend]),trace=path.join(root,"trace");
    commands[backend]=selected;
    executable(path.join(home,"bin",names[backend]),"exit 93");
    for(const name of ["npm","volta","brew","pnpm"])executable(path.join(home,"bin",name),"exit 93");
    executable(selected,'if [ "$1" = "--version" ] || [ "$3" = "--version" ]; then echo "2.1.0"; exit 0; fi\nprintf "%s\\n" "$@" > "'+trace+'"\nprintf "%s" "$CODEX_HOME" > "'+trace+'.home"\ntest -z "$GATEWAY_AUTH_TOKEN"');
    const cli=make();
    await cli.update(backend,backend==="opencode"?"2.2.0":undefined);
    expect(fs.readFileSync(trace,"utf8").trim().split("\n")).toEqual(backend==="antigravity"?["--gemini_dir",path.join(root,"nexus",".gemini"),action]:backend==="opencode"?[action,"2.2.0"]:[action]);
    if(backend==="codex")expect(fs.readFileSync(trace+".home","utf8")).toBe(path.join(root,"nexus",".codex"));
  }));
  it("reports a broken existing executable as unknown, not missing",async()=>fixture(async({home,commands,make})=>{
    const selected=path.join(home,"bin","claude");
    executable(selected,"exit 3");
    expect(await make().inspect("claude")).toMatchObject({installation:"unknown",command:selected});
    commands.claude=path.join(home,"missing-custom","claude");
    expect(await make().inspect("claude")).toMatchObject({installation:"missing"});
    expect(make().canInstall("claude")).toBe(false);
  }));
  it.each([
    ["codex","https://chatgpt.com/codex/install.sh",".local/bin/codex",[]],
    ["claude","https://claude.ai/install.sh",".local/bin/claude",["latest"]],
    ["antigravity","https://antigravity.google/cli/install.sh",".local/bin/agy",[]],
    ["opencode","https://opencode.ai/v2/install",".opencode/bin/opencode",["--no-modify-path"]]
  ] as const)("installs %s via the fixed official route and verifies the exact binary before activating",async(backend,url,relative,args)=>fixture(async({home,configPath,make})=>{
    const target=path.join(home,relative);
    const execute=vi.fn<NonNullable<ConstructorParameters<typeof ProviderCli>[0]["execute"]>>(async(command,argv,options)=>{
      expect(options.env.GATEWAY_AUTH_TOKEN).toBeUndefined();
      expect(options.env.ANTHROPIC_API_KEY).toBeUndefined();
      if(command==="/usr/bin/curl"){expect(argv.at(-1)).toBe(url);expect(argv).toContain("--proto-redir");}
      else{expect(command).toBe("/bin/bash");expect(argv.slice(1)).toEqual(args);executable(target,"echo 2.1.0");}
    });
    const cli=make(execute);
    expect((await cli.inspect(backend)).installation).toBe("missing");
    await cli.install(backend);
    expect(execute).toHaveBeenCalledTimes(2);
    const saved=loadNexusConfig({nexusHome:path.dirname(configPath),configPath}).config!;
    expect(saved.backends.default).toBe("codex");
    expect(saved.backends[backend]).toMatchObject({enabled:true,command:target});
    expect(await inspectProviderExecutable(backend,target,{HOME:home,PATH:"/usr/bin:/bin"},path.dirname(configPath))).toMatchObject({installation:"installed",version:"2.1.0"});
    await expect(cli.install(backend)).rejects.toThrow();
    expect(execute).toHaveBeenCalledTimes(2);
  }));
  it("requires explicit ACP permissions and activates independently of Codex",async()=>fixture(async({home,configPath,make})=>{
    const target=path.join(home,"bin","agy");executable(target,"echo 1.5.25");
    const edited=structuredClone(loadNexusConfig({nexusHome:path.dirname(configPath),configPath}).config!);
    edited.backends.codex.sandboxMode="workspace-write";
    edited.backends.codex.approvalPolicy="on-request";
    edited.backends.antigravity.permissions=null;
    writeNexusConfig(configPath,edited);
    const cli=make();
    expect(cli.configurationBlocker("antigravity")).toBe("provider_config_incompatible");
    await expect(cli.activate("antigravity")).rejects.toThrow("provider_config_incompatible");
    edited.backends.antigravity.permissions={approvalPolicy:"on-request",terminalSandbox:true};
    writeNexusConfig(configPath,edited);
    expect(cli.configurationBlocker("antigravity")).toBeNull();
    await cli.activate("antigravity");
    const saved=loadNexusConfig({nexusHome:path.dirname(configPath),configPath}).config!;
    expect(saved.backends.antigravity.enabled).toBe(true);
    expect(saved.backends.codex).toEqual(edited.backends.codex);
  }));
  it("enables the installed CLI without downloading, preserving unrelated config changes",async()=>fixture(async({home,configPath,make})=>{
    const target=path.join(home,"bin","claude");executable(target,"echo 2.1.0");
    const execute=vi.fn<NonNullable<ConstructorParameters<typeof ProviderCli>[0]["execute"]>>();
    const cli=make(execute);
    const loaded=loadNexusConfig({nexusHome:path.dirname(configPath),configPath}).config!;
    const edited=structuredClone(loaded);edited.retention.eventLogDays=17;writeNexusConfig(configPath,edited);
    await cli.activate("claude");
    expect(execute).not.toHaveBeenCalled();
    const saved=loadNexusConfig({nexusHome:path.dirname(configPath),configPath}).config!;
    expect(saved.retention.eventLogDays).toBe(17);
    expect(saved.backends.claude).toMatchObject({enabled:true,command:target});
    expect(saved.backends.default).toBe("codex");
  }));
  it("fails closed if the installer leaves no verified executable or a wrong OpenCode major",async()=>fixture(async({home,configPath,make})=>{
    const execute=vi.fn<NonNullable<ConstructorParameters<typeof ProviderCli>[0]["execute"]>>(async(command)=>{if(command==="/bin/bash")executable(path.join(home,".opencode/bin/opencode"),"echo 1.9.0");});
    await expect(make(execute).install("opencode")).rejects.toThrow("provider_installation_unverified");
    expect(loadNexusConfig({nexusHome:path.dirname(configPath),configPath}).config!.backends.opencode.enabled).toBe(false);
  }));
});
