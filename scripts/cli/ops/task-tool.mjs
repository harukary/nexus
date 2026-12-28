#!/usr/bin/env node
import path from "node:path";
import {randomUUID} from "node:crypto";
import {pathToFileURL} from "node:url";
import {setTimeout as delay} from "node:timers/promises";
import {buildGatewayEnv,loadNexusDotenv,parseArgs,requestJson,CliInputError} from "../lib/cli-common.mjs";
import {resolveThreadScope,localGatewayReader,ThreadScopeError} from "../lib/thread-scope.mjs";

const root="/api/system/activity/tasks";
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const statuses=["queued","running","succeeded","failed"];
const usage="Usage: nexus task run|list|status|inspect|logs|cancel|wait --help";
const invalid=message=>{throw new CliInputError(message);};

export function buildTaskRequest(argv){
  const [action,...args]=argv;
  if(action==="run"){
    let cwd=process.env.NEXUS_CALLER_CWD??process.cwd(),noGoal=false,goalRole,requestId;
    let i=0;
    for(;i<args.length;i++){
      const flag=args[i];
      if(flag==="--"){i++;break;}
      if(flag==="--conversation-id"||flag==="--session-key")invalid("task run no longer accepts "+flag+"; run inside the target conversation or set NEXUS_CONVERSATION_ID");
      if(flag==="--current-thread")invalid("task run uses the current thread by default; remove --current-thread");
      if(flag==="--no-goal"){noGoal=true;continue;}
      if(["--cwd","--goal-role","--request-id"].includes(flag)){
        const val=args[++i];
        if(!val||val.startsWith("--"))invalid("task run "+flag+" requires a value");
        if(flag==="--cwd")cwd=path.resolve(process.env.NEXUS_CALLER_CWD??process.cwd(),val);
        if(flag==="--goal-role")goalRole=val;
        if(flag==="--request-id")requestId=val;
        continue;
      }
      if(flag.startsWith("--"))invalid("Unknown task run option: "+flag);
      break;
    }
    const command=args.slice(i);
    if(!command.length)invalid("task run requires a command after --");
    if(requestId&&!uuid.test(requestId))invalid("--request-id must be a UUID");
    return {method:"POST",endpoint:"/api/tasks/agent",run:true,body:{
      clientRequestId:requestId??randomUUID(),command,cwd,...(noGoal?{noGoal}:{}),...(goalRole?{goalRole}:{}),
      ...(process.env.NEXUS_EXECUTION_ID?{parentTaskId:process.env.NEXUS_EXECUTION_ID}:{})
    }};
  }
  const {positional,flags}=parseArgs(args,{booleans:["pretty","full"]});
  const [id]=positional;
  const pretty=flags.pretty==="true";
  const allowed=new Set(["pretty"]);
  let request;
  if(action==="list"){
    if(positional.length)invalid(usage);
    const query=new URLSearchParams();
    for(const key of ["status","limit","before-created-at","before-id"]){
      allowed.add(key);
      if(flags[key]!==undefined)query.set({"before-created-at":"beforeCreatedAt","before-id":"beforeId"}[key]??key,flags[key]);
    }
    if(flags.status&&!statuses.includes(flags.status))invalid("Invalid task status");
    request={method:"GET",endpoint:root+(query.size?"?"+query:"")};
  }else{
    if(action==="logs"&&flags.tail==="true")invalid("task logs --tail requires a value");
    if(positional.length!==1||!uuid.test(id??""))invalid("A Task UUID is required");
    const endpoint=root+"/"+encodeURIComponent(id);
    switch(action){
      case "inspect":request={method:"GET",endpoint};break;
      case "status":
        allowed.add("full");
        request={method:"GET",endpoint:flags.full==="true"?"/api/tasks/"+id:endpoint};break;
      case "logs":
        allowed.add("tail");
        if(flags.tail!==undefined&&(!/^\d+$/.test(flags.tail)||+flags.tail<1||+flags.tail>2000))invalid("task logs --tail requires numeric lines (1-2000)");
        request={method:"GET",endpoint:"/api/tasks/"+id+"/logs?tail="+(flags.tail??"120")};break;
      case "cancel":request={method:"POST",endpoint:endpoint+"/cancel",body:{}};break;
      case "wait":
        allowed.add("timeout");
        if(flags.timeout!==undefined&&(!/^\d+$/.test(flags.timeout)||+flags.timeout<1||+flags.timeout>600))invalid("--timeout must be 1-600 seconds");
        request={method:"GET",endpoint,waitSeconds:Number(flags.timeout??60)};break;
      default:invalid(usage);
    }
  }
  if(Object.keys(flags).some(key=>!allowed.has(key))||[flags.pretty,flags.full].some(value=>value!==undefined&&!["true","false"].includes(value)))invalid(usage);
  return {...request,pretty};
}
async function main(){
  const argv=process.argv.slice(2);
  if(!argv.length||argv[0]==="help"||argv[0]==="--help"||(argv.length===2&&argv[1]==="--help")){console.log(usage);return;}
  const {pretty,run,waitSeconds,...request}=buildTaskRequest(argv);
  let env;
  if(run){
    // No creation request may leave this process until the exact local
    // Thread owner is verified. Keep this failure distinct from an uncertain
    // POST receipt; never retry using another host or execution route.
    try{
      env=buildGatewayEnv(loadNexusDotenv().dotenv,{localOnly:true});
      const scope=await resolveThreadScope({lookup:localGatewayReader(undefined,()=>env),compact:true});
      request.body.conversationId=scope.conversationId;
    }catch(error){
      const code=error instanceof ThreadScopeError?error.code:"HOST_UNRESOLVED";
      console.error(JSON.stringify({
        error:code,stage:"thread_preflight",submission:"not_sent",
        requestId:request.body.clientRequestId,
        message:error instanceof ThreadScopeError?error.message:"The local Nexus gateway could not be verified.",
        action:"Stop and report the blocker. Do not bypass permissions or switch hosts."
      }));
      process.exitCode=code==="HOST_UNAVAILABLE"?3:1;
      return;
    }
    console.error(JSON.stringify({requestId:request.body.clientRequestId}));
  }else env=buildGatewayEnv(loadNexusDotenv().dotenv);
  const deadline=waitSeconds?Date.now()+waitSeconds*1000:0;
  const read=()=>requestJson({...request,env,...(waitSeconds?{timeoutMs:Math.max(1,Math.min(30000,deadline-Date.now()))}:{})});
  let result=await read();
  if(waitSeconds){
    while(["queued","running"].includes(result.status)&&Date.now()<deadline){
      await delay(Math.min(1500,Math.max(0,deadline-Date.now())));
      if(Date.now()>=deadline)break;
      result=await read();
    }
    if(result.status!=="succeeded")process.exitCode=["queued","running"].includes(result.status)?3:1;
  }
  console.log(JSON.stringify(result,null,pretty?2:undefined));
}
if(import.meta.url===pathToFileURL(process.argv[1]??"").href)
  main().catch(error=>{console.error(error instanceof Error?error.message:String(error));process.exitCode=error instanceof CliInputError?2:1;});
