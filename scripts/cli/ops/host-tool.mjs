#!/usr/bin/env node
import {pathToFileURL} from "node:url";
import {buildGatewayEnv,loadNexusDotenv,parseArgs,requestJson,CliInputError} from "../lib/cli-common.mjs";

export function buildHostRequest(argv){
  const {positional,flags}=parseArgs(argv,{booleans:["pretty","confirm","force","allow-same-version"]});
  const [action,id]=positional;
  const options={status:[],devices:[],events:["limit","source","event-type","from","to"],revoke:["confirm"],power:["input-json"],"check-update":["allow-same-version","target-tag"],update:["current","target","confirm"],restart:["force"]};
  if(!Object.hasOwn(options,action)||positional.length!==(action==="revoke"?2:1)||
    Object.keys(flags).some(key=>key!=="pretty"&&!options[action].includes(key))||
    (flags.pretty!==undefined&&!["true","false"].includes(flags.pretty)))throw new CliInputError("Invalid host command. Run nexusctl host --help.");
  const base="/api/system/host",pretty=flags.pretty==="true";
  if(action==="status"||action==="devices")return {method:"GET",endpoint:base+(action==="devices"?"/devices":""),pretty};
  if(action==="events"){
    const limit=Number(flags.limit??50);
    if(!/^\d+$/.test(flags.limit??"50")||!Number.isSafeInteger(limit)||limit<1||limit>500)throw new CliInputError("Event limit must be between 1 and 500");
    if(flags.source!==undefined&&!["ui","app-server","system"].includes(flags.source))throw new CliInputError("Invalid event source");
    const query=new URLSearchParams({limit:String(limit),includePayload:"false"});
    for(const [flag,key] of [["source","source"],["event-type","eventType"],["from","createdFrom"],["to","createdTo"]]){
      if(flags[flag]!==undefined){
        if(!flags[flag].trim())throw new CliInputError("Empty event filter: --"+flag);
        query.set(key,flags[flag]);
      }
    }
    return {method:"GET",endpoint:"/api/logs?"+query,pretty};
  }
  if(action==="revoke"){
    if(!id||flags.confirm!=="true")throw new CliInputError("Explicit --confirm true required");
    return {method:"DELETE",endpoint:base+"/devices/"+encodeURIComponent(id),body:{confirm:true},pretty};
  }
  if(action==="power"){
    let body;
    try{body=JSON.parse(flags["input-json"]??"null");}catch{throw new CliInputError("Use --input-json with revision and power intent");}
    if(!body||typeof body!=="object"||Array.isArray(body))throw new CliInputError("Use --input-json with revision and power intent");
    return {method:"PATCH",endpoint:base+"/power",body,pretty};
  }
  if(action==="check-update"){
    const body={};
    if(flags["allow-same-version"]!==undefined){
      if(!["true","false"].includes(flags["allow-same-version"]))throw new CliInputError("Invalid --allow-same-version");
      if(flags["allow-same-version"]==="true")body.allowSameVersion=true;
    }
    if(flags["target-tag"]!==undefined){
      if(!/^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.test(flags["target-tag"]))
        throw new CliInputError("Invalid --target-tag (expected vX.Y.Z)");
      body.targetTag=flags["target-tag"];
    }
    return {method:"POST",endpoint:base+"/update/check",body,timeoutMs:90000,pretty};
  }
  if(action==="update"){
    const sha=/^[a-f0-9]{40}$/;
    if(flags.confirm!=="true"||!sha.test(flags.current??"")||!sha.test(flags.target??""))throw new CliInputError("Exact --current and --target SHA plus --confirm true required");
    return {method:"POST",endpoint:base+"/update",body:{expectedRevision:flags.current,targetRevision:flags.target,confirm:true},pretty};
  }
  if(flags.force!==undefined&&!["true","false"].includes(flags.force))throw new CliInputError("Invalid --force");
  return {method:"POST",endpoint:"/api/system/activity/restart",body:{force:flags.force==="true"},pretty};
}
async function main(){
  const {pretty,...request}=buildHostRequest(process.argv.slice(2));
  const data=await requestJson({...request,env:buildGatewayEnv(loadNexusDotenv().dotenv)});
  // Also project locally when talking to an older compatible API, which may
  // not yet recognize includePayload. Never display raw diagnostic payloads.
  const result=request.endpoint.startsWith("/api/logs?")?
    data.map(({id,workspaceId,source,eventType,createdAt})=>({id,workspaceId,source,eventType,createdAt})):data;
  console.log(JSON.stringify(result,null,pretty?2:undefined));
}
if(import.meta.url===pathToFileURL(process.argv[1]??"").href)
  main().catch(error=>{console.error(error instanceof Error?error.message:String(error));process.exit(error instanceof CliInputError?2:1);});
