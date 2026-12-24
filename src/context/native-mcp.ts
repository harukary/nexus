import fs from "node:fs";
import path from "node:path";
import {createHash} from "node:crypto";
import {isDeepStrictEqual} from "node:util";
import {parse, parseTree, findNodeAtLocation, getNodeValue, modify, applyEdits, type ParseError} from "jsonc-parser";
import {assertSyncPathWithinRoot} from "./sync-tree.js";
import {readPrivateAntigravityMcpServers} from "./antigravity-context.js";
import {isMcpEnabled, mcpBackendEnabled, nativeConfig, nativeServers, codexAppsConfig, codexFeaturesConfig, loadManifest, writeAtomic, MCP_BACKENDS, type McpBackend, type McpHomes, type SharedMcpRegistry} from "./shared-mcp.js";

export type NativeMcpRoute = {
  id:string;
  backend:McpBackend;
  label:string;
  source:"configuration"|"plugin"|"app";
  enabled:"enabled"|"disabled"|"unknown";
  authentication:"authenticated"|"required"|"not_required"|"unknown";
  control:"configuration"|"manual";
};
export type NativeMcpOverlap = {
  connectionId:string;
  backend:McpBackend;
  nativeId:string;
  kind:"name_conflict"|"possible_duplicate";
  managedEnabled:boolean;
  nativeEnabled:NativeMcpRoute["enabled"];
};
export type CodexAppsPolicy = {
  featuresEnabled:boolean;
  defaultEnabled:boolean;
  defaultControl:"configuration"|"manual";
  defaultRouteId:string;
};
export type ClaudeConnectorsPolicy = {
  connectorsEnabled:boolean;
  control:"configuration"|"manual";
  routeId:string;
};
export type NativeMcpInventory = {
  revision:string;
  coverage:Record<McpBackend,"partial"|"unavailable"|"not_configured">;
  items:NativeMcpRoute[];
  overlaps:NativeMcpOverlap[];
  codexAppsPolicy?:CodexAppsPolicy;
  claudeConnectorsPolicy?:ClaudeConnectorsPolicy;
};
export type NativeAppRegistration = {id:string;name:string|null;enabled:boolean};
export type NativeMcpRoots = {homes:McpHomes; antigravityHome?:string; userRoot:string; configuredBackends:readonly McpBackend[]; codexApps?:readonly NativeAppRegistration[]; codexAppsStale?:boolean; codexConfigEditable?:boolean};
type Json = Record<string,unknown>;
type PrivateRoute = {view:NativeMcpRoute;name:string;appId?:string;endpoint:string|null;file?:string;keys?:string[];before?:string};
const safeConfigKey=(value:string,max:number)=>new RegExp("^[A-Za-z0-9][A-Za-z0-9_-]{0,"+(max-1)+"}$").test(value);
const hash=(value:unknown)=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const CODEX_APPS_DEFAULT_ID="native_"+hash(["codex","apps","_default"]).slice(0,32);
export const CLAUDE_CONNECTORS_ID="native_"+hash(["claude","connectors","claude_ai"]).slice(0,32);
const object=(value:unknown):Json=>{
  if(!value||typeof value!=="object"||Array.isArray(value))throw new Error("Invalid MCP configuration");
  return value as Json;
};
// Read only explicitly documented configuration files, not auth stores.
// Reject symlinks, non-regular files and unbounded input; never log raw data.
function readConfig(root:string,file:string):string|undefined{
  if(!fs.existsSync(root))return undefined;
  assertSyncPathWithinRoot(root,file);
  const stat=fs.lstatSync(file,{throwIfNoEntry:false});
  if(!stat)return undefined;
  if(!stat.isFile()||stat.size>8*1024*1024)throw new Error("Native MCP configuration unavailable");
  return fs.readFileSync(file,"utf8");
}
function json(text:string):Json{
  const errors:ParseError[]=[];
  const data:unknown=parse(text,errors,{allowTrailingComma:true});
  if(errors.length)throw new Error("Invalid MCP configuration");
  return object(data);
}
// Some native configuration files contain unrelated account/profile fields.
// Materialize only the documented MCP subtree, never the account objects.
function jsonEntries(text:string|undefined,keys:string[]):Json{
  if(text===undefined)return {};
  const errors:ParseError[]=[];
  const root=parseTree(text,errors,{allowTrailingComma:true});
  if(errors.length||!root||root.type!=="object")throw new Error("Invalid MCP configuration");
  const node=findNodeAtLocation(root,keys);
  return node?object(getNodeValue(node)):{};
}
function safeLabel(name:string):string{
  return /^[A-Za-z0-9][A-Za-z0-9 ._()-]{0,79}$/.test(name)&&!name.includes("..")?name:"Native registration";
}
const normalize=(value:string)=>value.toLowerCase().replace(/[^a-z0-9]/g,"");
// Prefixes at an explicit separator are only overlap hints, never identity.
function serviceHint(left:string,right:string):boolean{
  const a=left.toLowerCase(),b=right.toLowerCase();
  if(!normalize(a)||!normalize(b))return false;
  if(normalize(a)===normalize(b))return true;
  const starts=(long:string,short:string)=>short.length>=4&&long.startsWith(short)&&/[-_. ]/.test(long[short.length]??"");
  if(starts(a,b)||starts(b,a))return true;
  // Legacy native names frequently append an independently chosen account
  // or route label. Match only the leading service token as a weak hint.
  const family=(value:string)=>value.split(/[-_. ]+/)[0]??"";
  const leftFamily=family(a),rightFamily=family(b);
  return leftFamily===rightFamily&&leftFamily.length>=4&&!["native","local","remote","server","plugin","nexus","connector","service"].includes(leftFamily);
}
// URL is used only locally for route matching. No path, hostname, URL,
// command, token, header, account or raw config is returned to clients.
function endpoint(value:unknown):string|null{
  if(typeof value!=="string")return null;
  try{
    const url=new URL(value);
    if(!["http:","https:"].includes(url.protocol)||url.username||url.password)return null;
    return url.origin+url.pathname.replace(/\/+$/,"");
  }catch{return null;}
}
function nativeState(backend:McpBackend,value:Json,plugin:boolean):NativeMcpRoute["enabled"]{
  if(backend==="codex")return value.enabled===false?"disabled":"enabled";
  if(backend==="opencode"||backend==="antigravity")return value.disabled===true?"disabled":plugin?"unknown":"enabled";
  // Claude's opt-outs are project scoped; a global registration alone
  // cannot establish effective enablement.
  return "unknown";
}
function scan(input:NativeMcpRoots){
  const rows:PrivateRoute[]=[];
  const coverage=Object.fromEntries(MCP_BACKENDS.map(backend=>[backend,input.configuredBackends.includes(backend)?"partial":"not_configured"])) as NativeMcpInventory["coverage"];
  const add=(backend:McpBackend,source:NativeMcpRoute["source"],sourceKey:string,entries:Json,owned:Json,config?:{file:string;keys:string[];before:string})=>{
    for(const [name,raw] of Object.entries(entries)){
      // Ownership is authoritative even when an owned definition has drifted.
      // Its conflict is separately reported by listSharedMcp; never offer
      // native controls for it.
      if(Object.hasOwn(owned,name))continue;
      const value=object(raw);
      const label=safeLabel(name);
      const canControl=backend==="codex"
        ?Boolean(input.codexConfigEditable&&label===name&&safeConfigKey(name,80))
        :!!config&&label===name&&["opencode","antigravity"].includes(backend)&&safeConfigKey(name,80);
      const view:NativeMcpRoute={id:"native_"+hash([backend,sourceKey,name]).slice(0,32),backend,label,source,enabled:nativeState(backend,value,source==="plugin"),authentication:"unknown",control:canControl?"configuration":"manual"};
      rows.push({view,name,endpoint:endpoint(value.url??value.serverUrl??value.httpUrl),...(canControl&&backend!=="codex"?config:{})});
    }
  };
  let codexAppsOverrides:Json={};
  let codexFeaturesAppsEnabled=true;
  let claudeSettingsFile:string|undefined;
  let claudeSettingsBefore:string|undefined;
  let claudeConnectorsPolicy:ClaudeConnectorsPolicy|undefined;
  for(const backend of ["codex","claude","opencode"] as const){
    if(coverage[backend]==="not_configured")continue;
    try{
      const config=nativeConfig(backend,input.homes[backend]);
      const before=readConfig(input.homes[backend],config.file);
      // Assert the manifest path too; do not follow a redirected manifest.
      readConfig(input.homes[backend],config.manifest);
      const owned=loadManifest(config.manifest,config.file).servers;
      const entries=backend==="codex"?nativeServers(backend,before,config.keys):jsonEntries(before,config.keys);
      if(backend==="codex"){
        codexAppsOverrides=codexAppsConfig(before);
        codexFeaturesAppsEnabled=codexFeaturesConfig(before).apps!==false;
      }
      add(backend,"configuration","global",entries,owned,before===undefined?undefined:{file:config.file,keys:config.keys,before});
    }catch{coverage[backend]="unavailable";}
  }
  if(coverage.claude!=="not_configured"){
    const file=path.join(input.homes.claude,"settings.json");
    try{
      const before=readConfig(input.homes.claude,file);
      const parsed=before===undefined?{}:json(before);
      claudeSettingsFile=file;
      claudeSettingsBefore=before;
      claudeConnectorsPolicy={
        connectorsEnabled:parsed.disableClaudeAiConnectors!==true,
        control:"configuration",
        routeId:CLAUDE_CONNECTORS_ID,
      };
    }catch{
      claudeConnectorsPolicy={connectorsEnabled:true,control:"manual",routeId:CLAUDE_CONNECTORS_ID};
    }
  }
  if(coverage.antigravity!=="not_configured"){
    if(!input.antigravityHome)coverage.antigravity="unavailable";
    else try{
      const home=input.antigravityHome;
      const root=path.join(home,".gemini","config");
      const file=path.join(root,"mcp_config.json");
      const before=readConfig(home,file);
      const global=jsonEntries(before,["mcpServers"]);
      add("antigravity","configuration","global",global,{},before===undefined?undefined:{file,keys:["mcpServers"],before});
      const plugins=path.join(root,"plugins");
      if(fs.existsSync(plugins)){
        assertSyncPathWithinRoot(home,plugins);
        for(const entry of fs.readdirSync(plugins,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name)).slice(0,100)){
          if(!entry.isDirectory()||entry.isSymbolicLink())continue;
          const folder=path.join(plugins,entry.name);
          // Exclude the Nexus-owned plugin, including its optional private
          // definitions, without mistaking another user's plugin for ours.
          if(entry.name==="nexus-interactive"&&readConfig(home,path.join(folder,".nexus-owner"))===path.resolve(input.userRoot)+"\n")continue;
          try{
            const text=readConfig(home,path.join(folder,"mcp_config.json"));
            if(text!==undefined)add("antigravity","plugin","plugin:"+entry.name,jsonEntries(text,["mcpServers"]),{});
          }catch{ /* Partial coverage remains explicit. */ }
        }
      }
    }catch{coverage.antigravity="unavailable";}
  }
  // Codex's committed installed-app snapshot has registration metadata only.
  // It is not an account inventory. Explicit config.toml flags take precedence:
  // features.apps=false -> apps.<id>.enabled -> apps._default.enabled -> snapshot.
  const rawDefaultApp=Object.hasOwn(codexAppsOverrides,"_default")?codexAppsOverrides._default:undefined;
  const explicitDefaultEnabled=rawDefaultApp&&typeof rawDefaultApp==="object"&&!Array.isArray(rawDefaultApp)&&typeof (rawDefaultApp as Json).enabled==="boolean"
    ?(rawDefaultApp as Json).enabled as boolean
    :undefined;
  const codexAppsPolicy:CodexAppsPolicy|undefined=coverage.codex==="not_configured"?undefined:{
    featuresEnabled:codexFeaturesAppsEnabled,
    defaultEnabled:explicitDefaultEnabled??true,
    defaultControl:input.codexConfigEditable&&codexFeaturesAppsEnabled&&coverage.codex!=="unavailable"?"configuration":"manual",
    defaultRouteId:CODEX_APPS_DEFAULT_ID,
  };
  if(coverage.codex!=="not_configured")for(const app of input.codexApps??[]){
    const name=app.name??"";
    const rawOverride=Object.hasOwn(codexAppsOverrides,app.id)?codexAppsOverrides[app.id]:undefined;
    const overrideEnabled=rawOverride&&typeof rawOverride==="object"&&!Array.isArray(rawOverride)?(rawOverride as Json).enabled:undefined;
    const enabled:NativeMcpRoute["enabled"]=!codexFeaturesAppsEnabled
      ?"disabled"
      :typeof overrideEnabled==="boolean"
        ?(overrideEnabled?"enabled":"disabled")
        :typeof explicitDefaultEnabled==="boolean"
          ?(explicitDefaultEnabled?"enabled":"disabled")
          :input.codexAppsStale?"unknown":app.enabled?"enabled":"disabled";
    const canControl=Boolean(input.codexConfigEditable&&codexFeaturesAppsEnabled&&safeConfigKey(app.id,128));
    rows.push({name,appId:app.id,endpoint:null,view:{id:"native_"+hash(["codex","app",app.id]).slice(0,32),backend:"codex",label:safeLabel(name),source:"app",enabled,authentication:"unknown",control:canControl?"configuration":"manual"}});
  }
  // Native collisions between sources are ambiguous: never edit them.
  for(const row of rows){
    const collided=row.view.source==="app"
      ?rows.some(other=>other!==row&&other.view.backend===row.view.backend&&other.view.source==="app"&&other.appId===row.appId)
      :rows.some(other=>other!==row&&other.view.backend===row.view.backend&&other.view.source!=="app"&&other.name===row.name);
    if(coverage[row.view.backend]==="unavailable"||collided){
      row.view.control="manual";
      delete row.file;delete row.keys;delete row.before;
    }
  }
  rows.sort((a,b)=>a.view.backend.localeCompare(b.view.backend)||a.view.label.localeCompare(b.view.label)||a.view.id.localeCompare(b.view.id));
  return {rows,coverage,codexAppsPolicy,claudeConnectorsPolicy,claudeSettingsFile,claudeSettingsBefore};
}

