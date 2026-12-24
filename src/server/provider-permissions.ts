import fs from "node:fs";
import path from "node:path";
import {createHash,randomUUID} from "node:crypto";
import {isDeepStrictEqual} from "node:util";
import {z} from "zod";
import {parse,modify,applyEdits,type ParseError} from "jsonc-parser";
import type {BackendKind} from "../backends/contract.js";
import type {CodexControlClient} from "../backends/appserver/client.js";
import type {Env} from "../config/env.js";
import type {SqliteStore} from "../storage/sqlite.js";
import {resolveOpencodeConfigPath} from "../config/paths.js";
import {assertSyncPathWithinRoot} from "../context/sync-tree.js";
import {loadNexusConfig,writeNexusConfig,validateFeatureDependencies,antigravityPermissionsSchema,codexApprovalSchema,codexSandboxSchema,type LoadedNexusConfig} from "../config/product-config.js";
import {ProviderManagementError} from "./provider-management.js";
import {supportedProviderVersion,type ProviderInstallation} from "./provider-cli.js";

const object=z.record(z.unknown());
const modes=["default","acceptEdits","plan","auto","dontAsk","bypassPermissions","manual"] as const;
const effects=["allow","ask","deny"] as const;
/** Clears the Nexus setting so the host environment or the CLI chooses. */
const AUTOMATIC="default";
const actions=["read","edit","shell","external_directory"] as const;
const ruleSchema=z.object({action:z.string().max(256),resource:z.string().max(8192),effect:z.enum(effects)}).passthrough();
type Rule=z.infer<typeof ruleSchema>;
type Field={id:string;label:string;configured:string|null;effective:string|null;choices:readonly string[];writable:boolean};
export type PermissionView={backend:BackendKind;revision:string;fields:Field[];note:string;restartRequired:boolean};
export const permissionUpdateSchema=z.object({
  revision:z.string().regex(/^[a-f0-9]{64}$/),
  changes:z.record(z.string().max(80)).refine(v=>Object.keys(v).length>0&&Object.keys(v).length<=4),
  confirm:z.literal(true)
}).strict();
export type PermissionUpdate=z.infer<typeof permissionUpdateSchema>;
type NativeFile={root:string;file:string;text:string;exists:boolean;data:Record<string,unknown>};

function fail(code:string,status=409):never{throw new ProviderManagementError(code,status);}
function field(id:string,label:string,value:unknown,effective:unknown,choices:readonly string[],writable:boolean):Field{
  const known=(v:unknown)=>typeof v==="string"&&choices.includes(v)?v:null;
  return {id,label,configured:known(value),effective:known(effective),choices,writable};
}
function toggle(value:unknown){return typeof value==="boolean"?(value?"on":"off"):null;}
function nativeJson(root:string,file:string,strict=false):NativeFile{
  assertSyncPathWithinRoot(root,file);
  const stat=fs.lstatSync(file,{throwIfNoEntry:false});
  if(stat&&(!stat.isFile()||stat.size>2*1024*1024))throw new Error("invalid_native_settings_file");
  const text=stat?fs.readFileSync(file,"utf8"):"{}\n";
  const errors:ParseError[]=[];
  const data=object.parse(strict?JSON.parse(text):parse(text,errors,{allowTrailingComma:true}));
  if(errors.length)throw new Error("invalid_native_settings");
  return {root,file,text,exists:!!stat,data};
}
function editJson(text:string,keys:(string|number)[],value:unknown,isArrayInsertion=false){
  return applyEdits(text,modify(text,keys,value,{isArrayInsertion,formattingOptions:{insertSpaces:true,tabSize:2}}));
}
function writeNative(snapshot:NativeFile,text:string,strict=false){
  const now=nativeJson(snapshot.root,snapshot.file,strict);
  if(now.exists!==snapshot.exists||now.text!==snapshot.text)fail("provider_permissions_changed");
  const errors:ParseError[]=[];
  object.parse(strict?JSON.parse(text):parse(text,errors,{allowTrailingComma:true}));
  if(errors.length)fail("provider_permissions_invalid");
  if(text===now.text)return;
  const temporary=snapshot.file+".tmp-"+randomUUID();
  try{
    fs.writeFileSync(temporary,text,{mode:0o600,flag:"wx"});
    fs.renameSync(temporary,snapshot.file);
  }finally{fs.rmSync(temporary,{force:true});}
}
function rules(data:Record<string,unknown>):Rule[]{return z.array(ruleSchema).parse(data.permissions??[]);}
function matches(pattern:string,value:string):boolean{
  let p=0,v=0,star=-1,checkpoint=0;
  while(v<value.length){
    if(pattern[p]==="*" ){star=p++;checkpoint=v;}
    else if(pattern[p]==="?"||pattern[p]===value[v]){p++;v++;}
    else if(star>=0){p=star+1;v=++checkpoint;}
    else return false;
  }
  while(pattern[p]==="*")p++;
  return p===pattern.length;
}
function broadIndex(items:Rule[],action:string){
  for(let i=items.length-1;i>=0;i--){
    const rule=items[i]!;
    if(rule.resource==="*"&&matches(rule.action,action))return i;
  }
  return -1;
}

