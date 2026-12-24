import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { expect,it } from "vitest";
import { HookPublisher } from "../../src/context/hook-publication.js";
import { HookApprovalStore,hookApprovalRevision } from "../../src/context/hook-approvals.js";
import { readHookPackage,type HookScope } from "../../src/context/hook-packages.js";

const liveIt=process.env.REAL_CLAUDE_HOOK_E2E==="1"?it:it.skip;
const run=promisify(execFile);

liveIt.each(["allow","deny"] as const)("real Claude Code native Hook policy: %s",async mode=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"nexus-claude-hook-")));
  const home=path.join(root,"host"),claude=path.join(home,"claude"),workspace=path.join(root,"workspace");
  const scope:HookScope={origin:"user",root:path.join(root,"user")};
  fs.mkdirSync(claude,{recursive:true});fs.mkdirSync(workspace);
  const target=path.join(workspace,"fixture.txt"),marker=path.join(root,"events.jsonl");
  fs.writeFileSync(target,"NEXUS_CLAUDE_READ_FIXTURE\n");
  const approvals=new HookApprovalStore(home),revision=()=>hookApprovalRevision(approvals.read());
  const publisher=new HookPublisher({nexusHome:home,sqlitePath:path.join(home,"state.sqlite"),homes:{codex:path.join(home,"codex"),claude,opencode:path.join(home,"opencode")},configuredBackends:()=>["claude"]});
  for(const event of ["PreToolUse","PostToolUse"] as const){
    const name=event==="PreToolUse"?"guard":"observe",dir=path.join(scope.root,"hooks",name);
    fs.mkdirSync(dir,{recursive:true});
    fs.writeFileSync(path.join(dir,"hook.json"),JSON.stringify({name,description:"Native fixture",event,command:"node",args:["./hook.mjs"],backends:["claude"],timeoutSeconds:5}));
    fs.writeFileSync(path.join(dir,"hook.mjs"),`import fs from "node:fs";
let input="";for await(const chunk of process.stdin)input+=chunk;
fs.appendFileSync(${JSON.stringify(marker)},input+"\\n");
if(${event==="PreToolUse"&&mode==="deny"})process.stdout.write(JSON.stringify({decision:"deny",reason:"NEXUS_CLAUDE_DENIED"}));`);
    const pkg=readHookPackage(scope,name);
    approvals.approve({expectedRevision:revision(),expectedDigest:pkg.summary.digest,backends:["claude"],confirm:true,readCurrentPackage:()=>pkg.summary});
    approvals.setEnabled({id:pkg.summary.id,expectedRevision:revision(),backend:"claude",enabled:true,readCurrentPackage:()=>pkg.summary});
  }
  expect(publisher.publish([scope],revision()).claude?.ok).toBe(true);
  let issued=false;const paths:string[]=[];
  const server=http.createServer(async(req,res)=>{
    paths.push(req.method+" "+req.url?.split("?")[0]);
    if(req.method!=="POST"||!req.url?.split("?")[0]?.endsWith("/messages")){res.writeHead(404).end();return;}
    try{
      let input="";for await(const chunk of req)input+=chunk;
      const body=JSON.parse(input) as {model:string;stream?:boolean;tools?:Array<{name:string}>};
      const useTool=!issued&&body.tools?.some(tool=>tool.name==="Read")===true;
      if(useTool)issued=true;
      const content=useTool?{type:"tool_use",id:"toolu_fixture_read",name:"Read",input:{file_path:target}}:{type:"text",text:"fixture complete"};
      const message={id:"msg_fixture_"+(useTool?"tool":"end"),type:"message",role:"assistant",model:body.model,content:[content],stop_reason:useTool?"tool_use":"end_turn",stop_sequence:null,usage:{input_tokens:10,output_tokens:10}};
      if(!body.stream){res.writeHead(200,{"Content-Type":"application/json"}).end(JSON.stringify(message));return;}
      res.writeHead(200,{"Content-Type":"text/event-stream","Cache-Control":"no-cache"});
      const send=(event:Record<string,unknown>)=>res.write("event: "+event.type+"\ndata: "+JSON.stringify(event)+"\n\n");
      send({type:"message_start",message:{...message,content:[],stop_reason:null,usage:{input_tokens:10,output_tokens:0}}});
      send({type:"content_block_start",index:0,content_block:useTool?{...content,input:{}}:{type:"text",text:""}});
      send({type:"content_block_delta",index:0,delta:useTool?{type:"input_json_delta",partial_json:JSON.stringify({file_path:target})}:{type:"text_delta",text:"fixture complete"}});
      send({type:"content_block_stop",index:0});
      send({type:"message_delta",delta:{stop_reason:message.stop_reason,stop_sequence:null},usage:{output_tokens:10}});
      send({type:"message_stop"});res.end();
    }catch{res.writeHead(400).end();}
  });
  try{
    await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
    const address=server.address();if(!address||typeof address==="string")throw Error("Local model fixture unavailable");
    const env={PATH:process.env.PATH??"/usr/bin:/bin",HOME:root,CLAUDE_CONFIG_DIR:claude,ANTHROPIC_BASE_URL:"http://127.0.0.1:"+address.port,ANTHROPIC_API_KEY:"local-fixture-only",CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:"1",DISABLE_AUTOUPDATER:"1",DISABLE_TELEMETRY:"1"};
    const result=await run("claude",["--print","--model","claude-sonnet-4-6","--setting-sources","user","--tools","Read","--allowedTools","Read","--permission-mode","dontAsk","--no-session-persistence","--output-format","stream-json","--verbose","Read the fixture file."],{cwd:workspace,env,timeout:45000,maxBuffer:2*1024*1024});
    expect(issued,"Read was requested by local model; paths: "+paths.join(",")).toBe(true);
    expect(fs.existsSync(marker),"native event marker: "+result.stdout.slice(-3000)).toBe(true);
    const events=fs.readFileSync(marker,"utf8").trim().split("\n").map(line=>JSON.parse(line));
    expect(events).toContainEqual(expect.objectContaining({backend:"claude",hook_event_name:"PreToolUse",cwd:workspace,tool_name:"Read",tool_input:expect.objectContaining({file_path:target})}));
    if(mode==="deny"){
      expect(result.stdout).not.toContain("NEXUS_CLAUDE_READ_FIXTURE");
      expect(events.some(event=>event.hook_event_name==="PostToolUse")).toBe(false);
    }else{
      expect(events).toContainEqual(expect.objectContaining({backend:"claude",hook_event_name:"PostToolUse",cwd:workspace,tool_name:"Read"}));
      expect(JSON.stringify(events)).toContain("NEXUS_CLAUDE_READ_FIXTURE");
    }
  }finally{
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    fs.rmSync(root,{recursive:true,force:true});
  }
},65000);