function inventory(registry:SharedMcpRegistry,snapshot:ReturnType<typeof scan>):NativeMcpInventory{
  const overlaps:NativeMcpOverlap[]=[];
  for(const [connectionId,connection] of Object.entries(registry.connections)){
    const target=connection.target.kind==="http"?endpoint(connection.target.url):null;
    const labels=[connection.serviceId,registry.services[connection.serviceId]?.label??""].filter(Boolean);
    for(const row of snapshot.rows){
      const backend=row.view.backend,binding=connection.bindings[backend];
      if(!binding)continue;
      const exact=row.view.source!=="app"&&row.name===binding.nativeName;
      const sameService=[...labels,binding.nativeName].some(label=>serviceHint(label,row.name));
      if(!exact&&!sameService&&!(target&&target===row.endpoint))continue;
      overlaps.push({connectionId,backend,nativeId:row.view.id,kind:exact?"name_conflict":"possible_duplicate",managedEnabled:isMcpEnabled(registry,connection,backend),nativeEnabled:row.view.enabled});
    }
  }
  overlaps.sort((a,b)=>a.connectionId.localeCompare(b.connectionId)||a.backend.localeCompare(b.backend)||a.nativeId.localeCompare(b.nativeId));
  const value={coverage:snapshot.coverage,items:snapshot.rows.map(row=>row.view),overlaps,...(snapshot.codexAppsPolicy?{codexAppsPolicy:snapshot.codexAppsPolicy}:{}),...(snapshot.claudeConnectorsPolicy?{claudeConnectorsPolicy:snapshot.claudeConnectorsPolicy}:{})};
  return {...value,revision:hash(value)};
}
export function readNativeMcpInventory(input:NativeMcpRoots,registry:SharedMcpRegistry):NativeMcpInventory{
  return inventory(registry,scan(input));
}
export class NativeMcpError extends Error{
  constructor(readonly code:"native_mcp_name_conflict"|"native_mcp_overlap_confirmation_required"|"native_mcp_revision_conflict"|"native_mcp_control_unsupported"|"native_mcp_route_not_found",readonly current:NativeMcpInventory){super(code);}
}
// Guard newly enabled managed paths, including backend-wide reactivation.
// Same-name conflicts cannot be acknowledged away. An exact inventory
// revision is required for intentional coexistence; it is not an OAuth grant.
export function assertNativeMcpActivation(input:NativeMcpRoots,before:SharedMcpRegistry,after:SharedMcpRegistry,options:{coexistenceRevision?:string | undefined; namesOnly?:boolean} = {}):void{
  const snapshot=scan(input),current=inventory(before,snapshot),next=inventory(after,snapshot);
  const enablingAntigravity = !mcpBackendEnabled(before,"antigravity") && mcpBackendEnabled(after,"antigravity");
  const reservedNames = Object.entries(after.connections).flatMap(([id,connection]) => {
    const name = connection.bindings.antigravity?.nativeName;
    return name && (enablingAntigravity || name !== before.connections[id]?.bindings.antigravity?.nativeName) ? [name] : [];
  });
  if (reservedNames.length) {
    const privateServers = readPrivateAntigravityMcpServers(input.userRoot);
    if (reservedNames.some(name => Object.hasOwn(privateServers,name))) throw new NativeMcpError("native_mcp_name_conflict",current);
  }
  const newlyActive=next.overlaps.filter(row=>row.managedEnabled&&
    !current.overlaps.some(old=>old.connectionId===row.connectionId&&old.backend===row.backend&&old.nativeId===row.nativeId&&old.kind===row.kind&&old.managedEnabled));
  if(newlyActive.some(row=>row.kind==="name_conflict"))throw new NativeMcpError("native_mcp_name_conflict",current);
  if(!options.namesOnly && newlyActive.some(row=>row.nativeEnabled!=="disabled") && options.coexistenceRevision!==current.revision)
    throw new NativeMcpError("native_mcp_overlap_confirmation_required",current);
}
export type NativeMcpUpdatePlan =
  | {kind:"noop";backend:McpBackend;source:NativeMcpRoute["source"]}
  | {kind:"codex_config";backend:"codex";source:"configuration"|"app";section:"mcp_servers"|"apps";entryKey:string;keyPath:string}
  | {kind:"json_file";backend:McpBackend;source:NativeMcpRoute["source"];apply:()=>boolean};
