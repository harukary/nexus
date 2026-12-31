import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { BackendKind } from "../backends/port.js";
import { antigravityCliArgs } from "../config/paths.js";
import { safeChildEnvironment } from "../config/child-env.js";
import { loadNexusConfig, validateFeatureDependencies, writeNexusConfig, type LoadedNexusConfig } from "../config/product-config.js";
import { parseInstalledVersion } from "./provider-versions.js";

const exec=promisify(execFile);
const installers={
  codex:{name:"codex",relative:".local/bin/codex",url:"https://chatgpt.com/codex/install.sh",args:[]},
  claude:{name:"claude",relative:".local/bin/claude",url:"https://claude.ai/install.sh",args:["latest"]},
  antigravity:{name:"agy",relative:".local/bin/agy",url:"https://antigravity.google/cli/install.sh",args:[]},
  opencode:{name:"opencode",relative:".opencode/bin/opencode",url:"https://opencode.ai/v2/install",args:["--no-modify-path"]}
} as const;

export type ProviderInstallation={
  installation:"installed"|"missing"|"unknown";
  command:string|null;
  version:string|null;
};

function exists(file:string):boolean {
  try{fs.lstatSync(file);return true;}catch{return false;}
}

/** Resolve the selected executable, not a package manager or installation channel.
 * The vendor's documented default path is only considered for a bare default name.
 */
export function resolveProviderExecutable(backend:BackendKind,command:string,env:NodeJS.ProcessEnv):string|null{
  if(command.includes("/"))return exists(command)?path.resolve(command):null;
  const candidates=(env.PATH??"").split(path.delimiter).filter(Boolean).map(dir=>path.resolve(dir,command));
  if(command===installers[backend].name)candidates.push(path.join(env.HOME??os.homedir(),installers[backend].relative));
  for(const candidate of candidates){
    try{fs.accessSync(candidate,fs.constants.X_OK);if(fs.statSync(candidate).isFile())return candidate;}catch{/* Check other PATH entries. */}
  }
  // A broken shim/symlink or non-executable file is not an invitation to install over it.
  return candidates.find(exists)??null;
}

export async function inspectProviderExecutable(backend:BackendKind,command:string,env:NodeJS.ProcessEnv,nexusHome:string):Promise<ProviderInstallation>{
  const selected=resolveProviderExecutable(backend,command,env);
  if(!selected)return {installation:"missing",command:null,version:null};
  try{
    const {stdout,stderr}=await exec(selected,backend==="antigravity"?antigravityCliArgs(nexusHome,["--version"]):["--version"],{env,timeout:5000,maxBuffer:32768});
    const version=(stdout||stderr).trim().split(/\r?\n/)[0]??"";
    if(version.length<=128&&parseInstalledVersion(version))return {installation:"installed",command:selected,version};
  }catch{/* The executable exists but its version cannot be verified. */}
  return {installation:"unknown",command:selected,version:null};
}

export function supportedProviderVersion(backend:BackendKind,version:string|null):boolean{
  const parsed=parseInstalledVersion(version);
  return Boolean(parsed&&(backend!=="opencode"||parsed.startsWith("2.")));
}