/** Native provider settings, not a translation into a common sandbox level.
 * Only known fields are exposed, and effective per-project/managed rules remain
 * the provider's responsibility. Native files retain all other fields and rules.
 */
export class ProviderPermissions{
  private readonly boot=randomUUID();
  constructor(private readonly deps:{
    env:Env;
    startup:LoadedNexusConfig;
    codex:Pick<CodexControlClient,"readConfig"|"writeConfigValue">;
    antigravityPolicy:{approvalPolicy:string;terminalSandbox:boolean|undefined};
    inspect:(backend:BackendKind)=>Promise<ProviderInstallation>;
    settings?:Pick<SqliteStore,"getSettings"|"updateSettings">;
    models?:(backend:BackendKind)=>Promise<string[]>;
  }){}
  private load(){return loadNexusConfig({nexusHome:this.deps.env.NEXUS_HOME});}
  private view(backend:BackendKind,fields:Field[],note:string,state:unknown,restartRequired=false):PermissionView{
    const revision=createHash("sha256").update(JSON.stringify([this.boot,backend,fields,state])).digest("hex");
    return {backend,revision,fields,note,restartRequired};
  }
  /** The Nexus default for new turns; a Thread's own model selection still wins. */
  private async modelField(backend:BackendKind):Promise<Field|null>{
    if(!this.deps.models||backend!=="codex"&&backend!=="claude")return null;
    const config=this.load().config;
    const configured=config?.backends[backend].model??"";
    const fallback=backend==="claude"?this.deps.env.CLAUDE_MODEL_PRIMARY:"";
    let models:string[]=[];
    try{models=await this.deps.models(backend);}catch{/* Keep the current value selectable. */}
    const choices=[...new Set([AUTOMATIC,...models,configured,fallback].filter(Boolean))];
    return field("defaultModel","Default model",configured||AUTOMATIC,configured||fallback||AUTOMATIC,choices,!!config);
  }
  private writeModel(backend:"codex"|"claude",value:string){
    const loaded=this.load();
    if(!loaded.config)fail("provider_config_unavailable");
    const next=structuredClone(loaded.config);
    next.backends[backend].model=value===AUTOMATIC?"":value;
    writeNexusConfig(loaded.path,next);
    // Codex dispatch reads the runtime setting; Claude reads the config file.
    if(backend==="codex")this.deps.settings?.updateSettings({...this.deps.settings.getSettings(),model:next.backends.codex.model});
  }
  private async snapshot(backend:BackendKind){
    const native=await this.nativeSnapshot(backend),model=await this.modelField(backend);
    if(!model)return native;
    const revision=createHash("sha256").update(JSON.stringify([native.view.revision,model])).digest("hex");
    return {...native,view:{...native.view,revision,fields:[model,...native.view.fields]}};
  }
  private async nativeSnapshot(backend:BackendKind){
    const loaded=this.load(),config=loaded.config,startup=this.deps.startup.config,env=this.deps.env;
    const enabled=backend==="antigravity"?env.ANTIGRAVITY_ENABLED:startup?.backends[backend].enabled??false;
    const observed=await this.deps.inspect(backend);
    const supported=observed.installation==="installed"&&supportedProviderVersion(backend,observed.version);
    if(backend==="antigravity"){
      const desired=config?.backends.antigravity.permissions;
      const applied=enabled?this.deps.antigravityPolicy:null;
      // Explicit environment overrides are host-owned, not a remotely writable setting.
      const overridden=enabled&&(!startup?.backends.antigravity.enabled||
        !isDeepStrictEqual(startup.backends.antigravity.permissions,applied));
      const writable=!!config&&!overridden&&(supported||observed.installation==="missing");
      const fields=[field("approvalPolicy","Tool approval",desired?.approvalPolicy,applied?.approvalPolicy,["on-request","never"],writable),
        field("terminalSandbox","Terminal sandbox",toggle(desired?.terminalSandbox),toggle(applied?.terminalSandbox),["on","off"],writable)];
      const note=overridden?"Host environment overrides these settings. Edit locally.":"ACP launch policy. Terminal sandbox restricts terminal commands, not all file tools. Execution mode and workspace access are not managed by Nexus.";
      return {view:this.view(backend,fields,note,[desired,applied,observed.version],enabled&&!overridden&&!isDeepStrictEqual(desired,applied)),loaded};
    }
    if(backend==="codex"){
      const desired=config?.backends.codex;
      let native:Record<string,unknown>|null=null;
      if(enabled&&supported){try{native=(await this.deps.codex.readConfig({})).config;}catch{/* Unverified native policy. */}}
      const custom=native?.default_permissions!=null;
      const overridden=!!startup&&(env.CODEX_SANDBOX_MODE!==startup.backends.codex.sandboxMode||env.CODEX_APPROVAL_POLICY!==startup.backends.codex.approvalPolicy);
      // config/read explicitly returns null when the native default is unset.
      // This is an observed, restorable setting, not a verified runtime mode.
      const writable=!!desired&&!!native&&!custom&&!overridden&&
        codexSandboxSchema.nullable().safeParse(native.sandbox_mode).success&&
        codexApprovalSchema.nullable().safeParse(native.approval_policy).success;
      const fields=[field("sandboxMode","Sandbox",desired?.sandboxMode,native?.sandbox_mode,codexSandboxSchema.options,writable),
        field("approvalPolicy","Approval",desired?.approvalPolicy,native?.approval_policy,codexApprovalSchema.options,writable)];
      const note=custom?"Native custom permission profile is not editable here.":overridden?"Host environment overrides the Nexus policy. Edit locally.":!native?"Native configuration is unavailable. Effective permissions are unknown.":!writable?"Native permission settings are not recognized. Edit locally.":native.sandbox_mode===null||native.approval_policy===null?"Some native defaults are unset. The configured Nexus value alone does not establish effective permissions. Select a value and apply to configure it explicitly.":"Native host defaults are shown below. Project and managed policies may further restrict execution.";
      return {view:this.view(backend,fields,note,[desired?.sandboxMode,desired?.approvalPolicy,native?.sandbox_mode,native?.approval_policy,custom,observed.version],
        !!desired&&!!startup&&(desired.sandboxMode!==startup.backends.codex.sandboxMode||desired.approvalPolicy!==startup.backends.codex.approvalPolicy)),loaded,native};
    }
    try{
      if(backend==="claude"){
        const file=nativeJson(env.CLAUDE_HOME,path.join(env.CLAUDE_HOME,"settings.json"),true);
        const permissions=object.parse(file.data.permissions??{}),sandbox=object.parse(file.data.sandbox??{});
        const explicit=env.CLAUDE_SKIP_PERMISSIONS?"bypassPermissions":env.CLAUDE_PERMISSION_MODE.trim()||null;
        const fields=[field("permissionMode","Permission mode",explicit??permissions.defaultMode, null,modes,supported&&!explicit),
          field("shellSandbox","Shell sandbox",toggle(sandbox.enabled),null,["on","off"],supported)];
        const note=(explicit?"Permission mode is fixed by host CLI flags. ":"")+"Native user defaults; project and managed rules can override them. Nexus does not relay Claude permission prompts. Shell sandbox is not an all-tool sandbox.";
        return {view:this.view(backend,fields,note,[file.text,explicit,observed.version]),loaded,file};
      }
      const file=nativeJson(env.OPENCODE_HOME,resolveOpencodeConfigPath(env.OPENCODE_HOME));
      const items=rules(file.data);
      // A separate source copied by Context publication must not be overwritten at its destination.
      const source=resolveOpencodeConfigPath(path.join(env.NEXUS_CONTEXT_HOME,".config","opencode"));
      const projected=path.resolve(source)!==path.resolve(file.file)&&fs.existsSync(source);
      const fields=actions.map(action=>{
        const index=broadIndex(items,action);
        return field(action,action==="external_directory"?"External directory":action[0]!.toUpperCase()+action.slice(1),
          items[index]?.effect,null,effects,supported&&!projected);
      });
      const note=(projected?"Native settings are projected from a separate Context source. Edit there. ":"")+"Top-level native wildcard rules. Explicit resource exceptions keep their ordering; project/agent/managed rules may override these defaults. Broad allow rules can weaken built-in protections. No OS sandbox guarantee.";
      return {view:this.view(backend,fields,note,[file.text,projected,observed.version]),loaded,file};
    }catch{
      return {view:this.view(backend,[],"Native settings are unavailable or invalid. Edit on the host.",[observed.version]),loaded};
    }
  }
  async read(backend:BackendKind):Promise<PermissionView>{return (await this.snapshot(backend)).view;}
  async update(backend:BackendKind,input:PermissionUpdate):Promise<PermissionView>{
    if(input.confirm!==true)fail("provider_permissions_confirmation_required",400);
    const snapshot=await this.snapshot(backend),{view,loaded}=snapshot;
    if(input.revision!==view.revision)fail("provider_permissions_changed");
    for(const [id,value] of Object.entries(input.changes)){
      const field=view.fields.find(f=>f.id===id);
      if(!field?.writable||!field.choices.includes(value))fail("provider_permission_not_supported",400);
    }
    const changes=Object.fromEntries(Object.entries(input.changes).filter(([id,value])=>view.fields.find(f=>f.id===id)?.configured!==value||
      (backend==="codex"&&view.fields.find(f=>f.id===id)?.effective!==value)));
    const model=changes.defaultModel;
    delete changes.defaultModel;
    if(!Object.keys(changes).length){
      if(model===undefined||backend!=="codex"&&backend!=="claude")return view;
      this.writeModel(backend,model);
      return this.read(backend);
    }
    let restartRequired=false;
    if(backend==="codex"||backend==="antigravity"){
      if(!loaded.config)fail("provider_config_unavailable");
      const previous=loaded.config;
      const next=structuredClone(previous);
      if(backend==="antigravity"){
        const parsed=antigravityPermissionsSchema.safeParse({
          approvalPolicy:changes.approvalPolicy??previous.backends.antigravity.permissions?.approvalPolicy,
          terminalSandbox:changes.terminalSandbox===undefined?previous.backends.antigravity.permissions?.terminalSandbox:changes.terminalSandbox==="on"
        });
        if(!parsed.success)fail("provider_permissions_incomplete",400);
        next.backends.antigravity.permissions=parsed.data;
        restartRequired=next.backends.antigravity.enabled;
      }else{
        const desired=next.backends.codex;
        if(changes.sandboxMode!==undefined)desired.sandboxMode=codexSandboxSchema.parse(changes.sandboxMode);
        if(changes.approvalPolicy!==undefined)desired.approvalPolicy=codexApprovalSchema.parse(changes.approvalPolicy);
        const native=snapshot.native;
        if(!native)fail("provider_permission_unverified");
        const writes=Object.entries(changes).map(([key,value])=>({keyPath:key==="sandboxMode"?"sandbox_mode":"approval_policy",value}));
        const attempted:typeof writes=[];
        try{
          for(const write of writes){
            attempted.push(write);
            await this.deps.codex.writeConfigValue({...write,mergeStrategy:"upsert"});
          }
          const after=(await this.deps.codex.readConfig({})).config;
          if(writes.some(write=>after[write.keyPath]!==write.value))fail("provider_permission_readback_failed");
          const latest=this.load().config;
          if(!latest||!isDeepStrictEqual(latest,previous))fail("provider_permissions_changed");
          writeNexusConfig(loaded.path,next);
        }catch{
          // Revert only our own observed values; never overwrite a concurrent native edit.
          try{
            const after=(await this.deps.codex.readConfig({})).config;
            const restored:typeof writes=[];
            for(const write of attempted.reverse())if(after[write.keyPath]===write.value&&native[write.keyPath]!==write.value){
              await this.deps.codex.writeConfigValue({keyPath:write.keyPath,value:native[write.keyPath],mergeStrategy:"upsert"});
              restored.push(write);
            }
            if(restored.length){
              const readback=(await this.deps.codex.readConfig({})).config;
              if(restored.some(write=>readback[write.keyPath]!==native[write.keyPath]))fail("provider_permissions_partial",503);
            }
          }catch{fail("provider_permissions_partial",503);}
          fail("provider_permissions_write_failed",503);
        }
        restartRequired=true;
      }
      if(backend==="antigravity"){
        if(validateFeatureDependencies(next).length)fail("provider_config_incompatible");
        if(!isDeepStrictEqual(this.load().config,previous))fail("provider_permissions_changed");
        writeNexusConfig(loaded.path,next);
      }
    }else{
      const file=snapshot.file;
      if(!file)fail("provider_permission_unverified");
      let text=file.text;
      if(backend==="claude"){
        if(changes.permissionMode!==undefined)text=editJson(text,["permissions","defaultMode"],changes.permissionMode);
        if(changes.shellSandbox!==undefined)text=editJson(text,["sandbox","enabled"],changes.shellSandbox==="on");
        const data=object.parse(JSON.parse(text));
        if(changes.permissionMode!==undefined&&object.parse(data.permissions??{}).defaultMode!==changes.permissionMode||
          changes.shellSandbox!==undefined&&toggle(object.parse(data.sandbox??{}).enabled)!==changes.shellSandbox)
          fail("provider_permission_readback_failed");
        writeNative(file,text,true);
      }else{
        const items=rules(file.data);
        for(const [action,value] of Object.entries(changes)){
          const index=broadIndex(items,action),effect=z.enum(effects).parse(value);
          if(index>=0&&items[index]?.action===action){
            text=editJson(text,["permissions",index,"effect"],effect);
            items[index]={...items[index]!,effect};
          }else{
            const rule={action,resource:"*",effect};
            // Insert after the last matching broad rule but before any later
            // resource-specific exceptions. Never append a blanket allow over them.
            if(file.data.permissions===undefined&&items.length===0)text=editJson(text,["permissions"],[rule]);
            else text=editJson(text,["permissions",index+1],rule,true);
            items.splice(index+1,0,rule);
          }
        }
        const updatedRules=rules(object.parse(parse(text)));
        if(!isDeepStrictEqual(updatedRules,items))fail("provider_permission_readback_failed");
        writeNative(file,text);
        restartRequired=!!this.deps.startup.config?.backends.opencode.enabled;
      }
    }
    if(model!==undefined&&(backend==="codex"||backend==="claude"))this.writeModel(backend,model);
    const updated=await this.read(backend);
    if(Object.entries(changes).some(([id,value])=>updated.fields.find(f=>f.id===id)?.configured!==value))fail("provider_permission_readback_failed",503);
    return {...updated,restartRequired:restartRequired||updated.restartRequired};
  }
}