export function planNativeMcpUpdate(input:NativeMcpRoots,registry:SharedMcpRegistry,request:{id:string;expectedRevision:string;enabled:boolean;coexistenceRevision?:string}):NativeMcpUpdatePlan{
  const snapshot=scan(input),current=inventory(registry,snapshot);
  if(request.expectedRevision!==current.revision)throw new NativeMcpError("native_mcp_revision_conflict",current);
  if(request.id===CODEX_APPS_DEFAULT_ID){
    const policy=current.codexAppsPolicy;
    if(!policy||policy.defaultControl!=="configuration"||!input.codexConfigEditable)throw new NativeMcpError("native_mcp_control_unsupported",current);
    if(policy.defaultEnabled===request.enabled)return {kind:"noop",backend:"codex",source:"app"};
    return {kind:"codex_config",backend:"codex",source:"app",section:"apps",entryKey:"_default",keyPath:"apps._default.enabled"};
  }
  if(request.id===CLAUDE_CONNECTORS_ID){
    const policy=current.claudeConnectorsPolicy;
    if(!policy||policy.control!=="configuration"||!snapshot.claudeSettingsFile)throw new NativeMcpError("native_mcp_control_unsupported",current);
    if(policy.connectorsEnabled===request.enabled)return {kind:"noop",backend:"claude",source:"configuration"};
    const file=snapshot.claudeSettingsFile,before=snapshot.claudeSettingsBefore;
    return {
      kind:"json_file",
      backend:"claude",
      source:"configuration",
      apply:()=>{
        const base=before??"{}\n";
        const after=applyEdits(base,modify(base,["disableClaudeAiConnectors"],!request.enabled,{formattingOptions:{insertSpaces:true,tabSize:2}}));
        const expected=before===undefined?{}:json(before);
        expected.disableClaudeAiConnectors=!request.enabled;
        if(!isDeepStrictEqual(expected,json(after)))throw new Error("Claude settings edit changed unrelated data");
        return writeAtomic(file,before,after);
      }
    };
  }
  const row=snapshot.rows.find(item=>item.view.id===request.id);
  if(!row)throw new NativeMcpError("native_mcp_route_not_found",current);
  if(row.view.control!=="configuration")throw new NativeMcpError("native_mcp_control_unsupported",current);
  if(row.view.enabled===(request.enabled?"enabled":"disabled"))return {kind:"noop",backend:row.view.backend,source:row.view.source};
  if(request.enabled){
    const conflicts=current.overlaps.filter(item=>item.nativeId===row.view.id&&item.managedEnabled);
    if(conflicts.some(item=>item.kind==="name_conflict"))throw new NativeMcpError("native_mcp_name_conflict",current);
    if(conflicts.length&&request.coexistenceRevision!==current.revision)throw new NativeMcpError("native_mcp_overlap_confirmation_required",current);
  }
  if(row.view.backend==="codex"){
    if(!input.codexConfigEditable)throw new NativeMcpError("native_mcp_control_unsupported",current);
    if(row.view.source==="app"){
      if(!row.appId||!safeConfigKey(row.appId,128))throw new NativeMcpError("native_mcp_control_unsupported",current);
      return {kind:"codex_config",backend:"codex",source:"app",section:"apps",entryKey:row.appId,keyPath:"apps."+row.appId+".enabled"};
    }
    if(row.view.source==="configuration"&&safeConfigKey(row.name,80)){
      return {kind:"codex_config",backend:"codex",source:"configuration",section:"mcp_servers",entryKey:row.name,keyPath:"mcp_servers."+row.name+".enabled"};
    }
    throw new NativeMcpError("native_mcp_control_unsupported",current);
  }
  if(!row.file||!row.keys||row.before===undefined)throw new NativeMcpError("native_mcp_control_unsupported",current);
  const file=row.file,keys=row.keys,before=row.before,name=row.name;
  return {
    kind:"json_file",
    backend:row.view.backend,
    source:row.view.source,
    apply:()=>{
      const after=applyEdits(before,modify(before,[...keys,name,"disabled"],!request.enabled,{formattingOptions:{insertSpaces:true,tabSize:2}}));
      // Check that the only semantic edit is the documented disabled flag.
      const expected=json(before);
      let target=expected;
      for(const key of [...keys,name])target=object(target[key]);
      target.disabled=!request.enabled;
      if(!isDeepStrictEqual(expected,json(after)))throw new Error("Native MCP configuration edit changed unrelated data");
      return writeAtomic(file,before,after);
    }
  };
}
export function updateNativeMcpRoute(input:NativeMcpRoots,registry:SharedMcpRegistry,request:{id:string;expectedRevision:string;enabled:boolean;coexistenceRevision?:string}):{backend:McpBackend;changed:boolean}{
  const plan=planNativeMcpUpdate(input,registry,request);
  if(plan.kind==="noop")return {backend:plan.backend,changed:false};
  if(plan.kind==="json_file")return {backend:plan.backend,changed:plan.apply()};
  const current=readNativeMcpInventory(input,registry);
  throw new NativeMcpError("native_mcp_control_unsupported",current);
}
