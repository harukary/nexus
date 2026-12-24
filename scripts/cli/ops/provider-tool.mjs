#!/usr/bin/env node
import {setTimeout as delay} from "node:timers/promises";
import {buildGatewayEnv,loadNexusDotenv,requestJson,CliInputError} from "../lib/cli-common.mjs";

const kinds=["codex","claude","antigravity","opencode"];
const base="/api/provider-management";
async function main(){
  const [action,...args]=process.argv.slice(2);
  const env=buildGatewayEnv(loadNexusDotenv().dotenv);
  const get=endpoint=>requestJson({method:"GET",endpoint,env});
  if(action==="status"&&args.length===0){console.log(JSON.stringify(await get(base),null,2));return;}
  if(action==="operations"&&args.length<=1){
    console.log(JSON.stringify(await get(base+"/operations"+(args[0]?"/"+encodeURIComponent(args[0]):"")),null,2));return;
  }
  if(action==="login-options"&&args.length===2&&args[0]==="--backend"&&args[1]==="opencode"){
    console.log(JSON.stringify(await get(base+"/opencode/login-options"),null,2));return;
  }
  if(action==="login"){
    let backend,integration,stdin=false,apply=false;
    for(let i=0;i<args.length;i++){
      switch(args[i]){
        case "--backend":backend=args[++i];break;
        case "--integration":integration=args[++i];break;
        case "--key-stdin":stdin=true;break;
        case "--apply":apply=true;break;
        default:throw new CliInputError("Invalid login option.");
      }
    }
    if(backend!=="opencode"||!integration||!stdin||!apply||process.stdin.isTTY)throw new CliInputError("Use nexusctl backends login --backend opencode --integration <id> --key-stdin --apply with a private input pipe.");
    const url=new URL(env.baseUrl);
    if(url.protocol!=="https:"&&!(url.protocol==="http:"&&["127.0.0.1","localhost","[::1]"].includes(url.hostname)))throw new Error("Credential registration requires HTTPS or local loopback.");
    const options=await get(base+"/opencode/login-options");
    if(!options.some(o=>o.integrationId===integration&&o.methodId==="key"&&o.type==="key"))throw new Error("API key method unavailable for the selected integration.");
    let key="";
    for await(const chunk of process.stdin){
      key+=chunk.toString();
      if(key.length>4097)throw new CliInputError("Invalid API key input.");
    }
    key=key.trim();
    if(!key||key.length>4096||/[\r\n\0]/.test(key))throw new CliInputError("Invalid API key input.");
    let op;
    try{
      op=await requestJson({method:"POST",endpoint:base+"/opencode/operations",body:{action:"login",selection:{integrationId:integration,methodId:"key"},apiKey:key},env,sensitive:true});
    }finally{key="";}
    const id=op.id;
    console.error("Operation "+id+" accepted for opencode");
    const deadline=Date.now()+120000;
    while(op.state==="running"&&Date.now()<deadline){
      await delay(1000);
      op=await get(base+"/operations/"+encodeURIComponent(id));
    }
    console.log(JSON.stringify(op,null,2));
    if(op.state!=="completed"||op.error)process.exitCode=1;
    return;
  }
  if(action==="permissions"){
    let backend,revision,apply=false,restart=true;
    const changes=Object.create(null);
    for(let i=0;i<args.length;i++){
      switch(args[i]){
        case "--backend":backend=args[++i];break;
        case "--revision":revision=args[++i];break;
        case "--apply":apply=true;break;
        case "--no-restart":restart=false;break;
        case "--set":{
          const arg=args[++i]??"",index=arg.indexOf("=");
          if(index<1||Object.hasOwn(changes,arg.slice(0,index)))throw new CliInputError("Invalid or duplicate permission field");
          changes[arg.slice(0,index)]=arg.slice(index+1);break;
        }
        default:throw new CliInputError("Invalid permissions option: "+args[i]);
      }
    }
    if(!kinds.includes(backend))throw new CliInputError("Permissions require one --backend.");
    const endpoint=base+"/"+backend+"/permissions";
    if(!Object.keys(changes).length){console.log(JSON.stringify(await get(endpoint),null,2));return;}
    if(!apply||!revision)throw new CliInputError("Read permissions first and supply --revision and --apply to save changes.");
    const result=await requestJson({method:"PUT",endpoint,body:{revision,changes,confirm:true},env});
    const restartRequest=restart&&result.restartRequired?await requestJson({method:"POST",endpoint:"/api/system/activity/restart",body:{force:false},env}):null;
    console.log(JSON.stringify({...result,restartRequested:Boolean(restartRequest),restartRequest},null,2));return;
  }
  if(!["install","enable","update"].includes(action))throw new CliInputError("Invalid backend operation. See nexusctl backends --help.");
  let apply=false,restart=true,wait=false;
  const selected=[];
  for(let i=0;i<args.length;i++){
    switch(args[i]){
      case "--apply":apply=true;break;
      case "--no-restart":restart=false;break;
      case "--wait":wait=true;break;
      case "--backend":{
        const kind=args[++i];
        if(!kinds.includes(kind)||selected.includes(kind))throw new CliInputError("Invalid or duplicate --backend");
        selected.push(kind);break;
      }
      default:throw new CliInputError("Invalid backend option: "+args[i]);
    }
  }
  if(!apply)throw new CliInputError("Backend operations require --apply.");
  if(action!=="update"&&selected.length!==1)throw new CliInputError("Install and enable require exactly one --backend.");
  const backends=selected.length?selected:(await get(base)).filter(p=>p.configured&&p.updateSupported&&p.updateState==="available").map(p=>p.backend);
  if(backends.length>1&&!wait)throw new CliInputError("Multiple provider updates require --wait because maintenance operations are serialized.");
  const operations=[];
  for(const backend of backends){
    let op=await requestJson({method:"POST",endpoint:base+"/"+backend+"/operations",body:{action},env});
    const id=op.id;
    console.error("Operation "+id+" accepted for "+backend);
    if(!wait){
      console.log(JSON.stringify({operations:[op],restartRequested:false}));
      if(op.state==="failed"||op.error)process.exitCode=1;
      return;
    }
    const deadline=Date.now()+420000;
    while(op.state==="running"&&Date.now()<deadline){
      await delay(1000);
      op=await get(base+"/operations/"+encodeURIComponent(id));
    }
    operations.push(op);
    if(!["completed","restart_required"].includes(op.state)||op.error){
      console.log(JSON.stringify({operations,restartRequested:false},null,2));
      process.exitCode=1;return;
    }
  }
  const restartRequired=operations.some(op=>op.state==="restart_required");
  const restartRequest=restart&&restartRequired?await requestJson({method:"POST",endpoint:"/api/system/activity/restart",body:{force:false},env}):null;
  console.log(JSON.stringify({operations,restartRequired,restartRequested:Boolean(restartRequest),restartRequest},null,2));
}
main().catch(error=>{console.error(error instanceof Error?error.message:String(error));process.exitCode=error instanceof CliInputError?2:1;});
