#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import {pathToFileURL} from "node:url";
import {randomUUID} from "node:crypto";
import {buildGatewayEnv,loadNexusDotenv,parseArgs,requestJson} from "../lib/cli-common.mjs";
import {nativeSessionCandidate,resolveThreadScope} from "../lib/thread-scope.mjs";

export const usage=`Usage:
  nexusctl automation list
  nexusctl automation get <id> [--definition-only]
  nexusctl automation preview|create --json-file <path|->
  nexusctl automation update <id> --json-file <path|-> --expected-revision <revision>
  nexusctl automation enable|disable|delete|test <id> --expected-revision <revision>
  nexusctl automation run <id> --expected-revision <revision> [--request-id <uuid>] [--reset-interval]
  nexusctl automation runs [--job-id <id>] [--before-seq <n>] [--limit <n>]
  nexusctl automation run-detail <run-id>
  --json-file - reads JSON from stdin. Preview does not execute; run and test can have side effects.
  Run preserves recurring schedules. --reset-interval restarts an enabled every interval.
  Run prints its request UUID to stderr before submission. Check run-detail first;
  retry only the same retained request with the same actor, id, revision, interval option and UUID.
  Command actions require administrator authority. --pretty indents JSON.`;
export function buildAutomationRequest(argv,readFile=file=>fs.readFileSync(file==="-"?0:path.resolve(process.env.NEXUS_CALLER_CWD??process.cwd(),file),"utf8")){
  const {positional,flags}=parseArgs(argv,{booleans:["reset-interval"]});
  const [action,id]=positional;
  const root="/api/automation/definitions";
  const endpoint=id?root+"/"+encodeURIComponent(id):root;
  const pretty=flags.pretty==="true";
  const allowed=new Set(["pretty"]);
  let request;
  const expected=()=>{
    allowed.add("expected-revision");
    const value=flags["expected-revision"];
    if(!/^[a-f0-9]{64}$/.test(value??""))throw new Error("--expected-revision is required");
    return value;
  };
  const body=()=>{
    allowed.add("json-file");
    if(!flags["json-file"])throw new Error("--json-file is required");
    const parsed=JSON.parse(readFile(flags["json-file"]));
    if(!parsed||typeof parsed!=="object"||Array.isArray(parsed))throw new Error("definition must be a JSON object");
    return parsed;
  };
  const requireId=()=>{if(positional.length!==2||!id)throw new Error(usage);};
  if(["list","preview","create","runs"].includes(action)&&positional.length!==1)throw new Error(usage);
  switch(action){
    case "list":request={method:"GET",endpoint:root};break;
    case "get":requireId();allowed.add("definition-only");request={method:"GET",endpoint,definitionOnly:flags["definition-only"]==="true"};break;
    case "preview":case "create":request={method:"POST",endpoint:action==="preview"?"/api/automation/preview":root,body:body()};break;
    case "update":requireId();request={method:"PUT",endpoint,body:{...body(),expectedRevision:expected()}};break;
    case "enable":case "disable":requireId();request={method:"PATCH",endpoint,body:{enabled:action==="enable",expectedRevision:expected()}};break;
    case "delete":requireId();request={method:"DELETE",endpoint,body:{expectedRevision:expected()}};break;
    case "run":case "test":{
      requireId();
      const expectedRevision=expected();
      let clientRequestId;
      if(action==="run"){
        allowed.add("reset-interval");
        if(flags["reset-interval"]!==undefined&&flags["reset-interval"]!=="true")throw new Error("Use --reset-interval without a value");
        allowed.add("request-id");clientRequestId=flags["request-id"]??randomUUID();
        if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(clientRequestId))throw new Error("--request-id must be a UUID");
      }
      request={method:"POST",endpoint:endpoint+"/"+action,body:{expectedRevision,...(flags["reset-interval"]==="true"?{resetInterval:true}:{}),...(clientRequestId?{clientRequestId}:{})}};break;
    }
    case "runs":{
      const query=new URLSearchParams();
      for(const [flag,key] of [["job-id","jobId"],["before-seq","beforeSeq"],["limit","limit"]]){
        allowed.add(flag);if(flags[flag]!==undefined)query.set(key,flags[flag]);
      }
      request={method:"GET",endpoint:"/api/system/activity/runs"+(query.size?"?"+query:"")};break;
    }
    case "run-detail":requireId();request={method:"GET",endpoint:"/api/automation/runs/"+encodeURIComponent(id)};break;
    default:throw new Error(usage);
  }
  if(Object.keys(flags).some(key=>!allowed.has(key))||[flags.pretty,flags["definition-only"]].some(value=>value!==undefined&&!["true","false"].includes(value)))throw new Error(usage);
  return {...request,pretty};
}
async function main(){
  if(["help","--help","-h"].includes(process.argv[2])){console.log(usage);return;}
  let parsed;
  try{parsed=buildAutomationRequest(process.argv.slice(2));}
  catch(error){console.error(error instanceof Error?error.message:String(error));process.exitCode=2;return;}
  const {pretty,definitionOnly,...request}=parsed;
  if(request.method==="POST"&&request.endpoint==="/api/automation/definitions"){
    // Only the verified execution scope may accompany a definition read from JSON.
    const body=request.body;
    if("caller" in body)throw new Error("caller is reserved for the current Thread");
    if(body.trigger?.kind==="schedule"&&body.trigger.schedule?.kind==="at"&&body.action?.kind==="agent"&&
      body.action.target?.kind==="conversation"&&
      (process.env.NEXUS_CONVERSATION_ID||process.env.NEXUS_EXECUTION_ID||nativeSessionCandidate(process.env))){
      let turn;
      const scope=await resolveThreadScope({compact:true,onVerified:thread=>{turn=thread.activeTurn;}});
      const {conversationId}=scope;
      if(conversationId===body.action.target.conversationId){
        if(scope.kind==="execution")body.caller={conversationId,taskId:scope.executionId};
        else if(turn?.current&&turn.status==="running"){
          const {backendKind,backendSessionId,turnId}=turn;
          body.caller={conversationId,backendKind,backendSessionId,turnId};
        }
      }
    }
  }
  if(request.body?.clientRequestId)console.error(JSON.stringify({requestId:request.body.clientRequestId}));
  const result=await requestJson({...request,env:buildGatewayEnv(loadNexusDotenv().dotenv),timeoutMs:process.argv[2]==="test"?70000:30000});
  if(request.endpoint.endsWith("/run")&&request.body?.clientRequestId&&(result?.status!=="queued"||result.runId!==request.body.clientRequestId)){
    console.error(JSON.stringify({error:"request_delivery_unconfirmed",requestId:request.body.clientRequestId,
      message:"Invalid manual run receipt. Inspect run-detail before retrying the same request."}));
    process.exitCode=3;
    return;
  }
  const output=definitionOnly?{name:result.name,enabled:result.enabled,trigger:result.trigger,action:result.action,...(result.filter?{filter:result.filter}:{})}:result;
  console.log(JSON.stringify(output,null,pretty?2:undefined));
}
if(import.meta.url===pathToFileURL(process.argv[1]??"").href)
  main().catch(error=>{console.error(error instanceof Error?error.message:String(error));process.exit(1);});