/** Fixed first-install routes and native updaters. No remote shell/URL/package arguments. */
export class ProviderCli{
  private readonly baseEnv:NodeJS.ProcessEnv;
  constructor(private readonly deps:{
    commands:Record<BackendKind,string>;
    config:LoadedNexusConfig;
    nexusHome:string;
    codexHome:string;
    claudeHome:string;
    opencodeHome:string;
    sourceEnv:NodeJS.ProcessEnv;
    execute?: (command:string,args:readonly string[],options:{env:NodeJS.ProcessEnv;cwd:string;timeout:number;maxBuffer:number})=>Promise<unknown>;
  }){
    this.baseEnv=safeChildEnvironment(deps.sourceEnv);
    const home=this.baseEnv.HOME??os.homedir();
    this.baseEnv.HOME=home;
    delete this.baseEnv.SSH_AUTH_SOCK;
  }
  private env(backend:BackendKind):NodeJS.ProcessEnv{
    const result={...this.baseEnv};
    if(backend==="codex")result.CODEX_HOME=this.deps.codexHome;
    if(backend==="claude")result.CLAUDE_CONFIG_DIR=this.deps.claudeHome;
    if(backend==="opencode")result.OPENCODE_CONFIG_DIR=this.deps.opencodeHome;
    return result;
  }
  inspect(backend:BackendKind){return inspectProviderExecutable(backend,this.deps.commands[backend],this.env(backend),this.deps.nexusHome);}
  private target(backend:BackendKind){return path.join(this.baseEnv.HOME!,installers[backend].relative);}
  configurationBlocker(backend:BackendKind):string|null{
    try{this.activationConfig(backend);return null;}
    catch(error){
      const code=error instanceof Error?error.message:"";
      return ["provider_config_unavailable","provider_config_changed","provider_config_incompatible"].includes(code)?code:"provider_config_unavailable";
    }
  }
  canInstall(backend:BackendKind):boolean{
    const command=this.deps.commands[backend];
    return (process.platform==="darwin"||process.platform==="linux")&&
      (command===installers[backend].name||command===this.target(backend));
  }

  private activationConfig(backend:BackendKind){
    const initial=this.deps.config.config;
    const loaded=loadNexusConfig({nexusHome:this.deps.nexusHome,configPath:this.deps.config.path});
    if(!initial||!loaded.config)throw new Error("provider_config_unavailable");
    // Read the current document after the operation; preserve unrelated edits and
    // refuse to overwrite a changed executable choice.
    if(loaded.config.backends[backend].command!==initial.backends[backend].command)throw new Error("provider_config_changed");
    const next=structuredClone(loaded.config);
    next.backends[backend].enabled=true;
    if(validateFeatureDependencies(next).length)throw new Error("provider_config_incompatible");
    return {path:loaded.path,config:next};
  }

  async activate(backend:BackendKind,command?:string):Promise<void>{
    const observed=command?await inspectProviderExecutable(backend,command,this.env(backend),this.deps.nexusHome):await this.inspect(backend);
    if(observed.installation!=="installed"||!supportedProviderVersion(backend,observed.version)||!observed.command)throw new Error("provider_installation_unverified");
    const next=this.activationConfig(backend);
    next.config.backends[backend].command=observed.command;
    writeNexusConfig(next.path,next.config);
  }

  async install(backend:BackendKind):Promise<void>{
    if(!this.canInstall(backend))throw new Error("provider_install_not_supported");
    this.activationConfig(backend);
    const target=this.target(backend);
    if((await this.inspect(backend)).installation!=="missing"||exists(target))throw new Error("provider_already_installed");
    const spec=installers[backend];
    const env=this.env(backend);
    env.PATH=[path.dirname(target),env.PATH??""].join(path.delimiter);
    if(backend==="codex"){
      env.CODEX_NON_INTERACTIVE="1";
      env.CODEX_INSTALL_DIR=path.dirname(target);
    }
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),"nexus-provider-install-"));
    try{
      const file=path.join(dir,"install.sh");
      const execute=this.deps.execute??exec;
      await execute("/usr/bin/curl",["--fail","--silent","--show-error","--location","--proto","=https","--proto-redir","=https","--max-time","60","--output",file,spec.url],
        {env,cwd:dir,timeout:65000,maxBuffer:32768});
      await execute("/bin/bash",[file,...spec.args],{env,cwd:dir,timeout:300000,maxBuffer:512*1024});
      await this.activate(backend,target);
    }finally{fs.rmSync(dir,{recursive:true,force:true});}
  }

  async update(backend:BackendKind,targetVersion?:string):Promise<void>{
    const observed=await this.inspect(backend);
    if(observed.installation!=="installed"||!supportedProviderVersion(backend,observed.version)||!observed.command)throw new Error("provider_installation_unverified");
    const args=backend==="opencode"?["upgrade",...(targetVersion?[targetVersion]:[])]:["update"];
    await exec(observed.command,backend==="antigravity"?antigravityCliArgs(this.deps.nexusHome,args):args,{env:this.env(backend),cwd:this.deps.nexusHome,timeout:300000,maxBuffer:128*1024});
  }
}
