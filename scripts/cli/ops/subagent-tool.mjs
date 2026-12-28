#!/usr/bin/env node
import {buildGatewayEnv,loadNexusDotenv,parseArgs,requestJson,CliInputError} from "../lib/cli-common.mjs";
import {buildDefinitionRequest} from "../lib/definition-request.mjs";
import {resolveThreadScope,localGatewayReader} from "../lib/thread-scope.mjs";
import {randomUUID} from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const usage=`Usage:
  nexusctl subagents definitions --scope <shared|repo> [--projectId <id> --rootId <id>]
  nexusctl subagents definition <name> --scope <common|user|repo> [--projectId <id> --rootId <id>]
  nexusctl subagents definition-save <name> --scope <user|repo> [--projectId <id> --rootId <id>] --stdin
  nexusctl subagents definition-delete <name> --scope <user|repo> [--projectId <id> --rootId <id>] --expected-revision REV --confirm true
Save JSON body: {"metadata":{...},"instructions":"...","expectedRevision":null} for creation; use the exact revision for editing.
  nexus subagent dispatch <thread-id|current> --agent <name> --scope <common|user|repo> (--prompt <text> | --prompt-file <path> | --stdin) [--request-id <uuid>]
  nexus subagent dispatch <thread-id|current> --model <backend:model> [--sandbox <policy>] [--reasoning-effort <effort>] (--prompt <text> | --prompt-file <path> | --stdin)
  nexus subagent dispatch <thread-id|current> --json-file <path|-> | --input-json <object>
  --stdin or --prompt-file <path> can replace --prompt.
  nexus subagent receipt <thread-id> <task-id>
Dispatch requires clientRequestId (UUID), objective and selection:
  {"kind":"named","scope":"common|user|repository","name":"...","revision":"..."}
  {"kind":"model","settings":{"backend":"codex","model":"...","reasoningEffort":null,"sandbox":"read-only"}}
Use the exact definition revision or native model ID. Reuse the same request only
to recover its receipt while the Task is retained. No automatic replay or escalation.`;

function required(value,name){
  if(typeof value!=="string"||!value.trim())throw new CliInputError(name+" is required");
  return encodeURIComponent(value);
}
async function buildRequest(argv,env,verified){
  const {positional,flags}=parseArgs(argv,{booleans:["stdin","no-goal","pretty"]});
  const [command,id,task]=positional;
  const base="/api/conversations/"+required(id,"Thread id")+"/subagents";
  if(command==="receipt"&&positional.length===3&&Object.keys(flags).length===0)
    return {method:"GET",endpoint:base+"/"+required(task,"Task id")};
  if(command!=="dispatch"||positional.length!==2)throw new CliInputError(usage);
  let body;
  if(flags["input-json"]!==undefined||flags["json-file"]!==undefined){
    if(Object.keys(flags).length!==1)throw new CliInputError("Choose one JSON input");
    const raw=flags["json-file"]!==undefined?fs.readFileSync(flags["json-file"]==="-"?0:path.resolve(process.env.NEXUS_CALLER_CWD??process.cwd(),flags["json-file"]),"utf8"):flags["input-json"];
    try{body=JSON.parse(raw);}catch{throw new CliInputError("Input must be a JSON object");}
    if(!body||typeof body!=="object"||Array.isArray(body))throw new CliInputError("Input must be a JSON object");
  }else{
    if(Object.keys(flags).some(k=>!["agent","scope","model","sandbox","reasoning-effort","prompt","prompt-file","stdin","request-id","no-goal"].includes(k)))throw new CliInputError(usage);
    if([flags.stdin,flags["no-goal"]].some(v=>v!==undefined&&!["true","false"].includes(v)))throw new CliInputError("Invalid boolean flag");
    const promptSources=[flags.prompt!==undefined,flags["prompt-file"]!==undefined,flags.stdin==="true"].filter(Boolean).length;
    if(Boolean(flags.agent)===Boolean(flags.model)||promptSources!==1)throw new CliInputError("Choose one selection and one prompt input");
    let objective;
    if(flags.stdin==="true"){
      objective=fs.readFileSync(0,"utf8");
    }else if(flags["prompt-file"]!==undefined){
      if(!flags["prompt-file"].trim()||flags["prompt-file"]==="true")throw new CliInputError("--prompt-file requires a file path");
      try{objective=fs.readFileSync(path.resolve(process.env.NEXUS_CALLER_CWD??process.cwd(),flags["prompt-file"]),"utf8");}
      catch(error){throw new CliInputError("--prompt-file could not read file: "+(error instanceof Error?error.message:String(error)));}
    }else{
      objective=flags.prompt;
    }
    if(!objective?.trim())throw new CliInputError("Prompt is required");
    let selection;
    if(flags.agent){
      if(!["common","user","repo"].includes(flags.scope)||flags.sandbox!==undefined||flags["reasoning-effort"]!==undefined)throw new CliInputError("Named worker requires explicit --scope and uses its configured settings");
      const query=new URLSearchParams({kind:"subagent",query:flags.agent});
      const candidates=await requestJson({method:"GET",endpoint:"/api/conversations/"+required(id,"Thread id")+"/completions?"+query,env,timeoutMs:60000});
      const matches=candidates.items.filter(item=>item.reference?.selection?.kind==="named"&&item.reference.selection.name===flags.agent&&item.reference.selection.scope===(flags.scope==="repo"?"repository":flags.scope));
      if(matches.length!==1||matches[0].unavailable)throw new Error("Exact named worker unavailable; inspect its definition");
      selection=matches[0].reference.selection;
    }else{
      const i=flags.model.indexOf(":");
      const backend=flags.model.slice(0,i),model=flags.model.slice(i+1);
      if(i<1||!model||!["codex","claude","opencode","antigravity"].includes(backend)||flags.scope!==undefined)throw new CliInputError("Use an exact backend:model selection");
      selection={kind:"model",settings:{backend,model,reasoningEffort:flags["reasoning-effort"]??null,sandbox:flags.sandbox??"read-only"}};
    }
    body={clientRequestId:flags["request-id"]??randomUUID(),objective,selection,...(flags["no-goal"]==="true"?{noGoal:true}:{})};
  }
  if(typeof body.clientRequestId!=="string"||!body.clientRequestId.trim())
    throw new CliInputError("clientRequestId is required");
  return {method:"POST",endpoint:base,body};
}

async function main(){
  const argv=process.argv.slice(2);
  if(!argv.length||argv.includes("--help")||argv[0]==="help"){console.log(usage);return;}
  const action={definitions:"list",definition:"show","definition-save":"save","definition-delete":"delete"}[argv[0]];
  const env=buildGatewayEnv(loadNexusDotenv().dotenv);
  let verified;
  if(!action&&argv[1]==="current"){
    const scope=await resolveThreadScope({lookup:localGatewayReader(undefined,()=>env),compact:true,onVerified:thread=>{verified=thread;}});
    argv[1]=scope.conversationId;
  }
  const {pretty,...request}=action?buildDefinitionRequest("subagents",action,argv.slice(1)):await buildRequest(argv,env,verified);
  if(argv[0]==="dispatch"&&process.env.NEXUS_EXECUTION_ID)
    request.body={...request.body,parentTaskId:process.env.NEXUS_EXECUTION_ID};
  if(request.body?.clientRequestId)console.error(JSON.stringify({requestId:request.body.clientRequestId}));
  console.log(JSON.stringify(await requestJson({...request,env,timeoutMs:60000}),null,pretty?2:0));
}
main().catch(error=>{console.error(error instanceof Error?error.message:String(error));process.exitCode=error instanceof CliInputError?2:1;});
