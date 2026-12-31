#!/usr/bin/env tsx
import { parseArgs } from "node:util";
import { resolveSharedContextRoots } from "../src/context/shared-context-policy.js";
import { resolveUserContextRoot } from "../src/context/context-composer.js";
import { resolveAntigravityHome } from "../src/config/paths.js";
import { loadNexusConfig } from "../src/config/product-config.js";
import {assertNativeMcpActivation, readNativeMcpInventory, updateNativeMcpRoute, NativeMcpError} from "../src/context/native-mcp.js";
import { MCP_BACKENDS, listSharedMcp, newMcpConnectionId, setMcpBindingEnabled, readSharedMcpRegistry, sharedMcpRevision, shareMcpWithAllBackends, writeSharedMcpRegistry, removeDisabledMcpConnection, type McpBackend, type McpTarget } from "../src/context/shared-mcp.js";

const usage = `Usage:
  nexusctl mcp list [--pretty]
  nexusctl mcp native <native-id> enable|disable --expected-revision <revision>
  Add --coexistence-revision <revision> to an activation to explicitly keep overlapping routes.
  nexusctl mcp add <native-name> <url> --backends <list> [--service <service-id>] [--label <account-label>] [--bearer-token-env <name>]
  nexusctl mcp add-local <native-name> --backends <list> [--service <service-id>] [--label <account-label>] [--env-vars <list>] -- <command> [args...]
  nexusctl mcp enable|disable <connection-id>
  nexusctl mcp backend <backend> enable|disable
  nexusctl mcp binding <connection-id> <backend> enable|disable
  nexusctl mcp share [--apply]
  nexusctl mcp group <connection-id> <service-id> [--service-label <label>] [--label <account-label>]
  nexusctl mcp remove <connection-id> --confirm true
  nexusctl mcp publish [--pretty]
  nexusctl mcp reload [--pretty]
  nexusctl mcp status [codex|claude|antigravity|opencode]
  nexusctl mcp login <codex|claude|opencode> <native-name>

Configuration changes require publication. Native credentials are not imported.
`;

