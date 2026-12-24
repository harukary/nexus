import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { HookPublisher } from "../../src/context/hook-publication.js";
import { HookApprovalStore, hookApprovalRevision } from "../../src/context/hook-approvals.js";
import { readHookPackage, type HookScope } from "../../src/context/hook-packages.js";

const liveIt=process.env.REAL_OPENCODE_HOOK_E2E==="1"?it:it.skip;
const run=promisify(execFile);

// Real v2 agent and native tool execution; only model inference is replaced.
// No user config, authentication, model account, or shared background server.
liveIt.each(["allow","deny"] as const)("real OpenCode native Hook policy: %s",async(mode)=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"nexus-opencode-hook-")));
  const home=path.join(root,"host"),opencode=path.join(home,"opencode"),workspace=path.join(root,"workspace");
  fs.mkdirSync(opencode,{recursive:true});fs.mkdirSync(workspace);
  const target=path.join(workspace,"fixture.txt"),marker=path.join(root,"observed.jsonl"),preMarker=path.join(root,"pre.jsonl");
  fs.writeFileSync(target,"NEXUS_NATIVE_HOOK_FIXTURE\n");
  const scope:HookScope={origin:"user",root:path.join(root,"user")};
  const dir=path.join(scope.root,"hooks","observe");
  fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,"hook.json"),JSON.stringify({name:"observe",description:"Native observer fixture",event:"PostToolUse",command:"node",args:["./observe.mjs"],backends:["opencode"],timeoutSeconds:5}));
  fs.writeFileSync(path.join(dir,"observe.mjs"),`import fs from "node:fs";
let input="";for await(const chunk of process.stdin) input+=chunk;
fs.appendFileSync(${JSON.stringify(marker)},input+"\\n");`);
  const approvals=new HookApprovalStore(home),pkg=readHookPackage(scope,"observe");
  const revision=()=>hookApprovalRevision(approvals.read());
  approvals.approve({expectedRevision:revision(),expectedDigest:pkg.summary.digest,backends:["opencode"],confirm:true,readCurrentPackage:()=>pkg.summary});
  approvals.setEnabled({id:pkg.summary.id,backend:"opencode",enabled:true,expectedRevision:revision(),readCurrentPackage:()=>pkg.summary});
  const guard=path.join(scope.root,"hooks","guard");
  fs.mkdirSync(guard);
  fs.writeFileSync(path.join(guard,"hook.json"),JSON.stringify({name:"guard",description:"Native policy fixture",event:"PreToolUse",command:"node",args:["./guard.mjs"],backends:["opencode"],timeoutSeconds:5}));
  fs.writeFileSync(path.join(guard,"guard.mjs"),`import fs from "node:fs";
let input="";for await(const chunk of process.stdin)input+=chunk;
fs.appendFileSync(${JSON.stringify(preMarker)},input+"\\n");
if(${mode==="deny"})process.stdout.write(JSON.stringify({decision:"deny",reason:"NEXUS_FIXTURE_DENIED"}));`);
  const guardPkg=readHookPackage(scope,"guard");
  approvals.approve({expectedRevision:revision(),expectedDigest:guardPkg.summary.digest,backends:["opencode"],confirm:true,readCurrentPackage:()=>guardPkg.summary});
  approvals.setEnabled({id:guardPkg.summary.id,backend:"opencode",enabled:true,expectedRevision:revision(),readCurrentPackage:()=>guardPkg.summary});
  const publisher=new HookPublisher({nexusHome:home,sqlitePath:path.join(home,"state.sqlite"),homes:{codex:path.join(home,"codex"),claude:path.join(home,"claude"),opencode},configuredBackends:()=>["opencode"]});
  expect(publisher.publish([scope],revision()).opencode?.ok).toBe(true);
  const toolNames=new Set<string>();let toolCalls=0;let modelCalls=0;
  const server=http.createServer(async(req,res)=>{
    if(req.method!=="POST"||!req.url?.endsWith("/chat/completions")){res.writeHead(404).end();return;}
    try{
      const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
      const body=JSON.parse(Buffer.concat(chunks).toString("utf8")) as {tools?:Array<{function:{name:string;parameters?:{properties?:Record<string,unknown>}}}>;messages?:Array<{role:string}>};
      modelCalls++;
      for(const tool of body.tools??[])toolNames.add(tool.function.name);
      const tool=body.tools?.find(t=>t.function.name==="read");
      const shouldRead=!!tool&&!body.messages?.some(message=>message.role==="tool")&&toolCalls===0;
      const delta=shouldRead?{tool_calls:[{index:0,id:"call_fixture_read",type:"function",function:{name:"read",arguments:JSON.stringify({path:target})}}]}:{content:"fixture complete"};
      if(shouldRead)toolCalls++;
      res.writeHead(200,{"Content-Type":"text/event-stream","Cache-Control":"no-cache"});
      const base={id:"chatcmpl-fixture",object:"chat.completion.chunk",created:1,model:"fixture-model"};
      const send=(d:unknown)=>res.write("data: "+JSON.stringify(d)+"\n\n");
      send({...base,choices:[{index:0,delta:{role:"assistant"},finish_reason:null}]});
      send({...base,choices:[{index:0,delta,finish_reason:null}]});
      send({...base,choices:[{index:0,delta:{},finish_reason:shouldRead?"tool_calls":"stop"}]});
      send({...base,choices:[],usage:{prompt_tokens:10,completion_tokens:10,total_tokens:20}});
      res.end("data: [DONE]\n\n");
    }catch{res.writeHead(400).end();}
  });
  try{
    await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
    const address=server.address();if(!address||typeof address==="string")throw Error("Fixture server did not start");
    const config=path.join(opencode,"opencode.json");
    fs.writeFileSync(config,JSON.stringify({
      model:"fixture/fixture-model",
      providers:{fixture:{name:"Local fixture",package:"@opencode/ai/providers/openai-compatible",settings:{baseURL:"http://127.0.0.1:"+address.port+"/v1"},models:{"fixture-model":{capabilities:{tools:true,input:["text"],output:["text"]},limit:{context:32768,output:8192}}}}},
      policies:[{action:"provider.use",resource:"*",effect:"deny"},{action:"provider.use",resource:"fixture",effect:"allow"}]
    }));
    const env={PATH:process.env.PATH??"/usr/bin:/bin",HOME:root,XDG_CONFIG_HOME:path.join(root,"xdg"),XDG_DATA_HOME:path.join(root,"data"),XDG_CACHE_HOME:path.join(root,"cache"),XDG_STATE_HOME:path.join(root,"state"),OPENCODE_CONFIG_DIR:opencode,OPENCODE_CONFIG:config};
    const result=await run("opencode",["run","--standalone","--model","fixture/fixture-model","--title","Native hook fixture","--format","json","--auto","Read the fixture file."],{cwd:workspace,env,timeout:45000,maxBuffer:2*1024*1024});
    expect(modelCalls,"local model endpoint was called").toBeGreaterThan(0);
    expect(toolCalls,"available tools: "+[...toolNames].join(", ")).toBe(1);
    expect(fs.existsSync(preMarker),"native pre-tool marker; native output: "+result.stdout.slice(-4000)).toBe(true);
    const preEvents=fs.readFileSync(preMarker,"utf8").trim().split("\n").map(line=>JSON.parse(line));
    expect(preEvents).toContainEqual(expect.objectContaining({backend:"opencode",hook_event_name:"PreToolUse",cwd:workspace,tool_name:"read",tool_input:expect.objectContaining({path:target})}));
    if(mode==="deny"){
      expect(result.stdout).toContain("NEXUS_FIXTURE_DENIED");
      expect(result.stdout).not.toContain("NEXUS_NATIVE_HOOK_FIXTURE");
      expect(fs.existsSync(marker),"denied tool must not produce a success event").toBe(false);
    }else{
      expect(fs.existsSync(marker),"native tool observer marker; native output: "+result.stdout.slice(-2000)).toBe(true);
      const events=fs.readFileSync(marker,"utf8").trim().split("\n").map(line=>JSON.parse(line));
      expect(events).toContainEqual(expect.objectContaining({backend:"opencode",hook_event_name:"PostToolUse",cwd:workspace,tool_name:"read",tool_input:expect.objectContaining({path:target})}));
      expect(result.stdout).toContain("NEXUS_NATIVE_HOOK_FIXTURE");
    }
  }finally{
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    fs.rmSync(root,{recursive:true,force:true});
  }
},65000);
