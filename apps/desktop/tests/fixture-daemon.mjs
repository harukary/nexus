// A real HTTP/SQLite Nexus daemon with an inert test backend. No user config or paid API.
import {createHash} from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { createServer, connect } from "node:net";
import { createInterface } from "node:readline";
import { createTestApp } from "../../../tests/helpers/createTestApp.ts";
import { ProviderManagement } from "../../../src/server/provider-management.ts";
import { CronRuntime } from "../../../src/runtime/cron-runtime.ts";
import { ProviderPermissions } from "../../../src/server/provider-permissions.ts";
import { loadNexusConfig, nexusConfigSchema, writeNexusConfig } from "../../../src/config/product-config.ts";
import { migrateLegacyMcpRegistry, writeSharedMcpRegistry, syncNativeMcp } from "../../../src/context/shared-mcp.ts";

const fixtures=[];
const acceptance=process.env.NEXUS_DESKTOP_FIXTURE_ACCEPTANCE==="1";
const controls=new Map();
// For acceptance tests only: a loopback TCP relay can cut a single Host's
// established SSE and HTTP connections without touching the real network.
async function acceptanceRelay(name,app,backendOrigin){
  const target=new URL(backendOrigin),sockets=new Set(),counts={requests:0,navigation:0,mutations:0};
  let offline=false;
  app.server.on("request",req=>{
    if(!req.url?.startsWith("/api/"))return;
    counts.requests++;
    if(req.url.startsWith("/api/conversations/navigation?"))counts.navigation++;
    if(!["GET","HEAD","OPTIONS"].includes(req.method))counts.mutations++;
  });
  const relay=createServer(client=>{
    if(offline){client.destroy();return;}
    const upstream=connect({host:target.hostname,port:Number(target.port)});
    sockets.add(client);sockets.add(upstream);
    const destroy=()=>{client.destroy();upstream.destroy();sockets.delete(client);sockets.delete(upstream);};
    client.on("error",destroy).on("close",destroy);upstream.on("error",destroy).on("close",destroy);
    client.pipe(upstream).pipe(client);
  });
  await new Promise((resolve,reject)=>{relay.once("error",reject);relay.listen(0,"127.0.0.1",resolve);});
  controls.set(name,{counts,setOffline(value){offline=value;if(value)for(const socket of sockets)socket.destroy();}});
  fixtures.push({close:async()=>{for(const socket of sockets)socket.destroy();await new Promise(resolve=>relay.close(resolve));}});
  return "http://127.0.0.1:"+relay.address().port;
}
const fixtureGitHub=process.env.NEXUS_DESKTOP_FIXTURE_GITHUB==="1";
if(fixtureGitHub){
  const bin=fs.mkdtempSync(path.join(os.tmpdir(),"nexus-fixture-github-"));
  fs.copyFileSync(path.resolve("apps/desktop/tests/fixture-gh.mjs"),path.join(bin,"gh"));
  fs.chmodSync(path.join(bin,"gh"),0o700);
  process.env.PATH=bin+path.delimiter+process.env.PATH;
  fixtures.push({close:async()=>fs.rmSync(bin,{recursive:true,force:true})});
}
const headers={authorization:"Bearer test-token"};
async function create(name) {
  let sends=0;
  const nativeTurns=new Map();
  // Exercise the real management and permission services. Only the native CLI
  // probes and effects are substituted: never access the developer's credentials.
  let permissions;
  const native={sandbox_mode:"workspace-write",approval_policy:"on-request",default_permissions:null};
  const inspect=async backend=>backend==="codex"?{installation:"installed",command:"codex",version:"2.1.0"}:{installation:"missing",command:null,version:null};
  const providerManagement=new ProviderManagement({
    configured:()=>["codex"],health:()=>undefined,acquire:()=>()=>{},
    inspect,latestVersion:async()=>"2.1.0",
    permissions:{read:backend=>permissions.read(backend),update:(backend,input)=>permissions.update(backend,input)},
    codex:{run:async()=>({status:"completed",output:"",exitCode:0,signal:null})},
    claude:{getAccountStatus:async()=>null,isActive:()=>false},
    antigravity:()=>undefined,afterCodexLogin:async()=>{},afterClaudeLogin:()=>{},
    update:async()=>{throw new Error("Unexpected fixture CLI update");}
  });
  // Configure the fixture before registering routes; both Desktop hosts must
  // work without a Web client, including first pairing via the CLI.
  const fixtureRoot=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"nexus-desktop-host-")));
  fixtures.push({close:async()=>fs.rmSync(fixtureRoot,{recursive:true,force:true})});
  const allowed=path.join(fixtureRoot,"artifacts");
  writeNexusConfig(path.join(fixtureRoot,"config.jsonc"),nexusConfigSchema.parse({
    version:1,secrets:{provider:"local"},security:{deviceProjectRoots:[allowed]},
    backends:{codex:{sandboxMode:"workspace-write",approvalPolicy:"on-request"}}
  }));
  const ctx=createTestApp({repoRoot:fixtureRoot,providerManagement,env:{CODEX_SANDBOX_MODE:"workspace-write",CODEX_APPROVAL_POLICY:"on-request"},
    createCronRuntime:deps=>new CronRuntime({...deps,enabled:false,workspaceId:"default",sendConversationMessage:async()=>{throw new Error("Unexpected automatic dispatch");}}),backend:{
    sendUserMessage:async input=>{
      if(input.message==="Desktop uncertain fixture")throw new Error("Fixture connection lost after dispatch");
      const threadId="fixture-native-"+(++sends),turnId="fixture-turn-"+sends;
      nativeTurns.set(threadId,turnId);
      return {threadId,turnId};
    },
    resumeConversation:async({workspaceId,conversationId,backend})=>{
      const binding=ctx.store.getBackendSession({workspaceId,conversationId,backendKind:backend});
      if(!binding)throw new Error("Fixture native session not found");
      return {threadId:binding.backendSessionId};
    },
    getThreadRunState:async()=>({running:false}),
    askSide:async({question})=>{
      await new Promise(resolve=>setTimeout(resolve,1500));
      return {answer:"Side answer for **"+question+"**\n\n- `service.ts`\n- `fork-service.ts`"};
    },
    compactThread:async()=>{},
    submitApproval:async()=>{},
    steerTurn:async({threadId,turnId})=>{
      if(nativeTurns.get(threadId)!==turnId)throw new Error("Unexpected fixture turn");
      return {turnId};
    },
    getActiveTurn:async({threadId})=>nativeTurns.has(threadId)?{turnId:nativeTurns.get(threadId)}:null,
    interruptTurn:async({threadId,turnId})=>{
      if(nativeTurns.get(threadId)!==turnId)throw new Error("Unexpected fixture turn");
      nativeTurns.delete(threadId);
    },
    waitUntilThreadIdle:async({threadId})=>{if(nativeTurns.has(threadId))throw new Error("Fixture still running");},
    listModels:async()=>({data:[
      {id:"fixture-model",model:"fixture-model",displayName:"Fixture model",description:"",isDefault:true,supportedReasoningEfforts:[{reasoningEffort:"low",description:"Low"},{reasoningEffort:"high",description:"High"}]},
      {id:"fixture-alt",model:"fixture-alt",displayName:"Fixture alternate",description:"",isDefault:false,supportedReasoningEfforts:[{reasoningEffort:"low",description:"Low"}]}
    ],hasMore:false,nextCursor:null})
  }});
  fixtures.push(ctx);
  const common=path.join(ctx.env.NEXUS_HOME,"global");
  fs.mkdirSync(path.join(common,"skills"),{recursive:true});
  fs.writeFileSync(path.join(common,"AGENTS.md"),"# Common fixture instructions\n");
  permissions=new ProviderPermissions({
    env:ctx.env,startup:loadNexusConfig({nexusHome:ctx.env.NEXUS_HOME}),inspect,
    antigravityPolicy:{approvalPolicy:"on-request",terminalSandbox:false},
    codex:{readConfig:async()=>({config:{...native},origins:{}}),writeConfigValue:async({keyPath,value})=>{native[keyPath]=value;return {};}}
  });
  const root=path.join(allowed,"repo");
  fs.mkdirSync(root,{recursive:true});
  fs.mkdirSync(path.join(allowed,"extra"));
  const git=(...args)=>execFileSync("git",args,{cwd:root,stdio:"ignore"});
  git("init","-b","main");
  fs.writeFileSync(path.join(root,"README.md"),name+" primary\n");
  if(process.env.NEXUS_HOOK_FIXTURE==="1"){
    const seed=(parent,hookName)=>{
      const dir=path.join(parent,"hooks",hookName);
      fs.mkdirSync(dir,{recursive:true});
      fs.writeFileSync(path.join(dir,"hook.json"),JSON.stringify({name:hookName,description:"Inert Hook fixture",event:"PreToolUse",command:"node",args:["./check.mjs"],backends:["codex","claude"],timeoutSeconds:5}));
      fs.writeFileSync(path.join(dir,"check.mjs"),"process.exit(0);\n");
    };
    seed(common,name.toLowerCase()+"-shared");
    seed(path.join(root,".agents"),name.toLowerCase()+"-project");
  }
  if(process.env.NEXUS_MCP_FIXTURE==="1"){
    const userRoot=path.join(ctx.env.NEXUS_CONTEXT_HOME,"user");
    const homes={codex:ctx.env.CODEX_HOME,claude:ctx.env.CLAUDE_HOME,opencode:ctx.env.OPENCODE_HOME};
    const registry=migrateLegacyMcpRegistry({servers:{
      "fixture-token":{url:"https://example.invalid/mcp",bearerTokenEnv:"FIXTURE_MCP_TOKEN",backends:["codex"]},
      "fixture-off":{url:"https://example.invalid/mcp",bearerTokenEnv:"FIXTURE_MCP_TOKEN",backends:["codex"],enabled:false},
      "fixture-native":{url:"https://example.invalid/native",backends:["codex"]},
    }});
    for(const home of Object.values(homes))fs.mkdirSync(home,{recursive:true});
    writeSharedMcpRegistry(userRoot,registry);
    syncNativeMcp(userRoot,homes);
  }
  git("add","README.md");
  git("-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-m","initial");
  if(fixtureGitHub)git("remote","add","origin","https://github.com/nexus-fixture/"+name.toLowerCase());
  const projectId="fixture";
  ctx.store.createProject({workspaceId:"default",id:projectId,name:name+" project",primaryRoot:root});
  const tree=await ctx.app.inject({method:"POST",url:"/api/projects/"+projectId+"/worktrees",headers,payload:{folderName:"feature",branch:"feature",requestId:randomUUID()}});
  if(tree.statusCode!==201)throw new Error("Fixture worktree creation failed: "+tree.statusCode);
  const worktree=tree.json().worktree;
  fs.writeFileSync(path.join(root,".worktree","feature","README.md"),name+" feature\n");
  // Seed committed native-turn history through the real repository contract;
  // a single input and a steered turn exercise both regenerate resolution paths.
  for(const ambiguous of [false,true]){
    const title=name+(ambiguous?" steered answer":" completed answer");
    const created=await ctx.app.inject({method:"POST",url:"/api/conversations",headers,payload:{title,projectId}});
    if(created.statusCode!==201)throw new Error("Fixture conversation creation failed: "+created.statusCode);
    const conversationId=created.json().conversationId,repo=ctx.store.conversations;
    const workspaceId="default",backendKind="codex",backendSessionId=name+"-answer-"+String(ambiguous),turnId="answer-turn";
    const accept=(requestId,text,mode)=>{
      repo.reserveSend({workspaceId,conversationId,actorId:"fixture-user",requestId,requestHash:requestId});
      repo.acceptedSend({workspaceId,conversationId,actorId:"fixture-user",requestId,origin:"human",inputKey:requestId,text,backendKind,backendSessionId,turnId,mode});
    };
    accept("first",title+" initial input","start");
    if(ambiguous)accept("steer",title+" steer input","steer");
    repo.upsertOutput({workspaceId,conversationId,generation:0,backendKind,backendSessionId,turnId,itemKey:"answer",phase:"final",text:title+" output",mediaUrls:[],sourceKey:"answer-final"});
    repo.markTurn({workspaceId,backendKind,backendSessionId,turnId,status:"completed"});
    if(ambiguous&&process.env.NEXUS_APPROVAL_FIXTURE==="1"){
      // Two requests the provider declines together, plus one independent command with every answer.
      const ask=(key,method,payload)=>ctx.store.addPendingApproval({requestKey:name+":"+key,workspaceId,backendKind,
        threadId:backendSessionId,turnId,method,payloadJson:JSON.stringify(payload)});
      const grouped={actions:["accept","decline"],declineEffect:"interrupt",message:true,group:name+":group"};
      for(const folder of ["docs","assets"])ask(folder,"permission",{reason:"external_directory",patterns:["/outside/"+folder+"/*"],capabilities:grouped});
      ask("command","command",{command:"mkdir release-notes",cwd:"/repo",capabilities:{actions:["accept","accept_always","decline","interrupt"],
        declineEffect:"continue",message:true,remember:{scope:"local",targets:["Bash(mkdir release-notes *)"]}}});
    }
  }
  if(process.env.NEXUS_THREAD_LINK_FIXTURE==="1"){
    const repo=ctx.store.conversations,workspaceId="default",backendKind="codex";
    const linked=async(title,text)=>{
      const created=await ctx.app.inject({method:"POST",url:"/api/conversations",headers,payload:{title,projectId}});
      const conversationId=created.json().conversationId,backendSessionId=title,turnId="turn";
      repo.reserveSend({workspaceId,conversationId,actorId:"fixture-user",requestId:title,requestHash:title});
      repo.acceptedSend({workspaceId,conversationId,actorId:"fixture-user",requestId:title,origin:"human",inputKey:title,text:title+" input",backendKind,backendSessionId,turnId,mode:"start"});
      repo.upsertOutput({workspaceId,conversationId,generation:0,backendKind,backendSessionId,turnId,itemKey:"answer",phase:"final",text,mediaUrls:[],sourceKey:title+"-final"});
      repo.markTurn({workspaceId,backendKind,backendSessionId,turnId,status:"completed"});
      return conversationId;
    };
    const target=await linked(name+" link target","Linked result body");
    const {messageId}=ctx.store.bots.latestReply(workspaceId,target);
    await linked(name+" link source",`Done. [Open result](nexus://thread/${target}?message=${messageId}) [Not a thread](nexus://app/index.html)`);
  }
  if(process.env.NEXUS_AUTOMATED_FIXTURE==="1"){
    const created=await ctx.app.inject({method:"POST",url:"/api/conversations",headers,payload:{title:name+" watched service",projectId}});
    const conversationId=created.json().conversationId,repo=ctx.store.conversations;
    const native={workspaceId:"default",conversationId,backendKind:"codex",backendSessionId:name+"-watched"};
    const turn=(actorId,requestId,origin,text,reply)=>{
      const turnId="turn-"+requestId;
      repo.reserveSend({workspaceId:"default",conversationId,actorId,requestId,requestHash:requestId});
      repo.acceptedSend({...native,actorId,requestId,origin,inputKey:requestId,text,turnId,mode:"start"});
      repo.upsertOutput({...native,generation:0,turnId,itemKey:"answer-"+requestId,phase:"final",text:reply,mediaUrls:[],sourceKey:requestId+"-final"});
      repo.markTurn({workspaceId:"default",backendKind:"codex",backendSessionId:native.backendSessionId,turnId,status:"completed"});
    };
    turn("fixture-user","watch","human","Watch the service","I will tell you when it changes.");
    turn("bot-wake:bot_fixture","wake","system",["<bot_wake>","Nexus is waking you with the events below.",
      '- event: {"checkId":"check_1","check":"health","observation":"DOWN"}',"</bot_wake>"].join("\n"),"The service is down.");
    turn("fixture-user","thanks","human","Thanks","You are welcome.");
  }
  if(acceptance){
    // Real independent repositories, including an empty project, make the
    // initial-navigation comparison more representative than a single group.
    for(let i=0;i<4;i++){
      const extra=path.join(allowed,"project-"+i);
      fs.mkdirSync(extra);
      ctx.store.createProject({workspaceId:"default",id:"extra-"+i,name:i===0?name+" empty project":name+" project "+i,primaryRoot:extra});
      if(i>0)for(let j=0;j<4;j++){
        const created=await ctx.app.inject({method:"POST",url:"/api/conversations",headers,payload:{title:name+" extra "+i+" thread "+j,projectId:"extra-"+i}});
        if(created.statusCode!==201)throw new Error("Acceptance fixture thread creation failed");
        if(i===3&&j===0)ctx.store.conversations.assignBot("default",created.json().conversationId,{id:"fixture-bot",role:"work"});
      }
    }
  }
  if(process.env.NEXUS_BOTS_FIXTURE==="1"){
    const [bot]=(await ctx.app.inject({method:"GET",url:"/api/bots",headers})).json().bots;
    ctx.store.bots.createNotice({id:"ask_fixture",botId:bot.id,kind:"ask",topicKey:"fixture-top-page",text:"Publish the new top page?",scope:"once",optionsJson:JSON.stringify(["Publish","Keep the old page"])});
    const files=path.join(ctx.env.NEXUS_HOME,".nexus","agents",bot.slug),hash=text=>createHash("sha256").update(text).digest("hex");
    const before="# Memory\n",after="# Memory\n- The new page is ready.\n";
    fs.writeFileSync(path.join(files,"MEMORY.md"),after);
    fs.writeFileSync(path.join(files,".memory-undo.json"),JSON.stringify({undo:{previousContent:before,previousHash:hash(before),afterHash:hash(after),changedAt:new Date().toISOString()}}));
  }
  const backendOrigin=await ctx.app.listen({host:"127.0.0.1",port:0});
  const origin=acceptance?await acceptanceRelay(name,ctx.app,backendOrigin):backendOrigin;
  for(const route of ["/","/ui/app.js"]){
    const response=await fetch(origin+route);
    if(response.status!==404)throw new Error("Legacy UI unexpectedly available: "+route);
  }
  const cli=async(tool,...args)=>JSON.parse((await promisify(execFile)(process.execPath,
    [path.resolve("scripts/cli/ops",tool+"-tool.mjs"),...args],{
      env:{HOME:fixtureRoot,NEXUS_HOME:fixtureRoot,NEXUS_BASE_URL:origin,GATEWAY_AUTH_TOKEN:"test-token"},
      timeout:15000
    })).stdout);
  const data=await cli("pair","--local","true","--json","true");
  const threads=await cli("thread","list","--limit",acceptance?"50":"10");
  if(!JSON.stringify(threads).includes(name+" completed answer"))throw new Error("CLI did not read fixture history");
  return {name,origin,serverId:data.serverId,qrPayload:data.qrPayload,rootId:worktree.rootId,allowed};
}
try {
  const hosts=[await create("Alpha"),await create("Beta")];
  process.stdout.write("NEXUS_FIXTURE "+JSON.stringify(hosts)+"\n");
} catch(error) {
  console.error(error.message);
  for(const ctx of fixtures.reverse())await ctx.close();
  process.exit(1);
}
let closing=false;
async function close(){
  if(closing)return;
  closing=true;
  for(const ctx of fixtures.reverse())await ctx.close();
  process.exit(0);
}
process.on("SIGTERM",()=>void close());
process.on("SIGINT",()=>void close());
if(acceptance){
  const lines=createInterface({input:process.stdin});
  lines.on("line",line=>{
    try{
      const {id,host,action}=JSON.parse(line);
      const control=controls.get(host);
      if(!control||!["counts","offline","online"].includes(action))return;
      if(action!=="counts")control.setOffline(action==="offline");
      process.stdout.write("NEXUS_ACCEPTANCE "+JSON.stringify({id,counts:control.counts})+"\n");
    }catch{/* fixture commands are deliberately restricted */}
  });
}else process.stdin.resume();
process.stdin.on("end",()=>void close());