function main(args: string[]): number {
  const [command, ...argv] = args;
  const rest=[...argv];
  let coexistenceRevision:string|undefined;
  const coexistenceIndex=rest.indexOf("--coexistence-revision");
  const separator=rest.indexOf("--");
  if(coexistenceIndex>=0&&(separator<0||coexistenceIndex<separator)){
    coexistenceRevision=rest[coexistenceIndex+1];
    if(!coexistenceRevision||!/^[a-f0-9]{64}$/.test(coexistenceRevision))throw new Error("Specify the reviewed native inventory revision");
    rest.splice(coexistenceIndex,2);
  }
  if (!command || ["help","-h","--help"].includes(command)) { console.log(usage); return 0; }
  const roots = resolveSharedContextRoots();
  const userRoot = resolveUserContextRoot(roots.nexusContextHome);
  const homes = {codex:roots.codexHome,claude:roots.claudeHome,opencode:roots.opencodeHome};
  const registry = readSharedMcpRegistry(userRoot);
  const before=structuredClone(registry);
  const expectedRevision = sharedMcpRevision(registry);
  const config=loadNexusConfig({nexusHome:roots.nexusHome}).config;
  const nativeRoots={userRoot,homes,antigravityHome:resolveAntigravityHome(roots.nexusHome),configuredBackends:MCP_BACKENDS.filter(backend=>config?.backends[backend].enabled??true)};
  function save(result:Record<string,unknown>,publicationRequired=true) {
    const used = new Set(Object.values(registry.connections).map(connection=>connection.serviceId));
    for (const id of Object.keys(registry.services)) if(!used.has(id)) delete registry.services[id];
    assertNativeMcpActivation(nativeRoots,before,registry,{coexistenceRevision});
    writeSharedMcpRegistry(userRoot,registry,expectedRevision);
    console.log(JSON.stringify({...result,status:"saved",publicationRequired}));
    return 0;
  }
  if (command === "list") {
    const {values,positionals} = parseArgs({args:rest,options:{pretty:{type:"boolean"}},allowPositionals:true});
    if(positionals.length)throw new Error("Unexpected argument to mcp list");
    const connections=listSharedMcp({userRoot,homes,antigravityHome:resolveAntigravityHome(roots.nexusHome),antigravityEnabled:config?.backends.antigravity.enabled===true,registry,nexusHome:roots.nexusHome});
    console.log(JSON.stringify({connections,backendMcpEnabled:registry.backendMcpEnabled,revision:expectedRevision,statusScope:"configuration_only",native:readNativeMcpInventory(nativeRoots,registry)},null,values.pretty?2:0));
    return 0;
  }
  if (command === "share") {
    if (rest.length && (rest.length !== 1 || rest[0] !== "--apply")) {
      throw new Error("Usage: nexusctl mcp share [--apply]");
    }
    const changed = shareMcpWithAllBackends(registry);
    const connections = changed.map(id => ({
      id,
      serviceId: registry.connections[id]!.serviceId,
      backends: MCP_BACKENDS.filter(backend => !before.connections[id]?.bindings[backend]),
    }));
    if (rest[0] === "--apply" && connections.length) return save({ connections });
    if (connections.length) assertNativeMcpActivation(nativeRoots,before,registry,{coexistenceRevision});
    console.log(JSON.stringify({ status: rest[0] === "--apply" ? "unchanged" : "preview", connections }));
    return 0;
  }
  if(command==="native"){
    const [id,action,flag,revision]=rest;
    if(rest.length!==4||!id||!/^native_[a-f0-9]{32}$/.test(id)||!["enable","disable"].includes(action??"")||flag!=="--expected-revision"||!revision||!/^[a-f0-9]{64}$/.test(revision))throw new Error("Specify a native registration ID, enable|disable and --expected-revision");
    const result=updateNativeMcpRoute(nativeRoots,registry,{id,enabled:action==="enable",expectedRevision:revision,...(coexistenceRevision?{coexistenceRevision}:{})});
    const native=readNativeMcpInventory(nativeRoots,registry);
    if(native.items.find(item=>item.id===id)?.enabled!==(action==="enable"?"enabled":"disabled"))throw new Error("native_mcp_update_unconfirmed");
    console.log(JSON.stringify({status:"saved",runtime:"future_sessions",...result,native}));
    return 0;
  }
  if(command==="add"||command==="add-local"){
    const split=rest.indexOf("--");
    if(command==="add-local"&&split<0)throw new Error("Separate the local executable and arguments with --");
    const {values,positionals}=parseArgs({args:split>=0?rest.slice(0,split):rest,allowPositionals:true,
      options:{"bearer-token-env":{type:"string"},"env-vars":{type:"string"},backends:{type:"string"},service:{type:"string"},label:{type:"string"},"service-label":{type:"string"}}});
    const [name,url]=positionals;
    const backends=values.backends?.split(",") as McpBackend[]|undefined;
    if(!name||!backends?.length||new Set(backends).size!==backends.length||backends.some(backend=>!MCP_BACKENDS.includes(backend)))throw new Error("Specify a native name and explicit unique backends");
    if(Object.values(registry.connections).some(c=>backends.some(b=>c.bindings[b]?.nativeName===name)))throw new Error("Specify a unique MCP server name for each selected backend");
    let target:McpTarget;
    if(command==="add"){
      if(!url||positionals.length!==2||split>=0||values["env-vars"])throw new Error("Usage: nexusctl mcp add <name> <url> --backends <list>");
      target={kind:"http",url,auth:values["bearer-token-env"]?{kind:"bearer",secretEnv:values["bearer-token-env"]}:{kind:"native"}};
    }else{
      const [executable,...args]=rest.slice(split+1);
      if(!executable||positionals.length!==1||values["bearer-token-env"])throw new Error("Usage: nexusctl mcp add-local <name> --backends <list> -- <command> [args...]");
      target={kind:"stdio",command:executable,args,...(values["env-vars"]?{envVars:values["env-vars"].split(",")}:{})};
    }
    if(target.kind==="http"&&target.auth.kind==="native"&&backends.length!==1)throw new Error("Native OAuth requires exactly one backend; register independent native connections separately");
    const id=newMcpConnectionId(),serviceId=values.service??name;
    if(!Object.hasOwn(registry.services,serviceId))registry.services[serviceId]={label:values["service-label"]??serviceId};
    registry.connections[id]={serviceId,label:values.label??name,target,enabled:true,bindings:Object.fromEntries(backends.map(backend=>[backend,{nativeName:name,enabled:true}]))};
    return save({id});
  }
  if(command==="backend"||command==="binding"){
    const [id,backend,action]=command==="backend"?[undefined,...rest]:rest;
    if(rest.length!==(command==="backend"?2:3)||!MCP_BACKENDS.includes(backend as McpBackend)||!["enable","disable"].includes(action??""))throw new Error("Specify backend and enable|disable");
    const kind=backend as McpBackend,enabled=action==="enable";
    if(command==="backend")registry.backendMcpEnabled[kind]=enabled;
    else{
      if(!id||!Object.hasOwn(registry.connections,id))throw new Error("Specify an existing MCP connection ID");
      registry.connections[id]=setMcpBindingEnabled(registry.connections[id]!,kind,enabled);
    }
    return save({id,backend:kind,enabled});
  }
  if(command==="group"){
    const {values,positionals}=parseArgs({args:rest,allowPositionals:true,options:{label:{type:"string"},"service-label":{type:"string"}}});
    const [id,serviceId]=positionals;
    if(positionals.length!==2||!id||!serviceId||!Object.hasOwn(registry.connections,id))throw new Error("Specify an existing connection ID and explicit service ID");
    if(!Object.hasOwn(registry.services,serviceId)||values["service-label"]!==undefined)registry.services[serviceId]={label:values["service-label"]??serviceId};
    registry.connections[id]={...registry.connections[id]!,serviceId,...(values.label===undefined?{}:{label:values.label})};
    return save({id,serviceId},false);
  }
  if(["enable","disable","remove"].includes(command)){
    const [id,confirm,value]=rest;
    if(command==="remove"&&(rest.length!==3||confirm!=="--confirm"||value!=="true"))throw new Error("Removal requires nexusctl mcp remove <connection-id> --confirm true");
    if(!id||(command!=="remove"&&rest.length!==1)||!Object.hasOwn(registry.connections,id))throw new Error("Specify an existing MCP connection ID");
    if(command==="remove"){
      removeDisabledMcpConnection(userRoot,id,expectedRevision);
      console.log(JSON.stringify({id,status:"saved",publicationRequired:true}));
      return 0;
    }
    else registry.connections[id]={...registry.connections[id]!,enabled:command==="enable"};
    return save({id});
  }
  throw new Error("Unknown MCP command");
}

try { process.exitCode=main(process.argv.slice(2)); }
catch(error){
  if(error instanceof NativeMcpError)console.error(JSON.stringify({error:error.code,native:error.current}));
  else console.error(error instanceof Error?error.message:"MCP operation failed");
  process.exitCode=1;
}
