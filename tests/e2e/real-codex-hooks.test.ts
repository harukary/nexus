import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { execFile } from "node:child_process";

import { expect,it } from "vitest";
import { HookPublisher } from "../../src/context/hook-publication.js";
import { HookApprovalStore,hookApprovalRevision } from "../../src/context/hook-approvals.js";
import { readHookPackage,type HookScope } from "../../src/context/hook-packages.js";

const liveIt=process.env.REAL_CODEX_HOOK_E2E==="1"?it:it.skip;
function run(command:string,args:string[],options:{cwd:string;env:NodeJS.ProcessEnv;timeout:number;maxBuffer:number}){
  return new Promise<{stdout:string;stderr:string}>((resolve,reject)=>{
    const child=execFile(command,args,options,(error,stdout,stderr)=>error?reject(new Error(error.message+"\n"+stdout.slice(-3000))):resolve({stdout,stderr}));
    child.stdin?.end();
  });
}

liveIt.each(["untrusted","allow","deny","failed-tool"] as const)("real Codex native Hook policy: %s",async mode=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"nexus-codex-hook-")));
  const home=path.join(root,"host"),codex=path.join(home,"codex"),workspace=path.join(root,"workspace");
  const scope:HookScope={origin:"user",root:path.join(root,"user")};
  fs.mkdirSync(codex,{recursive:true});fs.mkdirSync(workspace);
  const marker=path.join(root,"pre.jsonl"),dir=path.join(scope.root,"hooks","guard");
  fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,"hook.json"),JSON.stringify({name:"guard",description:"Native guard fixture",event:"PreToolUse",command:"node",args:["./hook.mjs"],backends:["codex"],timeoutSeconds:5}));
  fs.writeFileSync(path.join(dir,"hook.mjs"),`import fs from "node:fs";
let input="";for await(const chunk of process.stdin)input+=chunk;
fs.appendFileSync(${JSON.stringify(marker)},input+"\\n");
if(${mode==="deny"})process.stdout.write(JSON.stringify({decision:"deny",reason:"NEXUS_CODEX_DENIED"}));`);
  const approvals=new HookApprovalStore(home),revision=()=>hookApprovalRevision(approvals.read()),pkg=readHookPackage(scope,"guard");
  approvals.approve({expectedRevision:revision(),expectedDigest:pkg.summary.digest,backends:["codex"],confirm:true,readCurrentPackage:()=>pkg.summary});
  approvals.setEnabled({id:pkg.summary.id,expectedRevision:revision(),backend:"codex",enabled:true,readCurrentPackage:()=>pkg.summary});
  const postMarker=path.join(root,"post.jsonl"),postDir=path.join(scope.root,"hooks","observe");
  fs.mkdirSync(postDir);
  fs.writeFileSync(path.join(postDir,"hook.json"),JSON.stringify({name:"observe",description:"Native post-tool fixture",event:"PostToolUse",command:"node",args:["./hook.mjs"],backends:["codex"],timeoutSeconds:5}));
  fs.writeFileSync(path.join(postDir,"hook.mjs"),`import fs from "node:fs";
let input="";for await(const chunk of process.stdin)input+=chunk;
fs.appendFileSync(${JSON.stringify(postMarker)},input+"\\n");`);
  const observer=readHookPackage(scope,"observe");
  approvals.approve({expectedRevision:revision(),expectedDigest:observer.summary.digest,backends:["codex"],confirm:true,readCurrentPackage:()=>observer.summary});
  approvals.setEnabled({id:observer.summary.id,expectedRevision:revision(),backend:"codex",enabled:true,readCurrentPackage:()=>observer.summary});
  const publisher=new HookPublisher({nexusHome:home,sqlitePath:path.join(home,"state.sqlite"),homes:{codex,claude:path.join(home,"claude"),opencode:path.join(home,"opencode")},configuredBackends:()=>["codex"]});
  expect(publisher.publish([scope],revision()).codex?.ok).toBe(true);
  const calls:string[]=[];let issued=false,count=0,denialSeen=false;
  const fixtureCommand="printf NEXUS_CODEX_READ_FIXTURE"+(mode==="failed-tool"?"; exit 7":"");
  const server=http.createServer(async(req,res)=>{
    calls.push(req.method+" "+req.url?.split("?")[0]);
    if(req.method!=="POST"||!req.url?.split("?")[0]?.endsWith("/responses")){res.writeHead(404).end();return;}
    try{
      let input="";for await(const chunk of req)input+=chunk;
      if(input.includes("NEXUS_CODEX_DENIED"))denialSeen=true;
      const body=JSON.parse(input) as {model:string;tools?:Array<{type:string;name?:string}>};
      const tool=body.tools?.find(t=>t.type==="function"&&["exec_command","shell_command"].includes(t.name??""));
      const useTool=!issued&&!!tool;
      if(useTool)issued=true;
      const responseId="resp_fixture_"+ ++count;
      const item=useTool?{type:"function_call",id:"fc_fixture",call_id:"call_fixture",name:tool!.name,arguments:JSON.stringify(tool!.name==="exec_command"?{cmd:fixtureCommand}:{command:fixtureCommand}),status:"completed"}:{type:"message",id:"msg_fixture_"+count,role:"assistant",content:[{type:"output_text",text:"fixture complete",annotations:[]}],status:"completed"};
      const response={id:responseId,object:"response",created_at:1,status:"completed",model:body.model,output:[item],parallel_tool_calls:false,usage:{input_tokens:10,output_tokens:10,total_tokens:20}};
      res.writeHead(200,{"Content-Type":"text/event-stream","Cache-Control":"no-cache"});
      let sequence=0;
      const send=(event:Record<string,unknown>)=>res.write("event: "+event.type+"\ndata: "+JSON.stringify({...event,sequence_number:sequence++})+"\n\n");
      send({type:"response.created",response:{...response,status:"in_progress",output:[]}});
      send({type:"response.output_item.added",output_index:0,item:useTool?{...item,arguments:"",status:"in_progress"}:{...item,content:[],status:"in_progress"}});
      if(useTool){
        send({type:"response.function_call_arguments.delta",item_id:item.id,output_index:0,delta:(item as {arguments:string}).arguments});
        send({type:"response.function_call_arguments.done",item_id:item.id,output_index:0,arguments:(item as {arguments:string}).arguments});
      }else{
        send({type:"response.content_part.added",item_id:item.id,output_index:0,content_index:0,part:{type:"output_text",text:"",annotations:[]}});
        send({type:"response.output_text.delta",item_id:item.id,output_index:0,content_index:0,delta:"fixture complete"});
        send({type:"response.output_text.done",item_id:item.id,output_index:0,content_index:0,text:"fixture complete"});
        send({type:"response.content_part.done",item_id:item.id,output_index:0,content_index:0,part:{type:"output_text",text:"fixture complete",annotations:[]}});
      }
      send({type:"response.output_item.done",output_index:0,item});
      send({type:"response.completed",response});res.end();
    }catch{res.writeHead(400).end();}
  });
  try{
    await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
    const address=server.address();if(!address||typeof address==="string")throw Error("Local model fixture unavailable");
    fs.writeFileSync(path.join(codex,"config.toml"),[
      'model = "gpt-5.4"','model_provider = "fixture"','approval_policy = "never"','sandbox_mode = "read-only"',
      '[model_providers.fixture]','name = "Fixture"','base_url = "http://127.0.0.1:'+address.port+'/v1"','wire_api = "responses"',
      '[analytics]','enabled = false','[feedback]','enabled = false'
    ].join("\n")+"\n");
    const env={PATH:process.env.PATH??"/usr/bin:/bin",HOME:root,CODEX_HOME:codex};
    // This opt-in flag is restricted to this disposable, digest-approved test
    // package. Normal Nexus production launch never bypasses native trust.
    const result=await run("codex",["exec","--json","--ephemeral","--skip-git-repo-check","--sandbox","read-only",...(mode==="untrusted"?[]:["--dangerously-bypass-hook-trust"]),"Execute the fixture command."],{cwd:workspace,env,timeout:45000,maxBuffer:2*1024*1024});
    expect(issued,"local model requested shell tool; paths: "+calls.join(",")).toBe(true);
    const output=result.stdout;
    if(mode==="untrusted"){
      expect(fs.existsSync(marker),"Nexus approval must not bypass native trust").toBe(false);
    }else{
      expect(fs.existsSync(marker),"native hook marker: "+output.slice(-4000)).toBe(true);
      const events=fs.readFileSync(marker,"utf8").trim().split("\n").map(line=>JSON.parse(line));
      expect(events).toContainEqual(expect.objectContaining({backend:"codex",hook_event_name:"PreToolUse",cwd:workspace,tool_name:"Bash"}));
    }
    const completed=output.split("\n").flatMap(line=>{try{const item=JSON.parse(line);return item.type==="item.completed"&&item.item?.type==="command_execution"?[item.item]:[];}catch{return [];}});
    if(mode==="allow"||mode==="failed-tool"){
      expect(fs.existsSync(postMarker),"native post-tool event: "+output.slice(-3000)).toBe(true);
      const post=fs.readFileSync(postMarker,"utf8").trim().split("\n").map(line=>JSON.parse(line));
      expect(post).toContainEqual(expect.objectContaining({backend:"codex",hook_event_name:"PostToolUse",cwd:workspace,tool_name:"Bash",tool_outcome:"unknown"}));
      if(mode==="failed-tool")expect(completed.some(item=>item.exit_code===7)).toBe(true);
    }else if(mode==="untrusted"){
      expect(fs.existsSync(postMarker)).toBe(false);
    }
    if(mode==="deny"){
      expect(completed.some(item=>item.aggregated_output?.includes("NEXUS_CODEX_READ_FIXTURE"))).toBe(false);
      expect(denialSeen,"native denial returned to model").toBe(true);
    }else{
      expect(completed.some(item=>item.aggregated_output?.includes("NEXUS_CODEX_READ_FIXTURE")),"native command completed: "+output.slice(-4000)).toBe(true);
    }
  }finally{
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    // Native session writers can finish flushing just after the CLI exits.
    fs.rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  }
},65000);
