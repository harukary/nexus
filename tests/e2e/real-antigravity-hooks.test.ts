import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import {expect,it} from "vitest";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {AcpStdioConnection} from "../../src/backends/antigravity/stdio.js";
import {HookPublisher} from "../../src/context/hook-publication.js";
import {HookApprovalStore,hookApprovalRevision} from "../../src/context/hook-approvals.js";
import {readHookPackage,type HookScope} from "../../src/context/hook-packages.js";
import {AntigravityClient} from "../../src/backends/antigravity/client.js";
import {createTestStore} from "../helpers/createTestStore.js";

// No real account, API key, shared configuration or provider endpoint.
const liveIt=process.env.REAL_ANTIGRAVITY_HOOK_E2E==="1"?it:it.skip;
liveIt.each(["allow","deny","standalone","wrong-host","worker"] as const)("native Antigravity Hook routing: %s",async(mode)=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"nexus-agy-hook-")));
  const home=path.join(root,"host"),geminiDir=path.join(home,".gemini");
  const config=path.join(geminiDir,"config"),cli=path.join(geminiDir,"antigravity-cli"),cwd=path.join(root,"workspace");
  fs.mkdirSync(config,{recursive:true});fs.mkdirSync(cli,{recursive:true});fs.mkdirSync(cwd);
  const marker=path.join(root,"events.jsonl"),target=path.join(cwd,"fixture.txt");
  fs.writeFileSync(target,"NEXUS_AGY_FIXTURE\n");
  const scope:HookScope={origin:"user",root:path.join(root,"user")};
  const approvals=new HookApprovalStore(home),revision=()=>hookApprovalRevision(approvals.read());
  for(const event of ["PreToolUse","PostToolUse"] as const){
    const name=event==="PreToolUse"?"guard":"observe",dir=path.join(scope.root,"hooks",name);
    fs.mkdirSync(dir,{recursive:true});
    fs.writeFileSync(path.join(dir,"hook.json"),JSON.stringify({name,description:"Native fixture",event,command:"node",args:["./hook.mjs"],backends:["antigravity"],timeoutSeconds:5}));
    fs.writeFileSync(path.join(dir,"hook.mjs"),`import fs from "node:fs";
let input="";for await(const chunk of process.stdin)input+=chunk;
fs.appendFileSync(${JSON.stringify(marker)},input+"\\n");
if(${event==="PreToolUse"&&mode==="deny"})process.stdout.write(JSON.stringify({decision:"deny",reason:"NEXUS_AGY_DENIED"}));`);
    const pkg=readHookPackage(scope,name);
    approvals.approve({expectedRevision:revision(),expectedDigest:pkg.summary.digest,backends:["antigravity"],confirm:true,readCurrentPackage:()=>pkg.summary});
    approvals.setEnabled({id:pkg.summary.id,expectedRevision:revision(),backend:"antigravity",enabled:true,readCurrentPackage:()=>pkg.summary});
  }
  const publisher=new HookPublisher({nexusHome:home,sqlitePath:path.join(home,"state.sqlite"),homes:{codex:path.join(home,"codex"),claude:path.join(home,"claude"),opencode:path.join(home,"opencode")},antigravityHome:geminiDir,configuredBackends:()=>["antigravity"]});
  expect(publisher.publish([scope],revision()).antigravity?.ok).toBe(true);
  expect(publisher.check([scope],approvals.read()).ok).toBe(true);
  fs.writeFileSync(path.join(cli,"settings.json"),JSON.stringify({modelProvider:"gemini",trustedWorkspaces:[cwd],permissions:{allow:["read_file("+target+")"]}}));
  let issued=false,readSeen=false,denialSeen=false;const calls:string[]=[];
  const server=http.createServer(async(req,res)=>{
    const url=req.url?.split("?")[0]??"";calls.push(req.method+" "+url);
    try{
      if(req.method==="GET"&&url.endsWith("/models")){
        res.writeHead(200,{"Content-Type":"application/json"}).end(JSON.stringify({models:[{name:"models/gemini-3.6-flash",displayName:"Fixture",supportedGenerationMethods:["generateContent","streamGenerateContent"]}]}));return;
      }
      if(req.method!=="POST"||!url.match(/:(streamGenerateContent|generateContent)$/)){res.writeHead(404).end();return;}
      let input="";for await(const chunk of req)input+=chunk;
      if(input.includes("NEXUS_AGY_FIXTURE"))readSeen=true;
      if(input.includes("NEXUS_AGY_DENIED"))denialSeen=true;
      const body=JSON.parse(input);
      const declarations=(body.tools??[]).flatMap((tool:{functionDeclarations?:unknown[];function_declarations?:unknown[]})=>tool.functionDeclarations??tool.function_declarations??[]);
      const tool=declarations.find((item:{name?:string})=>item.name==="read_file");
      const useTool=!issued&&!!tool;
      if(useTool)issued=true;
      const result={candidates:[{content:{role:"model",parts:[useTool?{functionCall:{name:"read_file",args:{Path:target}}}:{text:"fixture complete"}]},finishReason:"STOP",index:0}],usageMetadata:{promptTokenCount:10,candidatesTokenCount:10,totalTokenCount:20},modelVersion:"fixture"};
      if(url.endsWith(":streamGenerateContent"))res.writeHead(200,{"Content-Type":"text/event-stream"}).end("data: "+JSON.stringify(result)+"\n\n");
      else res.writeHead(200,{"Content-Type":"application/json"}).end(JSON.stringify(result));
    }catch{res.writeHead(400).end();}
  });
  const updates:unknown[]=[];
  let rpc:AcpStdioConnection|undefined,client:AntigravityClient|undefined;
  const sessions=createTestStore();
  try{
    await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
    const address=server.address();if(!address||typeof address==="string")throw Error("fixture server unavailable");
    const endpoint="http://127.0.0.1:"+address.port;
    const env={PATH:process.env.PATH??"/usr/bin:/bin",HOME:root,USER:"fixture",GEMINI_API_KEY:"local-fixture-only",GOOGLE_GEMINI_BASE_URL:endpoint,
      HTTPS_PROXY:"http://127.0.0.1:1",HTTP_PROXY:"http://127.0.0.1:1",ALL_PROXY:"http://127.0.0.1:1",NO_PROXY:"127.0.0.1,localhost"};
    if(mode==="allow"||mode==="deny"){
      client=new AntigravityClient({command:"agy",cwd,env,nexusHome:home,sessions,
        settings:()=>({approvalPolicy:"on-request",terminalSandbox:true}),
        onEvent:event=>updates.push(event),onApprovalRequest:async()=>{throw Error("Unexpected permission request");}});
      const accepted=await client.sendUserMessage({workspaceId:"default",conversationId:"fixture",origin:"human",message:"Read the fixture file.",overrides:{cwd}});
      await client.waitUntilThreadIdle({workspaceId:"default",threadId:accepted.threadId,timeoutMs:30000});
    }else if(mode==="worker"){
      await promisify(execFile)("agy",["--gemini_dir",geminiDir,"--new-project","-p","Read the fixture file.","--output-format","json","--print-timeout","25s","--mode","accept-edits"],{
        cwd,env:{...env,NEXUS_NATIVE_HOOK_SCOPE:home},timeout:30000,maxBuffer:2*1024*1024});
    }else{
      rpc=new AcpStdioConnection({command:"agy",args:["acp","--gemini-dir",geminiDir],cwd,
      env:{...env,...(mode==="wrong-host"?{NEXUS_NATIVE_HOOK_SCOPE:path.join(root,"other-host")}:{})},
      onNotification:(method,params)=>{if(method==="session/update")updates.push(params);},
      onRequest:async(method,params,respond)=>{
        if(method!=="session/request_permission")throw Error("Unexpected native request");
        // Only the configured read-only fixture is expected to be requested.
        const value=params as {toolCall:{kind?:string};options:Array<{kind:string;optionId:string}>};
        const allow=value.toolCall?.kind==="read"?value.options.find(option=>option.kind==="allow_once"):undefined;
        await respond(allow?{outcome:{outcome:"selected",optionId:allow.optionId}}:{outcome:{outcome:"cancelled"}});
      }
    });
    await rpc.request("initialize",{protocolVersion:1,clientInfo:{name:"nexus",version:"0.1.0"},clientCapabilities:{fs:{readTextFile:false,writeTextFile:false},terminal:false}},10000);
    const session=await rpc.request("session/new",{cwd,mcpServers:[]},10000) as {sessionId:string;configOptions?:unknown[]};
      await rpc.request("session/prompt",{sessionId:session.sessionId,prompt:[{type:"text",text:"Read the fixture file."}]},30000);
    }
    expect(issued,"local calls "+calls.join(", ")+" updates "+JSON.stringify(updates).slice(-1800)).toBe(true);
    if(mode==="standalone"||mode==="wrong-host"){
      expect(readSeen).toBe(true);expect(fs.existsSync(marker)).toBe(false);
    }else{
      expect(fs.existsSync(marker),"local calls "+calls.join(", ")+" updates "+JSON.stringify(updates).slice(-1800)).toBe(true);
      const events=fs.readFileSync(marker,"utf8").trim().split("\n").map(line=>JSON.parse(line));
      expect(events).toContainEqual(expect.objectContaining({backend:"antigravity",hook_event_name:"PreToolUse",cwd,tool_name:"read_file",tool_input:expect.objectContaining({Path:target})}));
      if(mode==="deny"){expect(denialSeen).toBe(true);expect(readSeen).toBe(false);}
      else{
        expect(readSeen).toBe(true);
        expect(events).toContainEqual(expect.objectContaining({backend:"antigravity",hook_event_name:"PostToolUse",cwd,tool_name:"read_file",tool_response:expect.stringContaining("NEXUS_AGY_FIXTURE")}));
      }
    }
  }finally{
    rpc?.close();await client?.close();sessions.close();server.closeAllConnections();
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    fs.rmSync(root,{recursive:true,force:true});
  }
},50000);
