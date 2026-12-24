#!/usr/bin/env node
import path from "node:path";
import { pathToFileURL } from "node:url";
import {buildGatewayEnv, loadNexusDotenv, parseArgs, requestJson,CliInputError} from "../lib/cli-common.mjs";

export const usage=`Usage:
  nexusctl project list [--q <name-or-id>] [--full] [--json]
  nexusctl project add [path] [--name <name>] [--json]
  nexusctl project roots <projectId>
  nexusctl project worktrees <projectId>
  nexusctl project worktree-create <projectId> --input-json '{"requestId":"stable_request_id_here","folderName":"feature","branch":"feature","createBranch":true}'
  nexusctl project worktree-remove <projectId> <rootId> --input-json '{"requestId":"stable_request_id_here","expectedRevision":"<revision>","confirm":true}'
  nexusctl project worktree-receipt <projectId> <requestId>
  Worktree operations require a caller-owned requestId. After a lost response,
  read its receipt; never automatically submit a new request ID.
  Thread create/fork accepts target:{rootId,workingDirectory?}. --pretty indents JSON.`;

function id(value){if(!value||!value.trim())throw new CliInputError(usage);return encodeURIComponent(value);}
function bodyFrom(flags){
  let body;
  try{body=JSON.parse(flags["input-json"]??"");}catch{throw new CliInputError("--input-json must be a JSON object");}
  if(!body||typeof body!=="object"||Array.isArray(body))throw new CliInputError("--input-json must be a JSON object");
  if(typeof body.requestId!=="string"||!/^[A-Za-z0-9_-]{20,100}$/.test(body.requestId))throw new CliInputError("A stable requestId (20–100 letters, numbers, underscores or hyphens) is required");
  return body;
}
export function buildProjectRequest(argv){
  const {positional,flags}=parseArgs(argv);
  const [command="list",projectId,target]=positional;
  const writes=["worktree-create","worktree-remove"].includes(command);
  const count=["worktree-remove","worktree-receipt"].includes(command)?3:2;
  if(!["list","add","roots","worktrees","worktree-create","worktree-remove","worktree-receipt"].includes(command)||(command==="list"?positional.length>1:command==="add"?positional.length>2:positional.length!==count))throw new CliInputError(usage);
  const legacy=command==="list"||command==="add";
  for(const key of Object.keys(flags))if(key!=="pretty"&&!(command==="list"&&["q","full"].includes(key))&&!(legacy&&key==="json")&&!(command==="add"&&key==="name")&&!(writes&&key==="input-json"))throw new CliInputError("Unknown flag: --"+key);
  if(flags.pretty!==undefined&&!["true","false"].includes(flags.pretty))throw new CliInputError("--pretty expects true or false");
  if(flags.json!==undefined&&!["true","false"].includes(flags.json))throw new CliInputError("--json expects true or false");
  const pretty=flags.pretty==="true"||flags.json==="true";
  if(command==="list"){
    if(flags.full!==undefined&&!['true','false'].includes(flags.full))throw new CliInputError('--full expects true or false');
    const query=new URLSearchParams({view:flags.full==='true'?'full':'summary',...(flags.q?{q:flags.q}:{})});
    return {method:"GET",endpoint:"/api/projects?"+query,pretty,format:pretty?"json":"project-list"};
  }
  if(command==="add"){
    const resolvedPath=path.resolve(process.env.NEXUS_CALLER_CWD||process.cwd(),projectId||".");
    const body={path:resolvedPath,...(typeof flags.name==="string"&&flags.name.trim()?{name:flags.name.trim()}:{})};
    return {method:"POST",endpoint:"/api/projects",body,pretty,format:pretty?"json":"project-add"};
  }
  const base="/api/projects/"+id(projectId);
  if(command==="roots"||command==="worktrees")return {method:"GET",endpoint:base+"/"+command,pretty};
  if(command==="worktree-receipt")return {method:"GET",endpoint:base+"/worktree-operations/"+id(target),pretty};
  const body=bodyFrom(flags);
  if(command==="worktree-create")return {method:"POST",endpoint:base+"/worktrees",body,timeoutMs:45_000,pretty};
  if(body.confirm!==true||typeof body.expectedRevision!=="string"||!/^[a-f0-9]{64}$/.test(body.expectedRevision))throw new CliInputError("Explicit confirm:true and expectedRevision from worktrees are required");
  return {method:"DELETE",endpoint:base+"/worktrees/"+id(target),body,timeoutMs:45_000,pretty};
}
async function main(){
  const argv=process.argv.slice(2);
  if(argv.includes("--help")||argv[0]==="help"){console.log(usage);return;}
  const {pretty,format,...request}=buildProjectRequest(argv);
  const {dotenv}=loadNexusDotenv();
  const result=await requestJson({...request,env:buildGatewayEnv(dotenv)});
  if(format==="project-list"){
    const projects=Array.isArray(result?.projects)?result.projects:[];
    if(!projects.length)console.log("No registered projects. Run `nexusctl project add .` inside a workspace directory.");
    for(const p of projects)console.log(`${p.id}\t${p.name}${p.gitBranch?` (${p.gitBranch})`:""}\troots=${Array.isArray(p.roots)?p.roots.length:0}`);
  }else if(format==="project-add"){
    console.log(`${result.created?"Registered":"Already registered"} project: ${result.project.id} (${result.project.name}) -> ${request.body.path}`);
  }else console.log(JSON.stringify(result,null,pretty?2:0));
}
if(import.meta.url===pathToFileURL(process.argv[1]??"").href)main().catch(error=>{console.error(error instanceof Error?error.message:String(error));process.exitCode=error instanceof CliInputError?2:1;});
